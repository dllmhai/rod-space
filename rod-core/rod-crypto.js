/**
 * RoD-CommKit v2.0 - Native Web Crypto End-to-End Encryption Engine
 * Domain-agnostic envelope encryption primitives (0 external dependencies).
 *
 * Security invariants:
 * - Master key derived via PBKDF2-SHA256 (default 310,000 iterations), non-extractable
 * - Container keys generated as random AES-GCM 256-bit keys and wrapped with master key
 * - Every encryption operation generates a fresh 96-bit (12-byte) random IV
 * - Chunked Base64 encoding to prevent call-stack overflow on multi-megabyte buffers
 */

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const BASE64_CHUNK_SIZE = 0x8000; // 32 KB per chunk to avoid apply/spread stack overflow

export class RodCrypto {
  /**
   * Ensure Web Crypto SubtleCrypto is available (requires HTTPS or localhost).
   * @private
   * @returns {SubtleCrypto}
   */
  static _getSubtle() {
    if (typeof crypto === 'undefined' || !crypto.subtle) {
      throw new Error(
        'Web Crypto SubtleCrypto is unavailable. Ensure the app runs in a Secure Context (HTTPS or localhost).'
      );
    }
    return crypto.subtle;
  }

  /**
   * Normalize ArrayBuffer or TypedArray into a Uint8Array view without copying underlying data.
   * @private
   * @param {ArrayBuffer | ArrayBufferView} input
   * @returns {Uint8Array}
   */
  static _toUint8Array(input) {
    if (input instanceof Uint8Array) return input;
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) {
      return new Uint8Array(input);
    }
    throw new TypeError('Expected ArrayBuffer or ArrayBufferView.');
  }

  /**
   * Generate cryptographically secure random salt bytes.
   * @param {number} [byteLength=16]
   * @returns {Uint8Array}
   */
  static generateSalt(byteLength = 16) {
    const salt = new Uint8Array(byteLength);
    crypto.getRandomValues(salt);
    return salt;
  }

  /**
   * Generate cryptographically secure random IV bytes (96-bit standard for AES-GCM).
   * @param {number} [byteLength=12]
   * @returns {Uint8Array}
   */
  static generateIv(byteLength = 12) {
    const iv = new Uint8Array(byteLength);
    crypto.getRandomValues(iv);
    return iv;
  }

  /**
   * Derive a non-extractable AES-GCM 256-bit master key from a passphrase and salt.
   * @param {string} passphrase
   * @param {Uint8Array | ArrayBuffer} salt
   * @param {number} [iterations=310000]
   * @returns {Promise<CryptoKey>}
   */
  static async deriveMasterKey(passphrase, salt, iterations = 310000) {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new TypeError('Passphrase must be a non-empty string.');
    }

    const subtle = this._getSubtle();
    const saltBytes = this._toUint8Array(salt);
    const keyMaterial = await subtle.importKey(
      'raw',
      TEXT_ENCODER.encode(passphrase),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );

    return subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt']
    );
  }

  /**
   * Generate a random AES-GCM 256-bit container key (extractable so it can be wrapped).
   * @returns {Promise<CryptoKey>}
   */
  static async generateContainerKey() {
    const subtle = this._getSubtle();
    return subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );
  }

  /**
   * Wrap a container key using a wrapping key (e.g., master key) via AES-GCM.
   * @param {CryptoKey} targetKey
   * @param {CryptoKey} wrappingKey
   * @returns {Promise<{ wrappedKey: string, iv: string }>}
   */
  static async wrapKey(targetKey, wrappingKey) {
    const subtle = this._getSubtle();
    const iv = this.generateIv(12);
    const wrappedBuffer = await subtle.wrapKey(
      'raw',
      targetKey,
      wrappingKey,
      { name: 'AES-GCM', iv }
    );

    return {
      wrappedKey: this.toBase64(wrappedBuffer),
      iv: this.toBase64(iv)
    };
  }

  /**
   * Unwrap a Base64-encoded wrapped container key.
   * @param {string} wrappedKeyB64
   * @param {string} ivB64
   * @param {CryptoKey} unwrappingKey
   * @param {boolean} [extractable=false]
   * @returns {Promise<CryptoKey>}
   */
  static async unwrapKey(wrappedKeyB64, ivB64, unwrappingKey, extractable = false) {
    const subtle = this._getSubtle();
    const wrappedBytes = this.fromBase64(wrappedKeyB64);
    const iv = this.fromBase64(ivB64);

    return subtle.unwrapKey(
      'raw',
      wrappedBytes,
      unwrappingKey,
      { name: 'AES-GCM', iv },
      { name: 'AES-GCM', length: 256 },
      extractable,
      ['encrypt', 'decrypt']
    );
  }

  /**
   * Encrypt raw binary data with AES-GCM 256 and a fresh 96-bit IV.
   * @param {ArrayBuffer | ArrayBufferView} plainBuffer
   * @param {CryptoKey} key
   * @returns {Promise<{ cipherBuffer: ArrayBuffer, iv: string }>}
   */
  static async encryptBytes(plainBuffer, key) {
    const subtle = this._getSubtle();
    const plainBytes = this._toUint8Array(plainBuffer);
    const iv = this.generateIv(12);
    const cipherBuffer = await subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      plainBytes
    );

    return {
      cipherBuffer,
      iv: this.toBase64(iv)
    };
  }

  /**
   * Decrypt raw binary data encrypted with AES-GCM 256.
   * @param {ArrayBuffer | ArrayBufferView} cipherBuffer
   * @param {string} ivB64
   * @param {CryptoKey} key
   * @returns {Promise<ArrayBuffer>}
   */
  static async decryptBytes(cipherBuffer, ivB64, key) {
    const subtle = this._getSubtle();
    const cipherBytes = this._toUint8Array(cipherBuffer);
    const iv = this.fromBase64(ivB64);

    return subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      cipherBytes
    );
  }

  /**
   * Encrypt a UTF-8 string into Base64 ciphertext + Base64 IV.
   * @param {string} plaintext
   * @param {CryptoKey} key
   * @returns {Promise<{ ciphertext: string, iv: string }>}
   */
  static async encryptText(plaintext, key) {
    const plainBytes = TEXT_ENCODER.encode(String(plaintext));
    const { cipherBuffer, iv } = await this.encryptBytes(plainBytes, key);
    return {
      ciphertext: this.toBase64(cipherBuffer),
      iv
    };
  }

  /**
   * Decrypt Base64 ciphertext back into a UTF-8 string.
   * @param {string} ciphertextB64
   * @param {string} ivB64
   * @param {CryptoKey} key
   * @returns {Promise<string>}
   */
  static async decryptText(ciphertextB64, ivB64, key) {
    const cipherBytes = this.fromBase64(ciphertextB64);
    const plainBuffer = await this.decryptBytes(cipherBytes, ivB64, key);
    return TEXT_DECODER.decode(plainBuffer);
  }

  /**
   * Encrypt a JSON-serializable value into Base64 ciphertext + Base64 IV.
   * @param {any} data
   * @param {CryptoKey} key
   * @returns {Promise<{ ciphertext: string, iv: string }>}
   */
  static async encryptJson(data, key) {
    return this.encryptText(JSON.stringify(data), key);
  }

  /**
   * Decrypt Base64 ciphertext and parse JSON.
   * @param {string} ciphertextB64
   * @param {string} ivB64
   * @param {CryptoKey} key
   * @returns {Promise<any>}
   */
  static async decryptJson(ciphertextB64, ivB64, key) {
    const jsonText = await this.decryptText(ciphertextB64, ivB64, key);
    return JSON.parse(jsonText);
  }

  /**
   * Encode ArrayBuffer or TypedArray to standard Base64 string safely (stack-safe for large files).
   * @param {ArrayBuffer | ArrayBufferView} bytes
   * @returns {string}
   */
  static toBase64(bytes) {
    const view = this._toUint8Array(bytes);
    if (view.byteLength === 0) return '';

    const chunks = [];
    for (let offset = 0; offset < view.byteLength; offset += BASE64_CHUNK_SIZE) {
      const slice = view.subarray(offset, offset + BASE64_CHUNK_SIZE);
      chunks.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(chunks.join(''));
  }

  /**
   * Decode standard Base64 string (ignoring whitespace/newlines) to Uint8Array.
   * @param {string} b64
   * @returns {Uint8Array}
   */
  static fromBase64(b64) {
    if (typeof b64 !== 'string') {
      throw new TypeError('Expected Base64 string.');
    }
    const cleaned = b64.replace(/\s+/g, '');
    if (cleaned.length === 0) return new Uint8Array(0);

    const binary = atob(cleaned);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
}