import { describe, it, expect } from '../../utils/test-runner.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../../../src/information-theory/cryptography/aegis-key-schedule.js';
import { drbgSigns, drbgDither } from '../../../src/information-theory/cryptography/aegis-chacha.js';
import { createCycleWalkingFeistel } from '../../../src/information-theory/cryptography/feistel-permutation.js';
import { createAegisFeistel } from '../../../src/information-theory/cryptography/aegis-feistel.js';
import { applyBpoa } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA, Q_SIM_SOCIAL } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';
import { computeAegisCosts } from '../../../src/information-theory/steganography/aegis-juniward-fast.js';
import { computeLatticeLlr } from '../../../src/information-theory/steganography/aegis-lattice.js';
import { buildBootstrapHeader } from '../../../src/information-theory/steganography/aegis-framing.js';
import { encodePolar, decodePolarCA_SCL8, computePolarInfoPositions } from '../../../src/information-theory/steganography/aegis-polar.js';
import { buildTurboInterleaver, encodeTurbo, decodeTurbo, turboCodedLength } from '../../../src/information-theory/steganography/aegis-turbo.js';
import { embedAegisGrid } from '../../../src/information-theory/steganography/aegis-encoder.js';

const FIXTURE_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/aegis-golden-vectors.json');
const vectors = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

function unhex(hexString) {
    const out = new Uint8Array(hexString.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hexString.slice(i * 2, i * 2 + 2), 16);
    return out;
}

function hex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

