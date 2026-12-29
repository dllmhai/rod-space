/**
 * RoD-CommKit v2.0 - Zero-Intrusion Telemetry Blackbox
 * Domain-agnostic runtime observability module (0 external dependencies).
 *
 * Baseline invariants:
 * - PerformanceObserver network resource timing (duration >= 2500ms -> SYNC_SLOW)
 * - Errors automatically attach last 6 sanitized breadcrumbs
 * - Ring buffer capped at 100 events
 * - Persists to localStorage ONLY on hidden / beforeunload or every 60s when dirty
 * - Strictly strips plaintext payloads, tokens, Bearer headers, and query credentials
 */

const SENSITIVE_KEY_PATTERN =
  /token|bearer|auth|secret|pass(word|phrase)?|key|plaintext|ciphertext|payload|content|body|cookie|credential/i;

const SENSITIVE_VALUE_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._\-~+/]+=*/gi,
  /Basic\s+[A-Za-z0-9+/]+=*/gi,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
];

export class RodTelemetry {
  /**
   * @param {Object} [options]
   * @param {string} [options.storageKey='rod_telemetry_blackbox_v2']
   * @param {number} [options.slowThresholdMs=2500]
   * @param {number} [options.maxEvents=100]
   * @param {number} [options.maxBreadcrumbs=6]
   * @param {number} [options.flushIntervalMs=60000]
   * @param {(url: string) => boolean} [options.urlFilter]
   */
  constructor(options = {}) {
    this._storageKey = options.storageKey || 'rod_telemetry_blackbox_v2';
    this._slowThresholdMs = Number.isFinite(options.slowThresholdMs) ? options.slowThresholdMs : 2500;
    this._maxEvents = Number.isFinite(options.maxEvents) ? Math.max(1, options.maxEvents) : 100;
    this._maxBreadcrumbs = Number.isFinite(options.maxBreadcrumbs) ? Math.max(1, options.maxBreadcrumbs) : 6;
    this._flushIntervalMs = Number.isFinite(options.flushIntervalMs) ? options.flushIntervalMs : 60000;
    this._urlFilter = typeof options.urlFilter === 'function' ? options.urlFilter : null;

    /** @type {Array<Object>} */
    this._events = [];
    /** @type {Array<Object>} */
    this._breadcrumbs = [];
    this._dirty = false;
    this._initialized = false;

    this._stats = {
      totalEvents: 0,
      slowRequests: 0,
      errors: 0,
      flushes: 0
    };

    this._perfObserver = null;
    this._flushTimer = null;

    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
    this._onBeforeUnload = this._handleBeforeUnload.bind(this);
    this._onWindowError = this._handleWindowError.bind(this);
    this._onUnhandledRejection = this._handleUnhandledRejection.bind(this);
  }

  /**
   * Initialize observers, global error hooks, and persistence lifecycle.
   * Idempotent: safe to call multiple times.
   */
  init() {
    if (this._initialized) return;
    this._initialized = true;

    this._restoreFromStorage();
    this._setupPerformanceObserver();

    if (typeof window !== 'undefined') {
      window.addEventListener('error', this._onWindowError);
      window.addEventListener('unhandledrejection', this._onUnhandledRejection);
      window.addEventListener('beforeunload', this._onBeforeUnload);
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }

    this._flushTimer = setInterval(() => {
      if (this._dirty) {
        this.flush();
      }
    }, this._flushIntervalMs);
  }

  /**
   * Detach all listeners/observers and flush remaining dirty records.
   */
  destroy() {
    if (!this._initialized) return;
    this._initialized = false;

    if (this._perfObserver) {
      try {
        this._perfObserver.disconnect();
      } catch (_) {
        // Ignore disconnect errors in older runtimes
      }
      this._perfObserver = null;
    }

    if (this._flushTimer !== null) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }

