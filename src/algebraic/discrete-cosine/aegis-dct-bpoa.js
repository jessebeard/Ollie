/**
 * AEGIS-DCT flat Float64 DCT/IDCT and Stage 1 Boundary-Preserving Overflow
 * Alleviation (BPOA) — spec §1.1, §5 Stage 1.
 *
 * The entire luma DCT grid is a single Float64Array(numBlocks * 64); block b,
 * coefficient r is grid[(b << 6) | r]. Transform formulas match the existing
 * forwardDCTNaive / idct implementations, but in Float64 precision and with
 * ties-to-even quantization throughout (never Math.round).
 *
 * @module algebraic/discrete-cosine/aegis-dct-bpoa
 */
import { roundNearestEven } from '../../utils/aegis-math.js';

const COS_TABLE = new Float64Array(8 * 8);
for (let u = 0; u < 8; u++) {
    for (let x = 0; x < 8; x++) {
        COS_TABLE[u * 8 + x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
}

const C = new Float64Array(8);
C[0] = 1 / Math.sqrt(2);
for (let i = 1; i < 8; i++) C[i] = 1;

const EPS = 1e-9;

/**
 * Forward 8x8 DCT (level-shifted input) in Float64 precision.
 *
 * @param {Float64Array|Array<number>} block - 64 level-shifted spatial values
 * @returns {[Float64Array, null] | [null, Error]} 64 DCT coefficients
 */
export function fdct8x8(block) {
    if (!block || block.length !== 64) {
        return [null, new Error(`aegis-dct: fdct8x8 expects a 64-element block, got ${block ? block.length : 0}`)];
    }
    const rowOutput = new Float64Array(64);
    const result = new Float64Array(64);
    for (let y = 0; y < 8; y++) {
        for (let u = 0; u < 8; u++) {
            let sum = 0;
            for (let x = 0; x < 8; x++) sum += block[y * 8 + x] * COS_TABLE[u * 8 + x];
            rowOutput[y * 8 + u] = sum * C[u] * 0.5;
        }
    }
    for (let u = 0; u < 8; u++) {
        for (let v = 0; v < 8; v++) {
            let sum = 0;
            for (let y = 0; y < 8; y++) sum += rowOutput[y * 8 + u] * COS_TABLE[v * 8 + y];
            result[v * 8 + u] = sum * C[v] * 0.5;
        }
    }
    return [result, null];
}

/**
 * Inverse 8x8 DCT in Float64 precision (mirror of fdct8x8).
 *
 * @param {Float64Array|Array<number>} coefficients - 64 DCT coefficients
 * @returns {[Float64Array, null] | [null, Error]} 64 spatial values
 */
export function idct8x8(coefficients) {
    if (!coefficients || coefficients.length !== 64) {
        return [null, new Error(`aegis-dct: idct8x8 expects a 64-element block, got ${coefficients ? coefficients.length : 0}`)];
    }
    const colOutput = new Float64Array(64);
    const result = new Float64Array(64);
    for (let x = 0; x < 8; x++) {
        for (let y = 0; y < 8; y++) {
            let sum = 0;
            for (let v = 0; v < 8; v++) sum += coefficients[v * 8 + x] * COS_TABLE[v * 8 + y] * C[v] * 0.5;
            colOutput[y * 8 + x] = sum;
        }
    }
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            let sum = 0;
            for (let u = 0; u < 8; u++) sum += colOutput[y * 8 + u] * COS_TABLE[u * 8 + x] * C[u] * 0.5;
            result[y * 8 + x] = sum;
        }
    }
    return [result, null];
}

function validateQTable(qTable) {
    return qTable && typeof qTable.length === 'number' && qTable.length === 64;
}

function extractBlock(grid, b) {
    const block = new Float64Array(64);
    for (let r = 0; r < 64; r++) block[r] = grid[(b << 6) | r];
    return block;
}

function writeBlock(grid, b, block) {
    for (let r = 0; r < 64; r++) grid[(b << 6) | r] = block[r];
}

/**
 * Quantizes a 64-coefficient block with ties-to-even rounding.
 *
 * @param {Float64Array} block - DCT coefficients
 * @param {Float64Array|Array<number>} qTable - 64-entry quantization table
 * @returns {Int32Array} Quantized coefficients
 */
