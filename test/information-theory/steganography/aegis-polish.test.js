import { describe, it, expect } from '../../utils/test-runner.js';
import { applyStage5Polish } from '../../../src/information-theory/steganography/aegis-polish.js';
import { Q_FLOOR_QF66_RASTER, Q_OUT_92_LUMA } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { normalizeCappedWeights } from '../../../src/utils/aegis-math.js';
import { ZIGZAG_TO_RASTER } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

const INV_SQRT8 = 1.0 / Math.sqrt(8.0);
const R1 = ZIGZAG_TO_RASTER[1]; // raster index of mode z=1

function payloadTuple(blocks, { dither = 0, bit = 0, signs = null, wTilde = null, delta = 2.25 * Q_FLOOR_QF66_RASTER[R1] } = {}) {
    return {
        blocks: Uint32Array.from(blocks),
        r: R1,
        delta,
        signs: signs || new Float64Array(8).fill(1.0),
        dither,
        bit,
        wTilde: wTilde || new Float64Array(8).fill(0.125),
        unitScale: INV_SQRT8
    };
}

describe('AEGIS Stage 5 — lookahead polish (spec §5 Stage 5)', () => {
    it('nudges the max-weight coordinate by exactly one Q_OUT_92 step when margin is bad', async () => {
        const blocksW = 64, blocksH = 64;
        const grid = new Float64Array(blocksW * blocksH * 64);
        // Blocks 0,1 at c=4: channel simulation maps 4 -> 7 (Q_SIM_68 step),
        // so pSim = 2*7/sqrt(8) ~ 4.95, between own lattice 0 and rival 9
        // (bad margin). Block 0 sits on a simulation boundary: 4 -> 2 maps
        // 7 -> 0, so a -2 step genuinely lowers the simulated projection.
        grid[(0 << 6) | R1] = 4;
        grid[(1 << 6) | R1] = 4;
        const before = grid.slice();
        const skewed = payloadTuple([0, 1, 2, 3, 4, 5, 6, 7]);
        skewed.wTilde = normalizeCappedWeights(new Float64Array([100, 1, 1, 1, 1, 1, 1, 1]), 0.45);
        const [result, err] = applyStage5Polish(grid, blocksW, blocksH, [skewed]);
        expect(err).toBe(null);
        expect(result.nudges).toBe(1);
        expect(grid[(0 << 6) | R1]).toBeCloseTo(before[(0 << 6) | R1] - Q_OUT_92_LUMA[R1], 9);
        for (let i = 1; i < 8; i++) expect(grid[(i << 6) | R1]).toBe(before[(i << 6) | R1]);
    });

    it('leaves well-separated tuples untouched', async () => {
        const blocksW = 64, blocksH = 64;
        const grid = new Float64Array(blocksW * blocksH * 64);
        // Projection exactly on the own lattice (bit 0, dither 0): p = 0
        const [result, err] = applyStage5Polish(grid, blocksW, blocksH, [payloadTuple([0, 1, 2, 3, 4, 5, 6, 7])]);
        expect(err).toBe(null);
        expect(result.nudges).toBe(0);
    });

    it('non-interference gate blocks a nudge that would leave a sibling below 0.15*delta', async () => {
        const blocksW = 64, blocksH = 64;
        const grid = new Float64Array(blocksW * blocksH * 64);
        // Both tuples sit on simulation boundaries (c=4 -> simulated 7).
        // Tuple 1 (blocks 0..7, all signs +1): pSim ~ 4.95, bad margin;
        // a -2 step on block 0 would improve it. Tuple 2 (blocks 0, 8..14)
        // has sign -1 on the shared block 0 and +1 on blocks 8, 9:
        // pSim = (-7 + 7 + 7)/sqrt(8) ~ 2.47 (margin ~4.05, above 2.7).
        // The same -2 step on block 0 would push tuple 2 to pSim ~ 4.95
        // (margin ~-0.9), so the gate must block the commit.
        grid[(0 << 6) | R1] = 4;
        grid[(1 << 6) | R1] = 4;
        grid[(8 << 6) | R1] = 4;
        grid[(9 << 6) | R1] = 4;
        const before = grid.slice();
        const t1 = payloadTuple([0, 1, 2, 3, 4, 5, 6, 7]);
        t1.wTilde = normalizeCappedWeights(new Float64Array([100, 1, 1, 1, 1, 1, 1, 1]), 0.45);
        const t2 = payloadTuple([0, 8, 9, 10, 11, 12, 13, 14]);
        t2.signs = new Float64Array([-1, 1, 1, 1, 1, 1, 1, 1]);
        const tuples = [t1, t2];
        const [result, err] = applyStage5Polish(grid, blocksW, blocksH, tuples);
        expect(err).toBe(null);
        expect(result.nudges).toBe(0);
        for (let i = 0; i < grid.length; i++) expect(grid[i]).toBe(before[i]);
    });

    it('second tuple evaluates against fresh cSim after the first commit', async () => {
        // Tuple 1 at z=1 (r=1) nudges block 0 4->2. Tuple 2 at z=2 (r=8)
        // shares block 0 and is bad against STALE cSim (margin -2.31, would
        // nudge block 0 at r=8), but the r=1 step changes block 0's spatial
        // rounding, so against FRESH cSim its simulated r=8 value and margin
        // are good and it must not nudge. Asserting nudges == 1 with block 0
        // at r=2 unchanged proves subsequent tuples see updated cSim.
        // (Two commits on the same block are precluded by the sibling gate:
        // after a commit, every tuple touching bStar is >= 0.15*delta on the
        // fresh state, above the 0.12*delta nudge threshold.)
        const blocksW = 64, blocksH = 64;
        const grid = new Float64Array(blocksW * blocksH * 64);
        grid[(0 << 6) | R1] = 4;
        grid[(1 << 6) | R1] = 4;
        const R2 = ZIGZAG_TO_RASTER[2];
        grid[(0 << 6) | R2] = 4;
        grid[(8 << 6) | R2] = 4;
        const before = grid.slice();
        const t1 = payloadTuple([0, 1, 2, 3, 4, 5, 6, 7]);
        t1.wTilde = normalizeCappedWeights(new Float64Array([100, 1, 1, 1, 1, 1, 1, 1]), 0.45);
        const t2 = payloadTuple([0, 8, 9, 10, 11, 12, 13, 14]);
        t2.r = R2;
        t2.wTilde = normalizeCappedWeights(new Float64Array([100, 1, 1, 1, 1, 1, 1, 1]), 0.45);
        const [result, err] = applyStage5Polish(grid, blocksW, blocksH, [t1, t2]);
        expect(err).toBe(null);
        expect(result.nudges).toBe(1);
        expect(grid[(0 << 6) | R1]).toBeCloseTo(before[(0 << 6) | R1] - 2, 9);
        expect(grid[(0 << 6) | R2]).toBe(before[(0 << 6) | R2]);
    });

    it('final step quantizes every coefficient to Q_OUT_92 multiples (roundNearestEven)', async () => {
        const blocksW = 4, blocksH = 4;
        const grid = new Float64Array(blocksW * blocksH * 64);
        grid[(0 << 6) | R1] = 3.3;
        grid[(1 << 6) | 2] = 7.7;
        grid[(2 << 6) | 9] = -5.5;
        const [result, err] = applyStage5Polish(grid, blocksW, blocksH, []);
        expect(err).toBe(null);
        expect(result.nudges).toBe(0);
        for (let i = 0; i < grid.length; i++) {
            const q = Q_OUT_92_LUMA[i % 64];
            expect(Math.abs(grid[i] / q - Math.round(grid[i] / q))).toBeLessThan(1e-9);
        }
    });

    it('fail closed on malformed inputs', async () => {
        expect(applyStage5Polish(new Float64Array(63), 1, 1, [])[1]).toBeInstanceOf(Error);
        expect(applyStage5Polish(new Float64Array(64), 1, 1, null)[1]).toBeInstanceOf(Error);
        expect(applyStage5Polish(new Float64Array(64), 1, 1, [{ blocks: new Uint32Array(8), r: 0, delta: 1, signs: new Float64Array(8).fill(1), dither: 0, bit: 0, wTilde: new Float64Array(8).fill(0.125), unitScale: 1 }])[1]).toBeInstanceOf(Error);
    });
});
