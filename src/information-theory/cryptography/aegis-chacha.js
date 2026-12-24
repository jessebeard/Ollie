/**
 * AEGIS-DCT ChaCha20 / ChaCha20-Poly1305 — spec §3.3, §4.2.
 *
 * Split by what the vendored libsodium build exports:
 *   - AEAD: `crypto_aead_chacha20poly1305_ietf_*` from vendored libsodium.js
 *     (WASM), async behind a singleton `sodium.ready` promise.
 *   - DRBG keystream: pure-JS RFC 8439 ChaCha20 block function (the vendored
 *     build exports no raw `crypto_stream_chacha20_ietf_*` API). Cross-
 *     validated against libsodium AEAD, which encrypts from counter 1.
 *
 * DRBG conventions (FROZEN — pinned by parity vectors; the Rust port
 * must reproduce these exactly):
 *   - Initial block counter is 0 for every DRBG draw (AEAD encryption,
 *     by contrast, starts at counter 1 after the Poly1305 key block).
 *   - Nonce = three little-endian u32: (domainTag, modeZ, tupleIndex).
 *   - Byte-aligned stream consumption: signs first, packed MSB-first
 *     into ceil(L/8) bytes (bit 1 -> +1.0, bit 0 -> -1.0); the dither
 *     u32 little-endian follows at byte offset ceil(L/8) — i.e. offset 1
 *     for Pass A (L=4) and offset 1 for Pass B (L=8) sign draws.
 *     (Spec §3.3 defines the sign and dither draws but not their stream
 *     order; this order is fixed here.)
 *
 * All predictable failures return [null, Error]; AEAD authentication
 * failures carry `err.code = ERR_AEAD_TAG_MISMATCH`.
 *
 * @module information-theory/cryptography/aegis-chacha
 */
import sodium from '../../vendor/libsodium/libsodium-wrappers.mjs';
import { ERR_AEAD_TAG_MISMATCH } from '../../algebraic/discrete-cosine/aegis-constants.js';

let readyPromise = null;

/**
 * Resolves once the vendored libsodium WASM module is initialized.
 * Singleton: the underlying promise is created at most once.
 *
 * @returns {Promise<unknown>}
 */
export function ensureSodiumReady() {
    if (!readyPromise) readyPromise = sodium.ready;
    return readyPromise;
}

function validateKeyNonce(key, nonce) {
    if (!(key instanceof Uint8Array) || key.length !== 32) {
        return new Error('aegis-chacha: key must be a 32-byte Uint8Array');
    }
    if (!(nonce instanceof Uint8Array) || nonce.length !== 12) {
        return new Error('aegis-chacha: nonce must be a 12-byte Uint8Array');
    }
    return null;
}

