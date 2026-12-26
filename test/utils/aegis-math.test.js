import { describe, it, expect } from '../utils/test-runner.js';
import { roundNearestEven, normalizeCappedWeights, crc16Sdlc } from '../../src/utils/aegis-math.js';

describe('AEGIS-DCT math determinism (spec §1.3, §5 Pass B, §4.1)', () => {
    it('roundNearestEven: ties go to even (spec acceptance test 1)', () => {
        expect(roundNearestEven(2.5)).toBe(2);
        expect(roundNearestEven(3.5)).toBe(4);
        expect(roundNearestEven(-2.5)).toBe(-2);
        expect(roundNearestEven(-3.5)).toBe(-4);
        expect(roundNearestEven(0.5)).toBe(0);
        expect(roundNearestEven(1.5)).toBe(2);
        expect(roundNearestEven(-0.5)).toBe(0);
        expect(roundNearestEven(4.5)).toBe(4);
        expect(roundNearestEven(5.5)).toBe(6);
    });

    it('roundNearestEven: non-ties and integers', () => {
        expect(roundNearestEven(2.4)).toBe(2);
        expect(roundNearestEven(2.6)).toBe(3);
        expect(roundNearestEven(-2.4)).toBe(-2);
        expect(roundNearestEven(-2.6)).toBe(-3);
        expect(roundNearestEven(0)).toBe(0);
        expect(roundNearestEven(4)).toBe(4);
        expect(roundNearestEven(-4)).toBe(-4);
        expect(roundNearestEven(0.4999999)).toBe(0);
    });

    it('roundNearestEven rejects non-finite input (fail closed)', () => {
        expect(() => roundNearestEven(NaN)).toThrow();
        expect(() => roundNearestEven(Infinity)).toThrow();
        expect(() => roundNearestEven(-Infinity)).toThrow();
        expect(() => roundNearestEven('2.5')).toThrow();
    });

    it('normalizeCappedWeights: uniform input stays uniform, sum 1', () => {
        const out = normalizeCappedWeights(new Float64Array(8).fill(0.125));
        expect(out).toBeInstanceOf(Float64Array);
        for (const w of out) expect(w).toBeCloseTo(0.125, 9);
    });

    it('normalizeCappedWeights: 10000:1 skew caps at 0.45 and redistributes (acceptance test 2 setup)', () => {
        const out = normalizeCappedWeights(new Float64Array([10000, 1, 1, 1, 1, 1, 1, 1]));
        let sum = 0;
        for (const w of out) { sum += w; expect(w).toBeLessThanOrEqual(0.45 + 1e-12); }
        expect(sum).toBeCloseTo(1.0, 9);
        expect(out[0]).toBeCloseTo(0.45, 9);
        for (let i = 1; i < 8; i++) expect(out[i]).toBeCloseTo(0.55 / 7, 9);
    });

    it('normalizeCappedWeights: all-zero input falls back to uniform', () => {
        const out = normalizeCappedWeights(new Float64Array(4));
        for (const w of out) expect(w).toBeCloseTo(0.25, 9);
    });

    it('normalizeCappedWeights: impossible cap (n*wCap < 1) falls back to uniform', () => {
        const out = normalizeCappedWeights(new Float64Array([0.6, 0.4]));
        expect(out[0]).toBeCloseTo(0.5, 9);
        expect(out[1]).toBeCloseTo(0.5, 9);
    });

    it('normalizeCappedWeights: custom cap respected', () => {
        const out = normalizeCappedWeights(new Float64Array([10, 1, 1, 1]), 0.3);
        let sum = 0;
        for (const w of out) { sum += w; expect(w).toBeLessThanOrEqual(0.3 + 1e-12); }
        expect(sum).toBeCloseTo(1.0, 9);
    });

    it('normalizeCappedWeights: rejects empty, negative, and non-finite weights', () => {
        expect(() => normalizeCappedWeights(new Float64Array(0))).toThrow();
        expect(() => normalizeCappedWeights(new Float64Array([-1, 2]))).toThrow();
        expect(() => normalizeCappedWeights(new Float64Array([NaN, 1]))).toThrow();
    });

    it('crc16Sdlc: CRC-16/X25 check value for "123456789" is 0x906E', () => {
        expect(crc16Sdlc(new TextEncoder().encode('123456789'))).toBe(0x906E);
    });

    it('crc16Sdlc: empty input is 0x0000 (init xorOut cancel)', () => {
        expect(crc16Sdlc(new Uint8Array(0))).toBe(0x0000);
    });

    it('crc16Sdlc: deterministic and input-sensitive', () => {
        const a = new Uint8Array([1, 2, 3, 4]);
        const b = new Uint8Array([1, 2, 3, 5]);
        expect(crc16Sdlc(a)).toBe(crc16Sdlc(a));
        expect(crc16Sdlc(a) === crc16Sdlc(b)).toBe(false);
    });
});
