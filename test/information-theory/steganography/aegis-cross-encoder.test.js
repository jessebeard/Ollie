import { describe, it, expect } from '../../utils/test-runner.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AegisEngine } from '../../../src/information-theory/steganography/aegis-engine.js';
import { JpegDecoder } from '../../../src/codec/decoder.js';
import { JpegEncoder } from '../../../src/codec/encoder.js';
import {
    normalizeCarrierGeometry, rgbToYcbcr420, buildLumaGrid, buildChromaGrids, emitAegisJpeg
} from '../../../src/information-theory/steganography/aegis-stage0.js';
import { Q_SIM_SOCIAL } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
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

function synthesizeTest4(w, h) {
    const data = new Uint8ClampedArray(w * h * 4);
    const rnd = mulberry32(20260823);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        if (x < w / 2) {
            const g = Math.floor((y / h) * 60 + 180);
            data[idx] = clamp(g + Math.floor((rnd() - 0.5) * 6));
            data[idx + 1] = clamp(g + 10 + Math.floor((rnd() - 0.5) * 6));
            data[idx + 2] = clamp(g + 20);
        } else {
            const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 60 : 200;
            data[idx] = tx; data[idx + 1] = (tx * 2) % 256; data[idx + 2] = 255 - tx;
        }
        data[idx + 3] = 255;
    }
    return data;
}

function synthesizeSmoothChroma(w, h) {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        if (x < w / 2) {
            const g = (y / h) * 60 + 180;
            data[idx] = clamp(Math.round(g));
            data[idx + 1] = clamp(Math.round(g + 10));
            data[idx + 2] = clamp(Math.round(g + 20));
        } else {
            const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 60 : 200;
            data[idx] = tx; data[idx + 1] = tx; data[idx + 2] = tx;
        }
        data[idx + 3] = 255;
    }
    return data;
}

/**
 * Pillow expects qtables in raster (natural) order and scales them by the
 * IJG quality formula, so custom tables are passed at quality 50
 * (scale factor 1.0) to use them verbatim.
 */

const ZIGZAG_TO_RASTER = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];

/** Unseen non-IJG table at ~QF 68 strength (NOT in the encoder ensemble). */
function buildUnseenTable() {
    const base = generateIjgTable(68, 'luma');
    const out = Array.from(base);
    for (let z = 0; z < 64; z++) {
        const r = ZIGZAG_TO_RASTER[z];
        if (z < 8) out[r] = Math.max(10, Math.min(14, out[r]));
        else if (z < 20) out[r] = Math.round(out[r] * 1.15);
        else out[r] = Math.round(out[r] * 1.35);
    }
    return Array.from(out);
}

async function selfRecompress(jpeg, quality) {
    const [dec] = await new JpegDecoder().decode(jpeg, { skipExtraction: true });
    return new JpegEncoder(quality, { subsampling: '4:2:0' }).encode({ width: dec.width, height: dec.height, data: dec.data });
}

function pillowRecompress(jpeg, quality, qtablesZigzag) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-cross-'));
    const inp = path.join(dir, 'in.jpg');
    const outp = path.join(dir, 'out.jpg');
    fs.writeFileSync(inp, jpeg);
    const args = ['scripts/pil-recompress.py', inp, outp, String(quality), '4:2:0'];
    if (qtablesZigzag) args.push(JSON.stringify(qtablesZigzag));
    execFileSync('python', args, { stdio: 'pipe' });
    const out = new Uint8Array(fs.readFileSync(outp));
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
}

async function cleanBaselineJpeg(pixels, width, height) {
    const [geo] = normalizeCarrierGeometry(pixels, width, height);
    const [planes] = rgbToYcbcr420(geo.data, geo.width, geo.height);
    const grid = buildLumaGrid(planes.Y, geo.width, geo.height);
    const [chroma] = buildChromaGrids(planes.Cb, planes.Cr, geo.width / 2, geo.height / 2);
    const [jpeg] = await emitAegisJpeg(grid, chroma.cb, chroma.cr, geo.width, geo.height);
    return jpeg;
}

async function lumaPsnrDb(jpegA, jpegB) {
    const [a] = await new JpegDecoder().decode(jpegA, { skipExtraction: true });
    const [b] = await new JpegDecoder().decode(jpegB, { skipExtraction: true });
    let se = 0;
    for (let i = 0; i < a.data.length; i += 4) {
        const d = a.data[i] - b.data[i];
        se += d * d;
    }
    const mse = se / (a.data.length / 4);
    return mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
}

