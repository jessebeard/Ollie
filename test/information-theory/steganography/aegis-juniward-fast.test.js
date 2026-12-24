import { describe, it, expect } from '../../utils/test-runner.js';
import {
    DB8_HPDF,
    DB8_LPDF,
    AEGIS_SIGMA,
    buildWaveletFootprint,
    computeWaveletPlanes,
    computeAegisCosts
} from '../../../src/information-theory/steganography/aegis-juniward-fast.js';
import { AEGIS_PROFILES, ZIGZAG_TO_RASTER } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { idct8x8, fdct8x8 } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';

const FILTER_LEN = 16;
const EXTENT = 23;

function maxAbsDiff(a, b) {
    let m = 0;
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
    return m;
}

describe('AEGIS Stage 2 — canonical extremal-phase db8 filter bank (spec §5.2)', () => {
    it('LPDF has unit energy: |sum(lpdf^2) - 1| < 1e-14', () => {
        expect(DB8_LPDF.length).toBe(FILTER_LEN);
        expect(Math.abs(DB8_LPDF.reduce((a, b) => a + b * b, 0) - 1)).toBeLessThan(1e-14);
    });

    it('LPDF has DC gain sqrt(2): |sum(lpdf) - sqrt(2)| < 1e-14', () => {
        expect(Math.abs(DB8_LPDF.reduce((a, b) => a + b, 0) - Math.SQRT2)).toBeLessThan(1e-14);
    });

    it('LPDF is orthogonal under even shifts: < 1e-14 for m = 1..7', () => {
        for (let m = 1; m < FILTER_LEN / 2; m++) {
            let s = 0;
            for (let i = 0; i + 2 * m < FILTER_LEN; i++) s += DB8_LPDF[i] * DB8_LPDF[i + 2 * m];
            expect(Math.abs(s)).toBeLessThan(1e-14);
        }
    });

    it('HPDF has 8 vanishing moments: < 1e-9 for k = 0..7', () => {
        for (let k = 0; k < 8; k++) {
            let s = 0;
            for (let j = 0; j < FILTER_LEN; j++) s += Math.pow(j, k) * DB8_HPDF[j];
            expect(Math.abs(s)).toBeLessThan(1e-9);
        }
    });

    it('HPDF/LPDF are QMF pairs: lpdf[n] = (-1)^n * hpdf[15-n] (exact)', () => {
        for (let n = 0; n < FILTER_LEN; n++) {
            expect(DB8_LPDF[n]).toBe(Math.pow(-1, n) * DB8_HPDF[FILTER_LEN - 1 - n]);
        }
        expect(Math.abs(DB8_HPDF.reduce((a, b) => a + b, 0))).toBeLessThan(1e-14);
    });

    it('AEGIS_SIGMA is 2^-6', () => {
        expect(AEGIS_SIGMA).toBe(0.015625);
    });
});

describe('AEGIS Stage 2 — wavelet footprint (naive 2D reference)', () => {
    it('footprint has shape 3 subbands x 64 modes x 23 x 23', () => {
        const fp = buildWaveletFootprint();
        expect(fp).toBeInstanceOf(Float64Array);
        expect(fp.length).toBe(3 * 64 * EXTENT * EXTENT);
        expect(buildWaveletFootprint()).toBe(fp); // cached
    });

    it('footprint equals finite difference of direct wavelet computation (interior block)', () => {
        // 64x64 image = 8x8 blocks; block (by=2, bx=2) only, single mode r=1.
        // Check only dyIdx/dxIdx >= 15 (offsets >= 0), where the 16-tap window
        // lies fully inside the plane, so mirror padding contributes nothing
        // and the direct-influence footprint must match exactly.
        const blocksW = 8, blocksH = 8, W = 64, H = 64;
        const targetBlock = 2 * blocksW + 2;
        const makeGrid = (coeffValue) => {
            const grid = new Float64Array(blocksW * blocksH * 64);
            grid[(targetBlock << 6) | 1] = coeffValue; // r=1
            return grid;
        };
        const planes0 = waveletPlanesFromGrid(makeGrid(0), blocksW, blocksH);
        const planes1 = waveletPlanesFromGrid(makeGrid(1.0), blocksW, blocksH);
        const fp = buildWaveletFootprint();
        for (const sub of [0, 1, 2]) {
            for (const dyIdx of [15, 16, 20, 22]) {
                for (const dxIdx of [15, 16, 20, 22]) {
                    const oy = 2 * 8 + dyIdx;
                    const ox = 2 * 8 + dxIdx;
                    const expected = planes1[sub][oy * (W + 15) + ox] - planes0[sub][oy * (W + 15) + ox];
                    const actual = fp[((sub * 64 + 1) * EXTENT + dyIdx) * EXTENT + dxIdx];
                    expect(Math.abs(expected - actual)).toBeLessThan(1e-9);
                }
            }
        }
    });
});

