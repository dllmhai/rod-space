/**
 * RoD-CommKit v2.0 - Five-Layer Synchronization Engine
 * Domain-agnostic sync state machine (0 external dependencies).
 *
 * Baseline invariants:
 * - L1 local IndexedDB debounce: 250ms
 * - L2 silent push triggers: blur 1200ms / idle 3500ms / visibility hidden / online
 * - L3 Union Order + per-block LWW (local.updated >= remote.updated) + Tombstone non-backfill
 * - Optimistic local creation buffer pool: 15000ms
 * - Global wake-up cooldown lock: 15000ms
 * - L4 heartbeat: NORMAL (active 20s / index 60s staggered + ETag 304) | FAST_HANDSHAKE (2s, 45s hard fuse)
 * - Anti-tamper clock calibration via HTTP Date header + RTT/2
 */

const DEFAULT_CONFIG = Object.freeze({
  l1DebounceMs: 250,
  l2BlurDelayMs: 1200,
  l2IdleDelayMs: 3500,
  optimisticCreateTtlMs: 15000,
  wakeCooldownMs: 15000,
  activePollMs: 20000,
  indexPollMs: 60000,
  indexStaggerOffsetMs: 7000,
  fastHandshakePollMs: 2000,
  fastHandshakeMaxDurationMs: 45000,
  maxConflictRetries: 3
});

/**
 * Normalize an arbitrary document snapshot into standard block-list shape.
 * @param {Object | null | undefined} doc
 * @returns {{ version: number, updated: number, blocks: Array<Object>, meta?: Object }}
 */
function normalizeDocument(doc) {
  if (!doc || typeof doc !== 'object') {
    return { version: 2, updated: 0, blocks: [] };
  }
  const normalized = {
    version: typeof doc.version === 'number' ? doc.version : 2,
    updated: typeof doc.updated === 'number' ? doc.updated : 0,
    blocks: Array.isArray(doc.blocks) ? doc.blocks : []
  };
  if (doc.meta && typeof doc.meta === 'object') {
    normalized.meta = { ...doc.meta };
  }
  return normalized;
}

/**
 * Pure block-level merge function:
 * Union Order + LWW per block (local.updated >= remote.updated) + Tombstone non-backfill + Optimistic creation pool.
 *
 * @param {Object | null} localDoc
 * @param {Object | null} remoteDoc
 * @param {Object} [options]
 * @param {Map<string, number>} [options.recentLocalCreations]
 * @param {number} [options.nowMs]
 * @param {number} [options.optimisticTtlMs=15000]
 * @param {boolean} [options.localDirty=false]
 * @param {(localBlock: Object, remoteBlock: Object, winnerBlock: Object) => Object} [options.fieldMerger]
 * @returns {{ mergedDoc: Object, changedFromLocal: boolean, changedFromRemote: boolean }}
 */
