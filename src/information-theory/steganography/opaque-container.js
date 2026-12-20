/**
 * Opaque Zero-Length Container Framing (Format v4).
 *
 * Implements true plausible-deniability steganographic framing:
 * - NO length headers, version flags, or magic bytes in the carrier.
 * - Carrier holds only: [Salt: 16 bytes] || [AES-256-GCM Ciphertext: Bucket Size B + 16 bytes tag].
 * - Real payload length, deflated content, and CSPRNG padding are sealed inside the ciphertext.
 * - Unencrypted bits in the carrier are mathematically indistinguishable from random noise.
 */
import { deriveEnvelopeKeysV41, deriveStegoKeysV41 } from '../cryptography/kdf-chain.js';
import { deflate, inflate } from '../../utils/compression.js';
import { getCrypto } from '../cryptography/crypto-provider.js';
import { deriveCommitmentTag, COMMITMENT_TAG_BYTES } from '../cryptography/aes-gcm.js';
import { constantTimeEqual } from '../cryptography/crypto-provider.js';
export { COMMITMENT_TAG_BYTES } from '../cryptography/aes-gcm.js';

export const STANDARD_BUCKETS = [
    256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576
];

export const SALT_BYTES = 16;

/**
 * AAD binding for opaque wires: [format version 4][bucketSize: uint32 BE].
 * Reconstructible at unseal time from the wire length, so a wire cannot be
 * re-wrapped in a different bucket without failing authentication.
 *
 * @param {number} bucketSize
 * @returns {Uint8Array} 5-byte AAD
 */
export function opaqueAad(bucketSize) {
    const aad = new Uint8Array(5);
    aad[0] = 4;
    new DataView(aad.buffer).setUint32(1, bucketSize >>> 0, false);
    return aad;
}
export const TAG_BYTES = 16;
export const LENGTH_HEADER_BYTES = 4;
// Wire layout: [salt 16B] || [ciphertext incl. GCM tag] || [commitment 32B]
export const COMPRESSED_FLAG = 0x80000000 >>> 0;

/**
 * Finds the smallest standard capacity bucket that fits the given payload.
 *
 * @param {number} dataLength
 * @returns {number} Bucket size in bytes
 */
export function selectBucketSize(dataLength) {
    const minNeeded = dataLength + LENGTH_HEADER_BYTES;
    for (const b of STANDARD_BUCKETS) {
        if (b >= minNeeded) return b;
    }
    // For large payloads, align up to 64KB boundary
    return Math.ceil(minNeeded / 65536) * 65536;
}

