import { describe, it, expect } from '../../utils/test-runner.js';
import { latticeTarget, obliqueShift } from '../../../src/information-theory/steganography/aegis-lattice.js';
import { normalizeCappedWeights } from '../../../src/utils/aegis-math.js';

const INV_SQRT8 = 1.0 / Math.sqrt(8.0);

describe('AEGIS lattice shift — oblique dot-product invariance (spec §8.2)', () => {
    it('unweighted receiver dot product matches pStar within 1e-9 under 10000:1 weight skew', () => {
        const cases = [
            { c: new Float64Array([12.3, -4.1, 7.7, 0.2, -9.8, 3.3, 5.5, -1.1]), d: 1.7, m: 1 },
            { c: new Float64Array([-20.0, 18.0, -14.0, 12.0, -10.0, 8.0, -6.0, 4.0]), d: -3.2, m: 0 },
            { c: new Float64Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]), d: 0.4, m: 1 }
        ];
        const delta = 22.4;
        for (const { c, d, m } of cases) {
            const signs = new Float64Array([1, -1, 1, 1, -1, -1, 1, -1]);
            const wTilde = normalizeCappedWeights(new Float64Array([10000, 1, 1, 1, 1, 1, 1, 1]), 0.45);
            let p = 0;
            for (let i = 0; i < 8; i++) p += c[i] * signs[i] * INV_SQRT8;
            const d_m = d + m * (0.5 * delta);
            const pStar = latticeTarget(p, d_m, delta);
            const deltas = obliqueShift(pStar - p, signs, wTilde);
            let pNew = 0;
            for (let i = 0; i < 8; i++) pNew += (c[i] + deltas[i]) * signs[i] * INV_SQRT8;
            expect(Math.abs(pNew - pStar)).toBeLessThan(1e-9);
        }
    });

    it('identity holds for arbitrary weights: sum(delta_i * u_i) = dp', () => {
        const dp = 3.75;
        const signs = new Float64Array([-1, -1, 1, -1, 1, 1, -1, 1]);
        const wTilde = normalizeCappedWeights(new Float64Array([3, 1, 2, 5, 4, 2, 1, 3]), 0.45);
        const deltas = obliqueShift(dp, signs, wTilde);
        let sum = 0;
        for (let i = 0; i < 8; i++) sum += deltas[i] * signs[i] * INV_SQRT8;
        expect(Math.abs(sum - dp)).toBeLessThan(1e-12);
    });

    it('latticeTarget snaps to the nearest offset lattice point', () => {
        expect(latticeTarget(10.1, 1.7, 22.4)).toBeCloseTo(1.7, 9);
        expect(latticeTarget(22.0, 1.7, 22.4)).toBeCloseTo(24.1, 9); // 1.7 + 22.4
        expect(latticeTarget(-11.2, 1.7, 22.4)).toBeCloseTo(-20.7, 9); // 1.7 - 22.4
    });

    it('rejects malformed inputs (fail closed)', () => {
        expect(() => obliqueShift(1, new Float64Array(7), new Float64Array(8))).toThrow();
        expect(() => obliqueShift(1, new Float64Array([1, 1, 1, 1, 1, 1, 1, 0]), new Float64Array(8))).toThrow();
        expect(() => obliqueShift(NaN, new Float64Array(8).fill(1), new Float64Array(8).fill(0.125))).toThrow();
    });
});