describe('AEGIS golden parity vectors v3 (Rust 1:1 reference fixture)', () => {
    it('HKDF subkeys match the fixture', async () => {
        const [K_boot] = await deriveAegisBootstrapKey(unhex(vectors.masterKey));
        const [payloadKeys] = await deriveAegisPayloadKeys(unhex(vectors.masterKey), unhex(vectors.carrierSalt));
        expect(hex(K_boot)).toBe(vectors.hkdf.K_boot);
        expect(hex(payloadKeys.KFeistel)).toBe(vectors.hkdf.KFeistel);
        expect(hex(payloadKeys.KProj)).toBe(vectors.hkdf.KProj);
        expect(hex(payloadKeys.KDither)).toBe(vectors.hkdf.KDither);
        expect(hex(payloadKeys.KAead)).toBe(vectors.hkdf.KAead);
    });

    it('ChaCha20Drbg draws match the fixture (counter 0, byte-aligned layout)', async () => {
        const [K_boot] = await deriveAegisBootstrapKey(unhex(vectors.masterKey));
        const [payloadKeys] = await deriveAegisPayloadKeys(unhex(vectors.masterKey), unhex(vectors.carrierSalt));
        for (const draw of vectors.drbgDraws) {
            if (draw.domain > 15) expect(draw.count).toBe(8); else expect(draw.count).toBe(4);
            const drawKey = draw.domain <= 15 ? K_boot : draw.domain === 16 ? payloadKeys.KProj : payloadKeys.KDither;
            expect(Array.from(drbgSigns(drawKey, draw.domain, draw.z, draw.t, draw.count))).toEqual(draw.signs);
            expect(drbgDither(drawKey, draw.domain, draw.z, draw.t, draw.count, 18.0)).toBe(draw.dither);
        }
    });

    it('Feistel bijection sample matches the fixture (tweaks 0, 1, (3<<4)|5)', () => {
        for (const [tweak, expected] of Object.entries(vectors.feistelSample)) {
            const { permute } = createCycleWalkingFeistel(3750, unhex(vectors.hkdf.K_boot), Number(tweak));
            expect([0, 1, 42, 100, 999, 1874, 3749].map((x) => permute(x))).toEqual(expected);
        }
    });

    it('AegisFeistel (ChaCha PRF) samples match the fixture', () => {
        for (const [tweak, expected] of Object.entries(vectors.aegisFeistelSample)) {
            const f = createAegisFeistel(3750, unhex(vectors.hkdf.K_boot), Number(tweak));
            expect([0, 1, 42, 100, 999, 1874, 3749].map((x) => f.permute(x))).toEqual(expected.permute);
            expect([0, 1, 42, 100, 999, 1874, 3749].map((x) => f.unpermute(x))).toEqual(expected.unpermute);
        }
    });

    it('Q_SIM_SOCIAL table matches the fixture', () => {
        expect(Array.from(Q_SIM_SOCIAL)).toEqual(vectors.qSimSocial);
    });

    it('Stage 1 BPOA sample matches the fixture', () => {
        const grid = new Float64Array(64);
        grid[0] = 1016;
        grid[1] = 2000;
        const [ok, err] = applyBpoa(grid, 1, Q_OUT_92_LUMA);
        expect(err).toBe(null);
        expect(ok).toBe(true);
        expect(Array.from(grid)).toEqual(vectors.bpoaSample.grid);
    });

    it('Stage 2 rho/weights sample matches the fixture', () => {
        const costGrid = new Float64Array(4 * 4 * 64);
        for (let i = 0; i < costGrid.length; i++) costGrid[i] = ((i * 37) % 23) - 11;
        const [costs] = computeAegisCosts(costGrid, 4, 4, 0);
        for (const [idx, expected] of vectors.stage2Sample.rho) expect(costs.rho[idx]).toBe(expected);
        for (const [idx, expected] of vectors.stage2Sample.weights) expect(costs.weights[idx]).toBe(expected);
        for (const [b, low, high, minPos, maxPos] of vectors.stage2Sample.headroom) {
            expect(costs.headroom[b * 2]).toBe(low);
            expect(costs.headroom[b * 2 + 1]).toBe(high);
            expect(costs.extremal[b * 2]).toBe(minPos);
            expect(costs.extremal[b * 2 + 1]).toBe(maxPos);
        }
    });

    it('computeLatticeLlr samples match the fixture', () => {
        for (const sample of vectors.latticeLlr) {
            expect(computeLatticeLlr(sample.pHat, sample.d0, sample.delta, sample.qRx)).toBe(sample.llr);
        }
    });

    it('21-byte header + AAD match the fixture', () => {
        const [headerBytes, err] = buildBootstrapHeader(unhex(vectors.carrierSalt), 1, vectors.header.ciphertextLen);
        expect(err).toBe(null);
        expect(hex(headerBytes)).toBe(vectors.header.headerBytes);
        expect(hex(headerBytes.subarray(0, 19))).toBe(vectors.header.aad);
    });

    it('Polar (512, 168) ordering + encode + CA-SCL8 decode match the fixture', () => {
        expect(Array.from(computePolarInfoPositions())).toEqual(vectors.polar.infoPositions);
        const headerBytes = unhex(vectors.header.headerBytes);
        const headerBits = new Uint8Array(168);
        for (let i = 0; i < 168; i++) headerBits[i] = (headerBytes[Math.floor(i / 8)] >>> (7 - (i % 8))) & 1;
        const [coded, encErr] = encodePolar(headerBits);
        expect(encErr).toBe(null);
        expect(Array.from(coded)).toEqual(vectors.polar.coded);
        const llrs = new Float64Array(512);
        for (let i = 0; i < 512; i++) llrs[i] = coded[i] === 0 ? 12 : -12;
        const [decoded, decErr] = decodePolarCA_SCL8(llrs);
        expect(decErr).toBe(null);
        expect(sha256Hex(decoded)).toBe(vectors.polar.decodedDigest);
    });

    it('Turbo Pruned-QPP interleaver + encode + Log-MAP decode match the fixture', () => {
        const [pi] = buildTurboInterleaver(vectors.turbo.K);
        expect([0, 1, 42, 100, 999, 1874, 2047].map((i) => pi[i])).toEqual(vectors.turbo.interleaverSample);
        const [lengths] = turboCodedLength(vectors.turbo.K, 0);
        expect(lengths.N_coded).toBe(vectors.turbo.lengths.N_coded);
        expect(lengths.P1).toBe(vectors.turbo.lengths.P1);
        expect(lengths.P2).toBe(vectors.turbo.lengths.P2);
        const data = new Uint8Array(vectors.turbo.K);
        for (let i = 0; i < vectors.turbo.K; i++) data[i] = (i * 13 + 5) & 1;
        const [coded, encErr] = encodeTurbo(data, 0);
        expect(encErr).toBe(null);
        expect(sha256Hex(new Uint8Array(coded))).toBe(vectors.turbo.codedDigest);
        const llrs = new Float64Array(coded.length);
        for (let i = 0; i < coded.length; i++) llrs[i] = coded[i] === 0 ? 12 : -12;
        const [decoded, decErr] = decodeTurbo(llrs, vectors.turbo.K, 0);
        expect(decErr).toBe(null);
        expect(sha256Hex(new Uint8Array(decoded))).toBe(vectors.turbo.decodedDigest);
    });

    it('channel bit interleaver (Feistel tweak 0xFF) sample matches the fixture', async () => {
        const [payloadKeys] = await deriveAegisPayloadKeys(unhex(vectors.masterKey), unhex(vectors.carrierSalt));
        const { permute } = createCycleWalkingFeistel(vectors.channelInterleaver.N, payloadKeys.KFeistel, 0xFF);
        expect([0, 1, 42, 100, 999, 1874, 3303].map((x) => permute(x))).toEqual(vectors.channelInterleaver.sample);
    });

    it('end-to-end grid digest matches the fixture', async () => {
        const e2eGrid = new Float64Array(64 * 64 * 64);
        for (let i = 0; i < e2eGrid.length; i++) e2eGrid[i] = ((i * 37) % 23) - 11;
        const [bpoaOk] = applyBpoa(e2eGrid, 4096, Q_OUT_92_LUMA);
        expect(bpoaOk).toBe(true);
        const [info, err] = await embedAegisGrid(e2eGrid, 64, 64, new TextEncoder().encode('aegis golden vector plaintext'), unhex(vectors.masterKey), 0, { carrierSalt: unhex(vectors.carrierSalt), slotId: 9 });
        expect(err).toBe(null);
        expect(info.slotId).toBe(vectors.endToEnd.slotId);
        expect(hex(info.headerBytes)).toBe(vectors.endToEnd.headerBytes);
        expect(info.ciphertextLen).toBe(vectors.endToEnd.ciphertextLen);
        expect(sha256Hex(new Uint8Array(e2eGrid.buffer))).toBe(vectors.endToEnd.gridDigest);
    });
});
