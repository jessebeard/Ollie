import { describe, it, expect } from '../../utils/test-runner.js';
import {
    ZIGZAG_TO_RASTER,
    Q_FLOOR_QF66_RASTER,
    Q_OUT_92_LUMA,
    Q_OUT_92_CHROMA,
    Q_SIM_68,
    AEGIS_PROFILES,
    MIN_BLOCKS,
    BOOT_TUPLES,
    BOOT_L,
    GAMMA_BOOT,
    deltaBoot,
    generateIjgTable,
    generateIjgTableAtScale
} from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

describe('AEGIS-DCT constants (spec §2)', () => {
    it('ZIGZAG_TO_RASTER matches spec §2.1 exactly and is a permutation of 0..63', () => {
        const expected = [
            0, 1, 8, 16, 9, 2, 3, 10,
            17, 24, 32, 25, 18, 11, 4, 5,
            12, 19, 26, 33, 40, 48, 41, 34,
            27, 20, 13, 6, 7, 14, 21, 28,
            35, 42, 49, 56, 57, 50, 43, 36,
            29, 22, 15, 23, 30, 37, 44, 51,
            58, 59, 52, 45, 38, 31, 39, 46,
            53, 60, 61, 54, 47, 55, 62, 63
        ];
        expect(ZIGZAG_TO_RASTER).toBeInstanceOf(Uint8Array);
        expect(ZIGZAG_TO_RASTER.length).toBe(64);
        expect(Array.from(ZIGZAG_TO_RASTER)).toEqual(expected);
        const seen = new Uint8Array(64);
        for (const v of ZIGZAG_TO_RASTER) {
            expect(seen[v]).toBe(0);
            seen[v] = 1;
        }
    });

    it('Q_FLOOR_QF66_RASTER matches spec §2.2 exactly (S=75 integer formula)', () => {
        const expected = [
            12, 8, 8, 12, 18, 30, 38, 46,
            9, 9, 11, 14, 20, 44, 45, 41,
            11, 10, 12, 18, 30, 43, 52, 42,
            11, 13, 17, 22, 38, 65, 60, 47,
            14, 17, 28, 42, 51, 82, 77, 58,
            18, 26, 41, 48, 61, 78, 85, 69,
            37, 48, 59, 65, 77, 91, 90, 76,
            54, 69, 71, 74, 84, 75, 77, 74
        ];
        expect(Q_FLOOR_QF66_RASTER).toBeInstanceOf(Float64Array);
        expect(Array.from(Q_FLOOR_QF66_RASTER)).toEqual(expected);
        // Spec §2.2 anchor uses S = floor(5000/66) = 75, not standard 68.
        expect(Array.from(generateIjgTableAtScale(75, 'luma'))).toEqual(expected);
    });

    it('generateIjgTable uses IJG scaling: QF92 scale 16, QF68 scale 64', () => {
        // Hand-computed from IJG base tables, floor((base*scale+50)/100)
        expect(Array.from(Q_OUT_92_LUMA.slice(0, 8))).toEqual([3, 2, 2, 3, 4, 6, 8, 10]);
        expect(Array.from(Q_OUT_92_CHROMA.slice(0, 5))).toEqual([3, 3, 4, 8, 16]);
        expect(Array.from(Q_SIM_68.slice(0, 8))).toEqual([10, 7, 6, 10, 15, 26, 33, 39]);
        expect(Q_OUT_92_LUMA[0]).toBe(3);
        expect(Q_SIM_68[0]).toBe(10);
    });

    it('profiles match spec §2.4', () => {
        expect(AEGIS_PROFILES[0].kMax).toBe(9);
        expect(AEGIS_PROFILES[1].kMax).toBe(14);
        for (const id of [0, 1]) {
            expect(AEGIS_PROFILES[id].L).toBe(8);
            expect(AEGIS_PROFILES[id].gamma).toBe(2.25);
            expect(AEGIS_PROFILES[id].wCap).toBe(0.45);
            expect(AEGIS_PROFILES[id].rsN).toBeUndefined();
            expect(AEGIS_PROFILES[id].rsK).toBeUndefined();
        }
    });

    it('bootstrap constants: 4096 min blocks, 512 Polar tuples of L=4, gamma 2.25, deltaBoot 18.0', () => {
        expect(MIN_BLOCKS).toBe(4096);
        expect(BOOT_TUPLES).toBe(512);
        expect(BOOT_L).toBe(4);
        expect(GAMMA_BOOT).toBe(2.25);
        expect(Q_FLOOR_QF66_RASTER[1]).toBe(8);
        expect(deltaBoot()).toBeCloseTo(18.0, 9);
    });
});