/**
 * Frames and pads payload into a fixed bucket boundary.
 * Structure: [uint32 BE compressedLen] || [compressedData] || [CSPRNG random padding]
 *
 * @param {Uint8Array} payload
 * @param {number} bucketSize
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function packFramedPayload(payload, bucketSize) {
    if (!(payload instanceof Uint8Array)) {
        return [null, new Error('opaque-container: payload must be a Uint8Array')];
    }
    if (!Number.isInteger(bucketSize) || bucketSize < LENGTH_HEADER_BYTES) {
        return [null, new Error('opaque-container: invalid bucket size')];
    }

    const [compressed, compErr] = await deflate(payload);
    let storeData;
    let isCompressed = false;
    let storedLen = payload.length;

    // Only compress if it genuinely saves space; otherwise store uncompressed to avoid 5-byte Deflate expansion
    if (!compErr && compressed && compressed.length < payload.length) {
        storeData = compressed;
        isCompressed = true;
        storedLen = compressed.length;
    } else {
        storeData = payload;
        isCompressed = false;
        storedLen = payload.length;
    }

    if (storedLen + LENGTH_HEADER_BYTES > bucketSize) {
        return [null, new Error(
            `opaque-container: payload (${storedLen + LENGTH_HEADER_BYTES}B) exceeds bucket size (${bucketSize}B)`
        )];
    }

    const frame = new Uint8Array(bucketSize);
    const headerVal = ((isCompressed ? COMPRESSED_FLAG : 0) | storedLen) >>> 0;
    new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(0, headerVal, false);
    frame.set(storeData, LENGTH_HEADER_BYTES);

    // Fill remaining padding with CSPRNG bytes so padding is indistinguishable from random data
    const padStart = LENGTH_HEADER_BYTES + storedLen;
    const padLen = bucketSize - padStart;
    if (padLen > 0) {
        const [cryptoObj, cryptoErr] = getCrypto();
        if (cryptoErr || !cryptoObj) {
            return [null, cryptoErr || new Error('opaque-container: crypto provider unavailable')];
        }
        const MAX_CHUNK = 65536;
        for (let offset = 0; offset < padLen; offset += MAX_CHUNK) {
            const chunkSize = Math.min(MAX_CHUNK, padLen - offset);
            cryptoObj.getRandomValues(frame.subarray(padStart + offset, padStart + offset + chunkSize));
        }
    }

    return [frame, null];
}

/**
 * Unpacks framed plaintext, verifies length, and inflates original payload.
 *
 * @param {Uint8Array} plaintext
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function unpackFramedPayload(plaintext) {
    if (!(plaintext instanceof Uint8Array) || plaintext.length < LENGTH_HEADER_BYTES) {
        return [null, new Error('opaque-container: plaintext too short to unpack')];
    }

    const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
    const headerVal = view.getUint32(0, false);
    const isCompressed = (headerVal & COMPRESSED_FLAG) !== 0;
    const payloadLen = headerVal & 0x7FFFFFFF;

    if (payloadLen > plaintext.length - LENGTH_HEADER_BYTES) {
        return [null, new Error('opaque-container: corrupted length framing')];
    }

    const payloadSlice = plaintext.subarray(LENGTH_HEADER_BYTES, LENGTH_HEADER_BYTES + payloadLen);
    if (isCompressed) {
        return inflate(payloadSlice);
    } else {
        return [payloadSlice, null];
    }
}

/**
 * Seals payload into an opaque wire envelope using Argon2id and AES-256-GCM.
 * Output: [Salt: 16B] || [Ciphertext + Tag: bucketSize + 16B]
 *
 * @param {Uint8Array} payload - Secret data
 * @param {string|Uint8Array} password - Master password
 * @param {Object} [options] - { bucketSize?, kdfOpts? }
 * @returns {Promise<[Uint8Array|null, Error|null]>} Wire bytes tuple
 */
export async function sealOpaque(payload, password, options = {}) {
    if (!(payload instanceof Uint8Array)) {
        return [null, new Error('opaque-container: payload must be a Uint8Array')];
    }
    if (options.bucketSize !== undefined && (!Number.isInteger(options.bucketSize) || options.bucketSize < LENGTH_HEADER_BYTES)) {
        return [null, new Error('opaque-container: invalid bucket size')];
    }
    const [cryptoObj, cryptoErr] = getCrypto();
    if (cryptoErr) return [null, cryptoErr];

    const salt = new Uint8Array(SALT_BYTES);
    cryptoObj.getRandomValues(salt);

    let keys;
    if (options.masterKey) {
        const [envKeys, envErr] = await deriveEnvelopeKeysV41(options.masterKey, salt);
        if (envErr) return [null, envErr];
        keys = envKeys;
    } else if (options.carrierSalt) {
        const [stegoKeys, kdfErr] = await deriveStegoKeysV41(password, options.carrierSalt, salt, options.kdfOpts);
        if (kdfErr) return [null, kdfErr];
        keys = stegoKeys;
    } else {
        return [null, new Error('opaque-container: options.masterKey or options.carrierSalt is required')];
    }

    const bucketSize = options.bucketSize || selectBucketSize(payload.length);
    const [framed, packErr] = await packFramedPayload(payload, bucketSize);
    if (packErr) return [null, packErr];

    try {
        const cryptoKey = await cryptoObj.subtle.importKey(
            'raw',
            /** @type {any} */ (keys.aesKey),
            { name: 'AES-GCM' },
            false,
            ['encrypt']
        );

        const ciphertextBuffer = await cryptoObj.subtle.encrypt(
            { name: 'AES-GCM', iv: /** @type {any} */ (keys.aesIV), additionalData: /** @type {any} */ (opaqueAad(bucketSize)) },
            cryptoKey,
            /** @type {any} */ (framed)
        );

        const ciphertext = new Uint8Array(ciphertextBuffer);
        const [commitment, commitErr] = await deriveCommitmentTag(/** @type {Uint8Array} */ (keys.aesKey));
        if (commitErr || !commitment) return [null, commitErr || new Error('opaque-container: commitment derivation failed')];

        const wire = new Uint8Array(SALT_BYTES + ciphertext.length + COMMITMENT_TAG_BYTES);
        wire.set(salt, 0);
        wire.set(ciphertext, SALT_BYTES);
        wire.set(commitment, SALT_BYTES + ciphertext.length);

        return [wire, null];
    } catch (e) {
        return [null, e instanceof Error ? e : new Error(String(e))];
    }
}

