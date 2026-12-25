/**
 * AEGIS-DCT Stage 5 — joint multi-mode worst-case lookahead polish
 * (spec §5 Stage 5).
 *
 * Simulates channel recompression once (Q_OUT_92 -> spatial round/clamp ->
 * Q_SIM_68), then for each embedded tuple whose simulated margin
 * (eRival - eOwn) is below 0.12*delta, tests a single discrete
 * +/-Q_OUT_92(r) step on the max-weight coordinate. A nudge commits only
 * if the tuple's own margin improves AND every sibling tuple sharing the
 * block keeps margin >= 0.15*deltaSibling (non-interference gate).
 *
 * Tuples are supplied by the encoder as polish records:
 *   { blocks: Uint32Array(4|8), r, delta, signs: Float64Array,
 *     dither, bit, wTilde: Float64Array, unitScale }
 * where unitScale is 0.5 for bootstrap tuples (L=4) and 1/sqrt(8) for
 * payload tuples (L=8). The grid is modified in place; Stage 5 step 4
 * (JPEG emit) is caller-side.
 *
 * @module information-theory/steganography/aegis-polish
 */
import { roundNearestEven } from '../../utils/aegis-math.js';
import { Q_OUT_92_LUMA, Q_SIM_68 } from '../../algebraic/discrete-cosine/aegis-constants.js';
import {
    fdct8x8,
    idct8x8,
    quantizeBlockNearestEven,
    dequantizeBlock
} from '../../algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { latticeTarget } from './aegis-lattice.js';

function extractBlock(grid, b) {
    const block = new Float64Array(64);
    for (let r = 0; r < 64; r++) block[r] = grid[(b << 6) | r];
    return block;
}

function writeBlock(grid, b, block) {
    for (let r = 0; r < 64; r++) grid[(b << 6) | r] = block[r];
}

/**
 * Simulates one block through the Stage 5 channel: quantize to Q_OUT_92,
 * unquantize, IDCT + 128, roundNearestEven + clamp 0..255, subtract 128,
 * FDCT, quantize to Q_SIM_68, unquantize.
 *
 * @param {Float64Array} block - 64 unquantized DCT coefficients
 * @returns {Float64Array} Simulated 64 coefficients
 */
function simulateBlock(block) {
    const [spatial, idctErr] = idct8x8(dequantizeBlock(quantizeBlockNearestEven(block, Q_OUT_92_LUMA), Q_OUT_92_LUMA));
    if (idctErr) throw idctErr;
    const rounded = new Float64Array(64);
    for (let i = 0; i < 64; i++) rounded[i] = Math.min(255, Math.max(0, roundNearestEven(spatial[i] + 128))) - 128;
    const [fd, fdctErr] = fdct8x8(rounded);
    if (fdctErr) throw fdctErr;
    return dequantizeBlock(quantizeBlockNearestEven(fd, Q_SIM_68), Q_SIM_68);
}

/**
 * Computes a tuple's simulated projection, lattice distances, and margin.
 *
 * @param {Float64Array} cSim - Simulated flat DCT grid
 * @param {Object} tuple - Polish record
 * @param {{block: number, values: Float64Array}|null} [override] - Optional
 *   tentative replacement for one simulated block
 * @returns {{pSim: number, margin: number}}
 */
function tupleProjection(cSim, tuple, override = null) {
    let pSim = 0;
    for (let i = 0; i < tuple.blocks.length; i++) {
        const b = tuple.blocks[i];
        const value = (override && override.block === b) ? override.values[tuple.r] : cSim[(b << 6) | tuple.r];
        pSim += value * tuple.signs[i] * tuple.unitScale;
    }
    const d_m = tuple.dither + tuple.bit * (0.5 * tuple.delta);
    const eOwn = Math.abs((pSim - d_m) - tuple.delta * roundNearestEven((pSim - d_m) / tuple.delta));
    const d_rival = tuple.dither + (1 - tuple.bit) * (0.5 * tuple.delta);
    const eRival = Math.abs((pSim - d_rival) - tuple.delta * roundNearestEven((pSim - d_rival) / tuple.delta));
    return { pSim, margin: eRival - eOwn };
}

function validateTuple(tuple, numBlocks, index) {
    const fail = (msg) => new Error(`aegis-polish: tuple ${index}: ${msg}`);
    if (!tuple || typeof tuple !== 'object') return fail('must be an object');
    if (!(tuple.blocks instanceof Uint32Array) || (tuple.blocks.length !== 4 && tuple.blocks.length !== 8)) {
        return fail('blocks must be a Uint32Array of length 4 or 8');
    }
    for (const b of tuple.blocks) {
        if (b >= numBlocks) return fail(`block index ${b} out of range`);
    }
    if (!Number.isInteger(tuple.r) || tuple.r < 1 || tuple.r > 63) {
        return fail(`r must be an integer in 1..63, got ${tuple.r}`);
    }
    if (typeof tuple.delta !== 'number' || !Number.isFinite(tuple.delta) || tuple.delta <= 0) {
        return fail(`delta must be a positive finite number, got ${tuple.delta}`);
    }
    if (!(tuple.signs instanceof Float64Array) || tuple.signs.length !== tuple.blocks.length) {
        return fail('signs must be a Float64Array matching blocks length');
    }
    for (let i = 0; i < tuple.signs.length; i++) {
        if (tuple.signs[i] !== 1.0 && tuple.signs[i] !== -1.0) return fail(`signs[${i}] must be +/-1.0`);
    }
    if (typeof tuple.dither !== 'number' || !Number.isFinite(tuple.dither)) return fail('dither must be a finite number');
    if (tuple.bit !== 0 && tuple.bit !== 1) return fail(`bit must be 0 or 1, got ${tuple.bit}`);
    if (!(tuple.wTilde instanceof Float64Array) || tuple.wTilde.length !== tuple.blocks.length) {
        return fail('wTilde must be a Float64Array matching blocks length');
    }
    for (let i = 0; i < tuple.wTilde.length; i++) {
        if (!Number.isFinite(tuple.wTilde[i]) || tuple.wTilde[i] < 0) return fail(`wTilde[${i}] must be finite and >= 0`);
    }
    if (typeof tuple.unitScale !== 'number' || !Number.isFinite(tuple.unitScale) || tuple.unitScale <= 0) {
        return fail('unitScale must be a positive finite number');
    }
    return null;
}