export function mergeBlockDocuments(localDoc, remoteDoc, options = {}) {
  const safeLocal = normalizeDocument(localDoc);
  const safeRemote = normalizeDocument(remoteDoc);
  const recentMap = options.recentLocalCreations instanceof Map ? options.recentLocalCreations : null;
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const optimisticTtlMs = typeof options.optimisticTtlMs === 'number' ? options.optimisticTtlMs : 15000;
  const localDirty = Boolean(options.localDirty);
  const fieldMerger = typeof options.fieldMerger === 'function' ? options.fieldMerger : null;

  const localMap = new Map();
  const unionOrder = [];
  const seenIds = new Set();

  for (const block of safeLocal.blocks) {
    if (!block || block.id === undefined || block.id === null) continue;
    const id = String(block.id);
    localMap.set(id, block);
    if (!seenIds.has(id)) {
      seenIds.add(id);
      unionOrder.push(id);
    }
  }

  const remoteMap = new Map();
  for (const block of safeRemote.blocks) {
    if (!block || block.id === undefined || block.id === null) continue;
    const id = String(block.id);
    remoteMap.set(id, block);
    if (!seenIds.has(id)) {
      seenIds.add(id);
      unionOrder.push(id);
    }
  }

  const mergedBlocks = [];
  let maxBlockUpdated = 0;

  for (const id of unionOrder) {
    const localBlock = localMap.get(id);
    const remoteBlock = remoteMap.get(id);
    let chosen = null;

    if (localBlock && remoteBlock) {
      const localTs = Number(localBlock.updated) || 0;
      const remoteTs = Number(remoteBlock.updated) || 0;
      const winner = localTs >= remoteTs ? localBlock : remoteBlock;

      if (winner._tombstone === true) {
        // Tombstone invariant: strictly keep tombstone shell, never backfill fields from loser
        chosen = { ...winner, _tombstone: true };
      } else if (fieldMerger) {
        const merged = fieldMerger({ ...localBlock }, { ...remoteBlock }, { ...winner });
        chosen = merged && typeof merged === 'object' ? merged : { ...winner };
      } else {
        chosen = { ...winner };
      }
    } else if (remoteBlock) {
      chosen = { ...remoteBlock };
    } else if (localBlock) {
      const createdAt = recentMap ? recentMap.get(id) : undefined;
      const isOptimisticProtected = typeof createdAt === 'number' && (nowMs - createdAt) <= optimisticTtlMs;
      if (isOptimisticProtected || localDirty) {
        chosen = { ...localBlock };
      }
      // Otherwise dropped so remote GC removals converge cleanly across all devices
    }

    if (chosen) {
      const ts = Number(chosen.updated) || 0;
      if (ts > maxBlockUpdated) maxBlockUpdated = ts;
      mergedBlocks.push(chosen);
    }
  }

  const mergedDoc = {
    version: Math.max(safeLocal.version, safeRemote.version),
    updated: Math.max(safeLocal.updated, safeRemote.updated, maxBlockUpdated),
    blocks: mergedBlocks
  };

  if (safeLocal.meta || safeRemote.meta) {
    mergedDoc.meta = { ...(safeRemote.meta || {}), ...(safeLocal.meta || {}) };
  }

  const mergedStr = JSON.stringify(mergedDoc);
  const changedFromLocal = mergedStr !== JSON.stringify(safeLocal);
  const changedFromRemote = mergedStr !== JSON.stringify(safeRemote);

  return { mergedDoc, changedFromLocal, changedFromRemote };
}

export class RodSyncEngine {
  /**
   * @param {Object} params
   * @param {Object} params.driver Storage Driver implementing driver-contract.md
   * @param {import('./rod-storage-idb.js').RodStorageIDB} params.storage
   * @param {import('./rod-telemetry.js').RodTelemetry | null} [params.telemetry=null]
   * @param {Partial<typeof DEFAULT_CONFIG>} [params.config={}]
   */
  constructor({ driver, storage, telemetry = null, config = {} }) {
    if (!driver || !storage) {
      throw new TypeError('RodSyncEngine requires both driver and storage.');
    }

    this._driver = driver;
    this._storage = storage;
    this._telemetry = telemetry || null;
    this._config = { ...DEFAULT_CONFIG, ...config };

    /** @type {Map<string, Object>} */
    this._resources = new Map();
    /** @type {Map<string, Set<Function>>} */
    this._listeners = new Map();
    /** @type {Map<string, number>} */
    this._recentLocalCreations = new Map();

    this._activeResourceId = null;
    this._heartbeatMode = 'NORMAL';
    this._clockOffsetMs = 0;
    this._lastWakeSyncAt = 0;
    this._started = false;

    this._activeTimer = null;
    this._indexTimer = null;
    this._indexStaggerTimer = null;
    this._fastFuseTimer = null;

    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
    this._onOnline = this._handleOnline.bind(this);
    this._onWindowBlur = this._handleWindowBlur.bind(this);
  }

  // =========================================================================
  // Event Bus
  // =========================================================================

