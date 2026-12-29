/**
 * RoD-CommKit v2.0 - GitHub REST API Storage Driver
 * Implements Storage Driver Contract with 0 external dependencies.
 *
 * Key guarantees:
 * - cache: 'no-store' + dynamic _t query parameter on all reads
 * - If-None-Match ETag 304 zero-quota sniffing
 * - Per-driver sequential write queue (_enqueueWrite) to prevent Git branch HEAD 409 races
 * - Native XMLHttpRequest for real upload/download percentage progress
 * - CORS-safe header extraction via getAllResponseHeaders() + commit.committer.date clock fallback
 * - Transparent Base64 handling + raw media type support for >1MB binaries
 * - Idempotent delete (HTTP 404 treated as deleted: true, alreadyGone: true)
 */

import { RodCrypto } from '../rod-crypto.js';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export class StorageDriverError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {string} code
   * @param {string} [path='']
   */
  constructor(message, status, code, path = '') {
    super(message);
    this.name = 'StorageDriverError';
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

export class GitHubStorageDriver {
  /**
   * @param {Object} config
   * @param {string} config.owner
   * @param {string} config.repo
   * @param {string} config.token
   * @param {string} [config.branch='main']
   * @param {string} [config.apiBase='https://api.github.com']
   * @param {import('../rod-telemetry.js').RodTelemetry | null} [config.telemetry=null]
   */
  constructor({ owner, repo, token, branch = 'main', apiBase = 'https://api.github.com', telemetry = null }) {
    if (!owner || !repo || !token) {
      throw new TypeError('GitHubStorageDriver requires owner, repo, and token.');
    }
    this._owner = String(owner).trim();
    this._repo = String(repo).trim();
    this._token = String(token).trim();
    this._branch = String(branch || 'main').trim();
    this._apiBase = String(apiBase || 'https://api.github.com').replace(/\/+$/, '');
    this._telemetry = telemetry || null;
    /** @private Serialize all branch-mutating operations (PUT/DELETE) to avoid Git ref 409 races */
    this._writeQueue = Promise.resolve();
  }

  /**
   * Enqueue a branch-mutating task so local PUT/DELETE calls never race on refs/heads/{branch}.
   * @private
   * @template T
   * @param {() => Promise<T>} taskFn
   * @returns {Promise<T>}
   */
  _enqueueWrite(taskFn) {
    const run = this._writeQueue.then(taskFn, taskFn);
    this._writeQueue = run.then(() => {}, () => {});
    return run;
  }

  /**
   * Read a UTF-8 text resource with ETag 304 conditional support.
   * @param {string} path
   * @param {{ etag?: string, signal?: AbortSignal }} [options]
   */
  async readText(path, options = {}) {
    const cleanPath = this._normalizePath(path);
    const url = this._buildContentsUrl(cleanPath, true);
    const headers = this._buildHeaders('application/vnd.github+json');

    if (options.etag) {
      headers['If-None-Match'] = options.etag;
    }

    const startMs = performance.now();
    const res = await this._fetch(url, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: options.signal
    }, cleanPath);
    const rttMs = Math.round(performance.now() - startMs);
    const serverDate = this._parseServerDate(res.headers.get('date'));
    const etag = res.headers.get('etag') || options.etag || null;

    if (res.status === 304) {
      return { status: 304, content: null, sha: null, etag, serverDate, rttMs };
    }

    if (res.status === 404) {
      return { status: 404, content: null, sha: null, etag: null, serverDate, rttMs };
    }

    if (!res.ok) {
      await this._throwHttpError(res, cleanPath);
    }

    const json = await res.json();
    const sha = json.sha || null;
    let content = '';

    if (typeof json.content === 'string' && json.encoding === 'base64') {
      const bytes = RodCrypto.fromBase64(json.content);
      content = TEXT_DECODER.decode(bytes);
    } else if (sha) {
      const blobRes = await this._fetch(
        `${this._apiBase}/repos/${encodeURIComponent(this._owner)}/${encodeURIComponent(this._repo)}/git/blobs/${encodeURIComponent(sha)}?_t=${Date.now()}`,
        {
          method: 'GET',
          headers: this._buildHeaders('application/vnd.github.raw+json'),
          cache: 'no-store',
          signal: options.signal
        },
        cleanPath
      );
      if (!blobRes.ok) {
        await this._throwHttpError(blobRes, cleanPath);
      }
      content = await blobRes.text();
    }

    return {
      status: 200,
      content,
      sha,
      etag: res.headers.get('etag') || null,
      serverDate,
      rttMs
    };
  }

  /**
   * Create or update a UTF-8 text resource (serialized via write queue). Throws 409 on SHA conflict.
   * @param {string} path
   * @param {string} content
   * @param {{ baseSha?: string | null, message?: string, signal?: AbortSignal }} [options]
   */
  writeText(path, content, options = {}) {
    return this._enqueueWrite(async () => {
      const cleanPath = this._normalizePath(path);
      const url = this._buildContentsUrl(cleanPath, false);
      const bytes = TEXT_ENCODER.encode(String(content));
      const encodedContent = RodCrypto.toBase64(bytes);

      const body = {
        message: options.message || `RoD sync update: ${cleanPath}`,
        content: encodedContent,
        branch: this._branch
      };
      if (options.baseSha) {
        body.sha = options.baseSha;
      }

      const startMs = performance.now();
      const res = await this._fetch(url, {
        method: 'PUT',
        headers: {
          ...this._buildHeaders('application/vnd.github+json'),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        cache: 'no-store',
        signal: options.signal
      }, cleanPath);
      const rttMs = Math.round(performance.now() - startMs);
      const headerDate = this._parseServerDate(res.headers.get('date'));

      if (!res.ok) {
        await this._throwHttpError(res, cleanPath, { treat422ShaAsConflict: true });
      }

      const json = await res.json();
      const commitDate = this._parseServerDate(json?.commit?.committer?.date || json?.commit?.author?.date);

      return {
        sha: json?.content?.sha || '',
        etag: res.headers.get('etag') || null,
        serverDate: headerDate ?? commitDate,
        rttMs
      };
    });
  }

  /**
   * List entries in a remote directory with ETag 304 support.
   * @param {string} dirPath
   * @param {{ etag?: string, signal?: AbortSignal }} [options]
   */
  async listDirectory(dirPath, options = {}) {
    const cleanPath = this._normalizePath(dirPath);
    const url = this._buildContentsUrl(cleanPath, true);
    const headers = this._buildHeaders('application/vnd.github+json');

    if (options.etag) {
      headers['If-None-Match'] = options.etag;
    }

    const startMs = performance.now();
    const res = await this._fetch(url, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: options.signal
    }, cleanPath);
    const rttMs = Math.round(performance.now() - startMs);
    const serverDate = this._parseServerDate(res.headers.get('date'));
    const etag = res.headers.get('etag') || options.etag || null;

    if (res.status === 304) {
      return { status: 304, entries: [], etag, serverDate, rttMs };
    }

    if (res.status === 404) {
      return { status: 404, entries: [], etag: null, serverDate, rttMs };
    }

    if (!res.ok) {
      await this._throwHttpError(res, cleanPath);
    }

    const json = await res.json();
    const list = Array.isArray(json) ? json : [json];
    const entries = list.map((item) => ({
      name: item.name,
      path: item.path,
      sha: item.sha || null,
      size: typeof item.size === 'number' ? item.size : 0,
      type: item.type === 'dir' ? 'dir' : 'file'
    }));

    return {
      status: 200,
      entries,
      etag: res.headers.get('etag') || null,
      serverDate,
      rttMs
    };
  }

  /**
   * Upload an immutable binary object using native XMLHttpRequest (serialized via write queue).
   * @param {string} path
   * @param {ArrayBuffer | Uint8Array | Blob} data
   * @param {{ baseSha?: string | null, message?: string, onProgress?: (info: { loaded: number, total: number, percent: number }) => void, signal?: AbortSignal }} [options]
   */
  uploadBinary(path, data, options = {}) {
    return this._enqueueWrite(async () => {
      const cleanPath = this._normalizePath(path);
      const url = this._buildContentsUrl(cleanPath, false);

      let buffer;
      if (data instanceof Blob) {
        buffer = await data.arrayBuffer();
      } else if (data instanceof Uint8Array || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        buffer = data;
      } else {
        throw new TypeError('uploadBinary expects ArrayBuffer, Uint8Array, or Blob.');
      }

      const encodedContent = RodCrypto.toBase64(buffer);
      const payload = JSON.stringify({
        message: options.message || `RoD binary upload: ${cleanPath}`,
        content: encodedContent,
        branch: this._branch,
        ...(options.baseSha ? { sha: options.baseSha } : {})
      });

      const startMs = performance.now();
      const xhrResult = await this._xhrRequest({
        method: 'PUT',
        url,
        headers: {
          ...this._buildHeaders('application/vnd.github+json'),
          'Content-Type': 'application/json'
        },
        body: payload,
        responseType: 'text',
        onUploadProgress: options.onProgress,
        signal: options.signal,
        path: cleanPath
      });
      const rttMs = Math.round(performance.now() - startMs);
      const headerDate = this._parseServerDate(xhrResult.dateHeader);

      if (xhrResult.status < 200 || xhrResult.status >= 300) {
        this._throwXhrError(xhrResult.status, xhrResult.responseText, cleanPath, true);
      }

      let parsed = null;
      try {
        parsed = JSON.parse(xhrResult.responseText);
      } catch (_) {
        parsed = null;
      }

      const commitDate = this._parseServerDate(parsed?.commit?.committer?.date || parsed?.commit?.author?.date);

      return {
        sha: parsed?.content?.sha || '',
        serverDate: headerDate ?? commitDate,
        rttMs
      };
    });
  }

  /**
   * Download a binary object via raw media type using native XMLHttpRequest for real download progress.
   * @param {string} path
   * @param {{ onProgress?: (info: { loaded: number, total: number, percent: number }) => void, signal?: AbortSignal }} [options]
   */
  async downloadBinary(path, options = {}) {
    const cleanPath = this._normalizePath(path);
    const url = this._buildContentsUrl(cleanPath, true);

    const startMs = performance.now();
    const xhrResult = await this._xhrRequest({
      method: 'GET',
      url,
      headers: this._buildHeaders('application/vnd.github.raw+json'),
      body: null,
      responseType: 'arraybuffer',
      onDownloadProgress: options.onProgress,
      signal: options.signal,
      path: cleanPath
    });
    const rttMs = Math.round(performance.now() - startMs);
    const serverDate = this._parseServerDate(xhrResult.dateHeader);

    if (xhrResult.status < 200 || xhrResult.status >= 300) {
      let errText = '';
      if (xhrResult.response instanceof ArrayBuffer) {
        try {
          errText = TEXT_DECODER.decode(xhrResult.response);
        } catch (_) {
          errText = '';
        }
      }
      this._throwXhrError(xhrResult.status, errText, cleanPath, false);
    }

    const rawEtag = xhrResult.etagHeader || null;
    const sha = rawEtag ? rawEtag.replace(/^W\//i, '').replace(/^"|"$/g, '') : null;

    return {
      buffer: xhrResult.response instanceof ArrayBuffer ? xhrResult.response : new ArrayBuffer(0),
      sha,
      serverDate,
      rttMs
    };
  }

  /**
   * Idempotently delete a remote resource (serialized via write queue). HTTP 404 is treated as success.
   * @param {string} path
   * @param {{ sha?: string, message?: string, signal?: AbortSignal }} [options]
   */
  deleteResource(path, options = {}) {
    return this._enqueueWrite(async () => {
      const cleanPath = this._normalizePath(path);
      let targetSha = options.sha || null;

      if (!targetSha) {
        const metaUrl = this._buildContentsUrl(cleanPath, true);
        const metaStart = performance.now();
        const metaRes = await this._fetch(metaUrl, {
          method: 'GET',
          headers: this._buildHeaders('application/vnd.github+json'),
          cache: 'no-store',
          signal: options.signal
        }, cleanPath);
        const metaRtt = Math.round(performance.now() - metaStart);
        const metaServerDate = this._parseServerDate(metaRes.headers.get('date'));

        if (metaRes.status === 404) {
          return { deleted: true, alreadyGone: true, serverDate: metaServerDate, rttMs: metaRtt };
        }
        if (!metaRes.ok) {
          await this._throwHttpError(metaRes, cleanPath);
        }
        const metaJson = await metaRes.json();
        targetSha = metaJson?.sha || null;
        if (!targetSha) {
          return { deleted: true, alreadyGone: true, serverDate: metaServerDate, rttMs: metaRtt };
        }
      }

      const url = this._buildContentsUrl(cleanPath, false);
      const startMs = performance.now();
      const res = await this._fetch(url, {
        method: 'DELETE',
        headers: {
          ...this._buildHeaders('application/vnd.github+json'),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          message: options.message || `RoD resource delete: ${cleanPath}`,
          sha: targetSha,
          branch: this._branch
        }),
        cache: 'no-store',
        signal: options.signal
      }, cleanPath);
      const rttMs = Math.round(performance.now() - startMs);
      const headerDate = this._parseServerDate(res.headers.get('date'));

      if (res.status === 404) {
        return { deleted: true, alreadyGone: true, serverDate: headerDate, rttMs };
      }

      if (!res.ok) {
        await this._throwHttpError(res, cleanPath);
      }

      let commitDate = null;
      try {
        const json = await res.json();
        commitDate = this._parseServerDate(json?.commit?.committer?.date || json?.commit?.author?.date);
      } catch (_) {
        commitDate = null;
      }

      return {
        deleted: true,
        alreadyGone: false,
        serverDate: headerDate ?? commitDate,
        rttMs
      };
    });
  }

  /**
   * Verify token credentials and repository accessibility.
   */
  async verifyConnection() {
    const url = `${this._apiBase}/repos/${encodeURIComponent(this._owner)}/${encodeURIComponent(this._repo)}?_t=${Date.now()}`;
    const startMs = performance.now();

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: this._buildHeaders('application/vnd.github+json'),
        cache: 'no-store'
      });
      const rttMs = Math.round(performance.now() - startMs);
      const serverDate = this._parseServerDate(res.headers.get('date'));
      return {
        ok: res.ok,
        status: res.status,
        serverDate,
        rttMs
      };
    } catch (_) {
      return {
        ok: false,
        status: 0,
        serverDate: null,
        rttMs: Math.round(performance.now() - startMs)
      };
    }
  }

  // =========================================================================
  // Internal Helpers
  // =========================================================================

  /** @private */
  _normalizePath(path) {
    return String(path || '').replace(/^\/+|\/+$/g, '');
  }

  /** @private */
  _encodePathSegments(cleanPath) {
    if (!cleanPath) return '';
    return cleanPath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  }

  /** @private */
  _buildContentsUrl(cleanPath, includeCacheBuster) {
    const encodedPath = this._encodePathSegments(cleanPath);
    const base = `${this._apiBase}/repos/${encodeURIComponent(this._owner)}/${encodeURIComponent(this._repo)}/contents${encodedPath ? `/${encodedPath}` : ''}`;
    if (!includeCacheBuster) return base;
    return `${base}?ref=${encodeURIComponent(this._branch)}&_t=${Date.now()}`;
  }

  /** @private */
  _buildHeaders(accept) {
    return {
      Authorization: `Bearer ${this._token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  /** @private */
  _parseServerDate(dateStr) {
    if (!dateStr) return null;
    const ms = Date.parse(dateStr);
    return Number.isFinite(ms) ? ms : null;
  }

  /** @private */
  _parseHeaderFromRaw(rawHeaders, headerName) {
    if (!rawHeaders) return null;
    const regex = new RegExp(`^${headerName}:\\s*(.+)$`, 'im');
    const match = rawHeaders.match(regex);
    return match ? match[1].trim() : null;
  }

  /** @private */
  async _fetch(url, init, path) {
    try {
      return await fetch(url, init);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new StorageDriverError('Request aborted.', 0, 'ABORTED', path);
      }
      if (this._telemetry) {
        this._telemetry.recordError(err, 'driver.fetch');
      }
      throw new StorageDriverError(err?.message || 'Network request failed.', 0, 'NETWORK_ERROR', path);
    }
  }

  /** @private */
  async _throwHttpError(res, path, { treat422ShaAsConflict = false } = {}) {
    let message = `HTTP ${res.status}`;
    try {
      const text = await res.text();
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed && parsed.message) message = parsed.message;
      }
    } catch (_) {
      // Keep default status message
    }

    const { status, code } = this._mapStatusToCode(res.status, message, treat422ShaAsConflict);
    throw new StorageDriverError(message, status, code, path);
  }

  /** @private */
  _throwXhrError(httpStatus, responseText, path, treat422ShaAsConflict) {
    let message = `HTTP ${httpStatus}`;
    if (responseText) {
      try {
        const parsed = JSON.parse(responseText);
        if (parsed && parsed.message) message = parsed.message;
      } catch (_) {
        // Keep default status message
      }
    }
    const { status, code } = this._mapStatusToCode(httpStatus, message, treat422ShaAsConflict);
    throw new StorageDriverError(message, status, code, path);
  }

  /** @private */
  _mapStatusToCode(httpStatus, message, treat422ShaAsConflict) {
    if (httpStatus === 409) return { status: 409, code: 'CONFLICT' };
    if (treat422ShaAsConflict && httpStatus === 422 && /sha|already exists/i.test(message)) {
      return { status: 409, code: 'CONFLICT' };
    }
    if (httpStatus === 401) return { status: 401, code: 'UNAUTHORIZED' };
    if (httpStatus === 403) return { status: 403, code: 'FORBIDDEN' };
    if (httpStatus === 404) return { status: 404, code: 'NOT_FOUND' };
    if (httpStatus === 429) return { status: 429, code: 'RATE_LIMITED' };
    return { status: httpStatus, code: `HTTP_${httpStatus}` };
  }

  /** @private */
  _xhrRequest({ method, url, headers, body, responseType, onUploadProgress, onDownloadProgress, signal, path }) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new StorageDriverError('Request aborted.', 0, 'ABORTED', path));
        return;
      }

      const xhr = new XMLHttpRequest();
      xhr.open(method, url, true);
      xhr.responseType = responseType;

      for (const [k, v] of Object.entries(headers)) {
        xhr.setRequestHeader(k, v);
      }

      const onAbort = () => xhr.abort();
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      if (typeof onUploadProgress === 'function' && xhr.upload) {
        xhr.upload.onprogress = (ev) => {
          const total = ev.lengthComputable ? ev.total : (body ? body.length : 0);
          const loaded = ev.loaded || 0;
          const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          onUploadProgress({ loaded, total, percent });
        };
      }

      if (typeof onDownloadProgress === 'function') {
        xhr.onprogress = (ev) => {
          const total = ev.lengthComputable ? ev.total : 0;
          const loaded = ev.loaded || 0;
          const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          onDownloadProgress({ loaded, total, percent });
        };
      }

      xhr.onload = () => {
        cleanup();
        let dateHeader = null;
        let etagHeader = null;
        try {
          const rawHeaders = xhr.getAllResponseHeaders();
          dateHeader = this._parseHeaderFromRaw(rawHeaders, 'date');
          etagHeader = this._parseHeaderFromRaw(rawHeaders, 'etag');
        } catch (_) {
          // Ignore header read restrictions
        }
        resolve({
          status: xhr.status,
          response: xhr.response,
          responseText: responseType === 'text' ? xhr.responseText : '',
          dateHeader,
          etagHeader
        });
      };

      xhr.onerror = () => {
        cleanup();
        reject(new StorageDriverError('Network error during XHR transfer.', 0, 'NETWORK_ERROR', path));
      };

      xhr.onabort = () => {
        cleanup();
        reject(new StorageDriverError('XHR transfer aborted.', 0, 'ABORTED', path));
      };

      xhr.send(body);
    });
  }
}