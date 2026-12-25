import { describe, it, expect } from '../../utils/test-runner.js';
import { computeLatticeLlr, logSumExp } from '../../../src/information-theory/steganography/aegis-lattice.js';

describe('computeLatticeLlr — soft LLR extractor', () => {
    it('logSumExp matches direct computation', () => {
        expect(logSumExp(0, 0, 0)).toBeCloseTo(Math.log(3), 12);
        expect(logSumExp(-1000, -1000, -1000)).toBeCloseTo(-1000 + Math.log(3), 9);
        expect(logSumExp(1, 2, 3)).toBeCloseTo(Math.log(Math.exp(1) + Math.exp(2) + Math.exp(3)), 12);
    });

    it('sign: projection on the bit-0 lattice favors 0; on bit-1 lattice favors 1', () => {
        expect(computeLatticeLlr(10, 10, 18, 2)).toBeGreaterThan(0);
        expect(computeLatticeLlr(19, 10, 18, 2)).toBeLessThan(0); // d0 + delta/2
        expect(computeLatticeLlr(28, 10, 18, 2)).toBeGreaterThan(0); // d0 + delta
    });

    it('sign symmetry: llr(d0 + delta/2) === -llr(d0)', () => {
        for (const qRx of [1, 2, 7, 16]) {
            expect(computeLatticeLlr(10 + 9, 10, 18, qRx)).toBeCloseTo(-computeLatticeLlr(10, 10, 18, qRx), 9);
        }
    });

    it('periodicity: llr(pHat + delta) === llr(pHat)', () => {
        for (const pHat of [0, 3.7, 12.25, -5.5]) {
            expect(computeLatticeLlr(pHat + 18, 10, 18, 2)).toBeCloseTo(computeLatticeLlr(pHat, 10, 18, 2), 12);
        }
    });

    it('finite, non-NaN at qRx = 1 (QF 100) and qRx = 16 (QF 50), clamped to [-30, 30]', () => {
        for (const qRx of [1, 16]) {
            for (const pHat of [10, 19, 13.5, 0, -40]) {
                const llr = computeLatticeLlr(pHat, 10, 18, qRx);
                expect(Number.isFinite(llr)).toBe(true);
                expect(llr).toBeGreaterThanOrEqual(-30);
                expect(llr).toBeLessThanOrEqual(30);
            }
        }
    });

    it('monotonic decreasing in |y| away from the bit-0 lattice', () => {
        let prev = Infinity;
        for (let offset = 0; offset <= 9; offset += 0.5) {
            const llr = computeLatticeLlr(10 + offset, 10, 18, 4);
            expect(llr).toBeLessThanOrEqual(prev + 1e-12);
            prev = llr;
        }
    });

    it('rejects invalid inputs (fail closed)', () => {
        expect(() => computeLatticeLlr(NaN, 0, 18, 2)).toThrow();
        expect(() => computeLatticeLlr(0, 0, 0, 2)).toThrow();
        expect(() => computeLatticeLlr(0, 0, -18, 2)).toThrow();
        expect(() => computeLatticeLlr(0, 0, 18, 0)).toThrow();
    });
});
