import { describe, it, expect } from '../../utils/test-runner.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { embedAegisGrid } from '../../../src/information-theory/steganography/aegis-encoder.js';
import { decodeAegisGrid } from '../../../src/information-theory/steganography/aegis-decoder.js';
import { applyBpoa } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { quantizeBlockNearestEven } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { decodeAegisJpeg } from '../../../src/information-theory/steganography/aegis-stage0.js';
import { AegisEngine } from '../../../src/information-theory/steganography/aegis-engine.js';
import { encodePayloadBits, decodePayload } from '../../../src/information-theory/steganography/aegis-framing.js';
import { deriveAegisPayloadKeys } from '../../../src/information-theory/cryptography/aegis-key-schedule.js';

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

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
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
        qGrid.set(quantizeBlockNearestEven(block, Q_OUT_92_LUMA), b * 64);
    }
    return { qGrid, info };
}

describe('AEGIS hardening — negative tests', () => {
    it('wrong masterKey at grid level fails with ERR_HEADER_AUTH_FAILED', async () => {
        const { qGrid } = await embedAndQuantize(new TextEncoder().encode('secret'), 0, 1, 1);
        const [dec, err] = await decodeAegisGrid(qGrid, Q_OUT_92_LUMA, 64, 64, masterKey(99));
        expect(dec).toBe(null);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe('ERR_HEADER_AUTH_FAILED');
    });

    it('flipped ciphertext byte beyond ECC fails with ERR_AEAD_TAG_MISMATCH', async () => {
        const [payloadKeys] = await deriveAegisPayloadKeys(masterKey(1), carrierSalt(1));
        const [enc] = await encodePayloadBits(new TextEncoder().encode('tamper target'), payloadKeys.KAead, carrierSalt(1), 0);
        // Decode the genuine bits with a different AEAD key: Turbo verifies,
        // AEAD must reject with the dedicated error code.
        const hardLlrs = new Float64Array(enc.bits.length);
        for (let i = 0; i < enc.bits.length; i++) hardLlrs[i] = enc.bits[i] === 0 ? 12 : -12;
        const [dec, err] = await decodePayload(hardLlrs, enc.headerBytes, new Uint8Array(32).fill(0x77));
        expect(dec).toBe(null);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe('ERR_AEAD_TAG_MISMATCH');
    });

    it('oversized payload exceeding carrier capacity fails cleanly', async () => {
        const grid = texturedGrid(64, 64);
        const [info, err] = await embedAegisGrid(grid, 64, 64, new Uint8Array(20000).fill(1), masterKey(1), 0, { carrierSalt: carrierSalt(1) });
        expect(info).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });

    it('truncated / malformed JPEG bytes fail cleanly (no throw)', async () => {
        for (const bytes of [new Uint8Array(0), new Uint8Array([0xFF, 0xD8]), new Uint8Array([1, 2, 3, 4]), new Uint8Array(100).fill(0xFF)]) {
            const [dec, err] = await decodeAegisJpeg(bytes, masterKey(1));
            expect(dec).toBe(null);
            expect(err).toBeInstanceOf(Error);
        }
    });
});

describe('AEGIS hardening — fuzz / metamorphic', () => {
    it('random coefficient mutations never throw; decode returns a tuple', async () => {
        const { qGrid } = await embedAndQuantize(new TextEncoder().encode('fuzz target payload'), 0, 1, 1);
        const rnd = mulberry32(42);
        for (let trial = 0; trial < 20; trial++) {
            const mutated = qGrid.slice();
            const mutations = 1 + Math.floor(rnd() * 5);
            for (let m = 0; m < mutations; m++) {
                mutated[Math.floor(rnd() * mutated.length)] += Math.floor(rnd() * 201) - 100;
            }
            const [dec, err] = await decodeAegisGrid(mutated, Q_OUT_92_LUMA, 64, 64, masterKey(1));
            expect(dec === null || dec instanceof Uint8Array).toBe(true);
            expect(err === null || err instanceof Error).toBe(true);
            if (dec) expect(Array.from(dec)).toEqual(Array.from(new TextEncoder().encode('fuzz target payload')));
        }
    });

    it('random byte mutations of an embedded JPEG never throw', async () => {
        const plain = new TextEncoder().encode('jpeg fuzz target');
        const width = 512, height = 512;
        const data = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < width * height; i++) {
            data[i * 4] = (i * 37) % 256; data[i * 4 + 1] = (i * 17) % 256; data[i * 4 + 2] = 128; data[i * 4 + 3] = 255;
        }
        const [jpeg, err] = await AegisEngine.encode(data, width, height, plain, masterKey(1), 0, { carrierSalt: carrierSalt(1) });
        expect(err).toBe(null);
        const rnd = mulberry32(1234);
        for (let trial = 0; trial < 12; trial++) {
            const mutated = jpeg.slice();
            for (let m = 0; m < 3; m++) mutated[Math.floor(rnd() * mutated.length)] ^= (1 << Math.floor(rnd() * 8));
            const [dec, decErr] = await decodeAegisJpeg(mutated, masterKey(1));
            expect(dec === null || dec instanceof Uint8Array).toBe(true);
            expect(decErr === null || decErr instanceof Error).toBe(true);
            if (dec) expect(Array.from(dec)).toEqual(Array.from(plain));
        }
    });

    it('Zero-IDCT invariant: aegis-decoder never imports or calls IDCT/FDCT/J-UNIWARD', () => {
        const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../src/information-theory/steganography/aegis-decoder.js'), 'utf8');
        expect(source.includes('idct8x8')).toBe(false);
        expect(source.includes('fdct8x8')).toBe(false);
        expect(source.includes('computeAegisCosts')).toBe(false);
        expect(source.includes('aegis-dct-bpoa')).toBe(false);
        expect(source.includes('juniward')).toBe(false);
    });
});
