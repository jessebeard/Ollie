import { describe, it, expect } from '../../utils/test-runner.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AegisEngine } from '../../../src/information-theory/steganography/aegis-engine.js';
import { embedAegisGrid } from '../../../src/information-theory/steganography/aegis-encoder.js';
import { decodeAegisGrid } from '../../../src/information-theory/steganography/aegis-decoder.js';
import {
    normalizeCarrierGeometry, rgbToYcbcr420, buildLumaGrid, buildChromaGrids, emitAegisJpeg
} from '../../../src/information-theory/steganography/aegis-stage0.js';
import { applyBpoa, quantizeBlockNearestEven } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA, Q_FLOOR_QF66_RASTER, ZIGZAG_TO_RASTER } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../../../src/information-theory/cryptography/aegis-key-schedule.js';
import { buildAegisTuples } from '../../../src/information-theory/steganography/aegis-tuples.js';
import { turboCodedLength } from '../../../src/information-theory/steganography/aegis-turbo.js';
import { generateIjgTable } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

const KEY = new Uint8Array(32);
for (let i = 0; i < 32; i++) KEY[i] = (i * 9 + 1) & 0xff;

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const clamp = (v) => Math.max(0, Math.min(255, v));

function synthesize(w, h, seed) {
    const data = new Uint8ClampedArray(w * h * 4);
    const rnd = mulberry32(seed);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const region = (x * 7 + y * 3) % 4;
        if (region === 0) { const g = (y / h) * 60 + 180; data[idx] = clamp(Math.round(g + (rnd() - 0.5) * 6)); data[idx + 1] = clamp(Math.round(g + 10)); data[idx + 2] = clamp(Math.round(g + 20)); }
        else if (region === 1) { const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 60 : 200; data[idx] = tx; data[idx + 1] = (tx * 2) % 256; data[idx + 2] = 255 - tx; }
        else if (region === 2) { const v = Math.floor(rnd() * 256); data[idx] = v; data[idx + 1] = v; data[idx + 2] = v; }
        else { const v = 245 + Math.floor(rnd() * 11); data[idx] = v; data[idx + 1] = v; data[idx + 2] = v; }
        data[idx + 3] = 255;
    }
    return data;
}

function pillow(jpeg, quality, subsampling = '4:2:0', qtablesRaster = null, progressive = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-stress-'));
    const inp = path.join(dir, 'in.jpg');
    const outp = path.join(dir, 'out.jpg');
    fs.writeFileSync(inp, jpeg);
    const args = ['scripts/pil-recompress.py', inp, outp, String(quality), subsampling];
    if (qtablesRaster) args.push(JSON.stringify(qtablesRaster));
    if (progressive) args.push('--progressive');
    execFileSync('python', args, { stdio: 'pipe' });
    const out = new Uint8Array(fs.readFileSync(outp));
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
}

const ZIG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];

/** Flat low-frequency social table: low 8..12, aggressive mid/high. */
function unseenFlatSocial() {
    const base = generateIjgTable(62, 'luma');
    const out = Array.from(base);
    for (let z = 0; z < 64; z++) {
        const r = ZIG[z];
        if (z < 10) out[r] = 8 + (z % 5);
        else if (z < 24) out[r] = Math.round(out[r] * 1.6);
        else out[r] = Math.round(out[r] * 2.0);
    }
    return out;
}

/** Asymmetric H/V table: horizontal frequencies penalized more than vertical. */
function unseenAsymmetric() {
    const base = generateIjgTable(66, 'luma');
    const out = Array.from(base);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        const r = y * 8 + x;
        out[r] = Math.round(base[r] * (1 + 0.09 * x - 0.04 * y));
    }
    return out;
}

/** Steeper mid-frequency roll-off, ~QF 62 effective. */
function unseenSteepMid() {
    const base = generateIjgTable(62, 'luma');
    const out = Array.from(base);
    for (let z = 0; z < 64; z++) {
        const r = ZIG[z];
        if (z >= 8 && z < 32) out[r] = Math.round(out[r] * 1.45);
        else if (z >= 32) out[r] = Math.round(out[r] * 1.2);
    }
    return out;
}

