/**
 * AEGIS-DCT Polar (512, 168) encoder and CRC-aided successive-cancellation
 * list (L = 8) decoder for the 21-byte bootstrap header.
 *
 * Information positions are the 168 highest polarization-weight indices
 * W(i) = sum_k bit_k(i) * 2^(0.25k); all other positions are frozen to 0.
 * The encoder places header bits into u[infoPositions] and applies the
 * in-place O(N log N) XOR butterfly. The decoder uses min-sum f/g, a
 * path-metric penalty of |llr| per bit disagreeing with sign(llr), and
 * accepts the lowest-metric list path whose CRC-16/SDLC and framing
 * checks pass.
 *
 * @module information-theory/steganography/aegis-polar
 */
import { crc16Sdlc } from '../../utils/aegis-math.js';

export const POLAR_N = 512;
export const POLAR_K_TOT = 168;
export const POLAR_LIST_SIZE = 8;

let cachedInfoPositions = null;
let cachedFrozenMask = null;

/**
 * Computes the 168 information positions: highest polarization-weight
 * indices, returned sorted ascending by index.
 *
 * @returns {Uint32Array} 168 info positions
 */
export function computePolarInfoPositions() {
    if (cachedInfoPositions) return cachedInfoPositions;
    const weights = new Float64Array(POLAR_N);
    for (let i = 0; i < POLAR_N; i++) {
        let w = 0;
        for (let k = 0; k < 9; k++) {
            if ((i >>> k) & 1) w += Math.pow(2, 0.25 * k);
        }
        weights[i] = w;
    }
    const order = Array.from({ length: POLAR_N }, (_, i) => i);
    order.sort((a, b) => (weights[a] - weights[b]) || (a - b));
    cachedInfoPositions = Uint32Array.from(order.slice(POLAR_N - POLAR_K_TOT)).sort((a, b) => a - b);
    return cachedInfoPositions;
}

/**
 * Polar-encodes 168 header bits into 512 coded bits.
 *
 * @param {Uint8Array|Array<number>} headerBits - 168 bits (0/1)
 * @returns {[Uint8Array, null] | [null, Error]} 512 coded bits
 */
export function encodePolar(headerBits) {
    if (!headerBits || typeof headerBits.length !== 'number' || headerBits.length !== POLAR_K_TOT) {
        return [null, new Error(`aegis-polar: headerBits must have length ${POLAR_K_TOT}`)];
    }
    for (let j = 0; j < POLAR_K_TOT; j++) {
        if (headerBits[j] !== 0 && headerBits[j] !== 1) {
            return [null, new Error(`aegis-polar: headerBits[${j}] must be 0 or 1, got ${headerBits[j]}`)];
        }
    }
    const infoPositions = computePolarInfoPositions();
    const u = new Uint8Array(POLAR_N);
    for (let j = 0; j < POLAR_K_TOT; j++) u[infoPositions[j]] = headerBits[j];
    for (let step = 1; step < POLAR_N; step <<= 1) {
        for (let i = 0; i < POLAR_N; i += 2 * step) {
            for (let j = 0; j < step; j++) u[i + j] ^= u[i + j + step];
        }
    }
    return [u, null];
}

function isFrozen(index) {
    if (!cachedFrozenMask) {
        cachedFrozenMask = new Uint8Array(POLAR_N).fill(1);
        for (const pos of computePolarInfoPositions()) cachedFrozenMask[pos] = 0;
    }
    return cachedFrozenMask[index] === 1;
}

function pruneToList(paths) {
    if (paths.length <= POLAR_LIST_SIZE) return paths;
    paths.sort((a, b) => a.pm - b.pm);
    return paths.slice(0, POLAR_LIST_SIZE);
}

/**
 * Descends a path's LLR stack to the leaf for bit i, materializing child
 * node arrays on demand. Stack entries are immutable once computed, so
 * sibling paths may share them; each path owns its stack array itself.
 *
 * @param {Object} path - Path with stack: Array<{arr: Float64Array, node: number}>
 * @param {number} i - Bit index to descend to
 */
