/**
 * AEGIS-DCT (Format v5.0) constants and tables — spec §2.
 *
 * Flat, contiguous typed-array tables only (spec §1.1). Quantization tables
 * are computed with the integer IJG scaling formula of spec §2.2 so that
 * extraction stays blind to whatever DQT a platform attaches.
 *
 * @module algebraic/discrete-cosine/aegis-constants
 */
import { QUANTIZATION_TABLE_LUMA, QUANTIZATION_TABLE_CHROMA } from '../quantization/forward-quantization.js';

/**
 * Zig-zag scan order: zig-zag index z (0..63) -> raster index r = 8*u + v.
 * @type {Uint8Array}
 */
export const ZIGZAG_TO_RASTER = new Uint8Array([
    0, 1, 8, 16, 9, 2, 3, 10,
    17, 24, 32, 25, 18, 11, 4, 5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63
]);

/**
 * Integer IJG scale factor for a quality value, per spec §2.2:
 * below QF 50 the scale is floored (floor(5000 / qf)), above it is 200 - 2*qf.
 *
 * @param {number} quality - Quality factor 1..100
 * @returns {number} Integer scale factor
 */
export function ijgScale(quality) {
    if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
        throw new RangeError(`aegis-constants: quality must be an integer in 1..100, got ${quality}`);
    }
    return quality < 50 ? Math.floor(5000 / quality) : 200 - 2 * quality;
}

/**
 * Generates a scaled IJG quantization table in 8x8 raster order at an
 * explicit integer scale factor.
 * Q_r = max(1, floor((Q_base_r * scale + 50) / 100)).
 *
 * @param {number} scale - Integer IJG scale factor
 * @param {'luma'|'chroma'} component - Base table to scale
 * @returns {Float64Array} 64-element scaled table
 */
export function generateIjgTableAtScale(scale, component) {
    if (component !== 'luma' && component !== 'chroma') {
        throw new RangeError(`aegis-constants: component must be 'luma' or 'chroma', got ${component}`);
    }
    if (!Number.isInteger(scale) || scale < 1) {
        throw new RangeError(`aegis-constants: scale must be a positive integer, got ${scale}`);
    }
    const base = component === 'luma' ? QUANTIZATION_TABLE_LUMA : QUANTIZATION_TABLE_CHROMA;
    const table = new Float64Array(64);
    for (let i = 0; i < 64; i++) {
        table[i] = Math.max(1, Math.floor((base[i] * scale + 50) / 100));
    }
    return table;
}

/**
 * Generates a scaled IJG quantization table in 8x8 raster order using
 * the standard IJG quality scaling (spec §2.3).
 *
 * @param {number} quality - Quality factor 1..100
 * @param {'luma'|'chroma'} component - Base table to scale
 * @returns {Float64Array} 64-element scaled table
 */
export function generateIjgTable(quality, component) {
    return generateIjgTableAtScale(ijgScale(quality), component);
}

/**
 * Canonical anchor table, QF 66 (scale 75). Hardcoded by encoder and decoder
 * to compute step size delta_z; never read from the carrier DQT.
 * @type {Float64Array}
 */
// Spec §2.2 defines this anchor with S = floor(5000 / 66) = 75, NOT the
// standard 200 - 2*66 = 68, so it is built at an explicit scale.
export const Q_FLOOR_QF66_RASTER = generateIjgTableAtScale(75, 'luma');

/**
 * Output tables used to emit the final JPEG (QF 92).
 * @type {Float64Array}
 */
/** Worst-case recompression table (QF 60) used to harden Pass A header embedding. */
export const Q_SIM_60_LUMA = generateIjgTable(60, 'luma');

export const Q_OUT_92_LUMA = generateIjgTable(92, 'luma');
/** @type {Float64Array} */
export const Q_OUT_92_CHROMA = generateIjgTable(92, 'chroma');

/**
 * Simulation table used in the Stage 5 lookahead channel simulation (QF 68).
 * @type {Float64Array}
 */
export const Q_SIM_68 = generateIjgTable(68, 'luma');

/** Worst-case recompression table (QF 64) for the ensemble refiner. */
export const Q_SIM_64_LUMA = generateIjgTable(64, 'luma');

/** Simulation table (QF 66) for the VAULT Pass B ensemble. */
export const Q_SIM_66_LUMA = generateIjgTable(66, 'luma');

/**
 * Non-IJG "social platform" luma table (raster order), modeling
 * Facebook/Instagram/mozjpeg custom DQT tables at ~QF 62-65 effective
 * strength: flat low-frequency profile (first 10 zigzag positions
 * clamped to 8..16), mid frequencies ×1.25, high frequencies ×1.5
 * relative to the QF 64 IJG luma table. Deliberately NOT an IJG-scaled
 * table, so the ensemble refiner cannot overfit to the IJG family.
 * @type {Float64Array}
 */
export const Q_SIM_SOCIAL = new Float64Array([
    12, 8, 8, 12, 21, 36, 56, 66,
    9, 9, 10, 18, 24, 63, 65, 60,
    10, 9, 15, 21, 44, 62, 75, 60,
    10, 15, 20, 32, 56, 95, 87, 68,
    16, 20, 41, 60, 74, 117, 111, 83,
    26, 38, 60, 69, 87, 113, 122, 99,
    53, 69, 84, 95, 111, 131, 129, 110,
    78, 99, 102, 107, 122, 108, 111, 107
]);

/**
 * Operating profiles (spec §2.4). Frozen: profiles are wire constants.
 */
export const AEGIS_PROFILES = Object.freeze({
    0: Object.freeze({ id: 0, name: 'FORTRESS', kMax: 9, L: 8, gamma: 2.25, wCap: 0.45 }),
    1: Object.freeze({ id: 1, name: 'VAULT', kMax: 14, L: 8, gamma: 2.25, wCap: 0.45 })
});

/** Minimum carrier grid size in 8x8 blocks (at least 512x512 px). */
export const MIN_BLOCKS = 4096;
/** Bootstrap tuples on mode z = 1: 512 Polar-coded bits for the 21-byte header. */
export const BOOT_TUPLES = 512;
/** Blocks per bootstrap tuple. */
export const BOOT_L = 4;
/** Bootstrap blocks reserved on mode z = 1: BOOT_TUPLES * BOOT_L = 2048. */
export const BOOT_BLOCKS = BOOT_TUPLES * BOOT_L;
/** Bootstrap step multiplier (gamma_boot = gamma, unified at 2.25). */
export const GAMMA_BOOT = 2.25;

/**
 * Bootstrap step size: gamma_boot * Q_FLOOR_QF66_RASTER(1) = 2.25 * 8 = 18.0.
 * @returns {number}
 */
export function deltaBoot() {
    return GAMMA_BOOT * Q_FLOOR_QF66_RASTER[1];
}

/** Error codes used by the AEGIS decoder (spec §4.1, §5, §6). */
export const ERR_CARRIER_TOO_SMALL = 'ERR_CARRIER_TOO_SMALL';
export const ERR_HEADER_AUTH_FAILED = 'ERR_HEADER_AUTH_FAILED';
export const ERR_AEAD_TAG_MISMATCH = 'ERR_AEAD_TAG_MISMATCH';
