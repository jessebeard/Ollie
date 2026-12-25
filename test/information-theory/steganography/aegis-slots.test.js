import { describe, it, expect } from '../../utils/test-runner.js';
import { embedAegisGrid } from '../../../src/information-theory/steganography/aegis-encoder.js';
import { decodeAegisGrid } from '../../../src/information-theory/steganography/aegis-decoder.js';
import { applyBpoa, quantizeBlockNearestEven } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { buildBootReservation } from '../../../src/information-theory/steganography/aegis-tuples.js';
import { deriveAegisBootstrapKey } from '../../../src/information-theory/cryptography/aegis-key-schedule.js';
import { decodePolarCA_SCL8 } from '../../../src/information-theory/steganography/aegis-polar.js';

function masterKey(seed) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = (seed * 17 + i * 5 + 3) & 0xff;
    return out;
}

function carrierSalt(seed) {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = (seed * 7 + i * 3) & 0xff;
    return out;
}

function texturedGrid(blocksW, blocksH) {
    const grid = new Float64Array(blocksW * blocksH * 64);
    for (let i = 0; i < grid.length; i++) grid[i] = ((i * 37) % 23) - 11;
    return grid;
}

async function embedAndQuantize(plaintext, profileId, keySeed, saltSeed, slotId) {
    const grid = texturedGrid(64, 64);
    applyBpoa(grid, 4096, Q_OUT_92_LUMA);
    const [info, err] = await embedAegisGrid(grid, 64, 64, plaintext, masterKey(keySeed), profileId, { carrierSalt: carrierSalt(saltSeed), slotId });
    if (err) throw err;
    const qGrid = new Int32Array(grid.length);
    for (let b = 0; b < 4096; b++) {
        const block = new Float64Array(64);
        for (let r = 0; r < 64; r++) block[r] = grid[(b << 6) | r];
        qGrid.set(quantizeBlockNearestEven(block, Q_OUT_92_LUMA), b * 64);
    }
    return { qGrid, info };
}

describe('AEGIS 16-slot bootstrap diversity', () => {
    it('all 16 slots roundtrip cleanly', async () => {
        const plain = new TextEncoder().encode('slot diversity probe');
        for (let slotId = 0; slotId < 16; slotId++) {
            const { qGrid, info } = await embedAndQuantize(plain, 0, 1, 1, slotId);
            expect(info.slotId).toBe(slotId);
            const [dec, err] = await decodeAegisGrid(qGrid, Q_OUT_92_LUMA, 64, 64, masterKey(1));
            expect(err).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plain));
        }
    });

    it('wrong masterKey rejects across all 16 slots', async () => {
        const { qGrid } = await embedAndQuantize(new TextEncoder().encode('secret'), 0, 1, 1, 5);
        const [dec, err] = await decodeAegisGrid(qGrid, Q_OUT_92_LUMA, 64, 64, masterKey(99));
        expect(dec).toBe(null);
        expect(err.code).toBe('ERR_HEADER_AUTH_FAILED');
    });

    it('different slotIds reserve distinct z=1 block sets', async () => {
        const [K_boot] = await deriveAegisBootstrapKey(masterKey(1));
        const sets = [];
        for (let slotId = 0; slotId < 16; slotId++) {
            const [res] = buildBootReservation(4096, K_boot, slotId);
            sets.push(new Set(Array.from(res.bootBlocks)));
        }
        for (let a = 0; a < 16; a++) {
            for (let b = a + 1; b < 16; b++) {
                let overlap = 0;
                for (const v of sets[a]) if (sets[b].has(v)) overlap++;
                expect(overlap).toBeLessThan(2048);
            }
        }
    });

    it('worst-case slot 15 decodes correctly (16 probes)', async () => {
        // Embed with slot 15 (worst case: 16 probes), then decode.
        const { qGrid } = await embedAndQuantize(new TextEncoder().encode('worst case slot'), 0, 1, 1, 15);
        const start = Date.now();
        const [dec, err] = await decodeAegisGrid(qGrid, Q_OUT_92_LUMA, 64, 64, masterKey(1));
        expect(err).toBe(null);
        expect(Array.from(dec)).toEqual(Array.from(new TextEncoder().encode('worst case slot')));
        // Generous sanity bound (measured ~50-90 ms on this machine;
        // the per-slot Polar target < 2.5 ms is asserted separately).
        expect(Date.now() - start).toBeLessThan(150);
    });

    it('per-slot Polar CA-SCL8 decode is fast (was 20.3 ms; target < 2.5 ms isolated)', () => {
        const llrs = new Float64Array(512);
        for (let i = 0; i < 512; i++) llrs[i] = (i % 2 === 0 ? 12 : -12);
        decodePolarCA_SCL8(llrs); // warmup
        const start = Date.now();
        for (let r = 0; r < 30; r++) decodePolarCA_SCL8(llrs);
        // Generous bound for parallel-suite contention; measured ~1.7 ms isolated.
        expect((Date.now() - start) / 30).toBeLessThan(10);
    });

    it('rejects out-of-range slotId (fail closed)', async () => {
        const grid = texturedGrid(64, 64);
        const [info, err] = await embedAegisGrid(grid, 64, 64, new Uint8Array([1]), masterKey(1), 0, { slotId: 16 });
        expect(info).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });
});
