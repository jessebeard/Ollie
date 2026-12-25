/**
 * AEGIS-DCT deterministic math helpers — spec §1.3, §4.1, §5 Pass B.
 *
 * Pure functions over typed arrays. Invalid input throws (fail closed);
 * these helpers sit below every AEGIS layer and never silently coerce.
 *
 * @module utils/aegis-math
 */

/**
 * Rounds to the nearest integer, ties to even (Rust f64::round_ties_even).
 * Math.round rounds halves toward +Infinity, which would desync encoder
 * and decoder lattice targets, so it must not be used here.
 *
 * @param {number} x - Finite number to round
 * @returns {number} Nearest integer; exact halves go to the even neighbour
 */
export function roundNearestEven(x) {
    if (typeof x !== 'number' || !Number.isFinite(x)) {
        throw new RangeError(`roundNearestEven: expected a finite number, got ${x}`);
    }
    const floor = Math.floor(x);
    const frac = x - floor;
    let result;
    if (frac < 0.5) {
        result = floor;
    } else if (frac > 0.5) {
        result = floor + 1;
    } else {
        result = (floor % 2 === 0) ? floor : floor + 1;
    }
    return result === 0 ? 0 : result; // normalize -0
}

/**
 * Normalizes weights into the simplex under a per-coordinate cap:
 * sum(wTilde) === 1.0 and every wTilde[i] <= wCap, via clamping above-cap
 * coordinates and redistributing excess proportionally over uncapped
 * coordinates (water-filling, 3 iterations per spec §5 Pass B).
 *
 * Fallbacks: all-zero input (or a cap that cannot cover the simplex,
 * n * wCap < 1) returns the uniform distribution.
 *
 * @param {Float64Array|number[]} weights - Raw non-negative weights
 * @param {number} [wCap=0.45] - Per-coordinate cap
 * @returns {Float64Array} Normalized weights
 */
export function normalizeCappedWeights(weights, wCap = 0.45) {
    if (!weights || typeof weights.length !== 'number' || weights.length === 0) {
        throw new RangeError('normalizeCappedWeights: weights must be a non-empty array');
    }
    if (typeof wCap !== 'number' || !Number.isFinite(wCap) || wCap <= 0) {
        throw new RangeError(`normalizeCappedWeights: wCap must be a positive finite number, got ${wCap}`);
    }
    const n = weights.length;
    const out = new Float64Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
        const w = weights[i];
        if (typeof w !== 'number' || !Number.isFinite(w) || w < 0) {
            throw new RangeError(`normalizeCappedWeights: weight[${i}] must be a finite non-negative number, got ${w}`);
        }
        out[i] = w;
        sum += w;
    }
    if (sum <= 0 || n * wCap < 1) {
        for (let i = 0; i < n; i++) out[i] = 1 / n;
        return out;
    }
    // First normalize to the simplex, then water-fill: clamp above-cap
    // coordinates and rescale uncapped coordinates so the total stays 1.
    // At most n passes are needed (each pass caps at least one coordinate).
    for (let i = 0; i < n; i++) out[i] /= sum;
    // Persistent capped set: `remaining` must account for every
    // coordinate already clamped, not just this iteration's.
    const capped = new Uint8Array(n);
    for (let iter = 0; iter < n; iter++) {
        let uncappedSum = 0;
        let cappedCount = 0;
        let anyNewCap = false;
        for (let i = 0; i < n; i++) {
            if (capped[i]) {
                cappedCount++;
                continue;
            }
            if (out[i] > wCap) {
                out[i] = wCap;
                capped[i] = 1;
                cappedCount++;
                anyNewCap = true;
            } else {
                uncappedSum += out[i];
            }
        }
        if (!anyNewCap) break;
        const remaining = 1 - cappedCount * wCap;
        if (uncappedSum <= 0 || remaining <= 0) break;
        const scale = remaining / uncappedSum;
        for (let i = 0; i < n; i++) {
            if (!capped[i]) out[i] *= scale;
        }
    }
    return out;
}

/**
 * CRC-16/IBM-SDLC (CRC-16/X25): poly 0x1021, init 0xFFFF,
 * refIn/refOut true, xorOut 0xFFFF. Used for the bootstrap header CRC
 * (spec §4.1); the caller stores the result little-endian.
 *
 * @param {Uint8Array} data - Bytes to checksum
 * @returns {number} CRC value in 0..0xFFFF
 */
export function crc16Sdlc(data) {
    if (!(data instanceof Uint8Array)) {
        throw new TypeError('crc16Sdlc: data must be a Uint8Array');
    }
    // Reflected polynomial for 0x1021.
    let crc = 0xFFFF;
    for (let i = 0; i < data.length; i++) {
        crc ^= data[i];
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
        }
    }
    return (crc ^ 0xFFFF) & 0xFFFF;
}
