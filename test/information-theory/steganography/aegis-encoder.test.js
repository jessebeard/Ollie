import { describe, it, expect } from '../../utils/test-runner.js';
import { embedAegisGrid } from '../../../src/information-theory/steganography/aegis-encoder.js';
import { applyBpoa } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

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

describe('AEGIS Stage 4 — grid-level encoder (spec §5 Pass A/B)', () => {
    it('embeds into a 64x64-block grid and reports header info', async () => {
        const grid = texturedGrid(64, 64);
        const [bpoaOk] = applyBpoa(grid, 4096, Q_OUT_92_LUMA);
        expect(bpoaOk).toBe(true);
        const before = grid.slice();
        const [info, err] = await embedAegisGrid(grid, 64, 64, new TextEncoder().encode('hello aegis'), masterKey(1), 0, { carrierSalt: carrierSalt(1) });
        expect(err).toBe(null);
        expect(info.headerBytes.length).toBe(21);
        expect(info.headerBytes[16]).toBe((5 << 4) | 0);
        expect(info.ciphertextLen).toBe(16 + 11); // "hello aegis" + 16-byte tag
        let changed = 0;
        for (let i = 0; i < grid.length; i++) if (grid[i] !== before[i]) changed++;
        expect(changed).toBeGreaterThan(0);
    });

    it('is deterministic: same inputs (pinned slotId) produce bit-identical grids', async () => {
        const mk = () => { const g = texturedGrid(64, 64); applyBpoa(g, 4096, Q_OUT_92_LUMA); return g; };
        const g1 = mk();
        const g2 = mk();
        await embedAegisGrid(g1, 64, 64, new TextEncoder().encode('determinism'), masterKey(2), 1, { carrierSalt: carrierSalt(2), slotId: 4 });
        await embedAegisGrid(g2, 64, 64, new TextEncoder().encode('determinism'), masterKey(2), 1, { carrierSalt: carrierSalt(2), slotId: 4 });
        expect(Array.from(g1)).toEqual(Array.from(g2));
    });

    it('fails closed when the grid is below MIN_BLOCKS (4096)', async () => {
        const grid = new Float64Array(32 * 32 * 64);
        const [info, err] = await embedAegisGrid(grid, 32, 32, new Uint8Array([1]), masterKey(1), 0, { carrierSalt: carrierSalt(1) });
        expect(info).toBe(null);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe('ERR_CARRIER_TOO_SMALL');
    });

    it('fails closed when the payload exceeds tuple capacity', async () => {
        const grid = texturedGrid(64, 64);
        applyBpoa(grid, 4096, Q_OUT_92_LUMA);
        const [info, err] = await embedAegisGrid(grid, 64, 64, new Uint8Array(20000).fill(1), masterKey(1), 0, { carrierSalt: carrierSalt(1) });
        expect(info).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });

    it('fails closed on malformed inputs', async () => {
        const grid = new Float64Array(4096 * 64);
        expect((await embedAegisGrid(grid, 64, 64, new Uint8Array([1]), new Uint8Array(31), 0, { carrierSalt: carrierSalt(1) }))[1]).toBeInstanceOf(Error);
        expect((await embedAegisGrid(grid, 64, 64, new Uint8Array([1]), masterKey(1), 2, { carrierSalt: carrierSalt(1) }))[1]).toBeInstanceOf(Error);
        expect((await embedAegisGrid(grid, 64, 64, new Uint8Array([1]), masterKey(1), 0, { carrierSalt: new Uint8Array(15) }))[1]).toBeInstanceOf(Error);
        expect((await embedAegisGrid(new Float64Array(63), 1, 1, new Uint8Array([1]), masterKey(1), 0, { carrierSalt: carrierSalt(1) }))[1]).toBeInstanceOf(Error);
    });
});
