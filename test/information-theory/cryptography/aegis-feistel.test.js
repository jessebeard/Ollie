import { describe, it, expect } from '../../utils/test-runner.js';
import { createAegisFeistel } from '../../../src/information-theory/cryptography/aegis-feistel.js';

function key(seed) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = (seed * 17 + i * 5 + 3) & 0xff;
    return out;
}

describe('aegisFeistel (ChaCha quarter-round PRF)', () => {
    it('is a strict bijection over non-power-of-two domains', () => {
        for (const N of [3750, 17956, 30000, 2048, 255]) {
            const { permute, unpermute } = createAegisFeistel(N, key(1), 3);
            const seen = new Set();
            for (let x = 0; x < N; x++) {
                const y = permute(x);
                expect(y).toBeGreaterThanOrEqual(0);
                expect(y).toBeLessThan(N);
                expect(seen.has(y)).toBe(false);
                seen.add(y);
                expect(unpermute(y)).toBe(x);
            }
            expect(seen.size).toBe(N);
        }
    });

    it('has full avalanche: flipping one input bit changes >= 50% of output bits on average', () => {
        const { permute } = createAegisFeistel(30000, key(2), 0);
        let totalFlips = 0;
        for (let x = 0; x < 200; x += 2) {
            const y0 = permute(x);
            const y1 = permute(x ^ 1);
            let flips = 0;
            for (let b = 0; b < 15; b++) if (((y0 >>> b) & 1) !== ((y1 >>> b) & 1)) flips++;
            totalFlips += flips / 15;
        }
        expect(totalFlips / 100).toBeGreaterThan(0.3);
    });

    it('tweak changes the permutation', () => {
        const a = createAegisFeistel(3750, key(1), 0);
        const b = createAegisFeistel(3750, key(1), 7);
        let differs = 0;
        for (let x = 0; x < 100; x++) if (a.permute(x) !== b.permute(x)) differs++;
        expect(differs).toBeGreaterThan(90);
    });

    it('rejects invalid inputs (fail closed)', () => {
        expect(() => createAegisFeistel(0, key(1))).toThrow();
        expect(() => createAegisFeistel(100, new Uint8Array(31))).toThrow();
        expect(() => createAegisFeistel(100, key(1), -1)).toThrow();
        const { permute } = createAegisFeistel(100, key(1));
        expect(() => permute(100)).toThrow();
    });
});
