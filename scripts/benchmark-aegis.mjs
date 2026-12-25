#!/usr/bin/env node
/**
 * benchmark-aegis.mjs — per-stage wall-clock timings for AEGIS-DCT at
 * 1600x1200 (FORTRESS, 3.0 KB). Run: node scripts/benchmark-aegis.mjs
 *
 * @module scripts/benchmark-aegis
 */
import { AegisEngine } from '../src/information-theory/steganography/aegis-engine.js';
import {
    normalizeCarrierGeometry,
    rgbToYcbcr420,
    buildLumaGrid,
    buildChromaGrids,
    emitAegisJpeg
} from '../src/information-theory/steganography/aegis-stage0.js';
import { applyBpoa } from '../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA } from '../src/algebraic/discrete-cosine/aegis-constants.js';
import { computeAegisCosts } from '../src/information-theory/steganography/aegis-juniward-fast.js';
import { buildAegisTuples } from '../src/information-theory/steganography/aegis-tuples.js';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../src/information-theory/cryptography/aegis-key-schedule.js';
import { embedAegisGrid } from '../src/information-theory/steganography/aegis-encoder.js';

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function synthesize(width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    const rnd = mulberry32(20260823);
    const clamp = (v) => Math.max(0, Math.min(255, v));
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        if (x < width / 2) {
            const g = Math.floor((y / height) * 60 + 180);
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

function timeMs(label, fn) {
    const start = Date.now();
    const result = fn();
    console.log(`${label.padEnd(28)} ${Date.now() - start} ms`);
    return result;
}

async function timeMsAsync(label, fn) {
    const start = Date.now();
    const result = await fn();
    console.log(`${label.padEnd(28)} ${Date.now() - start} ms`);
    return result;
}

const W = 1600, H = 1200;
const key = new Uint8Array(32);
for (let i = 0; i < 32; i++) key[i] = (i * 9 + 1) & 0xff;
const salt = new Uint8Array(16);
for (let i = 0; i < 16; i++) salt[i] = (i * 7 + 2) & 0xff;
const plain = new Uint8Array(2200);
for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 7) & 0xff;

console.log(`AEGIS benchmark ${W}x${H} FORTRESS 2.2 KB`);
const img = timeMs('synthesize image', () => synthesize(W, H));
const [geometry] = timeMs('Stage 0: geometry', () => normalizeCarrierGeometry(img, W, H));
const [planes] = timeMs('Stage 0: YCbCr 4:2:0', () => rgbToYcbcr420(geometry.data, geometry.width, geometry.height));
const lumaGrid = timeMs('Stage 0: luma FDCT', () => buildLumaGrid(planes.Y, W, H));
timeMs('Stage 1: BPOA', () => applyBpoa(lumaGrid, (W / 8) * (H / 8), Q_OUT_92_LUMA));
timeMs('Stage 2: J-UNIWARD costs', () => computeAegisCosts(lumaGrid, W / 8, H / 8, 0));
const [K_boot] = await deriveAegisBootstrapKey(key);
const [payloadKeys] = await deriveAegisPayloadKeys(key, salt);
timeMs('Stage 3: octant tuples', () => buildAegisTuples(W / 8, H / 8, 0, K_boot, payloadKeys.KFeistel));
const grid2 = new Float64Array(lumaGrid.length);
for (let i = 0; i < lumaGrid.length; i++) grid2[i] = lumaGrid[i];
await timeMsAsync('Stages 4+5: embed+polish', () => embedAegisGrid(grid2, W / 8, H / 8, plain, key, 0, { carrierSalt: salt }));
const [chroma] = timeMs('Stage 0: chroma grids', () => buildChromaGrids(planes.Cb, planes.Cr, W / 2, H / 2));
await timeMsAsync('Emit: JPEG (Q_OUT_92)', () => emitAegisJpeg(grid2, chroma.cb, chroma.cr, W, H));
await timeMsAsync('Total encode (AegisEngine)', async () => {
    const [jpeg, err] = await AegisEngine.encode(img, W, H, plain, key, 0, { carrierSalt: salt });
    if (err) throw err;
    return jpeg;
});
const [jpegForDecode] = await AegisEngine.encode(img, W, H, plain, key, 0, { carrierSalt: salt, slotId: 15 });
const decoded = await timeMsAsync('Decode (Zero-IDCT)', async () => {
    const [dec, err] = await AegisEngine.decode(jpegForDecode, key);
    if (err) throw err;
    return dec;
});
console.log(`decode ok: ${decoded && decoded.length === plain.length && plain.every((v, i) => v === decoded[i])}`);
// Worst-case 16-slot bootstrap probe timing (slotId 15 forces all
// 16 probes). Reported only — no assertion, so parallel-suite
// contention cannot flake the test suite (see aegis-slots.test.js).
const probeStart = Date.now();
const [probeDec, probeErr] = await AegisEngine.decode(jpegForDecode, key);
console.log(`${'Worst-case 16-slot probe'.padEnd(28)} ${Date.now() - probeStart} ms (ok: ${!probeErr && probeDec !== null})`);