describe('AEGIS Stage 2 — separable vs naive 2D 23x23 equivalence', () => {
    it('computeAegisCosts (separable) matches naive footprint dot product on a test block', () => {
        const blocksW = 4, blocksH = 4, W = 32, H = 32;
        const grid = new Float64Array(blocksW * blocksH * 64);
        for (let i = 0; i < grid.length; i++) grid[i] = ((i * 37) % 29) - 14; // deterministic texture
        const [out, err] = computeAegisCosts(grid, blocksW, blocksH, 1);
        expect(err).toBe(null);
        const targetBlock = 5; // interior block (by=1, bx=1)
        const by = Math.floor(targetBlock / blocksW) * 8;
        const bx = (targetBlock % blocksW) * 8;
        const planes = waveletPlanesFromGrid(grid, blocksW, blocksH);
        const xi = planes.map(w => {
            const arr = new Float64Array(w.length);
            for (let i = 0; i < w.length; i++) arr[i] = 1 / (Math.abs(w[i]) + AEGIS_SIGMA);
            return arr;
        });
        const fp = buildWaveletFootprint();
        for (let z = 1; z <= AEGIS_PROFILES[1].kMax; z++) {
            const r = ZIGZAG_TO_RASTER[z];
            let naive = 0;
            for (let sub = 0; sub < 3; sub++) {
                for (let dyIdx = 0; dyIdx < EXTENT; dyIdx++) {
                    for (let dxIdx = 0; dxIdx < EXTENT; dxIdx++) {
                        naive += Math.abs(fp[((sub * 64 + r) * EXTENT + dyIdx) * EXTENT + dxIdx]) *
                                 xi[sub][(by + dyIdx) * (W + 15) + (bx + dxIdx)];
                    }
                }
            }
            expect(Math.abs(out.rho[(targetBlock << 6) | r] - naive)).toBeLessThan(1e-6);
        }
    });
});

describe('AEGIS Stage 2 — computeAegisCosts (spec §5.2 step 4)', () => {
    it('flat image: xi = 1/sigma everywhere, rho > 0 for active modes, 0 elsewhere', () => {
        const blocksW = 4, blocksH = 4;
        const grid = new Float64Array(blocksW * blocksH * 64); // all-zero coeff -> plane all 128
        const [out, err] = computeAegisCosts(grid, blocksW, blocksH, 0);
        expect(err).toBe(null);
        const { rho, weights } = out;
        expect(rho.length).toBe(blocksW * blocksH * 64);
        expect(weights.length).toBe(blocksW * blocksH * 64);
        for (let b = 0; b < blocksW * blocksH; b++) {
            expect(rho[b << 6]).toBe(0); // DC never active
            expect(weights[b << 6]).toBe(0);
            for (let z = 1; z <= AEGIS_PROFILES[0].kMax; z++) {
                const idx = (b << 6) | ZIGZAG_TO_RASTER[z];
                expect(rho[idx]).toBeGreaterThan(0);
                expect(weights[idx]).toBeCloseTo(1 / (rho[idx] * rho[idx] + 1e-6), 9);
            }
            for (let z = AEGIS_PROFILES[0].kMax + 1; z < 64; z++) {
                const idx = (b << 6) | ZIGZAG_TO_RASTER[z];
                expect(rho[idx]).toBe(0);
                expect(weights[idx]).toBe(0);
            }
        }
    });

    it('profile 1 (VAULT) fills z=1..14, profile 0 (FORTRESS) only z=1..9', () => {
        const blocksW = 2, blocksH = 2;
        const grid = new Float64Array(blocksW * blocksH * 64);
        const [fortress] = computeAegisCosts(grid, blocksW, blocksH, 0);
        const [vault] = computeAegisCosts(grid, blocksW, blocksH, 1);
        for (let z = 10; z <= 14; z++) {
            const idx = ZIGZAG_TO_RASTER[z];
            expect(fortress.rho[idx]).toBe(0);
            expect(vault.rho[idx]).toBeGreaterThan(0);
        }
    });

    it('textured image has lower rho than flat image (predictability)', () => {
        const blocksW = 4, blocksH = 4;
        const flat = new Float64Array(blocksW * blocksH * 64);
        const textured = new Float64Array(blocksW * blocksH * 64);
        for (let b = 0; b < blocksW * blocksH; b++) textured[(b << 6) | 1] = 120;
        const [flatOut] = computeAegisCosts(flat, blocksW, blocksH, 0);
        const [texOut] = computeAegisCosts(textured, blocksW, blocksH, 0);
        const idx = (6 << 6) | ZIGZAG_TO_RASTER[1]; // interior block
        expect(texOut.rho[idx]).toBeLessThan(flatOut.rho[idx]);
    });

    it('deterministic: repeated calls produce identical rho and weights', () => {
        const blocksW = 3, blocksH = 2;
        const grid = new Float64Array(blocksW * blocksH * 64);
        for (let i = 0; i < grid.length; i++) grid[i] = ((i * 13) % 17) - 8;
        const [a] = computeAegisCosts(grid, blocksW, blocksH, 1);
        const [b] = computeAegisCosts(grid, blocksW, blocksH, 1);
        expect(maxAbsDiff(a.rho, b.rho)).toBe(0);
        expect(maxAbsDiff(a.weights, b.weights)).toBe(0);
    });

    it('fail closed on malformed inputs', () => {
        expect(computeAegisCosts(new Float64Array(63), 1, 1, 0)[1]).toBeInstanceOf(Error);
        expect(computeAegisCosts(new Float64Array(64), 1, 1, 2)[1]).toBeInstanceOf(Error);
        expect(computeAegisCosts(new Float64Array(64), 0, 1, 0)[1]).toBeInstanceOf(Error);
        expect(computeAegisCosts(null, 1, 1, 0)[1]).toBeInstanceOf(Error);
    });
});