describe('AEGIS cross-encoder acceptance (self + Pillow libjpeg)', () => {
    it('FORTRESS 2.2 KB: self-recompress QF 80/72/66/64/62/60/58', async () => {
        const plain = new Uint8Array(2200);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 7) & 0xff;
        const [stego] = await AegisEngine.encode(synthesizeTest4(1600, 1200), 1600, 1200, plain, KEY, 0);
        for (const qf of [80, 72, 66, 64, 62, 60, 58]) {
            const recomp = await selfRecompress(stego, qf);
            const [dec, err] = await AegisEngine.decode(recomp, KEY);
            expect(err).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plain));
        }
    });

    it('FORTRESS 2.2 KB: Pillow libjpeg QF 80/72/66/64/62/60/58 + social + unseen table', async () => {
        const plain = new Uint8Array(2200);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 7) & 0xff;
        const [stego] = await AegisEngine.encode(synthesizeTest4(1600, 1200), 1600, 1200, plain, KEY, 0);
        for (const qf of [80, 72, 66, 64, 62, 60, 58]) {
            const [dec, err] = await AegisEngine.decode(pillowRecompress(stego, qf), KEY);
            expect(err).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plain));
        }
        const [decSocial, errSocial] = await AegisEngine.decode(pillowRecompress(stego, 50, Array.from(Q_SIM_SOCIAL)), KEY);
        expect(errSocial).toBe(null);
        expect(Array.from(decSocial)).toEqual(Array.from(plain));
        const [decUnseen, errUnseen] = await AegisEngine.decode(pillowRecompress(stego, 50, buildUnseenTable()), KEY);
        expect(errUnseen).toBe(null);
        expect(Array.from(decUnseen)).toEqual(Array.from(plain));
    });

    it('VAULT 4.4 KB: self + Pillow QF 80/72/68/66 + unseen table', async () => {
        const plain = new Uint8Array(4400);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 29 + 3) & 0xff;
        const [stego] = await AegisEngine.encode(synthesizeTest4(1600, 1200), 1600, 1200, plain, KEY, 1);
        for (const qf of [80, 72, 68, 66]) {
            const [decSelf, errSelf] = await AegisEngine.decode(await selfRecompress(stego, qf), KEY);
            expect(errSelf).toBe(null);
            expect(Array.from(decSelf)).toEqual(Array.from(plain));
            const [decPil, errPil] = await AegisEngine.decode(pillowRecompress(stego, qf), KEY);
            expect(errPil).toBe(null);
            expect(Array.from(decPil)).toEqual(Array.from(plain));
        }
        const [decUnseen, errUnseen] = await AegisEngine.decode(pillowRecompress(stego, 50, buildUnseenTable()), KEY);
        expect(errUnseen).toBe(null);
        expect(Array.from(decUnseen)).toEqual(Array.from(plain));
    });

    it('smooth-chroma cover: FORTRESS recovers under Pillow QF 60', async () => {
        const plain = new Uint8Array(2200);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 7) & 0xff;
        const [stego] = await AegisEngine.encode(synthesizeSmoothChroma(1600, 1200), 1600, 1200, plain, KEY, 0);
        const [dec, err] = await AegisEngine.decode(pillowRecompress(stego, 60), KEY);
        expect(err).toBe(null);
        expect(Array.from(dec)).toEqual(Array.from(plain));
    });

    it('stego-vs-clean-baseline luma PSNR >= 45 dB (FORTRESS) / >= 42.5 dB (VAULT)', async () => {
        const cover = synthesizeTest4(1600, 1200);
        const baseline = await cleanBaselineJpeg(cover, 1600, 1200);
        const plainF = new Uint8Array(2200);
        for (let i = 0; i < plainF.length; i++) plainF[i] = (i * 31 + 7) & 0xff;
        const [stegoF] = await AegisEngine.encode(cover, 1600, 1200, plainF, KEY, 0);
        expect(await lumaPsnrDb(stegoF, baseline)).toBeGreaterThanOrEqual(45);
        const plainV = new Uint8Array(4400);
        for (let i = 0; i < plainV.length; i++) plainV[i] = (i * 29 + 3) & 0xff;
        const [stegoV] = await AegisEngine.encode(cover, 1600, 1200, plainV, KEY, 1);
        expect(await lumaPsnrDb(stegoV, baseline)).toBeGreaterThanOrEqual(42.5);
    });
});
