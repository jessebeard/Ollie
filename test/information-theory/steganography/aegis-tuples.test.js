import { describe, it, expect } from '../../utils/test-runner.js';
import { octantOf, buildAegisTuples } from '../../../src/information-theory/steganography/aegis-tuples.js';
import { AEGIS_PROFILES, BOOT_BLOCKS } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

function arraysDiffer(a, b) {
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true;
    return false;
}

function keyBytes(seed) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = (seed * 13 + i * 7 + 1) & 0xff;
    return out;
}

describe('AEGIS Stage 3 — octant stratification (spec §5 Stage 3)', () => {
    it('octantOf: corners and band boundaries (4 bands x 2 halves)', () => {
        // 8x8 block grid: by 0-1 -> band 0, 2-3 -> 1, 4-5 -> 2, 6-7 -> 3; bx 0-3 -> half 0, 4-7 -> half 1
        expect(octantOf(0, 0, 8, 8)).toBe(0);
        expect(octantOf(7, 0, 8, 8)).toBe(1);
        expect(octantOf(0, 7, 8, 8)).toBe(6);
        expect(octantOf(7, 7, 8, 8)).toBe(7);
        expect(octantOf(0, 1, 8, 8)).toBe(0);
        expect(octantOf(0, 2, 8, 8)).toBe(2);
        expect(octantOf(4, 2, 8, 8)).toBe(3);
        expect(octantOf(3, 6, 8, 8)).toBe(6);
        expect(octantOf(4, 6, 8, 8)).toBe(7);
        // Non-power-of-two grid still maps into 0..7
        for (let by = 0; by < 7; by++) {
            for (let bx = 0; bx < 5; bx++) {
                const o = octantOf(bx, by, 5, 7);
                expect(o >= 0 && o <= 7).toBe(true);
            }
        }
    });
});

describe('AEGIS Stage 3 — bootstrap reservation (mode z = 1 only)', () => {
    it('reserves exactly 2048 distinct blocks via Feistel(N_B, K_boot, tweak 0)', () => {
        const [out, err] = buildAegisTuples(64, 64, 0, keyBytes(1), keyBytes(2));
        expect(err).toBe(null);
        expect(out.bootBlocks.length).toBe(2048);
        expect(out.bootBlocks.length).toBe(BOOT_BLOCKS);
        const seen = new Uint8Array(4096);
        let reservedCount = 0;
        for (const b of out.bootBlocks) {
            expect(b >= 0 && b < 4096).toBe(true);
            expect(seen[b]).toBe(0);
            seen[b] = 1;
        }
        for (const v of out.isBootReserved) if (v === 1) reservedCount++;
        expect(reservedCount).toBe(2048);
        for (let b = 0; b < 4096; b++) expect(out.isBootReserved[b]).toBe(seen[b]);
    });

    it('bootstrap reservation is deterministic and key-sensitive', () => {
        const [a] = buildAegisTuples(64, 64, 0, keyBytes(1), keyBytes(2));
        const [b] = buildAegisTuples(64, 64, 0, keyBytes(1), keyBytes(2));
        const [c] = buildAegisTuples(64, 64, 0, keyBytes(3), keyBytes(2));
        expect(Array.from(a.bootBlocks)).toEqual(Array.from(b.bootBlocks));
        expect(arraysDiffer(a.bootBlocks, c.bootBlocks)).toBe(true);
    });
});

describe('AEGIS Stage 3 — payload octant tuples', () => {
    it('each tuple has 8 blocks, one per octant in order, all distinct', () => {
        const [out] = buildAegisTuples(64, 64, 0, keyBytes(1), keyBytes(2));
        for (let z = 1; z <= AEGIS_PROFILES[0].kMax; z++) {
            expect(out.tupleCounts[z]).toBeGreaterThan(0);
            const arr = out.tuplesByZ[z];
            expect(arr.length).toBe(out.tupleCounts[z] * 8);
            for (let j = 0; j < out.tupleCounts[z]; j++) {
                const tuple = arr.slice(j * 8, j * 8 + 8);
                expect(new Set(Array.from(tuple)).size).toBe(8);
                for (let oct = 0; oct < 8; oct++) {
                    const b = tuple[oct];
                    expect(octantOf(b % 64, Math.floor(b / 64), 64, 64)).toBe(oct);
                }
            }
        }
    });

    it('z = 1 excludes boot-reserved blocks; z >= 2 includes them', () => {
        const [out] = buildAegisTuples(64, 64, 0, keyBytes(1), keyBytes(2));
        for (const b of out.tuplesByZ[1]) expect(out.isBootReserved[b]).toBe(0);
        let sawReserved = false;
        for (let z = 2; z <= AEGIS_PROFILES[0].kMax; z++) {
            for (const b of out.tuplesByZ[z]) if (out.isBootReserved[b]) sawReserved = true;
        }
        expect(sawReserved).toBe(true);
    });

    it('T_z equals the minimum eligible octant size for that mode', () => {
        const blocksW = 64, blocksH = 64;
        const [out] = buildAegisTuples(blocksW, blocksH, 0, keyBytes(1), keyBytes(2));
        for (let z = 1; z <= AEGIS_PROFILES[0].kMax; z++) {
            const counts = new Array(8).fill(0);
            for (let b = 0; b < blocksW * blocksH; b++) {
                if (z === 1 && out.isBootReserved[b]) continue;
                counts[octantOf(b % blocksW, Math.floor(b / blocksW), blocksW, blocksH)]++;
            }
            expect(out.tupleCounts[z]).toBe(Math.min(...counts));
        }
    });

    it('profile 1 (VAULT) builds 14 payload modes; tuples deterministic and K_feistel-sensitive', () => {
        const [vault] = buildAegisTuples(64, 64, 1, keyBytes(1), keyBytes(2));
        expect(vault.tuplesByZ.length).toBe(AEGIS_PROFILES[1].kMax + 1);
        const [again] = buildAegisTuples(64, 64, 1, keyBytes(1), keyBytes(2));
        const [otherKey] = buildAegisTuples(64, 64, 1, keyBytes(1), keyBytes(3));
        for (let z = 1; z <= AEGIS_PROFILES[1].kMax; z++) {
            expect(Array.from(vault.tuplesByZ[z])).toEqual(Array.from(again.tuplesByZ[z]));
            expect(arraysDiffer(vault.tuplesByZ[z], otherKey.tuplesByZ[z])).toBe(true);
        }
    });

    it('fail closed on malformed inputs', () => {
        // 43*44 = 1892 blocks < 2048 boot slots
        expect(buildAegisTuples(43, 44, 0, keyBytes(1), keyBytes(2))[1]).toBeInstanceOf(Error);
        expect(buildAegisTuples(0, 64, 0, keyBytes(1), keyBytes(2))[1]).toBeInstanceOf(Error);
        expect(buildAegisTuples(64, 64, 2, keyBytes(1), keyBytes(2))[1]).toBeInstanceOf(Error);
        expect(buildAegisTuples(64, 64, 0, 'not-bytes', keyBytes(2))[1]).toBeInstanceOf(Error);
        expect(buildAegisTuples(64, 64, 0, new Uint8Array(0), keyBytes(2))[1]).toBeInstanceOf(Error);
        expect(buildAegisTuples(64, 64, 0, keyBytes(1), null)[1]).toBeInstanceOf(Error);
    });
});
