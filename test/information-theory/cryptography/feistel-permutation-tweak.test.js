import { describe, it, expect } from '../../utils/test-runner.js';
import { createCycleWalkingFeistel } from '../../../src/information-theory/cryptography/feistel-permutation.js';

describe('Cycle-Walking Feistel — AEGIS tweak support (spec §5 Stage 3)', () => {
    it('tweaked permutation is a bijection over non-power-of-two N = 3750 (acceptance test 1)', () => {
        const { permute, unpermute } = createCycleWalkingFeistel(3750, new Uint8Array(32).fill(7), 0);
        const seen = new Uint8Array(3750);
        for (let x = 0; x < 3750; x++) {
            const y = permute(x);
            expect(y >= 0 && y < 3750).toBe(true);
            expect(seen[y]).toBe(0);
            seen[y] = 1;
            expect(unpermute(y)).toBe(x);
        }
        for (let x = 0; x < 3750; x++) expect(seen[x]).toBe(1);
    });

    it('distinct tweaks give distinct permutations; tweak 0 differs from untweaked', () => {
        const key = new Uint8Array(32).fill(42);
        const base = createCycleWalkingFeistel(500, key);
        const t0 = createCycleWalkingFeistel(500, key, 0);
        const t1 = createCycleWalkingFeistel(500, key, 1);
        const tOctant = createCycleWalkingFeistel(500, key, (3 << 4) | 5);
        const differs = (a, b) => {
            for (let x = 0; x < 500; x++) if (a.permute(x) !== b.permute(x)) return true;
            return false;
        };
        expect(differs(base, t0)).toBe(true);
        expect(differs(t0, t1)).toBe(true);
        expect(differs(t1, tOctant)).toBe(true);
        // Deterministic: same key + tweak reproduces the same permutation
        const again = createCycleWalkingFeistel(500, key, 1);
        for (let x = 0; x < 500; x++) expect(again.permute(x)).toBe(t1.permute(x));
    });

    it('rejects invalid tweaks (fail closed)', () => {
        expect(() => createCycleWalkingFeistel(100, 'seed', -1)).toThrow();
        expect(() => createCycleWalkingFeistel(100, 'seed', 0x100000000)).toThrow();
        expect(() => createCycleWalkingFeistel(100, 'seed', 1.5)).toThrow();
        expect(() => createCycleWalkingFeistel(100, 'seed', '1')).toThrow();
    });

    it('untweaked call remains a bijection (legacy STC callers unaffected)', () => {
        const { permute, unpermute } = createCycleWalkingFeistel(97, 'legacy-seed');
        const seen = new Uint8Array(97);
        for (let x = 0; x < 97; x++) {
            const y = permute(x);
            expect(seen[y]).toBe(0);
            seen[y] = 1;
            expect(unpermute(y)).toBe(x);
        }
    });
});
