import { describe, it, expect } from '../../utils/test-runner.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { normalizeCarrierGeometry, rgbToYcbcr420, buildLumaGrid, buildChromaGrids, emitAegisJpeg, extractLumaGridFromCoefficients, decodeAegisJpeg } from '../../../src/information-theory/steganography/aegis-stage0.js';
import { embedAegisGrid } from '../../../src/information-theory/steganography/aegis-encoder.js';
import { buildBootReservation } from '../../../src/information-theory/steganography/aegis-tuples.js';
import { deriveAegisBootstrapKey } from '../../../src/information-theory/cryptography/aegis-key-schedule.js';
import { drbgSignsAndDither } from '../../../src/information-theory/cryptography/aegis-chacha.js';
import { computeLatticeLlr } from '../../../src/information-theory/steganography/aegis-lattice.js';
import { decodePolarCA_SCL8 } from '../../../src/information-theory/steganography/aegis-polar.js';
import { JpegDecoder } from '../../../src/codec/decoder.js';
import { Q_OUT_92_LUMA, deltaBoot, BOOT_L, BOOT_TUPLES } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { quantizeBlockNearestEven } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';

const FIXTURE_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/aegis-golden-vectors.json');
const vectors = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function unhex(hexString) {
    const out = new Uint8Array(hexString.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hexString.slice(i * 2, i * 2 + 2), 16);
    return out;
}

