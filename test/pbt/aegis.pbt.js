import { describe, it, expect } from '../utils/test-runner.js';
import { Arbitrary, assertProperty } from '../utils/pbt.js';
import { crc16Sdlc, roundNearestEven, normalizeCappedWeights } from '../../src/utils/aegis-math.js';
import { computeLatticeLlr } from '../../src/information-theory/steganography/aegis-lattice.js';
import { encodePolar, decodePolarCA_SCL8 } from '../../src/information-theory/steganography/aegis-polar.js';
import { encodeTurbo, decodeTurbo, turboCodedLength } from '../../src/information-theory/steganography/aegis-turbo.js';
import { createAegisFeistel } from '../../src/information-theory/cryptography/aegis-feistel.js';
import { encodeSharePrefix, decodeSharePayload } from '../../src/workflow/transport/aegis-transport.js';

describe('AEGIS dedicated PBT suite', () => {
    it('Property: crc16Sdlc check value and single-bit mutation sensitivity', async () => {
        expect(crc16Sdlc(new TextEncoder().encode('123456789'))).toBe(0x906E);
        await assertProperty(
            [Arbitrary.byteArray(1, 64)],
            (bytes) => {
                const base = crc16Sdlc(bytes);
                const flipped = new Uint8Array(bytes);
                flipped[0] ^= 0x01;
                expect(crc16Sdlc(flipped)).not.toBe(base);
            },
            40
        );
    });

    it('Property: roundNearestEven ties-to-even for all dyadic halves', async () => {
        await assertProperty(
            [Arbitrary.integer(-2000, 2000)],
            (n) => {
                // n + 0.5 must round to the even neighbor.
                const expected = n % 2 === 0 ? n : n + 1;
                expect(roundNearestEven(n + 0.5)).toBe(expected);
                expect(roundNearestEven(n - 0.5)).toBe(n % 2 === 0 ? n : n - 1);
            },
            60
        );
    });

    it('Property: normalizeCappedWeights sums to 1 and respects the cap', async () => {
        await assertProperty(
            [Arbitrary.byteArray(3, 16)],
            (bytes) => {
                // All-zero weights fall back to the uniform distribution.
                const weights = Array.from(bytes, (b) => b + 1);
                const normalized = normalizeCappedWeights(weights, 0.45);
                expect(normalized).toBeInstanceOf(Float64Array);
                const sum = normalized.reduce((a, b) => a + b, 0);
                expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
                expect(Math.max(...normalized)).toBeLessThanOrEqual(0.45 + 1e-12);
                expect(normalizeCappedWeights(new Float64Array(4), 0.45).every((v) => v === 0.25)).toBe(true);
            },
            40
        );
    });

    it('Property: lattice LLR is antisymmetric around the decision boundary dither + delta/4', async () => {
        await assertProperty(
            [Arbitrary.integer(-160, 160)],
            (p) => {
                const boundary = 0 + 18 / 4; // dither 0, delta 18
                const a = computeLatticeLlr(boundary + p, 0, 18, 8);
                const b = computeLatticeLlr(boundary - p, 0, 18, 8);
                expect(Math.abs(a + b)).toBeLessThan(1e-9);
                expect(Number.isFinite(a)).toBe(true);
            },
            40
        );
    });

    it('Property: Polar (512,168) noiseless roundtrip for bounded valid headers', async () => {
        await assertProperty(
            [Arbitrary.byteArray(16, 16), Arbitrary.integer(0, 1)],
            (salt, profileId) => {
                const msg = new Uint8Array(19);
                msg.set(salt, 0);
                msg[16] = (5 << 4) | profileId;
                msg[17] = 32 & 0xFF;
                msg[18] = (32 >>> 8) & 0xFF;
                const headerBits = new Uint8Array(168);
                for (let i = 0; i < 19; i++) {
                    for (let bit = 0; bit < 8; bit++) headerBits[i * 8 + bit] = (msg[i] >>> (7 - bit)) & 1;
                }
                const crc = crc16Sdlc(msg);
                for (let i = 0; i < 8; i++) headerBits[152 + i] = (crc >>> (7 - i)) & 1;
                for (let i = 0; i < 8; i++) headerBits[160 + i] = (crc >>> (15 - i)) & 1;
                const [coded, encErr] = encodePolar(headerBits);
                expect(encErr).toBe(null);
                expect(coded.length).toBe(512);
                const llrs = new Float64Array(Array.from(coded, (v) => (v ? -12 : 12)));
                const [decoded, err] = decodePolarCA_SCL8(llrs);
                expect(err).toBe(null);
                expect(Array.from(decoded.subarray(0, 19))).toEqual(Array.from(msg));
            },
            8
        );
    });

    it('Property: Turbo noiseless roundtrip for bounded K and both profiles', async () => {
        await assertProperty(
            [Arbitrary.integer(128, 640), Arbitrary.integer(0, 1)],
            (K, profileId) => {
                const data = new Uint8Array(K);
                for (let i = 0; i < K; i++) data[i] = i % 2 === 0 ? 1 : 0;
                const [lengths] = turboCodedLength(K, profileId);
                const [coded, encErr] = encodeTurbo(data, profileId);
                expect(encErr).toBe(null);
                expect(coded.length).toBe(lengths.N_coded);
                const llrs = new Float64Array(Array.from(coded, (v) => (v ? -12 : 12)));
                const [decoded, err] = decodeTurbo(llrs, K, profileId, { earlyExit: false });
                expect(err).toBe(null);
                expect(Array.from(decoded)).toEqual(Array.from(data));
            },
            6
        );
    });

    it('Property: aegisFeistel is a bijection for bounded N', async () => {
        await assertProperty(
            [Arbitrary.integer(16, 512)],
            (N) => {
                const key = new Uint8Array(32).fill(7);
                const feistel = createAegisFeistel(N, key, 3);
                const seen = new Set();
                for (let i = 0; i < N; i++) {
                    const y = feistel.permute(i);
                    expect(Number.isInteger(y) && y >= 0 && y < N).toBe(true);
                    seen.add(y);
                }
                expect(seen.size).toBe(N);
            },
            12
        );
    });

    it('Property: share prefix roundtrip for bounded size/k/index', async () => {
        await assertProperty(
            [Arbitrary.byteArray(8, 8), Arbitrary.integer(1, 100000), Arbitrary.integer(1, 32), Arbitrary.integer(0, 32)],
            (exportId, size, k, index) => {
                const prefix = encodeSharePrefix(exportId, size, k, index);
                expect(prefix.length).toBe(16);
                const [decoded, err] = decodeSharePayload(new Uint8Array([...prefix, 0xAB]));
                expect(err).toBe(null);
                expect(Array.from(decoded.exportId)).toEqual(Array.from(exportId));
                expect(decoded.size).toBe(size);
                expect(decoded.k).toBe(k);
                expect(decoded.index).toBe(index);
                expect(Array.from(decoded.data)).toEqual([0xAB]);
            },
            40
        );
    });
});
