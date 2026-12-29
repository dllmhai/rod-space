/**
 * rod-space - Onboarding, Master Key Lifecycle & Encrypted Device Pairing
 * Phase 1 Application Layer (unidirectional dependency on /rod-core/).
 *
 * Security invariants:
 * - Personal master passphrase is NEVER persisted to localStorage, IndexedDB, or remote repo
 * - Remote /_index/vault-meta.json stores only public PBKDF2 salt + encrypted verification sentinel
 * - Pairing strings encrypted with 4~6+ char one-time PIN (RODPAIR2E:) protect GitHub PAT in transit
 * - Non-extractable CryptoKey may be cached in IndexedDB for frictionless PWA resume (graceful fallback)
 */

import { RodCrypto } from '../rod-core/rod-crypto.js';
import { GitHubStorageDriver } from '../rod-core/drivers/driver-github.js';

const DEFAULT_CONFIG_KEY = 'rod_space_config_v2';
const DEFAULT_DEVICE_ID_KEY = 'rod_space_device_id_v2';
const LOCAL_MASTER_KEY_DOC = '__local_master_key__';
const REMOTE_VAULT_META_PATH = '_index/vault-meta.json';
const VERIFIER_SENTINEL = 'ROD_SPACE_KEY_VERIFIED_V2';