/**
 * Decrypts and unpacks ciphertext using pre-derived cryptographic keys.
 * The key commitment tag is verified (fixed-time) before decryption.
 *
 * @param {Uint8Array} ciphertext - Ciphertext with GCM tag
 * @param {{aesKey: Uint8Array, aesIV: Uint8Array}} keys
 * @param {Uint8Array} commitment - Required 32-byte commitment tag
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function unsealWithKeys(ciphertext, keys, commitment) {
    if (!(commitment instanceof Uint8Array) || commitment.length !== COMMITMENT_TAG_BYTES) {
        return [null, new Error('opaque-container: missing or malformed commitment tag')];
    }
    const [expected, commitErr] = await deriveCommitmentTag(/** @type {Uint8Array} */ (keys.aesKey));
    if (commitErr || !expected) return [null, commitErr || new Error('opaque-container: commitment derivation failed')];
    if (!constantTimeEqual(expected, commitment)) {
        return [null, new Error('opaque-container: key commitment mismatch')];
    }

    const [cryptoObj, cryptoErr] = getCrypto();
    if (cryptoErr) return [null, cryptoErr];

    try {
        const cryptoKey = await cryptoObj.subtle.importKey(
            'raw',
            /** @type {any} */ (keys.aesKey),
            { name: 'AES-GCM' },
            false,
            ['decrypt']
        );

        const decryptedBuffer = await cryptoObj.subtle.decrypt(
            { name: 'AES-GCM', iv: /** @type {any} */ (keys.aesIV), additionalData: /** @type {any} */ (opaqueAad(ciphertext.length - TAG_BYTES)) },
            cryptoKey,
            /** @type {any} */ (ciphertext)
        );

        const plaintext = new Uint8Array(decryptedBuffer);
        return unpackFramedPayload(plaintext);
    } catch (e) {
        return [null, new Error('opaque-container: authentication failed or wrong password')];
    }
}

/**
 * Unseals an opaque wire envelope back to original payload.
 *
 * @param {Uint8Array} wire - Wire bytes ([salt(16)][ciphertext])
 * @param {string|Uint8Array} password - Master password
 * @param {Object} [options] - { kdfOpts? }
 * @returns {Promise<[Uint8Array|null, Error|null]>} Decrypted payload tuple
 */
export async function unsealOpaque(wire, password, options = {}) {
    if (!(wire instanceof Uint8Array) || wire.length < SALT_BYTES + LENGTH_HEADER_BYTES + TAG_BYTES + COMMITMENT_TAG_BYTES) {
        return [null, new Error('opaque-container: wire data too short')];
    }

    const salt = wire.subarray(0, SALT_BYTES);
    const ciphertext = wire.subarray(SALT_BYTES, wire.length - COMMITMENT_TAG_BYTES);
    const commitment = wire.subarray(wire.length - COMMITMENT_TAG_BYTES);

    let keys;
    if (options.masterKey) {
        const [envKeys, envErr] = await deriveEnvelopeKeysV41(options.masterKey, salt);
        if (envErr) return [null, envErr];
        keys = envKeys;
    } else if (options.carrierSalt) {
        const [stegoKeys, kdfErr] = await deriveStegoKeysV41(password, options.carrierSalt, salt, options.kdfOpts);
        if (kdfErr) return [null, kdfErr];
        keys = stegoKeys;
    } else {
        return [null, new Error('opaque-container: options.masterKey or options.carrierSalt is required')];
    }

    return unsealWithKeys(ciphertext, keys, commitment);
}