async function encodeGridLevel(pixels, width, height, plain, profileId, salt, slotId) {
    const [geo] = normalizeCarrierGeometry(pixels, width, height);
    const [planes] = rgbToYcbcr420(geo.data, geo.width, geo.height);
    const grid = buildLumaGrid(planes.Y, geo.width, geo.height);
    const [info, err] = await embedAegisGrid(grid, geo.width / 8, geo.height / 8, plain, KEY, profileId, { carrierSalt: salt, slotId });
    if (err) throw err;
    const [chroma] = buildChromaGrids(planes.Cb, planes.Cr, geo.width / 2, geo.height / 2);
    const [jpeg] = await emitAegisJpeg(grid, chroma.cb, chroma.cr, geo.width, geo.height);
    return { jpeg, info };
}

describe('AEGIS multi-seed Pillow stress sweep (LONG)', () => {
    it('FORTRESS 2.2 KB: 20 seeds at Pillow QF 60 and QF 58', async () => {
        let pass60 = 0;
        let pass58 = 0;
        for (let seed = 1; seed <= 20; seed++) {
            const plain = new Uint8Array(2200);
            for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + seed * 13 + 7) & 0xff;
            const salt = new Uint8Array(16);
            for (let i = 0; i < 16; i++) salt[i] = (seed * 7 + i * 3 + 1) & 0xff;
            // Pinned slotId per seed: the sweep is deterministic
            // (a CSPRNG slot draw made runs flaky under parallel load).
            const [stego] = await AegisEngine.encode(synthesize(1600, 1200, 20260823 + seed), 1600, 1200, plain, KEY, 0, { carrierSalt: salt, slotId: seed % 16 });
            const [d60, e60] = await AegisEngine.decode(pillow(stego, 60), KEY);
            if (!e60 && d60 && Array.from(d60).every((v, i) => v === plain[i])) pass60++;
            else console.log(`  FORTRESS QF60 seed ${seed} FAIL: ${e60 && e60.message}`);
            const [d58, e58] = await AegisEngine.decode(pillow(stego, 58), KEY);
            if (!e58 && d58 && Array.from(d58).every((v, i) => v === plain[i])) pass58++;
            else console.log(`  FORTRESS QF58 seed ${seed} FAIL: ${e58 && e58.message}`);
        }
        expect(pass60).toBe(20);
        expect(pass58).toBe(20);
    }, { timeout: 300000 });

    it('VAULT 4.4 KB: 20 seeds at Pillow QF 66', async () => {
        let pass = 0;
        for (let seed = 1; seed <= 20; seed++) {
            const plain = new Uint8Array(4400);
            for (let i = 0; i < plain.length; i++) plain[i] = (i * 29 + seed * 11 + 3) & 0xff;
            const salt = new Uint8Array(16);
            for (let i = 0; i < 16; i++) salt[i] = (seed * 5 + i * 7 + 2) & 0xff;
            const [stego] = await AegisEngine.encode(synthesize(1600, 1200, 777001 + seed), 1600, 1200, plain, KEY, 1, { carrierSalt: salt, slotId: seed % 16 });
            const [dec, err] = await AegisEngine.decode(pillow(stego, 66), KEY);
            if (!err && dec && Array.from(dec).every((v, i) => v === plain[i])) pass++;
            else console.log(`  VAULT QF66 seed ${seed} FAIL: ${err && err.message}`);
        }
        expect(pass).toBe(20);
    }, { timeout: 300000 });
});

describe('AEGIS double-recompression chains (LONG)', () => {
    it('FORTRESS: QF85 then QF65, and QF80 then QF62 (documented envelope limit)', async () => {
        // The ensemble refiner simulates single-pass requantization; a
        // second spatial round-trip accumulates noise beyond the
        // single-QF robustness envelope, so stage 2 fails closed with
        // an AEAD error (no corrupt output). Pinned as observed
        // behavior; stage 1 alone recovers authenticated.
        const plain = new Uint8Array(2200);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 7) & 0xff;
        const [stego] = await AegisEngine.encode(synthesize(1600, 1200, 42), 1600, 1200, plain, KEY, 0);
        const [d85, e85] = await AegisEngine.decode(pillow(stego, 85), KEY);
        expect(e85).toBe(null);
        expect(Array.from(d85)).toEqual(Array.from(plain));
        const [d65, e65] = await AegisEngine.decode(pillow(pillow(stego, 85), 65), KEY);
        expect(d65).toBe(null);
        expect(e65.message).toContain('AEAD authentication failed');
        const [d80, e80] = await AegisEngine.decode(pillow(stego, 80), KEY);
        expect(e80).toBe(null);
        expect(Array.from(d80)).toEqual(Array.from(plain));
        const [d62, e62] = await AegisEngine.decode(pillow(pillow(stego, 80), 62), KEY);
        expect(d62).toBe(null);
        expect(e62.message).toContain('AEAD authentication failed');
    }, { timeout: 120000 });

    it('VAULT: QF85 then QF68 (documented envelope limit)', async () => {
        const plain = new Uint8Array(4400);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 29 + 3) & 0xff;
        const [stego] = await AegisEngine.encode(synthesize(1600, 1200, 43), 1600, 1200, plain, KEY, 1);
        const [d85, e85] = await AegisEngine.decode(pillow(stego, 85), KEY);
        expect(e85).toBe(null);
        expect(Array.from(d85)).toEqual(Array.from(plain));
        const [dec, err] = await AegisEngine.decode(pillow(pillow(stego, 85), 68), KEY);
        expect(dec).toBe(null);
        expect(err.message).toContain('AEAD authentication failed');
    }, { timeout: 120000 });
});

