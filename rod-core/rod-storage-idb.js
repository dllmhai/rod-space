/**
 * RoD-CommKit v2.0 - L1 Dual-Partition IndexedDB Storage Engine
 * Domain-agnostic local persistence for documents and binary blobs (0 external dependencies).
 *
 * Object Stores:
 * - "documents": keyPath "key" -> { key, data, sha, etag, dirty, localUpdatedAt, meta }
 * - "blobs":     keyPath "key" -> { key, namespace, blob, meta, savedAt }
 *                index "by_namespace" on "namespace" (non-unique)
 */

const STORE_DOCUMENTS = 'documents';
const STORE_BLOBS = 'blobs';
const INDEX_BLOB_NAMESPACE = 'by_namespace';

export class RodStorageIDB {
  /**
   * @param {string} [dbName='rod_comm_store']
   * @param {number} [version=1]
   */
  constructor(dbName = 'rod_comm_store', version = 1) {
    this._dbName = dbName;
    this._version = version;
    /** @type {IDBDatabase | null} */
    this._db = null;
    /** @type {Promise<IDBDatabase> | null} */
    this._openPromise = null;
  }

  /**
   * Open (or return cached) IndexedDB connection safely under concurrent calls.
   * @returns {Promise<IDBDatabase>}
   */
  open() {
    if (this._db) return Promise.resolve(this._db);
    if (this._openPromise) return this._openPromise;

    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB is unavailable in this runtime environment.'));
    }