const PAIRING_PREFIX_ENCRYPTED = 'RODPAIR2E:';
const PAIRING_PREFIX_PLAIN = 'RODPAIR2P:';
const PAIRING_PBKDF2_ITERATIONS = 100000;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export class OnboardingPairingManager {
  /**
   * @param {Object} params
   * @param {import('../rod-core/rod-storage-idb.js').RodStorageIDB} params.storage
   * @param {import('../rod-core/rod-telemetry.js').RodTelemetry | null} [params.telemetry=null]
   * @param {string} [params.configStorageKey]
   */
  constructor({ storage, telemetry = null, configStorageKey = DEFAULT_CONFIG_KEY }) {
    if (!storage) {
      throw new TypeError('OnboardingPairingManager requires a RodStorageIDB instance.');
    }
    this._storage = storage;
    this._telemetry = telemetry || null;
    this._configKey = configStorageKey;
  }

  /**
   * Parse user repository input such as "owner/repo" or "https://github.com/owner/repo(.git)".
   * @param {string} rawInput
   * @returns {{ owner: string, repo: string }}
   */
  static parseRepoInput(rawInput) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) {
      throw new Error('请输入私有数据仓库路径（例如 username/rod-space-data）。');
    }

    let cleaned = trimmed
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '');

    const parts = cleaned.split('/').filter(Boolean);
    if (parts.length !== 2) {
      throw new Error('仓库格式无效，请使用 "用户名/仓库名" 格式（例如 alice/rod-space-data）。');
    }

    return { owner: parts[0], repo: parts[1] };
  }

  /**
   * Generate or return the persistent unique deviceId for this browser profile.
   * @returns {string}
   */
  getDeviceId() {
    try {
      const existing = localStorage.getItem(DEFAULT_DEVICE_ID_KEY);
      if (existing && existing.length >= 8) return existing;
    } catch (_) {
      // Ignore storage read errors
    }

    const randBytes = RodCrypto.generateSalt(9);
    const id = `dev_${RodCrypto.toBase64(randBytes).replace(/[+/=]/g, '').slice(0, 12)}`;
    try {
      localStorage.setItem(DEFAULT_DEVICE_ID_KEY, id);
    } catch (_) {
      // Ignore storage write errors
    }
    return id;
  }

  /**
   * Load locally persisted repository & salt configuration (without master key).
   * @returns {{ owner: string, repo: string, branch: string, token: string, salt: string, verifier: { ciphertext: string, iv: string } | null, configuredAt: number } | null}
   */
  getConfig() {
    try {
      const raw = localStorage.getItem(this._configKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.owner || !parsed.repo || !parsed.token) return null;
      return {
        owner: String(parsed.owner),
        repo: String(parsed.repo),
        branch: String(parsed.branch || 'main'),
        token: String(parsed.token),
        salt: typeof parsed.salt === 'string' ? parsed.salt : '',
        verifier: parsed.verifier && parsed.verifier.ciphertext && parsed.verifier.iv ? parsed.verifier : null,
        configuredAt: Number(parsed.configuredAt) || Date.now()
      };
    } catch (_) {
      return null;
    }
  }

  /**
   * Whether this device already has repository configuration saved.
   * @returns {boolean}
   */
  hasConfig() {
    return this.getConfig() !== null;
  }

  /**
   * Save configuration to localStorage.
   * @private
   */
  _saveConfig(config) {
    localStorage.setItem(this._configKey, JSON.stringify({
      owner: config.owner,
      repo: config.repo,
      branch: config.branch || 'main',
      token: config.token,
      salt: config.salt || '',
      verifier: config.verifier || null,
      configuredAt: config.configuredAt || Date.now()
    }));
  }

  /**
   * First-time or manual device setup:
   * 1. Verify GitHub PAT & private data repo connectivity
   * 2. Fetch or initialize remote /_index/vault-meta.json (salt + passphrase verifier)
   * 3. Derive and verify masterKey
   * 4. Persist config & optionally cache non-extractable masterKey in IndexedDB
   *
   * @param {Object} params
   * @param {string} params.repoInput
   * @param {string} params.token
   * @param {string} [params.branch='main']
   * @param {string} params.passphrase
   * @param {boolean} [params.rememberKey=true]
   * @returns {Promise<{ config: Object, masterKey: CryptoKey, isNewVault: boolean }>}
   */
  async setupFirstDevice({ repoInput, token, branch = 'main', passphrase, rememberKey = true }) {
    const { owner, repo } = OnboardingPairingManager.parseRepoInput(repoInput);
    const cleanToken = String(token || '').trim();
    const cleanBranch = String(branch || 'main').trim() || 'main';
    const cleanPassphrase = String(passphrase || '');

    if (!cleanToken) {
      throw new Error('请输入 GitHub Fine-grained PAT 令牌。');
    }
    if (cleanPassphrase.length < 4) {
      throw new Error('个人主口令长度至少需要 4 位。');
    }

    if (this._telemetry) {
      this._telemetry.breadcrumb('onboarding', 'setup_verify_start');
    }

    const driver = new GitHubStorageDriver({
      owner,
      repo,
      token: cleanToken,
      branch: cleanBranch,
      telemetry: this._telemetry
    });

    const conn = await driver.verifyConnection();
    if (!conn.ok) {
      if (conn.status === 401) throw new Error('PAT 令牌无效或已过期（HTTP 401）。');
      if (conn.status === 403) throw new Error('PAT 权限不足，请确认已授予该私有仓库 Contents 读写权限（HTTP 403）。');
      if (conn.status === 404) throw new Error('未找到指定数据仓库，或令牌无权访问该私有仓（HTTP 404）。');
      throw new Error(`无法连接 GitHub API（状态码: ${conn.status || '网络中断'}）。`);
    }

    // Check remote vault metadata (salt + encrypted sentinel)
    const metaRes = await driver.readText(REMOTE_VAULT_META_PATH);
    let saltB64 = '';
    let verifier = null;
    let masterKey = null;
    let isNewVault = false;

    if (metaRes.status === 404) {
      // Initialize a brand-new encrypted vault in this data repo
      const saltBytes = RodCrypto.generateSalt(16);
      saltB64 = RodCrypto.toBase64(saltBytes);
      masterKey = await RodCrypto.deriveMasterKey(cleanPassphrase, saltBytes);
      verifier = await RodCrypto.encryptText(VERIFIER_SENTINEL, masterKey);

      const vaultMeta = {
        version: 2,
        salt: saltB64,
        verifier,
        createdAt: Date.now()
      };

      await driver.writeText(REMOTE_VAULT_META_PATH, JSON.stringify(vaultMeta, null, 2), {
        message: 'Initialize vault metadata'
      });
      isNewVault = true;
    } else if (metaRes.status === 200 && metaRes.content) {
      let parsedMeta;
      try {
        parsedMeta = JSON.parse(metaRes.content);
      } catch (_) {
        throw new Error('远端 vault-meta.json 格式损坏，无法解析。');
      }

      if (!parsedMeta?.salt || !parsedMeta?.verifier?.ciphertext || !parsedMeta?.verifier?.iv) {
        throw new Error('远端 vault-meta.json 缺少必要的盐值或校验信息。');
      }

      saltB64 = parsedMeta.salt;
      verifier = parsedMeta.verifier;
      const saltBytes = RodCrypto.fromBase64(saltB64);
      masterKey = await RodCrypto.deriveMasterKey(cleanPassphrase, saltBytes);

      const valid = await this._verifyMasterKey(masterKey, verifier);
      if (!valid) {
        throw new Error('个人主口令不正确，无法解密现有数据仓库。');
      }
    } else {
      throw new Error('读取远端数据仓元数据失败，请检查网络或分支名称。');
    }

    const config = {
      owner,
      repo,
      branch: cleanBranch,
      token: cleanToken,
      salt: saltB64,
      verifier,
      configuredAt: Date.now()
    };

    this._saveConfig(config);
    if (rememberKey) {
      await this._cacheMasterKey(masterKey);
    }

    if (this._telemetry) {
      this._telemetry.breadcrumb('onboarding', 'setup_complete', { isNewVault });
    }

    return { config, masterKey, isNewVault };
  }

  /**
   * Unlock an already-configured device using the personal master passphrase.
   * @param {string} passphrase
   * @param {{ rememberKey?: boolean }} [options]
   * @returns {Promise<{ config: Object, masterKey: CryptoKey }>}
   */
  async unlockWithPassphrase(passphrase, { rememberKey = true } = {}) {
    const config = this.getConfig();
    if (!config) {
      throw new Error('当前设备尚未配置数据仓库。');
    }

    const cleanPassphrase = String(passphrase || '');
    if (!cleanPassphrase) {
      throw new Error('请输入个人主口令。');
    }

    let { salt, verifier } = config;

    // Backfill salt/verifier from remote if missing locally
    if (!salt || !verifier) {
      const driver = new GitHubStorageDriver({
        owner: config.owner,
        repo: config.repo,
        token: config.token,
        branch: config.branch,
        telemetry: this._telemetry
      });
      const metaRes = await driver.readText(REMOTE_VAULT_META_PATH);
      if (metaRes.status === 200 && metaRes.content) {
        const parsedMeta = JSON.parse(metaRes.content);
        salt = parsedMeta.salt || '';
        verifier = parsedMeta.verifier || null;
        config.salt = salt;
        config.verifier = verifier;
        this._saveConfig(config);
      } else {
        throw new Error('未找到远端盐值元数据，请重新执行初始化配置。');
      }
    }

    const saltBytes = RodCrypto.fromBase64(salt);
    const masterKey = await RodCrypto.deriveMasterKey(cleanPassphrase, saltBytes);

    if (verifier) {
      const valid = await this._verifyMasterKey(masterKey, verifier);
      if (!valid) {
        throw new Error('个人主口令错误，请重试。');
      }
    }

    if (rememberKey) {
      await this._cacheMasterKey(masterKey);
    }

    return { config, masterKey };
  }

  /**
   * Attempt to restore an active unlocked session (config + cached non-extractable CryptoKey).
   * @returns {Promise<{ config: Object, masterKey: CryptoKey } | null>}
   */
  async tryRestoreSession() {
    const config = this.getConfig();
    if (!config) return null;

    try {
      const record = await this._storage.getDoc(LOCAL_MASTER_KEY_DOC);
      const cachedKey = record?.data;
      if (cachedKey && typeof CryptoKey !== 'undefined' && cachedKey instanceof CryptoKey) {
        return { config, masterKey: cachedKey };
      }
    } catch (_) {
      // Fallback to passphrase unlock prompt
    }

    return null;
  }

  /**
   * Lock the current session by removing the cached CryptoKey while retaining repo config.
   */
  async lockSession() {
    try {
      await this._storage.deleteDoc(LOCAL_MASTER_KEY_DOC);
    } catch (_) {
      // Ignore cleanup errors
    }
  }

  /**
   * Wipe both local repo configuration and cached CryptoKey (factory reset for this device).
   */
  async clearAllCredentials() {
    try {
      localStorage.removeItem(this._configKey);
    } catch (_) {
      // Ignore storage errors
    }
    await this.lockSession();
  }

  // =========================================================================
  // Encrypted Pairing String Export & Import
  // =========================================================================

  /**
   * Export a pairing string for another device.
   * When a 4~6+ char temporary PIN is supplied (recommended), encrypts config using PBKDF2 + AES-GCM.
   * Never includes the user's personal master passphrase.
   *
   * @param {string} [pin='']
   * @returns {Promise<{ pairingString: string, encrypted: boolean }>}
   */
  async exportPairingString(pin = '') {
    const config = this.getConfig();
    if (!config) {
      throw new Error('当前设备尚未完成配置，无法生成配对串。');
    }

    const payload = {
      v: 2,
      o: config.owner,
      r: config.repo,
      b: config.branch,
      t: config.token,
      s: config.salt,
      vr: config.verifier
    };

    const cleanPin = String(pin || '').trim();
    if (cleanPin.length > 0) {
      if (cleanPin.length < 4) {
        throw new Error('一次性配对保护口令至少需要 4 位字符。');
      }
      const pairSalt = RodCrypto.generateSalt(16);
      const pairKey = await RodCrypto.deriveMasterKey(cleanPin, pairSalt, PAIRING_PBKDF2_ITERATIONS);
      const { ciphertext, iv } = await RodCrypto.encryptJson(payload, pairKey);
      const envelope = {
        s: RodCrypto.toBase64(pairSalt),
        iv,
        d: ciphertext
      };
      const encoded = RodCrypto.toBase64(TEXT_ENCODER.encode(JSON.stringify(envelope)));
      return {
        pairingString: `${PAIRING_PREFIX_ENCRYPTED}${encoded}`,
        encrypted: true
      };
    }

    const encoded = RodCrypto.toBase64(TEXT_ENCODER.encode(JSON.stringify(payload)));
    return {
      pairingString: `${PAIRING_PREFIX_PLAIN}${encoded}`,
      encrypted: false
    };
  }

  /**
   * Inspect a pairing string to determine validity and whether a temporary PIN is required.
   * @param {string} rawString
   * @returns {{ valid: boolean, encrypted: boolean, error?: string }}
   */
  inspectPairingString(rawString) {
    const trimmed = String(rawString || '').trim();
    if (!trimmed) {
      return { valid: false, encrypted: false, error: '配对串为空。' };
    }
    if (trimmed.startsWith(PAIRING_PREFIX_ENCRYPTED)) {
      return { valid: true, encrypted: true };
    }
    if (trimmed.startsWith(PAIRING_PREFIX_PLAIN)) {
      return { valid: true, encrypted: false };
    }
    return { valid: false, encrypted: false, error: '配对串格式不受支持（需以 RODPAIR2E: 或 RODPAIR2P: 开头）。' };
  }

  /**
   * Import a pairing string (decrypting with temporary PIN if encrypted), verify connectivity,
   * and persist configuration locally. User will then unlock with their personal master passphrase.
   *
   * @param {string} rawString
   * @param {string} [pin='']
   * @returns {Promise<{ config: Object }>}
   */
  async importPairingString(rawString, pin = '') {
    const trimmed = String(rawString || '').trim();
    const info = this.inspectPairingString(trimmed);
    if (!info.valid) {
      throw new Error(info.error || '配对串无效。');
    }

    let payload;
    try {
      if (info.encrypted) {
        const cleanPin = String(pin || '').trim();
        if (!cleanPin) {
          throw new Error('该配对串受保护，请输入一次性配对口令。');
        }
        const b64Body = trimmed.slice(PAIRING_PREFIX_ENCRYPTED.length);
        const envelopeJson = TEXT_DECODER.decode(RodCrypto.fromBase64(b64Body));
        const envelope = JSON.parse(envelopeJson);
        const pairSalt = RodCrypto.fromBase64(envelope.s);
        const pairKey = await RodCrypto.deriveMasterKey(cleanPin, pairSalt, PAIRING_PBKDF2_ITERATIONS);
        payload = await RodCrypto.decryptJson(envelope.d, envelope.iv, pairKey);
      } else {
        const b64Body = trimmed.slice(PAIRING_PREFIX_PLAIN.length);
        const jsonStr = TEXT_DECODER.decode(RodCrypto.fromBase64(b64Body));
        payload = JSON.parse(jsonStr);
      }
    } catch (err) {
      if (err && err.name === 'OperationError') {
        throw new Error('一次性配对口令错误，解密失败。');
      }
      throw new Error(err?.message || '配对串解析或解密失败，请确认粘贴完整。');
    }

    if (!payload || !payload.o || !payload.r || !payload.t) {
      throw new Error('配对串缺少必要仓库或令牌字段。');
    }

    const config = {
      owner: String(payload.o),
      repo: String(payload.r),
      branch: String(payload.b || 'main'),
      token: String(payload.t),
      salt: String(payload.s || ''),
      verifier: payload.vr || null,
      configuredAt: Date.now()
    };

    // Verify token & repo connectivity before saving
    const driver = new GitHubStorageDriver({
      owner: config.owner,
      repo: config.repo,
      token: config.token,
      branch: config.branch,
      telemetry: this._telemetry
    });
    const conn = await driver.verifyConnection();
    if (!conn.ok) {
      throw new Error(`配对配置校验失败：无法访问数据仓库（HTTP ${conn.status || '网络异常'}）。`);
    }

    this._saveConfig(config);
    await this.lockSession();

    if (this._telemetry) {
      this._telemetry.breadcrumb('onboarding', 'pairing_imported', { encrypted: info.encrypted });
    }

    return { config };
  }

  // =========================================================================
  // Native BarcodeDetector Helpers (Zero-Dependency QR Scanning Support)
  // =========================================================================

  /**
   * Check whether browser runtime natively supports BarcodeDetector for QR codes.
   * @returns {boolean}
   */
  static isBarcodeDetectorSupported() {
    return typeof window !== 'undefined' && typeof window.BarcodeDetector === 'function';
  }

  /**
   * Detect a QR code from an ImageBitmap, HTMLVideoElement, or HTMLCanvasElement.
   * @param {CanvasImageSource} imageSource
   * @returns {Promise<string | null>}
   */
  static async detectQrInSource(imageSource) {
    if (!OnboardingPairingManager.isBarcodeDetectorSupported()) {
      return null;
    }
    try {
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const codes = await detector.detect(imageSource);
      if (Array.isArray(codes) && codes.length > 0 && codes[0].rawValue) {
        return String(codes[0].rawValue);
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  // =========================================================================
  // Internal Crypto Helpers
  // =========================================================================

  /** @private */
  async _verifyMasterKey(masterKey, verifier) {
    try {
      const plain = await RodCrypto.decryptText(verifier.ciphertext, verifier.iv, masterKey);
      return plain === VERIFIER_SENTINEL;
    } catch (_) {
      return false;
    }
  }

  /** @private */
  async _cacheMasterKey(masterKey) {
    try {
      await this._storage.putDoc(LOCAL_MASTER_KEY_DOC, {
        data: masterKey,
        dirty: false,
        localUpdatedAt: Date.now()
      });
    } catch (_) {
      // Non-fatal: some restricted runtimes may reject storing CryptoKey in IDB
    }
  }
}