/**
 * rod-space - Ephemeral Encrypted Space State Machine & Content Engine
 * Phase 1 Application Layer (unidirectional dependency on /rod-core/).
 */

import { RodCrypto } from '../rod-core/rod-crypto.js';

export const FILE_SIZE_SOFT_LIMIT = 10 * 1024 * 1024; // 10 MB soft warning
export const FILE_SIZE_HARD_LIMIT = 15 * 1024 * 1024; // 15 MB hard block

export const TTL_PRESETS = Object.freeze({
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  'manual': null
});

const TOMBSTONE_RETENTION_MS = 24 * 60 * 60 * 1000; // 24h anti-resurrection guard
const SPACES_INDEX_ID = 'spaces_index';
const SPACES_INDEX_PATH = '_index/spaces.json';
const PENDING_UPLOAD_PREFIX = 'pending_upload:';

export class SpaceManager {
  /**
   * @param {Object} params
   * @param {import('../rod-core/rod-sync-engine.js').RodSyncEngine} params.syncEngine
   * @param {import('../rod-core/rod-storage-idb.js').RodStorageIDB} params.storage
   * @param {Object} params.driver Storage driver instance
   * @param {CryptoKey} params.masterKey Derived non-extractable personal master key
   * @param {import('../rod-core/rod-telemetry.js').RodTelemetry | null} [params.telemetry=null]
   */
  constructor({ syncEngine, storage, driver, masterKey, telemetry = null }) {
    if (!syncEngine || !storage || !driver || !masterKey) {
      throw new TypeError('SpaceManager requires syncEngine, storage, driver, and masterKey.');
    }

    this._sync = syncEngine;
    this._storage = storage;
    this._driver = driver;
    this._masterKey = masterKey;
    this._telemetry = telemetry || null;

    /** @type {Map<string, CryptoKey>} In-memory unwrapped space keys */
    this._spaceKeys = new Map();
    /** @type {string | null} */
    this._activeSpaceId = null;
    /** @type {Map<string, Set<Function>>} */
    this._listeners = new Map();
    /** @type {Set<string>} Re-entrancy guard for ongoing destructions */
    this._destroyingIds = new Set();

    this._gcRunning = false;
    this._unsubs = [];
    this._initialized = false;
  }

  // =========================================================================
  // Event Bus
  // =========================================================================

  /**
   * Events: 'spaces:changed', 'items:changed', 'pending:changed', 'sync:state', 'clock:calibrated'
   * @param {string} eventName
   * @param {(payload: any) => void} handler
   * @returns {() => void}
   */
  on(eventName, handler) {
    if (typeof handler !== 'function') return () => {};
    if (!this._listeners.has(eventName)) {
      this._listeners.set(eventName, new Set());
    }
    this._listeners.get(eventName).add(handler);
    return () => this.off(eventName, handler);
  }

  off(eventName, handler) {
    const set = this._listeners.get(eventName);
    if (set) set.delete(handler);
  }

