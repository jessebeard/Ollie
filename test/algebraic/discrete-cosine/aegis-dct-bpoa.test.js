import { describe, it, expect } from '../../utils/test-runner.js';
import { fdct8x8, idct8x8, applyBpoa, syncBlockSpatialRounding, syncBlockQuantizationOnly } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

function maxAbsDiff(a, b) {
    let m = 0;
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
    return m;
}

describe('AEGIS flat Float64 DCT / BPOA (spec §1.1, §5 Stage 1)', () => {
    it('fdct/idct roundtrip recovers spatial block within 1e-9', () => {
        const spatial = new Float64Array(64);
        for (let i = 0; i < 64; i++) spatial[i] = ((i * 37) % 61) - 30 + 0.25 * (i % 5);
        const [coeff, e1] = fdct8x8(spatial);
        expect(e1).toBe(null);
        const [back, e2] = idct8x8(coeff);
        expect(e2).toBe(null);
        expect(maxAbsDiff(spatial, back)).toBeLessThan(1e-9);
    });

    it('constant level-shifted block maps to DC only (DC = 8 * level)', () => {
        const [coeff] = fdct8x8(new Float64Array(64).fill(10));
        expect(coeff[0]).toBeCloseTo(80, 9);
        for (let i = 1; i < 64; i++) expect(Math.abs(coeff[i])).toBeLessThan(1e-9);
    });

    it('fdct/idct reject wrong-length input (fail closed)', () => {
        expect(fdct8x8(new Float64Array(63))[1]).toBeInstanceOf(Error);
        expect(idct8x8(new Float64Array(65))[1]).toBeInstanceOf(Error);
    });

    it('syncBlockSpatialRounding is idempotent on the flat grid', () => {
        const grid = new Float64Array(64);
        grid[0] = 123.4;
        grid[1] = 17.6;
        grid[9] = -8.2;
        const [ok, err] = syncBlockSpatialRounding(grid, 0, Q_OUT_92_LUMA);
        expect(ok).toBe(true);
        expect(err).toBe(null);
        const once = grid.slice();
        const [ok2, err2] = syncBlockSpatialRounding(grid, 0, Q_OUT_92_LUMA);
        expect(ok2).toBe(true);
        expect(err2).toBe(null);
        expect(maxAbsDiff(once, grid)).toBeLessThan(1e-9);
    });

    it('applyBpoa: DC nudge pulls saturated constant block toward 128 by at most 4 levels', () => {
        // All-255 spatial block: FDCT -> DC = 8*127 = 1016, AC = 0
        const [coeff] = fdct8x8(new Float64Array(64).fill(127));
        const grid = new Float64Array(64);
        grid.set(coeff);
        const [ok, err] = applyBpoa(grid, 1, Q_OUT_92_LUMA);
        expect(ok).toBe(true);
        expect(err).toBe(null);
        // mu 255 -> 251, DC = (251-128)*8 = 984, then Q_OUT_92[0]=3 quantizes exactly
        expect(grid[0]).toBeCloseTo(984, 9);
        for (let i = 1; i < 64; i++) expect(Math.abs(grid[i])).toBeLessThan(1e-9);
    });

    it('applyBpoa: both rails violate -> AC contracted (alpha floor 0.82) and sync clamps to 0..255', () => {
        const grid = new Float64Array(64);
        grid[1] = 2000; // raster 1 single AC: spatial range approx +/-346.8 around 128
        const [ok, err] = applyBpoa(grid, 1, Q_OUT_92_LUMA);
        expect(ok).toBe(true);
        expect(err).toBe(null);
        // AC is contracted (alpha floor 0.82), not zeroed.
        expect(grid[1]).toBeLessThan(2000);
        expect(grid[1]).toBeGreaterThan(0);
        // Baseline sync clamps spatial to 0..255 (spec Stage 1 step 3).
        const [spatial] = idct8x8(grid);
        for (const v of spatial) {
            expect(v + 128).toBeGreaterThanOrEqual(-1e-9);
            expect(v + 128).toBeLessThanOrEqual(255 + 1e-9);
        }
    });

    it('applyBpoa: in-range block receives baseline sync only (integer-spatial projection)', () => {
        const grid = new Float64Array(64);
        grid[1] = 10;
        const [ok, err] = applyBpoa(grid, 1, Q_OUT_92_LUMA);
        expect(ok).toBe(true);
        expect(err).toBe(null);
        // Sync projects the block onto integer spatial values; the AC
        // survives within rounding distance of its original value.
        const [spatial] = idct8x8(grid);
        for (const v of spatial) {
            expect(Math.abs((v + 128) - Math.round(v + 128))).toBeLessThan(1e-9);
        }
        expect(Math.abs(grid[1] - 10)).toBeLessThan(1.5);
    });

    it('audit: syncBlockSpatialRounding is idempotent after first application (13 syncs, saturated + textured)', () => {
        const blocks = [
            new Float64Array(fdct8x8(new Float64Array(64).fill(127))[0]), // constant 255
            new Float64Array(fdct8x8(new Float64Array(64).map((_, i) => ((i * 37) % 120) + 60 - 128))[0]) // textured 60..180
        ];
        for (const grid of blocks) {
            for (let s = 0; s < 13; s++) syncBlockSpatialRounding(grid, 0, Q_OUT_92_LUMA);
            const once = grid.slice();
            syncBlockSpatialRounding(grid, 0, Q_OUT_92_LUMA);
            expect(maxAbsDiff(once, grid)).toBeLessThan(1e-9);
        }
    });

    it('audit: spatial-rounding step can shift a coefficient beyond Q/2 (margin-collapse mechanism)', () => {
        const grid = new Float64Array(fdct8x8(new Float64Array(64).map((_, i) => ((i * 37) % 120) + 60 - 128))[0]);
        const before = grid[1];
        syncBlockSpatialRounding(grid, 0, Q_OUT_92_LUMA);
        // Q_OUT_92[1] = 2, so quantize-only would move coeff[1] by <= 1.0.
        // The IDCT->round->FDCT step moves it further (rounding-error vector
        // of norm up to 4). This is why inter-pass sync uses quantize-only.
        expect(Math.abs(grid[1] - before)).toBeGreaterThan(1.0);
    });

    it('audit: syncBlockQuantizationOnly moves every coefficient by at most Q/2', () => {
        const grid = new Float64Array(fdct8x8(new Float64Array(64).map((_, i) => ((i * 37) % 120) + 60 - 128))[0]);
        const before = grid.slice();
        const [ok, err] = syncBlockQuantizationOnly(grid, 0, Q_OUT_92_LUMA);
        expect(ok).toBe(true);
        expect(err).toBe(null);
        for (let r = 0; r < 64; r++) expect(Math.abs(grid[r] - before[r])).toBeLessThanOrEqual(Q_OUT_92_LUMA[r] / 2 + 1e-9);
    });

    it('applyBpoa rejects malformed grids (fail closed)', () => {
        expect(applyBpoa(new Float64Array(63), 1, Q_OUT_92_LUMA)[1]).toBeInstanceOf(Error);
        expect(applyBpoa(new Float64Array(128), 1, Q_OUT_92_LUMA)[1]).toBeInstanceOf(Error);
        expect(applyBpoa(null, 1, Q_OUT_92_LUMA)[1]).toBeInstanceOf(Error);
    });
});