/**
 * Applies Stage 5 lookahead polish to a Stage 4-embedded grid.
 *
 * @param {Float64Array} cGrid - Flat DCT grid, modified in place
 * @param {number} blocksW - Number of blocks per row
 * @param {number} blocksH - Number of block rows
 * @param {Array<Object>} tuples - Polish records (one per embedded tuple)
 * @returns {[{nudges: number}|null, Error|null]}
 */
export function applyStage5Polish(cGrid, blocksW, blocksH, tuples) {
    if (!(cGrid instanceof Float64Array) || !Number.isInteger(blocksW) || !Number.isInteger(blocksH) || blocksW < 1 || blocksH < 1 || cGrid.length !== blocksW * blocksH * 64) {
        return [null, new Error(`aegis-polish: cGrid must be a Float64Array of length blocksW*blocksH*64 (got ${cGrid ? cGrid.length : 'null'}, ${blocksW}x${blocksH})`)];
    }
    if (!Array.isArray(tuples)) {
        return [null, new Error('aegis-polish: tuples must be an array of polish records')];
    }
    const numBlocks = blocksW * blocksH;
    for (let i = 0; i < tuples.length; i++) {
        const err = validateTuple(tuples[i], numBlocks, i);
        if (err) return [null, err];
    }

    // Reverse index: block -> tuple indices touching it.
    const blockToTuples = new Array(numBlocks);
    for (let b = 0; b < numBlocks; b++) blockToTuples[b] = [];
    tuples.forEach((tuple, index) => {
        for (const b of tuple.blocks) blockToTuples[b].push(index);
    });

    // Simulate the whole grid through the recompression channel once.
    const cSim = new Float64Array(numBlocks * 64);
    for (let b = 0; b < numBlocks; b++) writeBlock(cSim, b, simulateBlock(extractBlock(cGrid, b)));

    let nudges = 0;
    for (let ti = 0; ti < tuples.length; ti++) {
        const tuple = tuples[ti];
        // Up to 3 discrete steps per tuple: the Q_SIM_68 simulation is
        // plateaued at Q_OUT_92 granularity, so a single step often
        // leaves the simulated value unchanged. Each committed step
        // refreshes cSim so the next step (and sibling tuples) see it.
        for (let attempt = 0; attempt < 3; attempt++) {
            const { pSim, margin } = tupleProjection(cSim, tuple);
            if (margin >= 0.12 * tuple.delta) break;
            let iStar = 0;
            for (let i = 1; i < tuple.wTilde.length; i++) {
                if (tuple.wTilde[i] > tuple.wTilde[iStar]) iStar = i;
            }
            const bStar = tuple.blocks[iStar];
            const d_m = tuple.dither + tuple.bit * (0.5 * tuple.delta);
            const dpNeeded = latticeTarget(pSim, d_m, tuple.delta) - pSim;
            if (dpNeeded === 0) break;
            const step = Math.sign(dpNeeded * (tuple.signs[iStar] * tuple.unitScale)) * Q_OUT_92_LUMA[tuple.r];
            const tentativeBlock = extractBlock(cGrid, bStar);
            tentativeBlock[tuple.r] += step;
            const simBlock = simulateBlock(tentativeBlock);
            const override = { block: bStar, values: simBlock };
            if (tupleProjection(cSim, tuple, override).margin <= margin) break;
            let gateOk = true;
            for (const siblingIndex of blockToTuples[bStar]) {
                if (siblingIndex === ti) continue;
                const sibling = tuples[siblingIndex];
                if (tupleProjection(cSim, sibling, override).margin < 0.15 * sibling.delta) {
                    gateOk = false;
                    break;
                }
            }
            if (!gateOk) break;
            cGrid[(bStar << 6) | tuple.r] += step;
            writeBlock(cSim, bStar, simBlock);
            nudges++;
        }
    }
    // Final step (spec §5 Stage 5 step 4): quantize the whole grid by
    // Q_OUT_92 with ties-to-even rounding. Idempotent when Stage 4's
    // inter-pass sync already left exact multiples, but never assumed.
    for (let b = 0; b < numBlocks; b++) {
        writeBlock(cGrid, b, dequantizeBlock(quantizeBlockNearestEven(extractBlock(cGrid, b), Q_OUT_92_LUMA), Q_OUT_92_LUMA));
    }
    return [{ nudges }, null];
}
