import { describe, it, expect } from '../../utils/test-runner.js';
import { embedAegisGrid } from '../../../src/information-theory/steganography/aegis-encoder.js';
import { decodeAegisGrid } from '../../../src/information-theory/steganography/aegis-decoder.js';
import { applyBpoa } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { quantizeBlockNearestEven } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA, MIN_BLOCKS } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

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

async function embedAndQuantize(plaintext, profileId, keySeed, saltSeed) {
    const grid = texturedGrid(64, 64);
    applyBpoa(grid, 4096, Q_OUT_92_LUMA);
    const [info, err] = await embedAegisGrid(grid, 64, 64, plaintext, masterKey(keySeed), profileId, { carrierSalt: carrierSalt(saltSeed) });
    if (err) throw err;
    const qGrid = new Int32Array(grid.length);
    for (let b = 0; b < 4096; b++) {
        const block = new Float64Array(64);
        for (let r = 0; r < 64; r++) block[r] = grid[(b << 6) | r];
        const q = quantizeBlockNearestEven(block, Q_OUT_92_LUMA);
        for (let r = 0; r < 64; r++) qGrid[(b << 6) | r] = q[r];
    }
    return qGrid;
}

describe('AEGIS Stage 6 — grid-level decoder (spec §6)', () => {
    it('roundtrips a payload through embed -> Q_OUT_92 quantize -> decode (FORTRESS)', async () => {
        const plain = new TextEncoder().encode('Aegis roundtrip payload 123');
        const qGrid = await embedAndQuantize(plain, 0, 1, 1);
        const [dec, err] = await decodeAegisGrid(qGrid, Q_OUT_92_LUMA, 64, 64, masterKey(1));
        expect(err).toBe(null);
        expect(Array.from(dec)).toEqual(Array.from(plain));
    });

    it('roundtrips a larger payload (VAULT, 200 bytes)', async () => {
        const plain = new Uint8Array(200);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 11 + 5) & 0xff;
        const qGrid = await embedAndQuantize(plain, 1, 2, 2);
        const [dec, err] = await decodeAegisGrid(qGrid, Q_OUT_92_LUMA, 64, 64, masterKey(2));
        expect(err).toBe(null);
        expect(Array.from(dec)).toEqual(Array.from(plain));
    });

    it('wrong master key fails closed', async () => {
        const qGrid = await embedAndQuantize(new TextEncoder().encode('secret'), 0, 1, 1);
        const [dec, err] = await decodeAegisGrid(qGrid, Q_OUT_92_LUMA, 64, 64, masterKey(99));
        expect(dec).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });

    it('grid below MIN_BLOCKS fails closed with ERR_CARRIER_TOO_SMALL', async () => {
        const [dec, err] = await decodeAegisGrid(new Int32Array(32 * 32 * 64), Q_OUT_92_LUMA, 32, 32, masterKey(1));
        expect(dec).toBe(null);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe('ERR_CARRIER_TOO_SMALL');
    });

    it('rejects malformed inputs', async () => {
        expect((await decodeAegisGrid(new Float64Array(4096 * 64), Q_OUT_92_LUMA, 64, 64, masterKey(1)))[1]).toBeInstanceOf(Error);
        expect((await decodeAegisGrid(new Int32Array(4096 * 64), new Float64Array(63), 64, 64, masterKey(1)))[1]).toBeInstanceOf(Error);
        expect((await decodeAegisGrid(new Int32Array(4096 * 64), Q_OUT_92_LUMA, 64, 64, new Uint8Array(31)))[1]).toBeInstanceOf(Error);
    });

    it('MIN_BLOCKS constant is 4096', () => {
        expect(MIN_BLOCKS).toBe(4096);
    });
});
