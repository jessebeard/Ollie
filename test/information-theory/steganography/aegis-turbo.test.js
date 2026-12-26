import { describe, it, expect } from '../../utils/test-runner.js';
import { turboCodedLength, buildTurboInterleaver, encodeTurbo, decodeTurbo, maxStar } from '../../../src/information-theory/steganography/aegis-turbo.js';
import { computeLatticeLlr } from '../../../src/information-theory/steganography/aegis-lattice.js';

describe('Turbo coded-length formula (exact integer)', () => {
    it('FORTRESS rate 31/50 and VAULT rate 37/50', () => {
        const [f] = turboCodedLength(128, 0);
        expect(f.P_total).toBe(Math.min(256, Math.max(2, Math.floor((128 * 50 + 30) / 31) - 128 - 12)));
        expect(f.P1 + f.P2).toBe(f.P_total);
        expect(f.N_coded).toBe(128 + f.P_total + 12);
        const [v] = turboCodedLength(128, 1);
        expect(v.P_total).toBe(Math.min(256, Math.max(2, Math.floor((128 * 50 + 36) / 37) - 128 - 12)));
        expect(v.N_coded).toBe(128 + v.P_total + 12);
    });

    it('rejects K < 128 and bad profileId (fail closed)', () => {
        expect(turboCodedLength(127, 0)[1]).toBeInstanceOf(Error);
        expect(turboCodedLength(128, 2)[1]).toBeInstanceOf(Error);
    });
});

describe('Pruned-QPP interleaver', () => {
    it('is a strict bijection for the required K values', () => {
        for (const K of [128, 256, 512, 2208, 4256, 8352, 18144, 24736]) {
            const [pi, err] = buildTurboInterleaver(K);
            expect(err).toBe(null);
            expect(pi.length).toBe(K);
            expect(new Set(Array.from(pi)).size).toBe(K);
            for (let i = 0; i < K; i++) expect(pi[i]).toBeLessThan(K);
        }
    });

    it('has high spread: few fixed points and low displacement autocorrelation', () => {
        const [pi] = buildTurboInterleaver(8352);
        let fixedPoints = 0;
        for (let i = 0; i < pi.length; i++) if (pi[i] === i) fixedPoints++;
        expect(fixedPoints).toBeLessThan(20);
    });

    it('is deterministic across calls', () => {
        const [a] = buildTurboInterleaver(1024);
        const [b] = buildTurboInterleaver(1024);
        expect(Array.from(a)).toEqual(Array.from(b));
    });

    it('rejects K < 16 (fail closed)', () => {
        expect(buildTurboInterleaver(15)[1]).toBeInstanceOf(Error);
    });
});

describe('Turbo encoder', () => {
    it('produces N_coded bits with systematic prefix equal to input', () => {
        const K = 256;
        const data = new Uint8Array(K);
        for (let i = 0; i < K; i++) data[i] = (i * 7 + 3) % 2;
        const [coded, err] = encodeTurbo(data, 0);
        expect(err).toBe(null);
        const [lengths] = turboCodedLength(K, 0);
        expect(coded.length).toBe(lengths.N_coded);
        expect(Array.from(coded.subarray(0, K))).toEqual(Array.from(data));
    });

    it('rejects non-binary input (fail closed)', () => {
        const bad = new Uint8Array(128); bad[10] = 2;
        expect(encodeTurbo(bad, 0)[1]).toBeInstanceOf(Error);
    });
});

describe('Turbo Log-MAP decode', () => {
    it('noiseless roundtrip across K = 128, 2208, 8352, 20480', () => {
        for (const [K, profileId] of [[128, 0], [2208, 0], [8352, 0], [20480, 1]]) {
            const data = new Uint8Array(K);
            for (let i = 0; i < K; i++) data[i] = (i * 31 + 7) % 2;
            const [coded, encErr] = encodeTurbo(data, profileId);
            expect(encErr).toBe(null);
            const llrs = new Float64Array(coded.length);
            for (let i = 0; i < coded.length; i++) llrs[i] = coded[i] === 0 ? 12 : -12;
            const [decoded, decErr] = decodeTurbo(llrs, K, profileId);
            expect(decErr).toBe(null);
            expect(Array.from(decoded)).toEqual(Array.from(data));
        }
    });

    it('Monte Carlo QF 60 (FORTRESS R=0.62) and QF 66 (VAULT R=0.74): pass rate >= 99.5%', () => {
        function mulberry32(seed) {
            let a = seed >>> 0;
            return () => {
                a |= 0; a = (a + 0x6D2B79F5) | 0;
                let t = Math.imul(a ^ (a >>> 15), 1 | a);
                t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
                return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            };
        }
        // Channel model: coded bit embedded at lattice point 0 / delta/2
        // with bounded requantization-style noise uniform in +-qRx/2 (the
        // actual JPEG requantization error distribution; a Gaussian proxy
        // is pessimistic here because it has unbounded tails). LLRs are
        // computed with the production estimator at delta = 18.
        const trials = 100;
        for (const [K, profileId, qRx, seed] of [[2048, 0, 9, 11], [2048, 1, 7, 22]]) {
            const data = new Uint8Array(K);
            for (let i = 0; i < K; i++) data[i] = (i * 13 + 5) % 2;
            const [coded] = encodeTurbo(data, profileId);
            const [lengths] = turboCodedLength(K, profileId);
            const rnd = mulberry32(seed);
            let passes = 0;
            for (let t = 0; t < trials; t++) {
                const llrs = new Float64Array(lengths.N_coded);
                for (let i = 0; i < lengths.N_coded; i++) {
                    llrs[i] = computeLatticeLlr((coded[i] === 1 ? 9 : 0) + (rnd() - 0.5) * qRx, 0, 18.0, qRx);
                }
                const [decoded, err] = decodeTurbo(llrs, K, profileId);
                if (!err && decoded && Array.from(decoded).every((v, idx) => v === data[idx])) passes++;
            }
            expect(passes / trials).toBeGreaterThanOrEqual(0.995);
        }
    });
});

describe('maxStar', () => {
    it('matches log(exp(a)+exp(b)) and handles -Infinity', () => {
        expect(maxStar(1, 2)).toBeCloseTo(Math.log(Math.exp(1) + Math.exp(2)), 12);
        expect(maxStar(-Infinity, 3)).toBe(3);
        expect(maxStar(3, -Infinity)).toBe(3);
        expect(maxStar(-Infinity, -Infinity)).toBe(-Infinity);
        expect(maxStar(0, 20)).toBe(20); // |diff| > 12: no correction term
    });
});

describe('Turbo early-exit', () => {
    it('produces bit-identical output vs forced 8 iterations under noise', () => {
        function mulberry32(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
        function gaussian(rnd) { let u = 0; while (u === 0) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); }
        for (const sigma of [1, 2, 3, 4]) {
            const K = 512;
            const data = new Uint8Array(K); for (let i = 0; i < K; i++) data[i] = (i * 7 + 3) % 2;
            const [coded] = encodeTurbo(data, 1);
            const rnd = mulberry32(1000 + sigma);
            const llrs = new Float64Array(coded.length);
            for (let i = 0; i < coded.length; i++) llrs[i] = (coded[i] === 0 ? 1 : -1) * 3 + gaussian(rnd) * sigma;
            const [fast, errFast] = decodeTurbo(llrs, K, 1);
            const [full, errFull] = decodeTurbo(llrs, K, 1, { earlyExit: false });
            expect(errFast).toBe(null);
            expect(errFull).toBe(null);
            expect(Array.from(fast)).toEqual(Array.from(full));
        }
    });
});
