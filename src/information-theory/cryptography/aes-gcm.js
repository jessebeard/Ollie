/**
 * Encryption - AES-256-GCM with key commitment.
 *
 * Keys are raw 32-byte Uint8Arrays (never CryptoKey handles) so commitment
 * tags can be derived from the key material via HKDF. Every encryption
 * appends a 32-byte commitment tag, HKDF-Expand(key, COMMITMENT_INFO, 32),
 * and every decryption verifies it (fixed-time) before touching GCM.
 * AES-GCM is not key-committing on its own: without the tag, one
 * ciphertext can decrypt validly under two distinct keys.
 */
import { getCrypto, constantTimeEqual } from './crypto-provider.js';
import { hkdfExpand } from './kdf-chain.js';

export const COMMITMENT_INFO = 'ollie/v4.1/commitment';
export const COMMITMENT_TAG_BYTES = 32;
export const AES_KEY_BYTES = 32;

export async function deriveCommitmentTag(keyBytes) {
    return hkdfExpand(keyBytes, COMMITMENT_INFO, COMMITMENT_TAG_BYTES);
}

export class Encryption {

    static IV_LENGTH = 12;

    /**
     * @param {Uint8Array} keyBytes
     * @returns {Promise<[CryptoKey|null, Error|null]>}
     */
    static async _importKey(keyBytes) {
        const [cryptoObj, cryptoErr] = getCrypto();
        if (cryptoErr) return [null, cryptoErr];
        try {
            const key = await cryptoObj.subtle.importKey(
                'raw',
                /** @type {BufferSource} */ (keyBytes),
                { name: 'AES-GCM' },
                false,
                ['encrypt', 'decrypt']
            );
            return [key, null];
        } catch (e) {
            return [null, e instanceof Error ? e : new Error(String(e))];
        }
    }

    /**
     * Encrypts data using AES-256-GCM and returns the key commitment tag.
     *
     * @param {Uint8Array} data - Data to encrypt
     * @param {Uint8Array} keyBytes - Raw 32-byte AES-256 key material
     * @param {Object} [options]
     * @param {Uint8Array} [options.additionalData] - Extra authenticated (non-encrypted) binding data
     * @returns {Promise<[{ciphertext: ArrayBuffer, iv: Uint8Array, commitment: Uint8Array}, Error|null]>}
     */
    static async encrypt(data, keyBytes, options = {}) {
        try {
            if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== AES_KEY_BYTES) {
                return [null, new Error(`AES-GCM key must be exactly ${AES_KEY_BYTES} bytes`)];
            }
            const [cryptoObj, cryptoErr] = getCrypto();
            if (cryptoErr) return [null, cryptoErr];

            const [commitment, commitErr] = await deriveCommitmentTag(keyBytes);
            if (commitErr || !commitment) return [null, commitErr || new Error('commitment derivation failed')];

            const iv = new Uint8Array(this.IV_LENGTH);
            cryptoObj.getRandomValues(iv);

            const params = { name: 'AES-GCM', iv };
            if (options.additionalData) {
                params.additionalData = options.additionalData;
            }

            const [key, keyErr] = await this._importKey(keyBytes);
            if (keyErr) return [null, keyErr];

            const ciphertext = await cryptoObj.subtle.encrypt(params, key, /** @type {BufferSource} */ (data));

            return [{ ciphertext, iv, commitment }, null];
        } catch (e) {
            return [null, e];
        }
    }

    /**
     * Verifies the key commitment tag, then decrypts with AES-256-GCM.
     * The commitment tag is mandatory: a missing, wrong-length, or
     * mismatching tag fails closed before any decryption is attempted.
     *
     * @param {ArrayBuffer|Uint8Array} ciphertext - Encrypted data (including tag)
     * @param {Uint8Array} keyBytes - Raw 32-byte AES-256 key material
     * @param {Uint8Array} iv - Initialization Vector (exactly 12 bytes)
     * @param {Object} [options]
     * @param {Uint8Array} [options.additionalData] - Must match the encryption-time binding data
     * @param {Uint8Array} [options.commitment] - Required 32-byte commitment tag from encrypt()
     * @returns {Promise<[Uint8Array|null, Error|null]>} Decrypted data tuple
     */
    static async decrypt(ciphertext, keyBytes, iv, options = {}) {
        try {
            if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== AES_KEY_BYTES) {
                return [null, new Error(`AES-GCM key must be exactly ${AES_KEY_BYTES} bytes`)];
            }
            if (!(iv instanceof Uint8Array) || iv.length !== this.IV_LENGTH) {
                return [null, new Error(`AES-GCM IV must be exactly ${this.IV_LENGTH} bytes`)];
            }
            const cipherBytes = ciphertext instanceof Uint8Array
                ? ciphertext
                : (ciphertext instanceof ArrayBuffer ? new Uint8Array(ciphertext) : null);
            if (!cipherBytes || cipherBytes.length < 16) {
                return [null, new Error('AES-GCM ciphertext must be at least 16 bytes (authentication tag)')];
            }
            if (!(options.commitment instanceof Uint8Array) || options.commitment.length !== COMMITMENT_TAG_BYTES) {
                return [null, new Error('AES-GCM decryption requires a 32-byte commitment tag')];
            }

            // Commitment first, fixed-time: never decrypt a ciphertext whose
            // key commitment does not match the supplied key.
            const [expected, commitErr] = await deriveCommitmentTag(keyBytes);
            if (commitErr || !expected) return [null, commitErr || new Error('commitment derivation failed')];
            if (!constantTimeEqual(expected, options.commitment)) {
                return [null, new Error('AES-GCM key commitment mismatch: wrong key or tampered ciphertext')];
            }

            const [cryptoObj, cryptoErr] = getCrypto();
            if (cryptoErr) return [null, cryptoErr];

            const params = { name: 'AES-GCM', iv };
            if (options.additionalData) {
                params.additionalData = options.additionalData;
            }

            const [key, keyErr] = await this._importKey(keyBytes);
            if (keyErr) return [null, keyErr];

            const decrypted = await cryptoObj.subtle.decrypt(params, key, /** @type {BufferSource} */ (cipherBytes));

            return [new Uint8Array(decrypted), null];
        } catch (e) {
            return [null, e];
        }
    }
}