// Test helper: reconstruct spatial plane from a flat grid, then wavelet planes.
function waveletPlanesFromGrid(grid, blocksW, blocksH) {
    const W = blocksW * 8, H = blocksH * 8;
    const plane = new Float64Array(W * H);
    for (let b = 0; b < blocksW * blocksH; b++) {
        const block = new Float64Array(64);
        for (let r = 0; r < 64; r++) block[r] = grid[(b << 6) | r];
        const [spatial, err] = idct8x8(block);
        if (err) throw err;
        const bx = (b % blocksW) * 8, by = Math.floor(b / blocksW) * 8;
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) plane[(by + y) * W + (bx + x)] = spatial[y * 8 + x] + 128;
    }
    const { LH, HL, HH } = computeWaveletPlanes(plane, W, H);
    return [LH, HL, HH];
}

describe('AEGIS Stage 2 — rail-aware headroom penalty', () => {
    it('constant-255 block reports headroom [255, 0] and extremal positions', () => {
        const grid = new Float64Array(64);
        grid[0] = 1016; // constant 255 spatial block
        const [costs, err] = computeAegisCosts(grid, 1, 1, 0);
        expect(err).toBe(null);
        expect(Math.abs(costs.headroom[0] - 255)).toBeLessThan(1e-9);
        expect(Math.abs(costs.headroom[1] - 0)).toBeLessThan(1e-9);
        expect(costs.extremal[0]).toBe(0);
        expect(costs.extremal[1]).toBe(0);
    });

    it('tight-rail block gets a smooth rho penalty vs an identical shifted block', () => {
        // Horizontal ramp 250..255 (headroom high = 0) vs the same ramp
        // shifted down by 40 (headroom high = 40): same wavelet response,
        // so the tight block's rho must be exactly penalty-scaled.
        const makeGrid = (offset) => {
            const spatial = new Float64Array(64);
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) spatial[y * 8 + x] = 250 + x * 0.7 + offset - 128;
            const [dct] = fdct8x8(spatial);
            return dct;
        };
        const [tight] = computeAegisCosts(makeGrid(0), 1, 1, 0);
        const [loose] = computeAegisCosts(makeGrid(-40), 1, 1, 0);
        expect(tight.headroom[1]).toBeLessThan(12);
        expect(loose.headroom[1]).toBeGreaterThanOrEqual(12);
        expect(tight.rho[1] / loose.rho[1]).toBeGreaterThan(5); // penalty ~10x at headroom 0
    });

    it('mid-gray block is not penalized', () => {
        const grid = new Float64Array(64);
        grid[1] = 10; // spatial range well inside 6..249
        const [costs, err] = computeAegisCosts(grid, 1, 1, 0);
        expect(err).toBe(null);
        expect(costs.headroom[1]).toBeGreaterThanOrEqual(12);
        expect(costs.weights[1]).toBeGreaterThan(1e-8);
    });
});