/**
 * ChaCha20-Poly1305 (IETF) encryption via vendored libsodium. Returns
 * ciphertext || 16-byte Poly1305 tag (spec §4.2 ciphertextWithTag layout).
 *
 * @param {Uint8Array} key - 32-byte key
 * @param {Uint8Array} nonce - 12-byte nonce
 * @param {Uint8Array} aad - Additional authenticated data
 * @param {Uint8Array} plaintext - Plaintext bytes
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function chacha20Poly1305Encrypt(key, nonce, aad, plaintext) {
    const keyErr = validateKeyNonce(key, nonce);
    if (keyErr) return [null, keyErr];
    if (!(aad instanceof Uint8Array) || !(plaintext instanceof Uint8Array)) {
        return [null, new Error('aegis-chacha: aad and plaintext must be Uint8Array')];
    }
    try {
        await ensureSodiumReady();
        const { ciphertext, mac } = sodium.crypto_aead_chacha20poly1305_ietf_encrypt_detached(
            plaintext, aad, null, nonce, key
        );
        const out = new Uint8Array(ciphertext.length + mac.length);
        out.set(ciphertext);
        out.set(mac, ciphertext.length);
        return [out, null];
    } catch (e) {
        return [null, e instanceof Error ? e : new Error(String(e))];
    }
}

/**
 * ChaCha20-Poly1305 (IETF) decryption via vendored libsodium. Input is
 * ciphertext || 16-byte tag; authentication failure returns
 * [null, Error] with `err.code = ERR_AEAD_TAG_MISMATCH` (fail closed).
 *
 * @param {Uint8Array} key - 32-byte key
 * @param {Uint8Array} nonce - 12-byte nonce
 * @param {Uint8Array} aad - Additional authenticated data
 * @param {Uint8Array} ciphertextWithTag - Ciphertext followed by 16-byte tag
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function chacha20Poly1305Decrypt(key, nonce, aad, ciphertextWithTag) {
    const keyErr = validateKeyNonce(key, nonce);
    if (keyErr) return [null, keyErr];
    if (!(aad instanceof Uint8Array) || !(ciphertextWithTag instanceof Uint8Array) || ciphertextWithTag.length < 16) {
        return [null, new Error('aegis-chacha: ciphertextWithTag must be a Uint8Array of at least 16 bytes')];
    }
    try {
        await ensureSodiumReady();
        const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
        const mac = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
        const plaintext = sodium.crypto_aead_chacha20poly1305_ietf_decrypt_detached(
            null, ciphertext, mac, aad, nonce, key
        );
        return [plaintext, null];
    } catch (e) {
        const err = /** @type {Error & {code?: string}} */ (new Error(`aegis-chacha: AEAD authentication failed (${e instanceof Error ? e.message : String(e)})`));
        err.code = ERR_AEAD_TAG_MISMATCH;
        return [null, err];
    }
}

// ---------------------------------------------------------------------------
// Pure-JS ChaCha20 block function (RFC 8439 §2.3)
// ---------------------------------------------------------------------------

const CONSTANTS = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]; // "expand 32-byte k"