describe('AEGIS unseen non-IJG DQT matrix (LONG)', () => {
    it('3 unseen custom tables via Pillow qtables (quality 50, raster order)', async () => {
        const plainF = new Uint8Array(2200);
        for (let i = 0; i < plainF.length; i++) plainF[i] = (i * 31 + 7) & 0xff;
        const [stegoF] = await AegisEngine.encode(synthesize(1600, 1200, 99), 1600, 1200, plainF, KEY, 0);
        for (const [label, table] of [['flat-social', unseenFlatSocial()], ['asymmetric-HV', unseenAsymmetric()]]) {
            const [dec, err] = await AegisEngine.decode(pillow(stegoF, 50, '4:2:0', table), KEY);
            expect(err).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plainF));
        }
        const plainV = new Uint8Array(4400);
        for (let i = 0; i < plainV.length; i++) plainV[i] = (i * 29 + 3) & 0xff;
        const [stegoV] = await AegisEngine.encode(synthesize(1600, 1200, 100), 1600, 1200, plainV, KEY, 1);
        // VAULT's ensemble tops out at Q_SIM_SOCIAL steepness; the
        // steep-mid table (mid-freq x1.45, ~QF62 effective) exceeds the
        // VAULT envelope and fails closed with an AEAD error. Pinned
        // as observed behavior (see Phase 2 report).
        const [dec, err] = await AegisEngine.decode(pillow(stegoV, 50, '4:2:0', unseenSteepMid()), KEY);
        expect(dec).toBe(null);
        expect(err.message).toContain('AEAD authentication failed');
    }, { timeout: 120000 });
});