  /** @private */
  _emit(eventName, payload) {
    const set = this._listeners.get(eventName);
    if (!set || set.size === 0) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        if (this._telemetry) this._telemetry.recordError(err, `space.event.${eventName}`);
      }
    }
  }

  // =========================================================================
  // Lifecycle & Initialization
  // =========================================================================

  /**
   * Register global index resource, subscribe to sync events, hydrate local cache, and pull remote.
   */
  async init() {
    if (this._initialized) return;
    this._initialized = true;

    this._sync.registerResource(SPACES_INDEX_ID, SPACES_INDEX_PATH, { tier: 'index' });

    this._unsubs.push(
      this._sync.on('doc:updated', ({ resourceId, doc }) => {
        if (resourceId === SPACES_INDEX_ID) {
          this._handleIndexUpdated(doc).catch(() => {});
        } else if (this._activeSpaceId && resourceId === this._manifestResourceId(this._activeSpaceId)) {
          this._emitDecryptedItems(this._activeSpaceId, doc).catch(() => {});
        }
      }),
      this._sync.on('sync:state', (payload) => this._emit('sync:state', payload)),
      this._sync.on('clock:calibrated', (payload) => this._emit('clock:calibrated', payload))
    );

    const localIndex = await this._sync.loadLocal(SPACES_INDEX_ID);
    if (localIndex) {
      await this._handleIndexUpdated(localIndex);
    }

    await this._emitPendingUploads();
    this._sync.start();
    await this._sync.pull(SPACES_INDEX_ID, { force: true });
  }

  /**
   * Stop engine and clear in-memory keys (does not delete persisted local data).
   */
  destroy() {
    this._sync.stop();
    for (const unsub of this._unsubs) {
      try {
        unsub();
      } catch (_) {
        // Ignore
      }
    }
    this._unsubs = [];
    this._spaceKeys.clear();
    this._activeSpaceId = null;
    this._initialized = false;
  }

  /**
   * Static 0ms file size guard for drag/select validation.
   * @param {File | number} fileOrBytes
   * @returns {{ ok: boolean, level: 'ok' | 'warn' | 'block', size: number, message?: string }}
   */
  static validateFileSize(fileOrBytes) {
    const size = typeof fileOrBytes === 'number' ? fileOrBytes : Number(fileOrBytes?.size || 0);
    if (size > FILE_SIZE_HARD_LIMIT) {
      return {
        ok: false,
        level: 'block',
        size,
        message: '当前云端快传上限为 15MB（后续局域网直传模式将解除限制）。'
      };
    }
    if (size > FILE_SIZE_SOFT_LIMIT) {
      return {
        ok: true,
        level: 'warn',
        size,
        message: '文件超过 10MB，加密与云端传输可能需要稍多时间。'
      };
    }
    return { ok: true, level: 'ok', size };
  }

  /**
   * Expose server-calibrated trusted timestamp for countdown UI.
   * @returns {number}
   */
  getTrustedNow() {
    return this._sync.getTrustedNow();
  }

  // =========================================================================
  // Space CRUD & Navigation
  // =========================================================================

  /**
   * Stage 1 (CREATING): Create a new encrypted ephemeral space optimistically.
   * @param {{ name: string, ttlPreset?: keyof typeof TTL_PRESETS }} params
   * @returns {Promise<{ id: string, name: string, createdAt: number, expiresAt: number | null }>}
   */
  async createSpace({ name, ttlPreset = '1h' }) {
    const cleanName = String(name || '').trim() || '未命名临时空间';
    const spaceId = this._generateId('sp');
    const trustedNow = this._sync.getTrustedNow();
    const ttlMs = Object.prototype.hasOwnProperty.call(TTL_PRESETS, ttlPreset)
      ? TTL_PRESETS[ttlPreset]
      : TTL_PRESETS['1h'];
    const expiresAt = typeof ttlMs === 'number' ? trustedNow + ttlMs : null;

    const spaceKey = await RodCrypto.generateContainerKey();
    const { wrappedKey, iv: keyIv } = await RodCrypto.wrapKey(spaceKey, this._masterKey);
    const encryptedMeta = await RodCrypto.encryptJson({ name: cleanName }, this._masterKey);

    this._spaceKeys.set(spaceId, spaceKey);

    const newBlock = {
      id: spaceId,
      updated: trustedNow,
      status: 'ACTIVE',
      createdAt: trustedNow,
      expiresAt,
      encryptedMeta,
      wrappedSpaceKey: wrappedKey,
      keyIv,
      fileCount: 0,
      totalBytes: 0
    };

    if (this._telemetry) {
      this._telemetry.breadcrumb('space', 'create', { ttlPreset });
    }

    await this._sync.mutateLocal(
      SPACES_INDEX_ID,
      (doc) => ({
        ...doc,
        updated: trustedNow,
        blocks: [newBlock, ...(doc.blocks || []).filter((b) => b.id !== spaceId)]
      }),
      { immediatePush: true, createdBlockIds: [spaceId] }
    );

    return { id: spaceId, name: cleanName, createdAt: trustedNow, expiresAt };
  }

  /**
   * Decrypt and return all currently visible active spaces from the global index.
   * @returns {Promise<Array<Object>>}
   */
  async listActiveSpaces() {
    const indexDoc = await this._sync.loadLocal(SPACES_INDEX_ID);
    return this._decryptSpacesFromIndex(indexDoc);
  }

  /**
   * Enter a space: unwrap its key, register its manifest for 20s active heartbeat,
   * load local snapshot immediately, and pull remote updates.
   * @param {string} spaceId
   * @returns {Promise<Array<Object>>} Decrypted active items
   */
  async openSpace(spaceId) {
    const id = String(spaceId);
    const spaceBlock = await this._findSpaceBlock(id);
    if (!spaceBlock || spaceBlock._tombstone || spaceBlock.status !== 'ACTIVE') {
      throw new Error('该临时空间不存在或已销毁。');
    }

    await this._getOrUnwrapSpaceKey(spaceBlock);

    const resId = this._manifestResourceId(id);
    const remotePath = this._manifestRemotePath(id);
    this._sync.registerResource(resId, remotePath, {
      tier: 'active',
      fieldMerger: this._mergeManifestItemFields
    });

    this._activeSpaceId = id;
    this._sync.setActiveResource(resId);

    const localManifest = await this._sync.loadLocal(resId);
    const initialItems = localManifest ? await this._decryptItemsFromManifest(id, localManifest) : [];
    this._emit('items:changed', { spaceId: id, items: initialItems });

    // Pull latest manifest in background/foreground
    this._sync.pull(resId, { force: true }).catch(() => {});
    return initialItems;
  }

  /**
   * Leave the currently open space (stops 20s active heartbeat).
   */
  closeSpace() {
    this._activeSpaceId = null;
    this._sync.setActiveResource(null);
  }

  /**
   * Force manual sync of global index and currently open space.
   */
  async refreshNow() {
    await this._sync.syncAll({ force: true });
    await this._emitPendingUploads();
  }

  // =========================================================================
  // Content Operations: Text, File (Blob-First Atomic), Download & Burn
  // =========================================================================

  /**
   * Add an encrypted plaintext / clipboard snippet to the space.
   * @param {string} spaceId
   * @param {string} text
   * @param {{ burnAfterRead?: boolean }} [options]
   */
  async addTextItem(spaceId, text, options = {}) {
    const cleanText = String(text || '');
    if (!cleanText.trim()) {
      throw new Error('发送的文本内容不能为空。');
    }

    const spaceKey = await this._requireSpaceKey(spaceId);
    const itemId = this._generateId('txt');
    const trustedNow = this._sync.getTrustedNow();

    const encryptedPayload = await RodCrypto.encryptJson(
      { text: cleanText, createdAt: trustedNow },
      spaceKey
    );

    const block = {
      id: itemId,
      updated: trustedNow,
      type: 'TEXT',
      status: 'ACTIVE',
      encryptedPayload,
      burnAfterRead: Boolean(options.burnAfterRead),
      downloadCount: 0
    };

    const resId = this._manifestResourceId(spaceId);
    await this._sync.mutateLocal(
      resId,
      (doc) => ({
        ...doc,
        updated: trustedNow,
        blocks: [block, ...(doc.blocks || []).filter((b) => b.id !== itemId)]
      }),
      { immediatePush: true, createdBlockIds: [itemId] }
    );

    return itemId;
  }

  /**
   * Add an encrypted file following the strict "Blob-First, Manifest-Second" atomic invariant:
   * 1. Validate <= 15MB
   * 2. Encrypt file locally -> cipherBuffer + blobIv
   * 3. Persist encrypted blob + PENDING_UPLOAD record to L1 IndexedDB (survives screen lock)
   * 4. Upload .enc blob via XHR with real progress
   * 5. Only on upload success: publish FILE block to manifest & clear pending upload record
   *
   * @param {string} spaceId
   * @param {File} file
   * @param {{ burnAfterRead?: boolean, onStage?: (stage: 'encrypting' | 'caching' | 'uploading' | 'publishing' | 'done', detail?: any) => void, onProgress?: (info: { loaded: number, total: number, percent: number }) => void, signal?: AbortSignal }} [options]
   */
  async uploadFileItem(spaceId, file, options = {}) {
    const validation = SpaceManager.validateFileSize(file);
    if (!validation.ok) {
      throw new Error(validation.message);
    }

    const spaceKey = await this._requireSpaceKey(spaceId);
    const itemId = this._generateId('fil');
    const trustedNow = this._sync.getTrustedNow();
    const blobPath = this._blobRemotePath(spaceId, itemId);
    const blobKey = this._localBlobKey(spaceId, itemId);
    const pendingKey = this._pendingUploadDocKey(spaceId, itemId);

    const reportStage = (stage, detail) => {
      if (typeof options.onStage === 'function') options.onStage(stage, detail);
    };

    // Stage 1: Encrypt locally
    reportStage('encrypting');
    const plainBuffer = await file.arrayBuffer();
    const { cipherBuffer, iv: blobIv } = await RodCrypto.encryptBytes(plainBuffer, spaceKey);

    const pendingMeta = {
      itemId,
      spaceId,
      fileName: file.name || 'unnamed.bin',
      mimeType: file.type || 'application/octet-stream',
      size: file.size || plainBuffer.byteLength,
      blobPath,
      blobIv,
      burnAfterRead: Boolean(options.burnAfterRead),
      createdAt: trustedNow,
      status: 'PENDING_UPLOAD'
    };

    // Stage 2: Cache encrypted blob & pending queue entry in L1 IndexedDB
    reportStage('caching');
    await this._storage.putBlob(blobKey, spaceId, cipherBuffer, pendingMeta);
    await this._storage.putDoc(pendingKey, {
      data: pendingMeta,
      dirty: true,
      localUpdatedAt: trustedNow
    });
    await this._emitPendingUploads();

    // Stage 3 & 4: Upload blob first, then publish manifest
    return this._executeBlobUploadAndPublish(pendingMeta, cipherBuffer, {
      onStage: reportStage,
      onProgress: options.onProgress,
      signal: options.signal
    });
  }

  /**
   * List all interrupted/pending file uploads persisted in L1 IndexedDB (for mobile lock-screen recovery).
   * @param {string | null} [spaceId=null]
   * @returns {Promise<Array<Object>>}
   */
  async getPendingUploads(spaceId = null) {
    const prefix = spaceId ? `${PENDING_UPLOAD_PREFIX}${spaceId}:` : PENDING_UPLOAD_PREFIX;
    const docs = await this._storage.listDocsByPrefix(prefix);
    return docs.map((d) => d.data).filter(Boolean);
  }

  /**
   * Resume a previously interrupted PENDING_UPLOAD directly from L1 IndexedDB without re-selecting the file.
   * @param {string} spaceId
   * @param {string} itemId
   * @param {{ onStage?: Function, onProgress?: Function, signal?: AbortSignal }} [options]
   */
  async resumePendingUpload(spaceId, itemId, options = {}) {
    const pendingKey = this._pendingUploadDocKey(spaceId, itemId);
    const pendingDoc = await this._storage.getDoc(pendingKey);
    if (!pendingDoc || !pendingDoc.data) {
      throw new Error('未找到对应的待续传记录。');
    }

    const blobKey = this._localBlobKey(spaceId, itemId);
    const blobRecord = await this._storage.getBlob(blobKey);
    if (!blobRecord || !blobRecord.blob) {
      await this._storage.deleteDoc(pendingKey);
      await this._emitPendingUploads();
      throw new Error('本地加密缓存已丢失，请重新选择文件上传。');
    }

    await this._requireSpaceKey(spaceId);
    return this._executeBlobUploadAndPublish(pendingDoc.data, blobRecord.blob, options);
  }

  /**
   * Cancel and remove a pending upload from L1 IndexedDB.
   * @param {string} spaceId
   * @param {string} itemId
   */
  async cancelPendingUpload(spaceId, itemId) {
    await this._storage.deleteDoc(this._pendingUploadDocKey(spaceId, itemId));
    await this._storage.deleteBlob(this._localBlobKey(spaceId, itemId));
    await this._emitPendingUploads();
  }

  /**
   * Download and decrypt a file item (prefers L1 encrypted cache; falls back to remote XHR).
   * If burnAfterRead is enabled and autoBurn is true, burns the item immediately after decryption.
   *
   * @param {string} spaceId
   * @param {Object} item Decrypted FILE item object
   * @param {{ onProgress?: (info: { loaded: number, total: number, percent: number }) => void, autoBurn?: boolean, signal?: AbortSignal }} [options]
   * @returns {Promise<{ blob: Blob, fileName: string, mimeType: string, burned: boolean }>}
   */
  async downloadFileItem(spaceId, item, options = {}) {
    const spaceKey = await this._requireSpaceKey(spaceId);
    const blobKey = this._localBlobKey(spaceId, item.id);
    const autoBurn = options.autoBurn !== false;

    let cipherBuffer = null;
    const cached = await this._storage.getBlob(blobKey);
    if (cached && cached.blob) {
      cipherBuffer = cached.blob instanceof Blob ? await cached.blob.arrayBuffer() : cached.blob;
    } else {
      const downloaded = await this._driver.downloadBinary(item.blobPath, {
        onProgress: options.onProgress,
        signal: options.signal
      });
      cipherBuffer = downloaded.buffer;
      if (!item.burnAfterRead) {
        await this._storage.putBlob(blobKey, spaceId, cipherBuffer, {
          itemId: item.id,
          spaceId,
          status: 'SYNCED'
        });
      }
    }

    const plainBuffer = await RodCrypto.decryptBytes(cipherBuffer, item.blobIv, spaceKey);
    const blob = new Blob([plainBuffer], { type: item.mimeType || 'application/octet-stream' });

    let burned = false;
    if (item.burnAfterRead && autoBurn) {
      await this.burnOrDeleteItem(spaceId, item.id, { status: 'BURNED', blobPath: item.blobPath });
      burned = true;
    } else {
      await this._incrementDownloadCount(spaceId, item.id);
    }

    return {
      blob,
      fileName: item.fileName || 'download.bin',
      mimeType: item.mimeType || 'application/octet-stream',
      burned
    };
  }

  /**
   * Burn (after read) or manually delete a single item inside a space:
   * flips block to tombstone, pushes manifest, wipes local blob cache, and deletes remote .enc asynchronously.
   *
   * @param {string} spaceId
   * @param {string} itemId
   * @param {{ status?: 'BURNED' | 'DESTROYED', blobPath?: string | null }} [options]
   */
  async burnOrDeleteItem(spaceId, itemId, options = {}) {
    const status = options.status === 'BURNED' ? 'BURNED' : 'DESTROYED';
    const trustedNow = this._sync.getTrustedNow();
    const resId = this._manifestResourceId(spaceId);

    await this._sync.mutateLocal(
      resId,
      (doc) => ({
        ...doc,
        updated: trustedNow,
        blocks: (doc.blocks || []).map((b) =>
          b.id === itemId
            ? { id: b.id, updated: trustedNow, _tombstone: true, status }
            : b
        )
      }),
      { immediatePush: true }
    );

    if (typeof options.blobPath === 'string' && options.blobPath.length > 0) {
      await this._storage.deleteBlob(this._localBlobKey(spaceId, itemId));
      this._driver.deleteResource(options.blobPath).catch((err) => {
        if (this._telemetry) this._telemetry.recordError(err, 'space.item.remote_delete');
      });
    }
  }

  // =========================================================================
  // Stage 3 (DESTROYING): Two-Phase Ultra-Fast Kill & Full Orphan Sweep
  // =========================================================================

  /**
   * Destroy a space completely:
   * - Phase 3A (<1s): Wipe local key & IndexedDB cache -> write Tombstone (keys erased) -> push immediately
   * - Phase 3B: Enumerate /spaces/{spaceId}/blobs and /spaces/{spaceId}, delete all real files (including orphans) -> mark blobsPurged = true
   *
   * @param {string} spaceId
   * @param {{ reason?: 'DESTROYED' | 'EXPIRED', onProgress?: (info: { phase: string, removed: number, total: number }) => void }} [options]
   */
  async destroySpace(spaceId, options = {}) {
    const id = String(spaceId);
    if (this._destroyingIds.has(id)) return;
    this._destroyingIds.add(id);

    const reason = options.reason === 'EXPIRED' ? 'EXPIRED' : 'DESTROYED';
    const report = (phase, removed, total) => {
      if (typeof options.onProgress === 'function') {
        options.onProgress({ phase, removed, total });
      }
    };

    try {
      const trustedNow = this._sync.getTrustedNow();
      if (this._telemetry) {
        this._telemetry.breadcrumb('space', 'destroy_start', { reason });
      }

      // ---- Phase 3A: <1s Cryptographic & Local Kill ----
      this._spaceKeys.delete(id);
      if (this._activeSpaceId === id) {
        this.closeSpace();
      }
      this._sync.unregisterResource(this._manifestResourceId(id));
      await this._purgeLocalSpaceData(id);

      const tombstoneBlock = {
        id,
        updated: trustedNow,
        _tombstone: true,
        status: reason,
        blobsPurged: false,
        purgedAt: trustedNow
      };

      await this._sync.mutateLocal(
        SPACES_INDEX_ID,
        (doc) => ({
          ...doc,
          updated: trustedNow,
          blocks: (doc.blocks || []).map((b) => (b.id === id ? tombstoneBlock : b))
        }),
        { immediatePush: true }
      );

      report('3A_KEY_WIPED', 0, 0);

      // ---- Phase 3B: Full Cloud Orphan Sweep ----
      const filesToDelete = [];
      const blobsDir = await this._driver.listDirectory(`spaces/${id}/blobs`);
      if (blobsDir.status === 200) {
        for (const entry of blobsDir.entries) {
          if (entry.type === 'file') filesToDelete.push(entry);
        }
      }

      const spaceDir = await this._driver.listDirectory(`spaces/${id}`);
      if (spaceDir.status === 200) {
        for (const entry of spaceDir.entries) {
          if (entry.type === 'file') filesToDelete.push(entry);
        }
      }

      const total = filesToDelete.length;
      let removed = 0;
      report('3B_PURGING', removed, total);

      let allDeleted = true;
      for (const fileEntry of filesToDelete) {
        try {
          await this._driver.deleteResource(fileEntry.path, { sha: fileEntry.sha });
          removed += 1;
          report('3B_PURGING', removed, total);
        } catch (err) {
          allDeleted = false;
          if (this._telemetry) this._telemetry.recordError(err, 'space.destroy.orphan_delete');
        }
      }

      if (allDeleted) {
        const doneNow = this._sync.getTrustedNow();
        await this._sync.mutateLocal(
          SPACES_INDEX_ID,
          (doc) => ({
            ...doc,
            updated: doneNow,
            blocks: (doc.blocks || []).map((b) =>
              b.id === id && b._tombstone
                ? { ...b, updated: doneNow, blobsPurged: true, purgedAt: b.purgedAt || doneNow }
                : b
            )
          }),
          { immediatePush: true }
        );
      }

      report('DONE', removed, total);
    } finally {
      this._destroyingIds.delete(id);
    }
  }

  // =========================================================================
  // Stage 4 & 5: Tombstone Propagation & Collaborative Lazy GC
  // =========================================================================

  /**
   * Run collaborative lazy GC using calibrated trusted clock:
   * 1. Expire any ACTIVE space whose expiresAt <= trustedNow
   * 2. Physically remove any TOMBSTONE space older than 24h with blobsPurged === true
   */
  async runCollaborativeGC(indexDoc) {
    if (this._gcRunning || !indexDoc || !Array.isArray(indexDoc.blocks)) return;
    this._gcRunning = true;

    try {
      const trustedNow = this._sync.getTrustedNow();
      const expiredIds = [];
      const gcRemovableIds = new Set();

      for (const block of indexDoc.blocks) {
        if (!block || !block.id) continue;

        if (block._tombstone) {
          if (block.blobsPurged === true && typeof block.purgedAt === 'number') {
            if ((trustedNow - block.purgedAt) >= TOMBSTONE_RETENTION_MS) {
              gcRemovableIds.add(block.id);
            }
          }
        } else if (block.status === 'ACTIVE' && typeof block.expiresAt === 'number') {
          if (trustedNow >= block.expiresAt) {
            expiredIds.push(block.id);
          }
        }
      }

      for (const expiredId of expiredIds) {
        await this.destroySpace(expiredId, { reason: 'EXPIRED' });
      }

      if (gcRemovableIds.size > 0) {
        const now = this._sync.getTrustedNow();
        await this._sync.mutateLocal(
          SPACES_INDEX_ID,
          (doc) => ({
            ...doc,
            updated: now,
            blocks: (doc.blocks || []).filter((b) => !gcRemovableIds.has(b.id))
          }),
          { immediatePush: true }
        );
      }
    } finally {
      this._gcRunning = false;
    }
  }

  // =========================================================================
  // Internal Helpers
  // =========================================================================

  /** @private */
  async _executeBlobUploadAndPublish(meta, cipherBuffer, options = {}) {
    const reportStage = (stage, detail) => {
      if (typeof options.onStage === 'function') options.onStage(stage, detail);
    };

    // Stage 3: Upload immutable encrypted blob first
    reportStage('uploading');
    await this._driver.uploadBinary(meta.blobPath, cipherBuffer, {
      onProgress: options.onProgress,
      signal: options.signal
    });

    // Stage 4: Publish FILE block to manifest ONLY AFTER blob upload succeeded
    reportStage('publishing');
    const spaceKey = await this._requireSpaceKey(meta.spaceId);
    const trustedNow = this._sync.getTrustedNow();

    const encryptedPayload = await RodCrypto.encryptJson(
      {
        fileName: meta.fileName,
        mimeType: meta.mimeType,
        size: meta.size,
        blobPath: meta.blobPath,
        blobIv: meta.blobIv,
        createdAt: meta.createdAt
      },
      spaceKey
    );

    const fileBlock = {
      id: meta.itemId,
      updated: trustedNow,
      type: 'FILE',
      status: 'ACTIVE',
      encryptedPayload,
      burnAfterRead: Boolean(meta.burnAfterRead),
      downloadCount: 0
    };

    const resId = this._manifestResourceId(meta.spaceId);
    this._sync.registerResource(resId, this._manifestRemotePath(meta.spaceId), {
      tier: 'active',
      fieldMerger: this._mergeManifestItemFields
    });

    await this._sync.mutateLocal(
      resId,
      (doc) => ({
        ...doc,
        updated: trustedNow,
        blocks: [fileBlock, ...(doc.blocks || []).filter((b) => b.id !== meta.itemId)]
      }),
      { immediatePush: true, createdBlockIds: [meta.itemId] }
    );

    // Clear pending upload entry & mark cached blob synced
    await this._storage.deleteDoc(this._pendingUploadDocKey(meta.spaceId, meta.itemId));
    await this._storage.putBlob(this._localBlobKey(meta.spaceId, meta.itemId), meta.spaceId, cipherBuffer, {
      ...meta,
      status: 'SYNCED'
    });
    await this._emitPendingUploads();

    // Update space summary stats (best-effort)
    this._updateSpaceStats(meta.spaceId, 1, meta.size).catch(() => {});

    reportStage('done', { itemId: meta.itemId });
    return meta.itemId;
  }

  /** @private */
  async _handleIndexUpdated(indexDoc) {
    if (!indexDoc || !Array.isArray(indexDoc.blocks)) {
      this._emit('spaces:changed', []);
      return;
    }

    // Anti-resurrection: purge local cache for any space that became a tombstone remotely
    for (const block of indexDoc.blocks) {
      if (block && block._tombstone && block.id) {
        if (this._spaceKeys.has(block.id)) {
          this._spaceKeys.delete(block.id);
        }
        if (this._activeSpaceId === block.id) {
          this.closeSpace();
          this._emit('items:changed', { spaceId: block.id, items: [], destroyed: true });
        }
        this._sync.unregisterResource(this._manifestResourceId(block.id));
        await this._purgeLocalSpaceData(block.id);
      }
    }

    const activeSpaces = await this._decryptSpacesFromIndex(indexDoc);
    this._emit('spaces:changed', activeSpaces);

    // Trigger collaborative lazy GC asynchronously
    this.runCollaborativeGC(indexDoc).catch(() => {});
  }

  /** @private */
  async _decryptSpacesFromIndex(indexDoc) {
    if (!indexDoc || !Array.isArray(indexDoc.blocks)) return [];
    const result = [];

    for (const block of indexDoc.blocks) {
      if (!block || block._tombstone || block.status !== 'ACTIVE') continue;
      let name = '加密空间';
      if (block.encryptedMeta?.ciphertext && block.encryptedMeta?.iv) {
        try {
          const meta = await RodCrypto.decryptJson(
            block.encryptedMeta.ciphertext,
            block.encryptedMeta.iv,
            this._masterKey
          );
          if (meta && meta.name) name = meta.name;
        } catch (_) {
          name = '（无法解密的空间）';
        }
      }

      result.push({
        id: block.id,
        name,
        status: block.status,
        createdAt: block.createdAt || block.updated || 0,
        expiresAt: typeof block.expiresAt === 'number' ? block.expiresAt : null,
        updated: block.updated || 0,
        fileCount: Number(block.fileCount) || 0,
        totalBytes: Number(block.totalBytes) || 0
      });
    }

    result.sort((a, b) => (b.updated || 0) - (a.updated || 0));
    return result;
  }

  /** @private */
  async _emitDecryptedItems(spaceId, manifestDoc) {
    const items = await this._decryptItemsFromManifest(spaceId, manifestDoc);
    this._emit('items:changed', { spaceId, items });
  }

  /** @private */
  async _decryptItemsFromManifest(spaceId, manifestDoc) {
    if (!manifestDoc || !Array.isArray(manifestDoc.blocks)) return [];
    const spaceKey = await this._requireSpaceKey(spaceId);
    const items = [];

    for (const block of manifestDoc.blocks) {
      if (!block || block._tombstone || block.status !== 'ACTIVE') continue;
      if (block.type === 'SIGNAL') continue; // Phase 2 WebRTC signaling blocks stay invisible in content list
      if (!block.encryptedPayload?.ciphertext || !block.encryptedPayload?.iv) continue;

      try {
        const payload = await RodCrypto.decryptJson(
          block.encryptedPayload.ciphertext,
          block.encryptedPayload.iv,
          spaceKey
        );
        items.push({
          id: block.id,
          type: block.type,
          updated: block.updated || 0,
          burnAfterRead: Boolean(block.burnAfterRead),
          downloadCount: Number(block.downloadCount) || 0,
          ...payload
        });
      } catch (_) {
        // Skip corrupted or undecryptable block safely
      }
    }

    items.sort((a, b) => (b.createdAt || b.updated || 0) - (a.createdAt || a.updated || 0));
    return items;
  }

  /** @private */
  async _incrementDownloadCount(spaceId, itemId) {
    const trustedNow = this._sync.getTrustedNow();
    const resId = this._manifestResourceId(spaceId);
    await this._sync.mutateLocal(
      resId,
      (doc) => ({
        ...doc,
        updated: trustedNow,
        blocks: (doc.blocks || []).map((b) =>
          b.id === itemId && !b._tombstone
            ? { ...b, updated: trustedNow, downloadCount: (Number(b.downloadCount) || 0) + 1 }
            : b
        )
      }),
      { immediatePush: false }
    );
  }

  /** @private */
  async _updateSpaceStats(spaceId, deltaFiles, deltaBytes) {
    const trustedNow = this._sync.getTrustedNow();
    await this._sync.mutateLocal(
      SPACES_INDEX_ID,
      (doc) => ({
        ...doc,
        updated: trustedNow,
        blocks: (doc.blocks || []).map((b) =>
          b.id === spaceId && !b._tombstone
            ? {
                ...b,
                updated: trustedNow,
                fileCount: Math.max(0, (Number(b.fileCount) || 0) + deltaFiles),
                totalBytes: Math.max(0, (Number(b.totalBytes) || 0) + deltaBytes)
              }
            : b
        )
      }),
      { immediatePush: false }
    );
  }

  /** @private */
  async _purgeLocalSpaceData(spaceId) {
    await this._storage.clearNamespace(spaceId, `space:${spaceId}:`);
    await this._storage.clearDocsByPrefix(`${PENDING_UPLOAD_PREFIX}${spaceId}:`);
    await this._emitPendingUploads();
  }

  /** @private */
  async _emitPendingUploads() {
    const pending = await this.getPendingUploads();
    this._emit('pending:changed', pending);
  }

  /** @private */
  async _findSpaceBlock(spaceId) {
    const indexDoc = await this._sync.loadLocal(SPACES_INDEX_ID);
    if (!indexDoc || !Array.isArray(indexDoc.blocks)) return null;
    return indexDoc.blocks.find((b) => b && b.id === spaceId) || null;
  }

  /** @private */
  async _requireSpaceKey(spaceId) {
    const cached = this._spaceKeys.get(spaceId);
    if (cached) return cached;
    const block = await this._findSpaceBlock(spaceId);
    if (!block || block._tombstone) {
      throw new Error('空间密钥不可用（空间已销毁或未同步）。');
    }
    return this._getOrUnwrapSpaceKey(block);
  }

  /** @private */
  async _getOrUnwrapSpaceKey(spaceBlock) {
    const existing = this._spaceKeys.get(spaceBlock.id);
    if (existing) return existing;
    const key = await RodCrypto.unwrapKey(spaceBlock.wrappedSpaceKey, spaceBlock.keyIv, this._masterKey);
    this._spaceKeys.set(spaceBlock.id, key);
    return key;
  }

  /**
   * Custom block fieldMerger injected into RodSyncEngine for manifest.json:
   * Ensures downloadCount uses lossless Math.max across 409 conflicts.
   * @private
   */
  _mergeManifestItemFields(localBlock, remoteBlock, winner) {
    const localCount = Number(localBlock?.downloadCount) || 0;
    const remoteCount = Number(remoteBlock?.downloadCount) || 0;
    return {
      ...winner,
      downloadCount: Math.max(localCount, remoteCount)
    };
  }

  /** @private */
  _manifestResourceId(spaceId) {
    return `space:${spaceId}:manifest`;
  }

  /** @private */
  _manifestRemotePath(spaceId) {
    return `spaces/${spaceId}/manifest.json`;
  }

  /** @private */
  _blobRemotePath(spaceId, itemId) {
    return `spaces/${spaceId}/blobs/${itemId}.enc`;
  }

  /** @private */
  _localBlobKey(spaceId, itemId) {
    return `${spaceId}:${itemId}`;
  }

  /** @private */
  _pendingUploadDocKey(spaceId, itemId) {
    return `${PENDING_UPLOAD_PREFIX}${spaceId}:${itemId}`;
  }

  /** @private */
  _generateId(prefix) {
    const bytes = RodCrypto.generateSalt(8);
    const token = RodCrypto.toBase64(bytes).replace(/[+/=]/g, '').slice(0, 10).toLowerCase();
    return `${prefix}_${Date.now().toString(36)}_${token}`;
  }
}