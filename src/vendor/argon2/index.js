// @ts-nocheck
import setupWasm from './setup.js';
import { SIMD_WASM_B64, NO_SIMD_WASM_B64 } from './wasm-binaries.js';

function b64ToUint8(b64) {
    if (typeof atob === 'function') {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return arr;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
}

const getSIMD = (importObject) => WebAssembly.instantiate(b64ToUint8(SIMD_WASM_B64), importObject);
const getNonSIMD = (importObject) => WebAssembly.instantiate(b64ToUint8(NO_SIMD_WASM_B64), importObject);

let loaderPromise = null;

/**
 * Loads the WebAssembly Argon2id module with SIMD or non-SIMD fallback.
 * @returns {Promise<Function>} Low-level argon2id computeHash function
 */
export async function loadArgon2id() {
    if (!loaderPromise) {
        loaderPromise = setupWasm(getSIMD, getNonSIMD);
    }
    return loaderPromise;
}

/**
 * High-level Argon2id key derivation helper with Format v4 defaults.
 *
 * Zeroization notes (F-24): the WASM memory region is wiped by
 * argon2id.js (`allocatedMemory.fill(0)`) before return; string inputs
 * are encoded into local buffers that are zeroed in a `finally` block.
 * Caller-owned Uint8Array password/salt buffers are passed through
 * untouched (ownership stays with the caller). The WASM binaries are
 * prebuilt base64 blobs vendored from openpgpjs/argon2id (Proton AG,
 * MIT) - their build flags are not in this repo and cannot be audited
 * from the blob; only the G/G2/XOR/getLZ exports are used, and
 * data-independent addressing is computed in JS (makePRNG).
 *
 * @param {Object} options
 * @param {string|Uint8Array} options.password - Master password
 * @param {Uint8Array} options.salt - Salt bytes (min 8 bytes, typically 16 bytes)
 * @param {number} [options.passes=3] - Number of passes (t)
 * @param {number} [options.memorySize=65536] - Memory in KiB (m=64MB)
 * @param {number} [options.parallelism=1] - Parallelism lanes (p=1)
 * @param {number} [options.tagLength=32] - Output key length in bytes
 * @returns {Promise<Uint8Array>} Derived Argon2id key tag
 */
export async function deriveArgon2id(options = {}) {
    const rawHasher = await loadArgon2id();
    // Track buffers created locally (from strings) so they can be zeroed
    // after hashing. Caller-owned Uint8Array buffers are never mutated.
    const localBuffers = [];
    const toBytes = (value) => {
        if (typeof value === 'string') {
            const encoded = new TextEncoder().encode(value);
            localBuffers.push(encoded);
            return encoded;
        }
        return value instanceof Uint8Array ? value : new Uint8Array(0);
    };
    const password = toBytes(options.password);
    const salt = toBytes(options.salt);

    // Format v4.1 parameter floors (spec container-wire-format.md §4).
    // Work parameters are clamped upward so no weak key ever emerges;
    // empty password / short salt cannot be clamped and fail closed.
    // Higher-level entry points (kdf-chain) reject below-floor requests
    // with tuple errors before reaching here.
    const passes = Math.max(Number.isInteger(options.passes) ? options.passes : 3, 3);
    const memorySize = Math.max(Number.isInteger(options.memorySize) ? options.memorySize : 65536, 65536);
    const parallelism = Math.max(Number.isInteger(options.parallelism) ? options.parallelism : 1, 1);
    const tagLength = Math.max(Number.isInteger(options.tagLength) ? options.tagLength : 32, 32);
    if (password.length === 0) throw new Error('argon2id: password must be non-empty');
    if (salt.length < 8) throw new Error('argon2id: salt must be at least 8 bytes');

    try {
        return await rawHasher({
            password,
            salt,
            passes,
            memorySize,
            parallelism,
            tagLength,
            ad: options.ad,
            secret: options.secret
        });
    } finally {
        for (const buf of localBuffers) buf.fill(0);
    }
}

export default deriveArgon2id;