describe('AEGIS geometry / payload / slot sweep', () => {
    function gridFor(w, h, seed) {
        const grid = new Float64Array(w * h * 64);
        const rnd = mulberry32(seed);
        for (let i = 0; i < grid.length; i++) grid[i] = Math.floor(rnd() * 23) - 11;
        return grid;
    }

    function quantizeGrid(grid, blocks) {
        const qGrid = new Int32Array(grid.length);
        for (let b = 0; b < blocks; b++) {
            const block = new Float64Array(64);
            for (let r = 0; r < 64; r++) block[r] = grid[(b << 6) | r];
            qGrid.set(quantizeBlockNearestEven(block, Q_OUT_92_LUMA), b * 64);
        }
        return qGrid;
    }

    it('geometries 512x512, 513x513, 777x611, 1080x1080, 1080x1350, 1920x1080, 400x700 roundtrip', async () => {
        for (const [w, h] of [[512, 512], [513, 513], [777, 611], [1080, 1080], [1080, 1350], [1920, 1080], [400, 700]]) {
            const pixels = synthesize(w, h, 1000 + w);
            const [geo] = normalizeCarrierGeometry(pixels, w, h);
            const [planes] = rgbToYcbcr420(geo.data, geo.width, geo.height);
            const grid = buildLumaGrid(planes.Y, geo.width, geo.height);
            applyBpoa(grid, (geo.width / 8) * (geo.height / 8), Q_OUT_92_LUMA);
            const plain = new TextEncoder().encode('geometry probe');
            const [info, err] = await embedAegisGrid(grid, geo.width / 8, geo.height / 8, plain, KEY, 0, { carrierSalt: new Uint8Array(16).fill(3), slotId: 2 });
            expect(err).toBe(null);
            expect(!!info).toBe(true);
            const [dec, decErr] = await decodeAegisGrid(quantizeGrid(grid, (geo.width / 8) * (geo.height / 8)), Q_OUT_92_LUMA, geo.width / 8, geo.height / 8, KEY);
            expect(decErr).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plain));
        }
    });

    it('payload edges: 0, 1, 15, 16 bytes; exactMaxCapacity; +1 throws clean capacity error', async () => {
        const blocksW = 64; const blocksH = 64;
        const [K_boot] = await deriveAegisBootstrapKey(KEY);
        const [payloadKeys] = await deriveAegisPayloadKeys(KEY, new Uint8Array(16).fill(2));
        const [tuples] = buildAegisTuples(blocksW, blocksH, 0, K_boot, payloadKeys.KFeistel, 1); // slotId 1, as used below
        let capacityBits = 0;
        for (let z = 1; z <= 9; z++) capacityBits += tuples.tupleCounts[z];
        // Capacity is in channel bits (N_coded), not information bits:
        // binary-search the largest plaintext whose Turbo-coded length fits.
        const fits = (len) => {
            const [lengths, err] = turboCodedLength((len + 16) * 8, 0);
            return !err && lengths.N_coded <= capacityBits;
        };
        let lo = 0; let hi = Math.floor(capacityBits / 8);
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (fits(mid)) lo = mid; else hi = mid - 1;
        }
        const maxPlain = lo;
        expect(maxPlain).toBeGreaterThan(16);
        for (const len of [0, 1, 15, 16, maxPlain]) {
            const plain = new Uint8Array(len);
            for (let i = 0; i < len; i++) plain[i] = (i * 17 + 5) & 0xff;
            const grid = gridFor(blocksW, blocksH, 55);
            applyBpoa(grid, blocksW * blocksH, Q_OUT_92_LUMA);
            const [info, err] = await embedAegisGrid(grid, blocksW, blocksH, plain, KEY, 0, { carrierSalt: new Uint8Array(16).fill(2), slotId: 1 });
            expect(err).toBe(null);
            expect(!!info).toBe(true);
            const [dec, decErr] = await decodeAegisGrid(quantizeGrid(grid, blocksW * blocksH), Q_OUT_92_LUMA, blocksW, blocksH, KEY);
            expect(decErr).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plain));
        }
        const grid = gridFor(blocksW, blocksH, 55);
        const [info, err] = await embedAegisGrid(grid, blocksW, blocksH, new Uint8Array(maxPlain + 1), KEY, 0, { carrierSalt: new Uint8Array(16).fill(2), slotId: 1 });
        expect(info).toBe(null);
        expect(err.message).toContain('capacity');
    });

    it('all 16 slotIds roundtrip under Pillow QF 66 (512x512)', async () => {
        const plain = new TextEncoder().encode('slot sweep probe');
        for (let slotId = 0; slotId < 16; slotId++) {
            const { jpeg } = await encodeGridLevel(synthesize(512, 512, 31337), 512, 512, plain, 0, new Uint8Array(16).fill(slotId + 1), slotId);
            const [dec, err] = await AegisEngine.decode(pillow(jpeg, 66), KEY);
            expect(err).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plain));
        }
    }, { timeout: 120000 });
});

describe('AEGIS progressive & alternative subsampling inputs', () => {
    it('progressive, 4:4:4, and 4:2:2 resaves: recover or fail closed (no corrupt output)', async () => {
        const plain = new TextEncoder().encode('subsampling probe payload');
        const [stego] = await AegisEngine.encode(synthesize(512, 512, 2718), 512, 512, plain, KEY, 0);
        const variants = [
            ['progressive', pillow(stego, 80, '4:2:0', null, true)],
            ['4:4:4', pillow(stego, 80, '4:4:4')],
            ['4:2:2', pillow(stego, 80, '4:2:2')]
        ];
        for (const [label, jpeg] of variants) {
            let dec, err;
            try {
                [dec, err] = await AegisEngine.decode(jpeg, KEY);
            } catch (e) {
                // Uncaught exceptions are forbidden: fail the test loudly.
                expect(e).toBe(null);
                continue;
            }
            if (err) {
                // Fail closed: error must be a recognized Aegis error code
                // (carried on err.code, or in the message).
                const codes = ['ERR_HEADER_AUTH_FAILED', 'ERR_AEAD_TAG_MISMATCH', 'ERR_CARRIER_TOO_SMALL'];
                expect(codes.some((c) => err.code === c || err.message.includes(c)) || err.message.includes('Progressive JPEG')).toBe(true);
            } else {
                expect(Array.from(dec)).toEqual(Array.from(plain));
            }
        }
    }, { timeout: 60000 });
});