export function quantizeBlockNearestEven(block, qTable) {
    const out = new Int32Array(64);
    for (let i = 0; i < 64; i++) out[i] = roundNearestEven(block[i] / qTable[i]);
    return out;
}

/**
 * Unquantizes a 64-coefficient block.
 *
 * @param {Int32Array|Array<number>} quantized - Quantized coefficients
 * @param {Float64Array|Array<number>} qTable - 64-entry quantization table
 * @returns {Float64Array} Unquantized coefficients
 */
export function dequantizeBlock(quantized, qTable) {
    const out = new Float64Array(64);
    for (let i = 0; i < 64; i++) out[i] = quantized[i] * qTable[i];
    return out;
}

/**
 * Spatial rounding sync for one block (spec §5 Stage 1 step 3 / Stage 4
 * inter-pass sync): quantize to qTable -> unquantize -> IDCT + 128 ->
 * roundNearestEven -> clamp 0..255 -> subtract 128 -> FDCT, written back
 * into the flat grid in place.
 *
 * @param {Float64Array} grid - Flat DCT grid, modified in place
 * @param {number} b - Block index
 * @param {Float64Array|Array<number>} qTable - 64-entry quantization table
 * @returns {[boolean, null] | [null, Error]}
 */
export function syncBlockSpatialRounding(grid, b, qTable) {
    if (!(grid instanceof Float64Array)) {
        return [null, new Error('aegis-dct: grid must be a Float64Array')];
    }
    if (!Number.isInteger(b) || b < 0 || (b + 1) * 64 > grid.length) {
        return [null, new Error(`aegis-dct: block index ${b} out of range for grid of ${grid.length} coefficients`)];
    }
    if (!validateQTable(qTable)) {
        return [null, new Error('aegis-dct: qTable must have 64 entries')];
    }
    const [spatial, idctErr] = idct8x8(dequantizeBlock(quantizeBlockNearestEven(extractBlock(grid, b), qTable), qTable));
    if (idctErr) return [null, idctErr];
    const rounded = new Float64Array(64);
    for (let i = 0; i < 64; i++) {
        rounded[i] = Math.min(255, Math.max(0, roundNearestEven(spatial[i] + 128))) - 128;
    }
    const [synced, fdctErr] = fdct8x8(rounded);
    if (fdctErr) return [null, fdctErr];
    writeBlock(grid, b, synced);
    return [true, null];
}

/**
 * Quantization-only sync for one block: quantize to qTable with
 * ties-to-even rounding, unquantize, write back. Makes the block exactly
 * representable in the output quantization without the spatial
 * round-trip perturbation of syncBlockSpatialRounding — used for the
 * Stage 4 inter-pass sync, where embedded coefficients must not be
 * perturbed by spatial rounding (measured: full sync collapses lattice
 * margins from ~4.7 to ~0.03 on a 1600x1200 FORTRESS embed).
 *
 * @param {Float64Array} grid - Flat DCT grid, modified in place
 * @param {number} b - Block index
 * @param {Float64Array|Array<number>} qTable - 64-entry quantization table
 * @returns {[boolean, null] | [null, Error]}
 */
export function syncBlockQuantizationOnly(grid, b, qTable) {
    if (!(grid instanceof Float64Array)) {
        return [null, new Error('aegis-dct: grid must be a Float64Array')];
    }
    if (!Number.isInteger(b) || b < 0 || (b + 1) * 64 > grid.length) {
        return [null, new Error(`aegis-dct: block index ${b} out of range for grid of ${grid.length} coefficients`)];
    }
    if (!validateQTable(qTable)) {
        return [null, new Error('aegis-dct: qTable must have 64 entries')];
    }
    writeBlock(grid, b, dequantizeBlock(quantizeBlockNearestEven(extractBlock(grid, b), qTable), qTable));
    return [true, null];
}

/**
 * Counts blocks whose reconstructed spatial range leaves 6.0..249.0
 * (the BPOA saturation rails). Used by the engine's automatic BPOA
 * guard: BPOA stays off by default and engages only when more than 70%
 * of blocks are saturated.
 *
 * @param {Float64Array} grid - Flat DCT grid
 * @param {number} numBlocks - Number of blocks
 * @returns {[number, null] | [null, Error]}
 */