    this._openPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this._dbName, this._version);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;

        if (!db.objectStoreNames.contains(STORE_DOCUMENTS)) {
          db.createObjectStore(STORE_DOCUMENTS, { keyPath: 'key' });
        }

        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          const blobStore = db.createObjectStore(STORE_BLOBS, { keyPath: 'key' });
          blobStore.createIndex(INDEX_BLOB_NAMESPACE, 'namespace', { unique: false });
        } else {
          const blobStore = event.target.transaction.objectStore(STORE_BLOBS);
          if (!blobStore.indexNames.contains(INDEX_BLOB_NAMESPACE)) {
            blobStore.createIndex(INDEX_BLOB_NAMESPACE, 'namespace', { unique: false });
          }
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        this._db = db;

        db.onversionchange = () => {
          db.close();
          if (this._db === db) {
            this._db = null;
            this._openPromise = null;
          }
        };

        db.onclose = () => {
          if (this._db === db) {
            this._db = null;
            this._openPromise = null;
          }
        };

        resolve(db);
      };

      request.onerror = () => {
        this._openPromise = null;
        reject(request.error || new Error('Failed to open IndexedDB.'));
      };

      request.onblocked = () => {
        // Keep promise pending until other tabs close or upgrade proceeds
      };
    });

    return this._openPromise;
  }

  /**
   * Close active IndexedDB connection.
   */
  close() {
    if (this._db) {
      this._db.close();
      this._db = null;
    }
    this._openPromise = null;
  }

  // =========================================================================
  // Document Store Primitives
  // =========================================================================

  /**
   * Read a document record by key.
   * @param {string} key
   * @returns {Promise<{ key: string, data: any, sha: string | null, etag: string | null, dirty: boolean, localUpdatedAt: number, meta: Record<string, any> | null } | null>}
   */
  async getDoc(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_DOCUMENTS, 'readonly');
      const store = tx.objectStore(STORE_DOCUMENTS);
      const req = store.get(key);

      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error(`Failed to get document: ${key}`));
    });
  }

  /**
   * Insert or update a document record.
   * @param {string} key
   * @param {{ data: any, sha?: string | null, etag?: string | null, dirty?: boolean, localUpdatedAt?: number, meta?: Record<string, any> | null }} record
   * @returns {Promise<void>}
   */
  async putDoc(key, record) {
    const db = await this.open();
    const normalized = {
      key: String(key),
      data: record && 'data' in record ? record.data : null,
      sha: record?.sha ?? null,
      etag: record?.etag ?? null,
      dirty: Boolean(record?.dirty),
      localUpdatedAt: typeof record?.localUpdatedAt === 'number' ? record.localUpdatedAt : Date.now(),
      meta: record?.meta ?? null
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_DOCUMENTS, 'readwrite');
      const store = tx.objectStore(STORE_DOCUMENTS);
      store.put(normalized);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error(`Failed to put document: ${key}`));
      tx.onabort = () => reject(tx.error || new Error(`Transaction aborted while putting document: ${key}`));
    });
  }

  /**
   * Delete a single document record by key.
   * @param {string} key
   * @returns {Promise<void>}
   */
  async deleteDoc(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_DOCUMENTS, 'readwrite');
      const store = tx.objectStore(STORE_DOCUMENTS);
      store.delete(key);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error(`Failed to delete document: ${key}`));
      tx.onabort = () => reject(tx.error || new Error(`Transaction aborted while deleting document: ${key}`));
    });
  }

  /**
   * List all document records whose key starts with the given prefix.
   * @param {string} [prefix='']
   * @returns {Promise<Array<Object>>}
   */
  async listDocsByPrefix(prefix = '') {
    const db = await this.open();
    const range = prefix ? IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, false) : undefined;

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_DOCUMENTS, 'readonly');
      const store = tx.objectStore(STORE_DOCUMENTS);
      const req = store.getAll(range);

      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error || new Error(`Failed to list documents with prefix: ${prefix}`));
    });
  }

  /**
   * Delete all document records whose key starts with the given prefix.
   * @param {string} prefix
   * @returns {Promise<number>} Number of deleted records
   */
  async clearDocsByPrefix(prefix) {
    if (!prefix) return 0;
    const db = await this.open();
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, false);

    return new Promise((resolve, reject) => {
      let removed = 0;
      const tx = db.transaction(STORE_DOCUMENTS, 'readwrite');
      const store = tx.objectStore(STORE_DOCUMENTS);
      const cursorReq = store.openCursor(range);

      cursorReq.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          cursor.delete();
          removed += 1;
          cursor.continue();
        }
      };

      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error || new Error(`Failed to clear documents with prefix: ${prefix}`));
      tx.onabort = () => reject(tx.error || new Error(`Transaction aborted while clearing documents: ${prefix}`));
    });
  }

  // =========================================================================
  // Binary Blob Store Primitives
  // =========================================================================

  /**
   * Persist a binary Blob or ArrayBuffer under a namespace.
   * @param {string} key
   * @param {string} namespace
   * @param {Blob | ArrayBuffer | Uint8Array} blob
   * @param {Record<string, any> | null} [meta=null]
   * @returns {Promise<void>}
   */
  async putBlob(key, namespace, blob, meta = null) {
    const db = await this.open();
    const record = {
      key: String(key),
      namespace: String(namespace),
      blob,
      meta: meta ?? null,
      savedAt: Date.now()
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_BLOBS, 'readwrite');
      const store = tx.objectStore(STORE_BLOBS);
      store.put(record);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error(`Failed to put blob: ${key}`));
      tx.onabort = () => reject(tx.error || new Error(`Transaction aborted while putting blob: ${key}`));
    });
  }

  /**
   * Read a binary blob record by key.
   * @param {string} key
   * @returns {Promise<{ key: string, namespace: string, blob: Blob | ArrayBuffer, meta: Record<string, any> | null, savedAt: number } | null>}
   */
  async getBlob(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const store = tx.objectStore(STORE_BLOBS);
      const req = store.get(key);

      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error(`Failed to get blob: ${key}`));
    });
  }

  /**
   * Delete a single binary blob record by key.
   * @param {string} key
   * @returns {Promise<void>}
   */
  async deleteBlob(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_BLOBS, 'readwrite');
      const store = tx.objectStore(STORE_BLOBS);
      store.delete(key);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error(`Failed to delete blob: ${key}`));
      tx.onabort = () => reject(tx.error || new Error(`Transaction aborted while deleting blob: ${key}`));
    });
  }

  /**
   * List all binary blob records belonging to an exact namespace.
   * @param {string} namespace
   * @returns {Promise<Array<Object>>}
   */
  async listBlobsByNamespace(namespace) {
    const db = await this.open();
    const range = IDBKeyRange.only(String(namespace));

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const index = tx.objectStore(STORE_BLOBS).index(INDEX_BLOB_NAMESPACE);
      const req = index.getAll(range);

      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error || new Error(`Failed to list blobs for namespace: ${namespace}`));
    });
  }

  /**
   * Purge all binary blob records belonging to an exact namespace.
   * @param {string} namespace
   * @returns {Promise<number>} Number of deleted blobs
   */
  async clearBlobsByNamespace(namespace) {
    if (!namespace) return 0;
    const db = await this.open();
    const range = IDBKeyRange.only(String(namespace));

    return new Promise((resolve, reject) => {
      let removed = 0;
      const tx = db.transaction(STORE_BLOBS, 'readwrite');
      const index = tx.objectStore(STORE_BLOBS).index(INDEX_BLOB_NAMESPACE);
      const cursorReq = index.openCursor(range);

      cursorReq.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          cursor.delete();
          removed += 1;
          cursor.continue();
        }
      };

      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error || new Error(`Failed to clear blobs for namespace: ${namespace}`));
      tx.onabort = () => reject(tx.error || new Error(`Transaction aborted while clearing blobs: ${namespace}`));
    });
  }

  // =========================================================================
  // Combined Cleanup Primitives
  // =========================================================================

  /**
   * Purge both documents (by prefix) and binary blobs (by exact namespace) in a single atomic transaction.
   * @param {string} namespace
   * @param {string} [docPrefix=namespace] Optional document key prefix if different from blob namespace
   * @returns {Promise<{ docsRemoved: number, blobsRemoved: number }>}
   */
  async clearNamespace(namespace, docPrefix = namespace) {
    if (!namespace && !docPrefix) {
      return { docsRemoved: 0, blobsRemoved: 0 };
    }

    const db = await this.open();

    return new Promise((resolve, reject) => {
      let docsRemoved = 0;
      let blobsRemoved = 0;

      const tx = db.transaction([STORE_DOCUMENTS, STORE_BLOBS], 'readwrite');

      if (docPrefix) {
        const docStore = tx.objectStore(STORE_DOCUMENTS);
        const docRange = IDBKeyRange.bound(String(docPrefix), `${docPrefix}\uffff`, false, false);
        const docCursor = docStore.openCursor(docRange);
        docCursor.onsuccess = (event) => {
          const cursor = event.target.result;
          if (cursor) {
            cursor.delete();
            docsRemoved += 1;
            cursor.continue();
          }
        };
      }

      if (namespace) {
        const blobIndex = tx.objectStore(STORE_BLOBS).index(INDEX_BLOB_NAMESPACE);
        const blobRange = IDBKeyRange.only(String(namespace));
        const blobCursor = blobIndex.openCursor(blobRange);
        blobCursor.onsuccess = (event) => {
          const cursor = event.target.result;
          if (cursor) {
            cursor.delete();
            blobsRemoved += 1;
            cursor.continue();
          }
        };
      }

      tx.oncomplete = () => resolve({ docsRemoved, blobsRemoved });
      tx.onerror = () => reject(tx.error || new Error(`Failed to clear namespace: ${namespace}`));
      tx.onabort = () => reject(tx.error || new Error(`Transaction aborted while clearing namespace: ${namespace}`));
    });
  }

  /**
   * Wipe all documents and binary blobs from local storage.
   * @returns {Promise<void>}
   */
  async clearAll() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_DOCUMENTS, STORE_BLOBS], 'readwrite');
      tx.objectStore(STORE_DOCUMENTS).clear();
      tx.objectStore(STORE_BLOBS).clear();

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to clear IndexedDB stores.'));
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted while clearing IndexedDB stores.'));
    });
  }
}