  /**
   * Subscribe to an engine event. Returns an unsubscribe function.
   * Events: 'doc:updated', 'sync:state', 'clock:calibrated', 'heartbeat:mode'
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

  /**
   * Unsubscribe from an engine event.
   * @param {string} eventName
   * @param {(payload: any) => void} handler
   */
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
        if (this._telemetry) this._telemetry.recordError(err, `sync.event.${eventName}`);
      }
    }
  }

  // =========================================================================
  // Lifecycle & Anti-Tamper Trusted Clock
  // =========================================================================

  /**
   * Start lifecycle listeners (visibility, online, blur) and L4 staggered heartbeats.
   */
  start() {
    if (this._started) return;
    this._started = true;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this._onOnline);
      window.addEventListener('blur', this._onWindowBlur);
    }

    this._scheduleHeartbeats();
  }

  /**
   * Stop all listeners, timers, and pending debounce schedulers.
   */
  stop() {
    if (!this._started) return;
    this._started = false;

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this._onOnline);
      window.removeEventListener('blur', this._onWindowBlur);
    }

    this._clearHeartbeatTimers();
    if (this._fastFuseTimer !== null) {
      clearTimeout(this._fastFuseTimer);
      this._fastFuseTimer = null;
    }

    for (const res of this._resources.values()) {
      this._clearResourceTimers(res);
    }
  }

  /**
   * Return server-calibrated trusted current timestamp in milliseconds.
   * @returns {number}
   */
  getTrustedNow() {
    return Math.round(Date.now() + this._clockOffsetMs);
  }

  /**
   * Return current calibrated clock offset in milliseconds (serverNow - localNow).
   * @returns {number}
   */
  getClockOffset() {
    return this._clockOffsetMs;
  }

  /** @private */
  _calibrateClock(serverDate, rttMs) {
    if (typeof serverDate !== 'number' || !Number.isFinite(serverDate)) return;
    const halfRtt = typeof rttMs === 'number' && Number.isFinite(rttMs) ? Math.max(0, rttMs) / 2 : 0;
    const estimatedServerNow = serverDate + halfRtt;
    this._clockOffsetMs = Math.round(estimatedServerNow - Date.now());
    this._emit('clock:calibrated', {
      offsetMs: this._clockOffsetMs,
      trustedNow: this.getTrustedNow()
    });
  }

  // =========================================================================
  // Resource Registration & Dual-Gear Heartbeat
  // =========================================================================

  /**
   * Register a logical sync resource mapped to a remote path.
   * @param {string} resourceId
   * @param {string} remotePath
   * @param {{ tier?: 'index' | 'active', fieldMerger?: Function }} [options]
   */
  registerResource(resourceId, remotePath, options = {}) {
    const id = String(resourceId);
    const existing = this._resources.get(id);
    if (existing) {
      existing.remotePath = String(remotePath);
      existing.tier = options.tier === 'index' ? 'index' : 'active';
      existing.fieldMerger = typeof options.fieldMerger === 'function' ? options.fieldMerger : existing.fieldMerger;
      return;
    }

    this._resources.set(id, {
      id,
      remotePath: String(remotePath),
      tier: options.tier === 'index' ? 'index' : 'active',
      fieldMerger: typeof options.fieldMerger === 'function' ? options.fieldMerger : null,
      doc: null,
      sha: null,
      etag: null,
      dirty: false,
      localUpdatedAt: 0,
      l1Timer: null,
      l2IdleTimer: null,
      l2BlurTimer: null,
      pulling: false,
      pushing: false
    });
  }

  /**
   * Unregister a resource and clear its pending local timers.
   * @param {string} resourceId
   */
  unregisterResource(resourceId) {
    const id = String(resourceId);
    const res = this._resources.get(id);
    if (!res) return;
    this._clearResourceTimers(res);
    this._resources.delete(id);
    if (this._activeResourceId === id) {
      this._activeResourceId = null;
    }
  }

  /**
   * Set the currently active foreground resource (eligible for 20s / 2s polling).
   * @param {string | null} resourceId
   */
  setActiveResource(resourceId) {
    this._activeResourceId = resourceId ? String(resourceId) : null;
  }

  /**
   * Switch L4 heartbeat mode between NORMAL and FAST_HANDSHAKE (2s, 45s hard fuse).
   * @param {'NORMAL' | 'FAST_HANDSHAKE'} mode
   * @param {number} [maxDurationMs]
   */
  setHeartbeatMode(mode, maxDurationMs = this._config.fastHandshakeMaxDurationMs) {
    const targetMode = mode === 'FAST_HANDSHAKE' ? 'FAST_HANDSHAKE' : 'NORMAL';

    if (this._fastFuseTimer !== null) {
      clearTimeout(this._fastFuseTimer);
      this._fastFuseTimer = null;
    }

    if (targetMode === 'FAST_HANDSHAKE') {
      const fuseMs = Math.min(
        Math.max(2000, Number(maxDurationMs) || this._config.fastHandshakeMaxDurationMs),
        this._config.fastHandshakeMaxDurationMs
      );
      this._fastFuseTimer = setTimeout(() => {
        this._fastFuseTimer = null;
        this.setHeartbeatMode('NORMAL');
      }, fuseMs);
    }

    if (this._heartbeatMode !== targetMode) {
      this._heartbeatMode = targetMode;
      this._emit('heartbeat:mode', { mode: targetMode });
      if (this._telemetry) {
        this._telemetry.breadcrumb('sync', 'heartbeat_mode', { mode: targetMode });
      }
      if (this._started) {
        this._scheduleHeartbeats();
      }
    }
  }

  // =========================================================================
  // L1 Local Write & L2 Silent Push Triggers
  // =========================================================================

  /**
   * Load resource snapshot from L1 IndexedDB into memory.
   * @param {string} resourceId
   * @returns {Promise<Object | null>}
   */
  async loadLocal(resourceId) {
    const res = this._getResourceOrThrow(resourceId);
    const record = await this._storage.getDoc(res.id);
    if (!record) return null;

    res.doc = normalizeDocument(record.data);
    res.sha = record.sha ?? null;
    res.etag = record.etag ?? null;
    res.dirty = Boolean(record.dirty);
    res.localUpdatedAt = record.localUpdatedAt || 0;
    return res.doc;
  }

  /**
   * Mutate a resource locally, schedule L1 250ms debounced write, register optimistic creations (15s),
   * and trigger L2 silent push (or immediate push).
   *
   * @param {string} resourceId
   * @param {(currentDoc: Object) => Object} mutator
   * @param {{ immediatePush?: boolean, createdBlockIds?: string[] }} [options]
   * @returns {Promise<Object>}
   */
  async mutateLocal(resourceId, mutator, options = {}) {
    const res = this._getResourceOrThrow(resourceId);
    if (!res.doc) {
      await this.loadLocal(resourceId);
    }

    const baseDoc = normalizeDocument(res.doc);
    const nextDoc = normalizeDocument(mutator(baseDoc));
    const trustedNow = this.getTrustedNow();
    nextDoc.updated = Math.max(nextDoc.updated || 0, trustedNow);

    res.doc = nextDoc;
    res.dirty = true;
    res.localUpdatedAt = trustedNow;

    if (Array.isArray(options.createdBlockIds)) {
      const wallNow = Date.now();
      for (const bid of options.createdBlockIds) {
        if (bid !== undefined && bid !== null) {
          this._recentLocalCreations.set(String(bid), wallNow);
        }
      }
    }

    this._emit('doc:updated', { resourceId: res.id, doc: res.doc, source: 'local' });

    if (options.immediatePush) {
      await this._flushL1(res);
      this.push(res.id).catch(() => {});
    } else {
      this._scheduleL1Write(res);
      this.notifyInputActivity(res.id);
    }

    return res.doc;
  }

  /**
   * Reset L2 idle push timer (3.5s) on active user input.
   * @param {string} resourceId
   */
  notifyInputActivity(resourceId) {
    const res = this._resources.get(String(resourceId));
    if (!res) return;

    if (res.l2IdleTimer !== null) clearTimeout(res.l2IdleTimer);
    res.l2IdleTimer = setTimeout(() => {
      res.l2IdleTimer = null;
      if (res.dirty) {
        this.push(res.id).catch(() => {});
      }
    }, this._config.l2IdleDelayMs);
  }

  /**
   * Schedule L2 blur push timer (1.2s) when an input loses focus.
   * @param {string} resourceId
   */
  notifyInputBlur(resourceId) {
    const res = this._resources.get(String(resourceId));
    if (!res || !res.dirty) return;

    if (res.l2BlurTimer !== null) clearTimeout(res.l2BlurTimer);
    res.l2BlurTimer = setTimeout(() => {
      res.l2BlurTimer = null;
      if (res.dirty) {
        this.push(res.id).catch(() => {});
      }
    }, this._config.l2BlurDelayMs);
  }

  // =========================================================================
  // L3 / L4 / L5 Remote Sync & Conflict Self-Healing
  // =========================================================================

  /**
   * Pull remote snapshot with ETag 304 zero-quota sniffing and L3 block-level merge.
   * @param {string} resourceId
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ status: 'updated' | 'not_modified' | 'merged' | 'not_found' | 'skipped', doc: Object | null }>}
   */
  async pull(resourceId, options = {}) {
    const res = this._getResourceOrThrow(resourceId);
    if (res.pulling) return { status: 'skipped', doc: res.doc };
    if (this._isOffline()) {
      this._emit('sync:state', { resourceId: res.id, state: 'offline' });
      return { status: 'skipped', doc: res.doc };
    }

    res.pulling = true;
    this._emit('sync:state', { resourceId: res.id, state: 'pulling' });

    try {
      if (!res.doc) {
        await this.loadLocal(res.id);
      }

      const response = await this._driver.readText(res.remotePath, {
        etag: options.force ? undefined : (res.etag || undefined)
      });

      this._calibrateClock(response.serverDate, response.rttMs);

      if (response.status === 304) {
        this._emit('sync:state', { resourceId: res.id, state: 'idle' });
        return { status: 'not_modified', doc: res.doc };
      }

      if (response.status === 404) {
        this._emit('sync:state', { resourceId: res.id, state: 'idle' });
        return { status: 'not_found', doc: res.doc };
      }

      let remoteDoc = null;
      try {
        remoteDoc = response.content ? JSON.parse(response.content) : null;
      } catch (parseErr) {
        if (this._telemetry) this._telemetry.recordError(parseErr, 'sync.pull.parse');
        throw parseErr;
      }

      this._pruneOptimisticPool();

      const { mergedDoc, changedFromLocal, changedFromRemote } = mergeBlockDocuments(res.doc, remoteDoc, {
        recentLocalCreations: this._recentLocalCreations,
        nowMs: Date.now(),
        optimisticTtlMs: this._config.optimisticCreateTtlMs,
        localDirty: res.dirty,
        fieldMerger: res.fieldMerger
      });

      res.doc = mergedDoc;
      res.sha = response.sha;
      res.etag = response.etag;
      res.dirty = changedFromRemote;
      res.localUpdatedAt = this.getTrustedNow();

      await this._persistResource(res);

      if (changedFromRemote) {
        this._emit('doc:updated', { resourceId: res.id, doc: res.doc, source: 'merged' });
        this._emit('sync:state', { resourceId: res.id, state: 'idle' });
        return { status: 'merged', doc: res.doc };
      }

      if (changedFromLocal) {
        this._emit('doc:updated', { resourceId: res.id, doc: res.doc, source: 'remote' });
      }

      this._emit('sync:state', { resourceId: res.id, state: 'idle' });
      return { status: 'updated', doc: res.doc };
    } catch (err) {
      if (this._telemetry) this._telemetry.recordError(err, 'sync.pull');
      this._emit('sync:state', { resourceId: res.id, state: 'error', error: err });
      return { status: 'skipped', doc: res.doc };
    } finally {
      res.pulling = false;
    }
  }

  /**
   * Push dirty local snapshot to remote with automatic 409 conflict pull-merge-retry loop.
   * @param {string} resourceId
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ status: 'pushed' | 'clean' | 'conflict_resolved' | 'failed', doc: Object | null }>}
   */
  async push(resourceId, options = {}) {
    const res = this._getResourceOrThrow(resourceId);
    if (res.pushing) return { status: 'clean', doc: res.doc };

    await this._flushL1(res);

    if (!res.dirty && !options.force) {
      return { status: 'clean', doc: res.doc };
    }
    if (!res.doc) {
      return { status: 'clean', doc: null };
    }
    if (this._isOffline()) {
      this._emit('sync:state', { resourceId: res.id, state: 'offline' });
      return { status: 'failed', doc: res.doc };
    }

    res.pushing = true;
    this._emit('sync:state', { resourceId: res.id, state: 'pushing' });

    try {
      for (let attempt = 0; attempt <= this._config.maxConflictRetries; attempt++) {
        try {
          const payload = JSON.stringify(res.doc);
          const result = await this._driver.writeText(res.remotePath, payload, {
            baseSha: res.sha
          });

          this._calibrateClock(result.serverDate, result.rttMs);
          res.sha = result.sha;
          res.etag = result.etag || res.etag;
          res.dirty = false;
          res.localUpdatedAt = this.getTrustedNow();

          await this._persistResource(res);
          this._emit('sync:state', { resourceId: res.id, state: 'idle' });
          return {
            status: attempt > 0 ? 'conflict_resolved' : 'pushed',
            doc: res.doc
          };
        } catch (err) {
          if (err && err.status === 409 && attempt < this._config.maxConflictRetries) {
            if (this._telemetry) {
              this._telemetry.breadcrumb('sync', 'conflict_409_retry', {
                resourceId: res.id,
                attempt: attempt + 1
              });
            }
            // Pull latest remote & merge locally before retrying push
            res.pushing = false;
            await this.pull(res.id, { force: true });
            res.pushing = true;
            res.dirty = true;
            continue;
          }
          throw err;
        }
      }

      this._emit('sync:state', { resourceId: res.id, state: 'error' });
      return { status: 'failed', doc: res.doc };
    } catch (err) {
      if (this._telemetry) this._telemetry.recordError(err, 'sync.push');
      this._emit('sync:state', { resourceId: res.id, state: 'error', error: err });
      return { status: 'failed', doc: res.doc };
    } finally {
      res.pushing = false;
    }
  }

  /**
   * Synchronize all registered index resources and the active resource.
   * Guarded by 15s global wake-up cooldown lock unless force === true.
   * @param {{ force?: boolean }} [options]
   */
  async syncAll(options = {}) {
    const now = Date.now();
    if (!options.force && (now - this._lastWakeSyncAt) < this._config.wakeCooldownMs) {
      return;
    }
    this._lastWakeSyncAt = now;

    if (this._isOffline()) return;

    const tasks = [];
    for (const res of this._resources.values()) {
      const shouldSync = res.dirty || res.tier === 'index' || res.id === this._activeResourceId;
      if (!shouldSync) continue;

      tasks.push(
        (async () => {
          if (res.dirty) {
            await this.push(res.id);
          }
          await this.pull(res.id, { force: Boolean(options.force) });
        })()
      );
    }

    await Promise.allSettled(tasks);
  }

  // =========================================================================
  // Internal Schedulers & Lifecycle Handlers
  // =========================================================================

  /** @private */
  _scheduleHeartbeats() {
    this._clearHeartbeatTimers();

    const activeInterval = this._heartbeatMode === 'FAST_HANDSHAKE'
      ? this._config.fastHandshakePollMs
      : this._config.activePollMs;

    this._activeTimer = setInterval(() => {
      if (!this._isDocumentVisible() || this._isOffline()) return;
      if (this._activeResourceId && this._resources.has(this._activeResourceId)) {
        this.pull(this._activeResourceId).catch(() => {});
      }
    }, activeInterval);

    // Stagger global index heartbeat so it never collides with active resource tick
    this._indexStaggerTimer = setTimeout(() => {
      this._indexStaggerTimer = null;
      this._indexTimer = setInterval(() => {
        if (!this._isDocumentVisible() || this._isOffline()) return;
        for (const res of this._resources.values()) {
          if (res.tier === 'index') {
            this.pull(res.id).catch(() => {});
          }
        }
      }, this._config.indexPollMs);
    }, this._config.indexStaggerOffsetMs);
  }

  /** @private */
  _clearHeartbeatTimers() {
    if (this._activeTimer !== null) {
      clearInterval(this._activeTimer);
      this._activeTimer = null;
    }
    if (this._indexTimer !== null) {
      clearInterval(this._indexTimer);
      this._indexTimer = null;
    }
    if (this._indexStaggerTimer !== null) {
      clearTimeout(this._indexStaggerTimer);
      this._indexStaggerTimer = null;
    }
  }

  /** @private */
  _scheduleL1Write(res) {
    if (res.l1Timer !== null) clearTimeout(res.l1Timer);
    res.l1Timer = setTimeout(() => {
      res.l1Timer = null;
      this._persistResource(res).catch((err) => {
        if (this._telemetry) this._telemetry.recordError(err, 'sync.l1.persist');
      });
    }, this._config.l1DebounceMs);
  }

  /** @private */
  async _flushL1(res) {
    if (res.l1Timer !== null) {
      clearTimeout(res.l1Timer);
      res.l1Timer = null;
      await this._persistResource(res);
    }
  }

  /** @private */
  async _persistResource(res) {
    await this._storage.putDoc(res.id, {
      data: res.doc,
      sha: res.sha,
      etag: res.etag,
      dirty: res.dirty,
      localUpdatedAt: res.localUpdatedAt
    });
  }

  /** @private */
  _clearResourceTimers(res) {
    if (res.l1Timer !== null) {
      clearTimeout(res.l1Timer);
      res.l1Timer = null;
    }
    if (res.l2IdleTimer !== null) {
      clearTimeout(res.l2IdleTimer);
      res.l2IdleTimer = null;
    }
    if (res.l2BlurTimer !== null) {
      clearTimeout(res.l2BlurTimer);
      res.l2BlurTimer = null;
    }
  }

  /** @private */
  _handleVisibilityChange() {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      // L2 hidden trigger: flush dirty resources immediately
      for (const res of this._resources.values()) {
        if (res.dirty) {
          this.push(res.id).catch(() => {});
        }
      }
    } else if (document.visibilityState === 'visible') {
      this.syncAll({ force: false }).catch(() => {});
    }
  }

  /** @private */
  _handleOnline() {
    // L2 online trigger: push dirty resources & wake sync
    for (const res of this._resources.values()) {
      if (res.dirty) {
        this.push(res.id).catch(() => {});
      }
    }
    this.syncAll({ force: false }).catch(() => {});
  }

  /** @private */
  _handleWindowBlur() {
    for (const res of this._resources.values()) {
      if (res.dirty) {
        this.notifyInputBlur(res.id);
      }
    }
  }

  /** @private */
  _pruneOptimisticPool() {
    const now = Date.now();
    const ttl = this._config.optimisticCreateTtlMs;
    for (const [id, createdAt] of this._recentLocalCreations.entries()) {
      if ((now - createdAt) > ttl) {
        this._recentLocalCreations.delete(id);
      }
    }
  }

  /** @private */
  _isDocumentVisible() {
    return typeof document === 'undefined' || document.visibilityState === 'visible';
  }

  /** @private */
  _isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  /** @private */
  _getResourceOrThrow(resourceId) {
    const id = String(resourceId);
    const res = this._resources.get(id);
    if (!res) {
      throw new Error(`Sync resource not registered: ${id}`);
    }
    return res;
  }
}