export function countSaturatedBlocks(grid, numBlocks) {
    if (!(grid instanceof Float64Array) || !Number.isInteger(numBlocks) || numBlocks < 1 || grid.length !== numBlocks * 64) {
        return [null, new Error(`aegis-dct: grid must be a Float64Array of length numBlocks*64 (got ${grid ? grid.length : 'null'}, numBlocks=${numBlocks})`)];
    }
    let saturated = 0;
    for (let b = 0; b < numBlocks; b++) {
        const block = extractBlock(grid, b);
        const [spatial, idctErr] = idct8x8(block);
        if (idctErr) return [null, idctErr];
        let xMin = Infinity;
        let xMax = -Infinity;
        for (let i = 0; i < 64; i++) {
            const v = spatial[i] + 128;
            if (v < xMin) xMin = v;
            if (v > xMax) xMax = v;
        }
        if (xMin < 6.0 || xMax > 249.0) saturated++;
    }
    return [saturated, null];
}

/**
 * Stage 1 BPOA over the whole flat grid (spec §5 Stage 1): for blocks whose
 * spatial range leaves 6.0..249.0, nudge the DC mean toward 128 by at most
 * 4 levels (single-rail violation with >12 opposite headroom), then contract
 * AC coefficients by alpha in [0.82, 1.0]; every block then receives the
 * baseline spatial rounding sync.
 *
 * @param {Float64Array} grid - Flat DCT grid, modified in place
 * @param {number} numBlocks - Number of 8x8 blocks
 * @param {Float64Array|Array<number>} qTable - 64-entry Q_OUT_92 table
 * @returns {[boolean, null] | [null, Error]}
 */
export function applyBpoa(grid, numBlocks, qTable) {
    if (!(grid instanceof Float64Array) || !Number.isInteger(numBlocks) || numBlocks < 1 || grid.length !== numBlocks * 64) {
        return [null, new Error(`aegis-dct: grid must be a Float64Array of length numBlocks*64 (got ${grid ? grid.length : 'null'}, numBlocks=${numBlocks})`)];
    }
    if (!validateQTable(qTable)) {
        return [null, new Error('aegis-dct: qTable must have 64 entries')];
    }
    for (let b = 0; b < numBlocks; b++) {
        const block = extractBlock(grid, b);
        const [spatial, idctErr] = idct8x8(block);
        if (idctErr) return [null, idctErr];
        let xMin = Infinity;
        let xMax = -Infinity;
        for (let i = 0; i < 64; i++) {
            const v = spatial[i] + 128;
            if (v < xMin) xMin = v;
            if (v > xMax) xMax = v;
        }
        if (xMin < 6.0 || xMax > 249.0) {
            let mu = block[0] / 8.0 + 128.0;
            let muNew = mu;
            const lowViolate = xMin < 6.0;
            const highViolate = xMax > 249.0;
            if (lowViolate !== highViolate) {
                const oppositeHeadroom = lowViolate ? (249.0 - xMax) : (xMin - 6.0);
                if (oppositeHeadroom > 12.0 && mu !== 128.0) {
                    muNew = mu + Math.sign(128.0 - mu) * Math.min(4.0, Math.abs(128.0 - mu));
                    block[0] = (muNew - 128.0) * 8.0;
                    const shift = muNew - mu;
                    xMin += shift;
                    xMax += shift;
                }
            }
            if (xMin < 6.0 || xMax > 249.0) {
                const alphaLow = xMin < 6.0 ? (muNew - 6.0) / (muNew - xMin + EPS) : 1.0;
                const alphaHigh = xMax > 249.0 ? (249.0 - muNew) / (xMax - muNew + EPS) : 1.0;
                const alpha = Math.max(0.82, Math.min(1.0, alphaLow, alphaHigh));
                for (let r = 1; r < 64; r++) block[r] *= alpha;
            }
            writeBlock(grid, b, block);
        }
        const [synced, syncErr] = syncBlockSpatialRounding(grid, b, qTable);
        if (syncErr || !synced) return [null, syncErr || new Error('aegis-dct: BPOA spatial sync failed')];
    }
    return [true, null];
}
