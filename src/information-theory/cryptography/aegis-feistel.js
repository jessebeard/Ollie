/**
 * Aegis-local cycle-walking Feistel permutation (Format v5.0).
 *
 * Same domain/cycle-walking structure as the shared
 * `feistel-permutation.js` (used by legacy STC, untouched), but the round
 * PRF uses two ChaCha quarter-rounds over (x, subkey0, subkey1,
 * tweak ^ roundIdx) instead of Murmur3 fmix32. Round subkeys are derived
 * from the caller's key via the ChaCha20 block function. 8 rounds.
 *
 * @module information-theory/cryptography/aegis-feistel
 */
import { chacha20Block } from './aegis-chacha.js';

const ROUNDS = 8;

/**
 * One ChaCha quarter-round on words (a, b, c, d) in place.
 *
 * @param {Uint32Array} w - Word array, indices base..base+3
 * @param {number} base - Offset of `a` within w
 */
function quarterRound(w, base) {
    w[base] = (w[base] + w[base + 1]) >>> 0;
    w[base + 3] ^= w[base];
    w[base + 3] = (w[base + 3] << 16) >>> 0;
    w[base + 2] = (w[base + 2] + w[base + 3]) >>> 0;
    w[base + 1] ^= w[base + 2];
    w[base + 1] = (w[base + 1] << 12) >>> 0;
    w[base] = (w[base] + w[base + 1]) >>> 0;
    w[base + 3] ^= w[base];
    w[base + 3] = (w[base + 3] << 8) >>> 0;
    w[base + 2] = (w[base + 2] + w[base + 3]) >>> 0;
    w[base + 1] ^= w[base + 2];
    w[base + 1] = (w[base + 1] << 7) >>> 0;
}

/**
 * Round PRF: two ChaCha quarter-rounds on (x, subkey0, subkey1,
 * tweak ^ roundIdx); output is the XOR of all four words (never 0).
 *
 * @param {number} x - Half-block input (u32)
 * @param {Uint32Array} subkeys - 16 round subkey words
 * @param {number} roundIdx - 0..7
 * @param {number} tweak - u32 tweak
 * @returns {number} PRF output (u32)
 */
function roundF(x, subkeys, roundIdx, tweak) {
    const w = new Uint32Array(4);
    w[0] = x >>> 0;
    w[1] = subkeys[2 * roundIdx] >>> 0;
    w[2] = subkeys[2 * roundIdx + 1] >>> 0;
    w[3] = ((tweak >>> 0) ^ roundIdx) >>> 0;
    quarterRound(w, 0);
    quarterRound(w, 0);
    // Final avalanche: the XOR of the four words alone has tweak
    // influence confined to high bits for small k (masked away by the
    // Feistel mask); the fmix32-style finalizer spreads it into every
    // bit, including the low k bits that survive masking.
    let out = (w[0] ^ w[1] ^ w[2] ^ w[3]) >>> 0;
    out ^= out >>> 16;
    out = Math.imul(out, 0x85EBCA6B) >>> 0;
    out ^= out >>> 13;
    out = Math.imul(out, 0xC2B2AE35) >>> 0;
    out ^= out >>> 16;
    return out === 0 ? 0x9E3779B9 : out;
}

/**
 * Derives 16 round subkey words from the key via ChaCha20 block 0.
 *
 * @param {Uint8Array} keyBytes - 32-byte key
 * @returns {Uint32Array} 16 subkey words
 */
// Subkeys depend only on the key bytes, so cache them per key object
// (WeakMap: entries die with the key). The 16-slot bootstrap probe
// derives them once instead of once per slot; output is bit-identical.
const subkeyCache = new WeakMap();
function deriveSubkeys(keyBytes) {
    const cached = subkeyCache.get(keyBytes);
    if (cached) return cached;
    const block = chacha20Block(keyBytes, 0, new Uint8Array(12));
    const words = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
        words[i] = (block[i * 4] | (block[i * 4 + 1] << 8) | (block[i * 4 + 2] << 16) | (block[i * 4 + 3] << 24)) >>> 0;
    }
    subkeyCache.set(keyBytes, words);
    return words;
}

/**
 * Aegis cycle-walking Feistel permutation over [0, N).
 *
 * @param {number} N - Domain size (integer in [1, 2^32])
 * @param {Uint8Array} keyBytes - 32-byte key
 * @param {number} [tweak=0] - u32 tweak
 * @returns {{ permute: (x: number) => number, unpermute: (y: number) => number }}
 */
export function createAegisFeistel(N, keyBytes, tweak = 0) {
    if (typeof N !== 'number' || !Number.isInteger(N) || N <= 0 || N > 0x100000000) {
        throw new RangeError(`createAegisFeistel: N must be an integer in [1, 2^32], got ${N}`);
    }
    if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== 32) {
        throw new RangeError('createAegisFeistel: keyBytes must be a 32-byte Uint8Array');
    }
    if (typeof tweak !== 'number' || !Number.isInteger(tweak) || tweak < 0 || tweak > 0xFFFFFFFF) {
        throw new RangeError(`createAegisFeistel: tweak must be a u32, got ${tweak}`);
    }
    if (N === 1) {
        const check = (x) => {
            if (x !== 0) throw new RangeError('createAegisFeistel: coordinate out of bounds for domain [0, 1)');
            return 0;
        };
        return { permute: check, unpermute: check };
    }
    const k = Math.ceil(Math.log2(N) / 2);
    const mask = (1 << k) - 1;
    const subkeys = deriveSubkeys(keyBytes);

    const validateCoord = (x) => {
        if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= N) {
            throw new RangeError(`createAegisFeistel: coordinate out of bounds for domain [0, ${N})`);
        }
    };

    function permute(x) {
        validateCoord(x);
        let L = (x >>> k) & mask;
        let R = x & mask;
        let candidate = x;
        do {
            let nextR;
            for (let round = 0; round < ROUNDS; round++) {
                nextR = (L ^ roundF(R, subkeys, round, tweak)) & mask;
                L = R;
                R = nextR;
            }
            candidate = (((L << k) >>> 0) | R) >>> 0;
        } while (candidate >= N);
        return candidate;
    }

    function unpermute(y) {
        validateCoord(y);
        let L = (y >>> k) & mask;
        let R = y & mask;
        let candidate = y;
        do {
            let prevL;
            for (let round = ROUNDS - 1; round >= 0; round--) {
                prevL = (R ^ roundF(L, subkeys, round, tweak)) & mask;
                R = L;
                L = prevL;
            }
            candidate = (((L << k) >>> 0) | R) >>> 0;
        } while (candidate >= N);
        return candidate;
    }

    return { permute, unpermute };
}