function rotl32(v, n) {
    return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(x, a, b, c, d) {
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl32(x[d] ^ x[a], 16);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl32(x[b] ^ x[c], 12);
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl32(x[d] ^ x[a], 8);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl32(x[b] ^ x[c], 7);
}

function load32LE(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/**
 * Computes one 64-byte ChaCha20 block (RFC 8439 §2.3).
 *
 * @param {Uint8Array} key - 32-byte key
 * @param {number} counter - 32-bit block counter (0..2^32-1)
 * @param {Uint8Array} nonce - 12-byte nonce
 * @returns {Uint8Array} 64-byte keystream block
 */
export function chacha20Block(key, counter, nonce) {
    const keyErr = validateKeyNonce(key, nonce);
    if (keyErr) throw keyErr;
    if (!Number.isInteger(counter) || counter < 0 || counter > 0xFFFFFFFF) {
        throw new RangeError(`chacha20Block: counter must be a u32, got ${counter}`);
    }
    const state = new Uint32Array(16);
    state.set(CONSTANTS, 0);
    for (let i = 0; i < 8; i++) state[4 + i] = load32LE(key, i * 4);
    state[12] = counter >>> 0;
    for (let i = 0; i < 3; i++) state[13 + i] = load32LE(nonce, i * 4);

    const working = state.slice();
    for (let round = 0; round < 10; round++) {
        quarterRound(working, 0, 4, 8, 12);
        quarterRound(working, 1, 5, 9, 13);
        quarterRound(working, 2, 6, 10, 14);
        quarterRound(working, 3, 7, 11, 15);
        quarterRound(working, 0, 5, 10, 15);
        quarterRound(working, 1, 6, 11, 12);
        quarterRound(working, 2, 7, 8, 13);
        quarterRound(working, 3, 4, 9, 14);
    }
    const out = new Uint8Array(64);
    for (let i = 0; i < 16; i++) {
        const v = (working[i] + state[i]) >>> 0;
        out[i * 4] = v & 0xFF;
        out[i * 4 + 1] = (v >>> 8) & 0xFF;
        out[i * 4 + 2] = (v >>> 16) & 0xFF;
        out[i * 4 + 3] = (v >>> 24) & 0xFF;
    }
    return out;
}

/**
 * Generates `length` bytes of ChaCha20 keystream starting at `initialCounter`.
 *
 * @param {Uint8Array} key - 32-byte key
 * @param {Uint8Array} nonce - 12-byte nonce
 * @param {number} length - Bytes of keystream to generate (>= 0)
 * @param {number} [initialCounter=0] - Starting block counter
 * @returns {Uint8Array} Keystream bytes
 */
export function chacha20Keystream(key, nonce, length, initialCounter = 0) {
    const keyErr = validateKeyNonce(key, nonce);
    if (keyErr) throw keyErr;
    if (!Number.isInteger(length) || length < 0) {
        throw new RangeError(`chacha20Keystream: length must be a non-negative integer, got ${length}`);
    }
    if (!Number.isInteger(initialCounter) || initialCounter < 0 || initialCounter > 0xFFFFFFFF) {
        throw new RangeError(`chacha20Keystream: initialCounter must be a u32, got ${initialCounter}`);
    }
    const out = new Uint8Array(length);
    let offset = 0;
    let counter = initialCounter;
    while (offset < length) {
        const block = chacha20Block(key, counter, nonce);
        counter = (counter + 1) >>> 0;
        const take = Math.min(64, length - offset);
        out.set(block.subarray(0, take), offset);
        offset += take;
    }
    return out;
}

// ---------------------------------------------------------------------------
// ChaCha20 DRBG (spec §3.3)
// ---------------------------------------------------------------------------

/**
 * Packs a DRBG nonce as three little-endian u32 integers:
 * (domainTag, modeZ, tupleIndex).
 *
 * @param {number} domainTag - Domain tag (0 bootstrap, 1 signs, 2 dither)
 * @param {number} modeZ - Zig-zag mode index
 * @param {number} tupleIndex - Tuple index within the mode
 * @returns {Uint8Array} 12-byte nonce
 */
export function packDrbgNonce(domainTag, modeZ, tupleIndex) {
    const fields = [domainTag, modeZ, tupleIndex];
    for (const f of fields) {
        if (!Number.isInteger(f) || f < 0 || f > 0xFFFFFFFF) {
            throw new RangeError(`packDrbgNonce: field must be a u32, got ${f}`);
        }
    }
    const nonce = new Uint8Array(12);
    fields.forEach((f, i) => {
        nonce[i * 4] = f & 0xFF;
        nonce[i * 4 + 1] = (f >>> 8) & 0xFF;
        nonce[i * 4 + 2] = (f >>> 16) & 0xFF;
        nonce[i * 4 + 3] = (f >>> 24) & 0xFF;
    });
    return nonce;
}

function validateDrbgArgs(key, domainTag, modeZ, tupleIndex) {
    if (!(key instanceof Uint8Array) || key.length !== 32) {
        throw new RangeError('drbg: key must be a 32-byte Uint8Array');
    }
    for (const [name, f] of [['domainTag', domainTag], ['modeZ', modeZ], ['tupleIndex', tupleIndex]]) {
        if (!Number.isInteger(f) || f < 0 || f > 0xFFFFFFFF) {
            throw new RangeError(`drbg: ${name} must be a u32, got ${f}`);
        }
    }
}

/**
 * Draws `count` bipolar signs from the DRBG keystream (spec §3.3): bit 1
 * yields +1.0, bit 0 yields -1.0. Signs are packed MSB-first into
 * ceil(count/8) leading keystream bytes.
 *
 * @param {Uint8Array} key - 32-byte DRBG key (K_boot, K_proj, or K_dither)
 * @param {number} domainTag - Domain tag
 * @param {number} modeZ - Zig-zag mode index
 * @param {number} tupleIndex - Tuple index within the mode
 * @param {number} count - Number of signs (1..64)
 * @returns {Float64Array} Signs in {-1.0, +1.0}
 */
export function drbgSigns(key, domainTag, modeZ, tupleIndex, count) {
    validateDrbgArgs(key, domainTag, modeZ, tupleIndex);
    if (!Number.isInteger(count) || count < 1 || count > 64) {
        throw new RangeError(`drbgSigns: count must be an integer in 1..64, got ${count}`);
    }
    const bytes = chacha20Keystream(key, packDrbgNonce(domainTag, modeZ, tupleIndex), Math.ceil(count / 8), 0);
    const signs = new Float64Array(count);
    for (let i = 0; i < count; i++) {
        const bit = (bytes[Math.floor(i / 8)] >>> (7 - (i % 8))) & 1;
        signs[i] = bit === 1 ? 1.0 : -1.0;
    }
    return signs;
}

/**
 * Draws signs and dither for one tuple from a single ChaCha keystream
 * block (the same block drbgSigns and drbgDither would each generate).
 * Bit-identical to calling the two separately.
 *
 * @param {Uint8Array} key - 32-byte DRBG key
 * @param {number} domainTag - Domain tag
 * @param {number} modeZ - Zig-zag mode index
 * @param {number} tupleIndex - Tuple index within the mode
 * @param {number} count - Number of signs (1..64)
 * @param {number} delta - Step size for the dither
 * @returns {{signs: Float64Array, dither: number}} Signs and dither
 */
export function drbgSignsAndDither(key, domainTag, modeZ, tupleIndex, count, delta) {
    validateDrbgArgs(key, domainTag, modeZ, tupleIndex);
    if (!Number.isInteger(count) || count < 1 || count > 64) {
        throw new RangeError(`drbgSignsAndDither: count must be an integer in 1..64, got ${count}`);
    }
    if (typeof delta !== 'number' || !Number.isFinite(delta) || delta <= 0) {
        throw new RangeError(`drbgSignsAndDither: delta must be a positive finite number, got ${delta}`);
    }
    const signBytes = Math.ceil(count / 8);
    const bytes = chacha20Keystream(key, packDrbgNonce(domainTag, modeZ, tupleIndex), signBytes + 4, 0);
    const signs = new Float64Array(count);
    for (let i = 0; i < count; i++) {
        const bit = (bytes[Math.floor(i / 8)] >>> (7 - (i % 8))) & 1;
        signs[i] = bit === 1 ? 1.0 : -1.0;
    }
    const u32 = (bytes[signBytes] | (bytes[signBytes + 1] << 8) | (bytes[signBytes + 2] << 16) | (bytes[signBytes + 3] << 24)) >>> 0;
    return { signs, dither: ((u32 / 4294967296.0) - 0.5) * delta };
}

/**
 * Draws one uniform dither in [-delta/2, +delta/2) from the DRBG keystream
 * (spec §3.3): a little-endian u32 read immediately after the sign bytes
 * for `signCount` signs, unit = u32 / 2^32 - 0.5, result = unit * delta.
 *
 * @param {Uint8Array} key - 32-byte DRBG key
 * @param {number} domainTag - Domain tag
 * @param {number} modeZ - Zig-zag mode index
 * @param {number} tupleIndex - Tuple index within the mode
 * @param {number} signCount - Number of signs drawn before the dither (0..64)
 * @param {number} delta - Step size; dither lies in [-delta/2, +delta/2)
 * @returns {number} Dither value
 */
export function drbgDither(key, domainTag, modeZ, tupleIndex, signCount, delta) {
    validateDrbgArgs(key, domainTag, modeZ, tupleIndex);
    if (!Number.isInteger(signCount) || signCount < 0 || signCount > 64) {
        throw new RangeError(`drbgDither: signCount must be an integer in 0..64, got ${signCount}`);
    }
    if (typeof delta !== 'number' || !Number.isFinite(delta) || delta <= 0) {
        throw new RangeError(`drbgDither: delta must be a positive finite number, got ${delta}`);
    }
    const signBytes = Math.ceil(signCount / 8);
    const bytes = chacha20Keystream(key, packDrbgNonce(domainTag, modeZ, tupleIndex), signBytes + 4, 0);
    const u32 = (bytes[signBytes] | (bytes[signBytes + 1] << 8) | (bytes[signBytes + 2] << 16) | (bytes[signBytes + 3] << 24)) >>> 0;
    const unit = (u32 / 4294967296.0) - 0.5;
    return unit * delta;
}