    if (typeof window !== 'undefined') {
      window.removeEventListener('error', this._onWindowError);
      window.removeEventListener('unhandledrejection', this._onUnhandledRejection);
      window.removeEventListener('beforeunload', this._onBeforeUnload);
    }

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }

    this.flush();
  }

  /**
   * Append a sanitized operational breadcrumb (rolling window of last 6).
   * @param {string} category
   * @param {string} action
   * @param {Record<string, any>} [meta]
   */
  breadcrumb(category, action, meta = undefined) {
    const entry = {
      ts: Date.now(),
      cat: this._sanitizeString(String(category || 'sys')).slice(0, 32),
      act: this._sanitizeString(String(action || 'step')).slice(0, 64)
    };
    if (meta && typeof meta === 'object') {
      entry.meta = this.sanitize(meta);
    }

    this._breadcrumbs.push(entry);
    if (this._breadcrumbs.length > this._maxBreadcrumbs) {
      this._breadcrumbs.splice(0, this._breadcrumbs.length - this._maxBreadcrumbs);
    }
  }

  /**
   * Push a sanitized event into the capped ring buffer (max 100).
   * @param {string} type
   * @param {Record<string, any>} [payload]
   */
  record(type, payload = undefined) {
    const eventType = this._sanitizeString(String(type || 'EVENT')).slice(0, 48);
    const event = {
      ts: Date.now(),
      type: eventType
    };

    if (payload !== undefined && payload !== null) {
      event.data = this.sanitize(payload);
    }

    this._pushEvent(event);
    if (eventType === 'SYNC_SLOW') {
      this._stats.slowRequests += 1;
    }
  }

  /**
   * Record an error with the last 6 breadcrumbs attached.
   * @param {Error|any} error
   * @param {string} [context='runtime']
   */
  recordError(error, context = 'runtime') {
    const name = error && error.name ? String(error.name) : 'Error';
    const rawMsg = error && error.message ? String(error.message) : String(error || 'Unknown error');
    const rawStack = error && typeof error.stack === 'string' ? error.stack : '';

    const stackLines = rawStack
      .split('\n')
      .slice(0, 5)
      .map((line) => this._sanitizeString(line.trim()).slice(0, 180));

    const payload = {
      context: this._sanitizeString(String(context || 'runtime')).slice(0, 48),
      name: this._sanitizeString(name).slice(0, 48),
      message: this._sanitizeString(rawMsg).slice(0, 240),
      status: typeof error?.status === 'number' ? error.status : undefined,
      code: error?.code ? this._sanitizeString(String(error.code)).slice(0, 48) : undefined,
      stack: stackLines.length > 0 ? stackLines : undefined,
      breadcrumbs: this._breadcrumbs.slice(-this._maxBreadcrumbs)
    };

    this._stats.errors += 1;
    this._pushEvent({
      ts: Date.now(),
      type: 'ERROR',
      data: payload
    });
  }

  /**
   * Recursively sanitize arbitrary values to guarantee zero secret/plaintext leakage.
   * @param {any} input
   * @param {number} [depth=0]
   * @param {WeakSet<object>} [seen]
   * @returns {any}
   */
  sanitize(input, depth = 0, seen = new WeakSet()) {
    if (input === null || input === undefined) return input;
    if (typeof input === 'number' || typeof input === 'boolean') return input;
    if (typeof input === 'string') return this._sanitizeString(input).slice(0, 240);
    if (typeof input !== 'object') return String(input).slice(0, 64);

    if (depth >= 3) return '[DEPTH_LIMIT]';
    if (seen.has(input)) return '[CIRCULAR]';
    seen.add(input);

    if (Array.isArray(input)) {
      return input.slice(0, 16).map((item) => this.sanitize(item, depth + 1, seen));
    }

    const out = {};
    const keys = Object.keys(input).slice(0, 24);
    for (const k of keys) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else if (k === 'url' && typeof input[k] === 'string') {
        out[k] = this._sanitizeUrl(input[k]);
      } else {
        out[k] = this.sanitize(input[k], depth + 1, seen);
      }
    }
    return out;
  }

  /**
   * Persist dirty telemetry buffer to localStorage.
   */
  flush() {
    if (!this._dirty) return;
    if (typeof localStorage === 'undefined') return;

    try {
      const snapshot = {
        v: 2,
        savedAt: Date.now(),
        stats: this._stats,
        events: this._events
      };
      localStorage.setItem(this._storageKey, JSON.stringify(snapshot));
      this._dirty = false;
      this._stats.flushes += 1;
    } catch (_) {
      // Ignore storage quota or private-mode security errors
    }
  }

  /**
   * Export self-describing sanitized diagnostics JSON.
   */
  exportReport() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    return {
      schema: 'rod-telemetry-report/v2',
      generatedAt: new Date().toISOString(),
      config: {
        slowThresholdMs: this._slowThresholdMs,
        maxEvents: this._maxEvents,
        maxBreadcrumbs: this._maxBreadcrumbs,
        flushIntervalMs: this._flushIntervalMs
      },
      runtime: {
        online: nav ? Boolean(nav.onLine) : null,
        userAgent: nav ? this._sanitizeString(nav.userAgent).slice(0, 180) : null,
        language: nav ? nav.language : null,
        hardwareConcurrency: nav ? nav.hardwareConcurrency || null : null
      },
      stats: { ...this._stats },
      breadcrumbs: this._breadcrumbs.slice(-this._maxBreadcrumbs),
      events: this._events.slice()
    };
  }

  /**
   * Clear in-memory buffers and persisted storage.
   */
  clear() {
    this._events = [];
    this._breadcrumbs = [];
    this._dirty = false;
    this._stats = {
      totalEvents: 0,
      slowRequests: 0,
      errors: 0,
      flushes: 0
    };
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(this._storageKey);
      } catch (_) {
        // Ignore storage errors
      }
    }
  }

  /** @private */
  _pushEvent(event) {
    this._events.push(event);
    if (this._events.length > this._maxEvents) {
      this._events.splice(0, this._events.length - this._maxEvents);
    }
    this._stats.totalEvents += 1;
    this._dirty = true;
  }

  /** @private */
  _setupPerformanceObserver() {
    if (typeof PerformanceObserver === 'undefined') return;

    try {
      this._perfObserver = new PerformanceObserver((list) => {
        const entries = list.getEntries();
        for (const entry of entries) {
          if (entry.entryType !== 'resource') continue;
          const initiator = entry.initiatorType || '';
          if (initiator !== 'fetch' && initiator !== 'xmlhttprequest') continue;

          if (this._urlFilter && !this._urlFilter(entry.name)) continue;

          const durationMs = Math.round(entry.duration || 0);
          const safeUrl = this._sanitizeUrl(entry.name);
          const transferSize = typeof entry.transferSize === 'number' ? entry.transferSize : undefined;

          if (durationMs >= this._slowThresholdMs) {
            this.record('SYNC_SLOW', {
              url: safeUrl,
              initiator,
              durationMs,
              transferSize
            });
          } else {
            this.record('NET_TIMING', {
              url: safeUrl,
              initiator,
              durationMs,
              transferSize
            });
          }
        }
      });

      this._perfObserver.observe({ entryTypes: ['resource'] });
    } catch (_) {
      this._perfObserver = null;
    }
  }

  /** @private */
  _restoreFromStorage() {
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(this._storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.events)) {
        this._events = parsed.events.slice(-this._maxEvents);
      }
      if (parsed && parsed.stats && typeof parsed.stats === 'object') {
        this._stats = {
          totalEvents: Number(parsed.stats.totalEvents) || this._events.length,
          slowRequests: Number(parsed.stats.slowRequests) || 0,
          errors: Number(parsed.stats.errors) || 0,
          flushes: Number(parsed.stats.flushes) || 0
        };
      }
    } catch (_) {
      // Corrupted storage ignored
    }
  }

  /** @private */
  _handleVisibilityChange() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this.flush();
    }
  }

  /** @private */
  _handleBeforeUnload() {
    this.flush();
  }

  /** @private */
  _handleWindowError(event) {
    const err = event && event.error ? event.error : new Error(event?.message || 'Window error');
    this.recordError(err, 'window.error');
  }

  /** @private */
  _handleUnhandledRejection(event) {
    const reason = event ? event.reason : 'Unhandled promise rejection';
    this.recordError(reason instanceof Error ? reason : new Error(String(reason)), 'unhandledrejection');
  }

  /** @private */
  _sanitizeUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl, typeof location !== 'undefined' ? location.origin : 'http://localhost');
      return `${parsed.origin}${parsed.pathname}`;
    } catch (_) {
      return this._sanitizeString(String(rawUrl || '')).split('?')[0].slice(0, 160);
    }
  }

  /** @private */
  _sanitizeString(str) {
    let result = String(str);
    for (const pattern of SENSITIVE_VALUE_PATTERNS) {
      result = result.replace(pattern, '[REDACTED_SECRET]');
    }
    return result;
  }
}