function hex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('AEGIS per-stage golden trace (Rust 1:1 checkpoints)', () => {
    it('every stage checkpoint matches the fixture', async () => {
        const MASTER_KEY = unhex(vectors.masterKey);
        const cover = new Uint8ClampedArray(512 * 512 * 4);
        for (let y = 0; y < 512; y++) for (let x = 0; x < 512; x++) {
            const idx = (y * 512 + x) * 4;
            if (x < 256) {
                const g = Math.floor((y / 512) * 60 + 180);
                cover[idx] = g; cover[idx + 1] = g + 10; cover[idx + 2] = g + 20;
            } else {
                const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 60 : 200;
                cover[idx] = tx; cover[idx + 1] = (tx * 2) % 256; cover[idx + 2] = 255 - tx;
            }
            cover[idx + 3] = 255;
        }
        const [geo] = normalizeCarrierGeometry(cover, 512, 512);
        const [planes] = rgbToYcbcr420(geo.data, geo.width, geo.height);
        const cGrid = buildLumaGrid(planes.Y, geo.width, geo.height);
        const [chroma] = buildChromaGrids(planes.Cb, planes.Cr, geo.width / 2, geo.height / 2);
        const trace = vectors.stageTrace;
        expect(sha256Hex(new Uint8Array(cGrid.buffer))).toBe(trace.stage0.cGridDigest);
        expect(Array.from(cGrid.subarray(0, 16))).toEqual(trace.stage0.cGridSample);
        expect(sha256Hex(new Uint8Array(chroma.cb.buffer))).toBe(trace.stage0.cbDigest);
        expect(sha256Hex(new Uint8Array(chroma.cr.buffer))).toBe(trace.stage0.crDigest);
        expect(Array.from(chroma.cb.subarray(0, 8))).toEqual(trace.stage0.cbSample);
        expect(Array.from(chroma.cr.subarray(0, 8))).toEqual(trace.stage0.crSample);

        const tracePlain = new Uint8Array(100);
        for (let i = 0; i < 100; i++) tracePlain[i] = (i * 29 + 5) & 0xff;
        const traceSalt = new Uint8Array(16);
        for (let i = 0; i < 16; i++) traceSalt[i] = (i * 11 + 4) & 0xff;
        const checkpoints = {};
        const onStage = (name, ctx) => {
            if (name === 'stage2') {
                expect(sha256Hex(new Uint8Array(ctx.cGrid.buffer))).toBe(trace.stage2.cGridDigest);
                expect(sha256Hex(new Uint8Array(ctx.costs.rho.buffer))).toBe(trace.stage2.rhoDigest);
                expect(sha256Hex(new Uint8Array(ctx.costs.weights.buffer))).toBe(trace.stage2.weightsDigest);
                expect(sha256Hex(new Uint8Array(ctx.costs.headroom.buffer))).toBe(trace.stage2.headroomDigest);
                expect(Array.from(ctx.costs.rho.subarray(0, 8))).toEqual(trace.stage2.rhoSample);
                expect(Array.from(ctx.costs.headroom.subarray(0, 8))).toEqual(trace.stage2.headroomSample);
            } else if (name === 'stage3') {
                expect(sha256Hex(new Uint8Array(ctx.tuples.bootBlocks.buffer))).toBe(trace.stage3.bootBlocksDigest);
                expect(Array.from(ctx.tuples.bootBlocks.subarray(0, 8))).toEqual(trace.stage3.bootBlocksSample);
                expect(Array.from(ctx.tuples.tuplesByZ[1].subarray(0, 8))).toEqual(trace.stage3.z1Tuple0);
                expect(Array.from(ctx.tuples.tuplesByZ[9].subarray(0, 8))).toEqual(trace.stage3.z9Tuple0);
            } else if (name === 'passA' || name === 'passB' || name === 'stage5') {
                expect(sha256Hex(new Uint8Array(ctx.cGrid.buffer))).toBe(trace[name].cGridDigest);
            }
        };
        const [info, err] = await embedAegisGrid(cGrid, geo.width / 8, geo.height / 8, tracePlain, MASTER_KEY, 0, { carrierSalt: traceSalt, slotId: 9, applyBpoa: false, onStage });
        expect(err).toBe(null);
        expect(info.slotId).toBe(trace.slotId);
        expect(hex(info.headerBytes)).toBe(trace.headerBytes);
        expect(info.ciphertextLen).toBe(trace.ciphertextLen);

        const qGrid = new Int32Array(cGrid.length);
        for (let b = 0; b < (geo.width / 8) * (geo.height / 8); b++) {
            const block = new Float64Array(64);
            for (let r = 0; r < 64; r++) block[r] = cGrid[(b << 6) | r];
            qGrid.set(quantizeBlockNearestEven(block, Q_OUT_92_LUMA), b * 64);
        }
        expect(sha256Hex(new Uint8Array(qGrid.buffer))).toBe(trace.finalQGridDigest);
        const [jpeg, jpegErr] = await emitAegisJpeg(cGrid, chroma.cb, chroma.cr, geo.width, geo.height);
        expect(jpegErr).toBe(null);
        expect(sha256Hex(new Uint8Array(jpeg.buffer))).toBe(trace.jpegDigest);

        const [dec] = await new JpegDecoder().decode(jpeg, { coefficientsOnly: true, skipExtraction: true });
        const [ext] = extractLumaGridFromCoefficients(dec.coefficients, dec.quantizationTables, dec.width, dec.height);
        const cRx = new Float64Array(ext.qGrid.length);
        for (let i = 0; i < cRx.length; i++) cRx[i] = ext.qGrid[i] * ext.qTable[i % 64];
        const [K_bootTrace] = await deriveAegisBootstrapKey(MASTER_KEY);
        const [reservation] = buildBootReservation((geo.width / 8) * (geo.height / 8), K_bootTrace, 9);
        const delta = deltaBoot();
        const headerLlrs = new Float64Array(BOOT_TUPLES);
        for (let t = 0; t < BOOT_TUPLES; t++) {
            const { signs, dither } = drbgSignsAndDither(K_bootTrace, 9, 1, t, BOOT_L, delta);
            let pHat = 0;
            for (let i = 0; i < BOOT_L; i++) pHat += cRx[(reservation.bootBlocks[BOOT_L * t + i] << 6) | 1] * (0.5 * signs[i]);
            headerLlrs[t] = computeLatticeLlr(pHat, dither, delta, ext.qTable[1]);
        }
        expect(sha256Hex(new Uint8Array(headerLlrs.buffer))).toBe(trace.bootstrapLlrDigest);
        expect(Array.from(headerLlrs.subarray(0, 4))).toEqual(trace.bootstrapLlrSample);
        const [decodedHeader, polarErr] = decodePolarCA_SCL8(headerLlrs);
        expect(polarErr).toBe(null);
        expect(hex(decodedHeader)).toBe(trace.decodedHeaderBytes);
        const [plainOut, plainErr] = await decodeAegisJpeg(jpeg, MASTER_KEY);
        expect(plainErr).toBe(null);
        expect(sha256Hex(plainOut)).toBe(trace.plaintextDigest);
        expect(Array.from(plainOut.subarray(0, 8))).toEqual(trace.plaintextSample);
        expect(Array.from(plainOut)).toEqual(Array.from(tracePlain));
        void checkpoints;
    }, { timeout: 120000 });
});
