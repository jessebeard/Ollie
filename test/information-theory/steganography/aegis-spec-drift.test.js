import { describe, it, expect } from '../../utils/test-runner.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AEGIS_PROFILES, BOOT_TUPLES, BOOT_L, BOOT_BLOCKS, MIN_BLOCKS, GAMMA_BOOT,
    deltaBoot, Q_SIM_SOCIAL, Q_FLOOR_QF66_RASTER, Q_OUT_92_LUMA
} from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { POLAR_N, POLAR_K_TOT, POLAR_LIST_SIZE } from '../../../src/information-theory/steganography/aegis-polar.js';
import { TURBO_ITERATIONS, TURBO_TAIL_STEPS } from '../../../src/information-theory/steganography/aegis-turbo.js';

const SPEC_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../src/specs/AEGIS_DCT_SPEC.md');

describe('AEGIS spec drift check (src/specs/AEGIS_DCT_SPEC.md vs code)', () => {
    it('key constants in code match the documented v5.0 values', () => {
        expect(AEGIS_PROFILES[0].kMax).toBe(9);
        expect(AEGIS_PROFILES[1].kMax).toBe(14);
        expect(AEGIS_PROFILES[0].L).toBe(8);
        expect(AEGIS_PROFILES[1].L).toBe(8);
        expect(AEGIS_PROFILES[0].gamma).toBe(2.25);
        expect(AEGIS_PROFILES[1].gamma).toBe(2.25);
        expect(AEGIS_PROFILES[0].wCap).toBe(0.45);
        expect(AEGIS_PROFILES[1].wCap).toBe(0.45);
        expect(BOOT_TUPLES).toBe(512);
        expect(BOOT_L).toBe(4);
        expect(BOOT_BLOCKS).toBe(2048);
        expect(MIN_BLOCKS).toBe(4096);
        expect(GAMMA_BOOT).toBe(2.25);
        expect(deltaBoot()).toBe(18.0);
        expect(POLAR_N).toBe(512);
        expect(POLAR_K_TOT).toBe(168);
        expect(POLAR_LIST_SIZE).toBe(8);
        expect(TURBO_ITERATIONS).toBe(8);
        expect(TURBO_TAIL_STEPS).toBe(3);
        expect(Q_FLOOR_QF66_RASTER.length).toBe(64);
        expect(Q_OUT_92_LUMA.length).toBe(64);
        expect(Q_SIM_SOCIAL.length).toBe(64);
        expect(Q_SIM_SOCIAL[0]).toBe(12);
        expect(Q_SIM_SOCIAL[53]).toBe(131); // steepest entry
    });

    it('spec text contains the frozen v5.0 contract and no stale remnants', () => {
        const spec = fs.readFileSync(SPEC_PATH, 'utf8');
        for (const required of [
            'domain = 16', 'domain = 17', 'slotId', 'Pruned-QPP', 'Q_SIM_SOCIAL',
            '31/50', '37/50', 'BOOT_BLOCKS = 2048', '\\delta_{\\text{boot}} = 18.0', 'aegisFeistel',
            'min(|Lpost|) >= 4.0', 'Q_SIM_64_LUMA', 'Q_SIM_66_LUMA'
        ]) {
            expect(spec.includes(required)).toBe(true);
        }
        for (const stale of ['RS(255', 'rsN', 'rsK', 'rsBlockCount', 'lastBlockValidBytes', 'S-random', '2.80', 'write-erasure guard']) {
            expect(spec.includes(stale)).toBe(false);
        }
    });
});