function descend(path, i) {
    while (path.stack.length <= 9) {
        const stage = path.stack.length - 1;
        const { arr, node } = path.stack[stage];
        const len = arr.length;
        const half = len >>> 1;
        const start = node * len;
        if (i < start + half) {
            const child = new Float64Array(half);
            for (let j = 0; j < half; j++) {
                const a = arr[j];
                const b = arr[half + j];
                child[j] = (a < 0 ? -1 : 1) * (b < 0 ? -1 : 1) * Math.min(Math.abs(a), Math.abs(b));
            }
            path.stack.push({ arr: child, node: 2 * node });
        } else {
            // g(a, b, b0) with b0 = j-th output of the left child's
            // transform (u * G^(8-stage)), not the raw decoded u bits.
            // Scratch buffer is path-level and reused across descents.
            const transformed = path.scratch;
            for (let j = 0; j < half; j++) transformed[j] = path.bits[start + j] & 1;
            for (let step = 1; step < half; step <<= 1) {
                for (let m = 0; m < half; m += 2 * step) {
                    for (let j = 0; j < step; j++) transformed[m + j] ^= transformed[m + j + step];
                }
            }
            const child = new Float64Array(half);
            for (let j = 0; j < half; j++) {
                child[j] = transformed[j] ? arr[half + j] - arr[j] : arr[half + j] + arr[j];
            }
            path.stack.push({ arr: child, node: 2 * node + 1 });
        }
    }
}

/**
 * Pops stack entries whose node range does not contain bit i.
 *
 * @param {Object} path - Path with stack
 * @param {number} i - Next bit index
 */
function popToNext(path, i) {
    while (path.stack.length > 1) {
        const top = path.stack[path.stack.length - 1];
        const stage = path.stack.length - 1;
        const start = top.node * (1 << (9 - stage));
        const end = start + (1 << (9 - stage));
        if (i >= start && i < end) return;
        path.stack.pop();
    }
}

/**
 * CRC-aided SCL-8 decode of 512 channel LLRs (positive favors bit 0).
 * Stack-based Tal-Vardy style descent: each path owns its stack of
 * immutable node LLR arrays; child arrays are materialized once per
 * path and shared safely between siblings.
 *
 * @param {Float64Array|Array<number>} llrs - 512 channel LLRs
 * @returns {[Uint8Array, null] | [null, Error]} 21 header bytes, or an
 *   ERR_HEADER_AUTH_FAILED error when no list path passes CRC + framing
 */
export function decodePolarCA_SCL8(llrs) {
    if (!llrs || typeof llrs.length !== 'number' || llrs.length !== POLAR_N) {
        return [null, new Error(`aegis-polar: llrs must have length ${POLAR_N}`)];
    }
    const llrArray = new Float64Array(POLAR_N);
    for (let i = 0; i < POLAR_N; i++) {
        if (typeof llrs[i] !== 'number' || !Number.isFinite(llrs[i])) {
            return [null, new Error(`aegis-polar: llrs[${i}] must be a finite number`)];
        }
        llrArray[i] = llrs[i];
    }
    let paths = [{ bits: new Uint8Array(POLAR_N), len: 0, pm: 0, scratch: new Uint8Array(256), stack: [{ arr: llrArray, node: 0 }] }];
    for (let i = 0; i < POLAR_N; i++) {
        const candidates = [];
        for (const path of paths) {
            descend(path, i);
            const llr = path.stack[9].arr[0];
            const absLlr = Math.abs(llr);
            const makeCandidate = (bit) => {
                // Only bits[0..i] are ever read by future descents (g uses
                // strictly-earlier left-half bits), so copy the prefix only.
                // TypedArrays do not grow, so allocate length i + 1 exactly.
                const bits = new Uint8Array(i + 1);
                bits.set(path.bits.subarray(0, i));
                bits[i] = bit;
                return { bits, len: i + 1, pm: path.pm + ((bit === 0) === (llr >= 0) ? 0 : absLlr), scratch: path.scratch, stack: path.stack.slice() };
            };
            if (isFrozen(i)) candidates.push(makeCandidate(0));
            else { candidates.push(makeCandidate(0)); candidates.push(makeCandidate(1)); }
        }
        paths = pruneToList(candidates);
        for (const path of paths) popToNext(path, i + 1);
    }
    const finalPaths = paths;
    finalPaths.sort((a, b) => a.pm - b.pm);
    const infoPositions = computePolarInfoPositions();
    for (const path of finalPaths) {
        const bytes = new Uint8Array(21);
        for (let j = 0; j < POLAR_K_TOT; j++) {
            if (path.bits[infoPositions[j]] === 1) {
                bytes[Math.floor(j / 8)] |= 1 << (7 - (j % 8));
            }
        }
        const storedCrc = bytes[19] | (bytes[20] << 8);
        if (crc16Sdlc(bytes.subarray(0, 19)) !== storedCrc) continue;
        if ((bytes[16] >>> 4) !== 5) continue;
        if ((bytes[16] & 0x0F) > 1) continue;
        const ciphertextLen = bytes[17] | (bytes[18] << 8);
        if (ciphertextLen < 16) continue;
        return [bytes, null];
    }
    const err = /** @type {Error & {code?: string}} */ (new Error('aegis-polar: no list path passed CRC-16 and framing validation'));
    err.code = 'ERR_HEADER_AUTH_FAILED';
    return [null, err];
}
