#!/usr/bin/env node
/**
 * generate-aegis-vectors.mjs
 *
 * Generates deterministic AEGIS-DCT v5.0 golden test vectors (HKDF
 * subkeys, ChaCha20 DRBG draws, Feistel sample, Stage 1 BPOA, Stage 2
 * costs, computeLatticeLlr, Polar (512,168) encode/decode, Turbo
 * S-random interleaver + puncturing + encode/decode, channel bit
 * interleaver, 21-byte header + AAD, end-to-end grid digest) into
 * test/fixtures/aegis-golden-vectors.json. The parity test recomputes
 * every vector from the source modules and asserts equality, so the
 * fixture doubles as the Rust 1:1 port's reference data.
 *
 * Fully deterministic: fixed master key, carrier salt, grids, and
 * plaintext; no CSPRNG. Regenerate with: node scripts/generate-aegis-vectors.mjs
 *
 * @module scripts/generate-aegis-vectors
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { deriveAegisBootstrapKey, deriveAegisPayloadKeys } = await import('../src/information-theory/cryptography/aegis-key-schedule.js');
const { drbgSigns, drbgDither } = await import('../src/information-theory/cryptography/aegis-chacha.js');
const { createCycleWalkingFeistel } = await import('../src/information-theory/cryptography/feistel-permutation.js');
const { createAegisFeistel } = await import('../src/information-theory/cryptography/aegis-feistel.js');
const { applyBpoa } = await import('../src/algebraic/discrete-cosine/aegis-dct-bpoa.js');
const { Q_OUT_92_LUMA, Q_SIM_SOCIAL } = await import('../src/algebraic/discrete-cosine/aegis-constants.js');
const { computeAegisCosts } = await import('../src/information-theory/steganography/aegis-juniward-fast.js');
const { computeLatticeLlr } = await import('../src/information-theory/steganography/aegis-lattice.js');

const { buildBootstrapHeader } = await import('../src/information-theory/steganography/aegis-framing.js');
const { encodePolar, decodePolarCA_SCL8, computePolarInfoPositions } = await import('../src/information-theory/steganography/aegis-polar.js');
const { buildTurboInterleaver, encodeTurbo, decodeTurbo, turboCodedLength } = await import('../src/information-theory/steganography/aegis-turbo.js');
const { embedAegisGrid } = await import('../src/information-theory/steganography/aegis-encoder.js');
const { normalizeCarrierGeometry, rgbToYcbcr420, buildLumaGrid, buildChromaGrids, emitAegisJpeg, extractLumaGridFromCoefficients, decodeAegisJpeg } = await import('../src/information-theory/steganography/aegis-stage0.js');
const { buildBootReservation } = await import('../src/information-theory/steganography/aegis-tuples.js');
const { drbgSignsAndDither } = await import('../src/information-theory/cryptography/aegis-chacha.js');

const { deltaBoot, BOOT_L, BOOT_TUPLES } = await import('../src/algebraic/discrete-cosine/aegis-constants.js');
const { JpegDecoder } = await import('../src/codec/decoder.js');
const { quantizeBlockNearestEven } = await import('../src/algebraic/discrete-cosine/aegis-dct-bpoa.js');

const MASTER_KEY = new Uint8Array(32);
for (let i = 0; i < 32; i++) MASTER_KEY[i] = (i * 17 + 3) & 0xff;
const CARRIER_SALT = new Uint8Array(16);
for (let i = 0; i < 16; i++) CARRIER_SALT[i] = (i * 7 + 5) & 0xff;

function hex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

/**
 * @returns {Promise<Object>} Golden vector document
 */
async function generate() {
    const [K_boot] = await deriveAegisBootstrapKey(MASTER_KEY);
    const [payloadKeys] = await deriveAegisPayloadKeys(MASTER_KEY, CARRIER_SALT);

    const drbgDraws = [];
    for (const [domain, z, t] of [[5, 1, 7], [16, 3, 42], [17, 5, 99]]) {
        const key = domain <= 15 ? K_boot : domain === 16 ? payloadKeys.KProj : payloadKeys.KDither;
        const count = domain <= 15 ? 4 : 8;
        drbgDraws.push({
            domain, z, t, count,
            signs: Array.from(drbgSigns(key, domain, z, t, count)),
            dither: drbgDither(key, domain, z, t, count, 18.0)
        });
    }

    const aegisFeistelSample = {};
    for (const tweak of [0, 3, 15]) {
        const f = createAegisFeistel(3750, K_boot, tweak);
        aegisFeistelSample[String(tweak)] = {
            permute: [0, 1, 42, 100, 999, 1874, 3749].map((x) => f.permute(x)),
            unpermute: [0, 1, 42, 100, 999, 1874, 3749].map((x) => f.unpermute(x))
        };
    }

    const feistelSample = {};
    for (const tweak of [0, 1, (3 << 4) | 5]) {
        const { permute } = createCycleWalkingFeistel(3750, K_boot, tweak);
        feistelSample[String(tweak)] = [0, 1, 42, 100, 999, 1874, 3749].map((x) => permute(x));
    }

    const bpoaGrid = new Float64Array(64);
    bpoaGrid[0] = 1016;
    bpoaGrid[1] = 2000;
    const [bpoaOk, bpoaErr] = applyBpoa(bpoaGrid, 1, Q_OUT_92_LUMA);
    if (bpoaErr || !bpoaOk) throw bpoaErr || new Error('BPOA failed');

    const costGrid = new Float64Array(4 * 4 * 64);
    for (let i = 0; i < costGrid.length; i++) costGrid[i] = ((i * 37) % 23) - 11;
    const [costs] = computeAegisCosts(costGrid, 4, 4, 0);
    const headroomSample = [];
    for (const b of [0, 5, 15]) headroomSample.push([b, costs.headroom[b * 2], costs.headroom[b * 2 + 1], costs.extremal[b * 2], costs.extremal[b * 2 + 1]]);
    const rhoSample = [];
    const weightsSample = [];
    for (const idx of [1, 8, 17, 65, 129, 255]) {
        rhoSample.push([idx, costs.rho[idx]]);
        weightsSample.push([idx, costs.weights[idx]]);
    }

    const llrSamples = [];
    for (const [pHat, d0, delta, qRx] of [[10, 10, 18, 2], [19, 10, 18, 2], [13.5, 4.25, 27, 7], [-40, 0, 18, 16]]) {
        llrSamples.push({ pHat, d0, delta, qRx, llr: computeLatticeLlr(pHat, d0, delta, qRx) });
    }

    const [headerBytes, headerErr] = buildBootstrapHeader(CARRIER_SALT, 1, 3000);
    if (headerErr || !headerBytes) throw headerErr || new Error('header build failed');
    const headerBits = new Uint8Array(168);
    for (let i = 0; i < 168; i++) headerBits[i] = (headerBytes[Math.floor(i / 8)] >>> (7 - (i % 8))) & 1;
    const [polarCoded, polarErr] = encodePolar(headerBits);
    if (polarErr || !polarCoded) throw polarErr || new Error('Polar encode failed');
    const polarLlrs = new Float64Array(512);
    for (let i = 0; i < 512; i++) polarLlrs[i] = polarCoded[i] === 0 ? 12 : -12;
    const [polarDecoded, polarDecErr] = decodePolarCA_SCL8(polarLlrs);
    if (polarDecErr || !polarDecoded) throw polarDecErr || new Error('Polar decode failed');

    const turboK = 2048;
    const turboData = new Uint8Array(turboK);
    for (let i = 0; i < turboK; i++) turboData[i] = (i * 13 + 5) & 1;
    const [pi] = buildTurboInterleaver(turboK);
    const [turboLengths] = turboCodedLength(turboK, 0);
    const [turboCoded, turboErr] = encodeTurbo(turboData, 0);
    if (turboErr || !turboCoded) throw turboErr || new Error('Turbo encode failed');
    const turboLlrs = new Float64Array(turboCoded.length);
    for (let i = 0; i < turboCoded.length; i++) turboLlrs[i] = turboCoded[i] === 0 ? 12 : -12;
    const [turboDecoded, turboDecErr] = decodeTurbo(turboLlrs, turboK, 0);
    if (turboDecErr || !turboDecoded) throw turboDecErr || new Error('Turbo decode failed');

    const channelFeistel = createCycleWalkingFeistel(3304, payloadKeys.KFeistel, 0xFF);
    const channelSample = [0, 1, 42, 100, 999, 1874, 3303].map((x) => channelFeistel.permute(x));

    const e2eGrid = new Float64Array(64 * 64 * 64);
    for (let i = 0; i < e2eGrid.length; i++) e2eGrid[i] = ((i * 37) % 23) - 11;
    const [bpoaE2eOk] = applyBpoa(e2eGrid, 4096, Q_OUT_92_LUMA);
    if (!bpoaE2eOk) throw new Error('BPOA failed (e2e)');
    const e2ePlain = new TextEncoder().encode('aegis golden vector plaintext');
    const [embedInfo, embedErr] = await embedAegisGrid(e2eGrid, 64, 64, e2ePlain, MASTER_KEY, 0, { carrierSalt: CARRIER_SALT, slotId: 9 });
    if (embedErr || !embedInfo) throw embedErr || new Error('embed failed');

    return {
        version: 3,
        masterKey: hex(MASTER_KEY),
        carrierSalt: hex(CARRIER_SALT),
        hkdf: {
            K_boot: hex(K_boot),
            KFeistel: hex(payloadKeys.KFeistel),
            KProj: hex(payloadKeys.KProj),
            KDither: hex(payloadKeys.KDither),
            KAead: hex(payloadKeys.KAead)
        },
        drbgDraws,
        aegisFeistelSample,
        feistelSample,
        bpoaSample: { grid: Array.from(bpoaGrid), dcNudge: bpoaGrid[0], acContraction: bpoaGrid[1] },
        stage2Sample: { rho: rhoSample, weights: weightsSample, headroom: headroomSample },
        qSimSocial: Array.from(Q_SIM_SOCIAL),
        latticeLlr: llrSamples,
        header: {
            headerBytes: hex(headerBytes),
            aad: hex(headerBytes.subarray(0, 19)),
            ciphertextLen: 3000
        },
        polar: {
            infoPositions: Array.from(computePolarInfoPositions()),
            coded: Array.from(polarCoded),
            decodedDigest: sha256Hex(polarDecoded)
        },
        turbo: {
            K: turboK,
            lengths: turboLengths,
            interleaverSample: [0, 1, 42, 100, 999, 1874, 2047].map((i) => pi[i]),
            codedDigest: sha256Hex(new Uint8Array(turboCoded)),
            decodedDigest: sha256Hex(new Uint8Array(turboDecoded))
        },
        channelInterleaver: { N: 3304, sample: channelSample },
        endToEnd: {
            slotId: embedInfo.slotId,
            headerBytes: hex(embedInfo.headerBytes),
            ciphertextLen: embedInfo.ciphertextLen,
            gridDigest: sha256Hex(new Uint8Array(e2eGrid.buffer)),
            plaintext: Array.from(e2ePlain)
        }
    };
}


/**
 * Per-stage checkpoint trace on a deterministic 512x512 carrier.
 * @returns {Promise<Object>}
 */
async function generateStageTrace() {
    // Stage 0: deterministic 512x512 cover (gradient + checkerboard).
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
    const [geo, geoErr] = normalizeCarrierGeometry(cover, 512, 512);
    if (geoErr || !geo) throw geoErr || new Error('trace geometry failed');
    const [planes, planesErr] = rgbToYcbcr420(geo.data, geo.width, geo.height);
    if (planesErr || !planes) throw planesErr || new Error('trace YCbCr failed');
    const cGrid = buildLumaGrid(planes.Y, geo.width, geo.height);
    const [chroma, chromaErr] = buildChromaGrids(planes.Cb, planes.Cr, geo.width / 2, geo.height / 2);
    if (chromaErr || !chroma) throw chromaErr || new Error('trace chroma failed');
    const stage0 = {
        cGridDigest: sha256Hex(new Uint8Array(cGrid.buffer)),
        cGridSample: Array.from(cGrid.subarray(0, 16)),
        cbDigest: sha256Hex(new Uint8Array(chroma.cb.buffer)),
        crDigest: sha256Hex(new Uint8Array(chroma.cr.buffer)),
        cbSample: Array.from(chroma.cb.subarray(0, 8)),
        crSample: Array.from(chroma.cr.subarray(0, 8))
    };
    const tracePlain = new Uint8Array(100);
    for (let i = 0; i < 100; i++) tracePlain[i] = (i * 29 + 5) & 0xff;
    const traceSalt = new Uint8Array(16);
    for (let i = 0; i < 16; i++) traceSalt[i] = (i * 11 + 4) & 0xff;
    const checkpoints = {};
    const onStage = (name, ctx) => {
        if (name === 'stage2') {
            checkpoints.stage2 = {
                cGridDigest: sha256Hex(new Uint8Array(ctx.cGrid.buffer)),
                rhoDigest: sha256Hex(new Uint8Array(ctx.costs.rho.buffer)),
                weightsDigest: sha256Hex(new Uint8Array(ctx.costs.weights.buffer)),
                headroomDigest: sha256Hex(new Uint8Array(ctx.costs.headroom.buffer)),
                rhoSample: Array.from(ctx.costs.rho.subarray(0, 8)),
                headroomSample: Array.from(ctx.costs.headroom.subarray(0, 8))
            };
        } else if (name === 'stage3') {
            checkpoints.stage3 = {
                bootBlocksDigest: sha256Hex(new Uint8Array(ctx.tuples.bootBlocks.buffer)),
                bootBlocksSample: Array.from(ctx.tuples.bootBlocks.subarray(0, 8)),
                z1Tuple0: Array.from(ctx.tuples.tuplesByZ[1].subarray(0, 8)),
                z9Tuple0: Array.from(ctx.tuples.tuplesByZ[9].subarray(0, 8))
            };
        } else if (name === 'passA' || name === 'passB' || name === 'stage5') {
            checkpoints[name] = { cGridDigest: sha256Hex(new Uint8Array(ctx.cGrid.buffer)) };
        }
    };
    const [info, err] = await embedAegisGrid(cGrid, geo.width / 8, geo.height / 8, tracePlain, MASTER_KEY, 0, { carrierSalt: traceSalt, slotId: 9, applyBpoa: false, onStage });
    if (err || !info) throw err || new Error('trace embed failed');
    checkpoints.slotId = info.slotId;
    checkpoints.headerBytes = hex(info.headerBytes);
    checkpoints.ciphertextLen = info.ciphertextLen;
    // Stage 5 final: quantized grid + emitted JPEG.
    const qGrid = new Int32Array(cGrid.length);
    for (let b = 0; b < (geo.width / 8) * (geo.height / 8); b++) {
        const block = new Float64Array(64);
        for (let r = 0; r < 64; r++) block[r] = cGrid[(b << 6) | r];
        qGrid.set(quantizeBlockNearestEven(block, Q_OUT_92_LUMA), b * 64);
    }
    checkpoints.finalQGridDigest = sha256Hex(new Uint8Array(qGrid.buffer));
    const [jpeg, jpegErr] = await emitAegisJpeg(cGrid, chroma.cb, chroma.cr, geo.width, geo.height);
    if (jpegErr || !jpeg) throw jpegErr || new Error('trace emit failed');
    checkpoints.jpegDigest = sha256Hex(new Uint8Array(jpeg.buffer));
    // Decoder side: bootstrap LLRs (slot 9) + header + plaintext.
    const [dec, decErr] = await new JpegDecoder().decode(jpeg, { coefficientsOnly: true, skipExtraction: true });
    if (decErr || !dec) throw decErr || new Error('trace decode failed');
    const [ext, extErr] = extractLumaGridFromCoefficients(dec.coefficients, dec.quantizationTables, dec.width, dec.height);
    if (extErr || !ext) throw extErr || new Error('trace extract failed');
    const cRx = new Float64Array(ext.qGrid.length);
    for (let i = 0; i < cRx.length; i++) cRx[i] = ext.qGrid[i] * ext.qTable[i % 64];
    const [K_bootTrace] = await deriveAegisBootstrapKey(MASTER_KEY);
    const [reservation, resErr] = buildBootReservation((geo.width / 8) * (geo.height / 8), K_bootTrace, 9);
    if (resErr || !reservation) throw resErr || new Error('trace reservation failed');
    const delta = deltaBoot();
    const headerLlrs = new Float64Array(BOOT_TUPLES);
    for (let t = 0; t < BOOT_TUPLES; t++) {
        const { signs, dither } = drbgSignsAndDither(K_bootTrace, 9, 1, t, BOOT_L, delta);
        let pHat = 0;
        for (let i = 0; i < BOOT_L; i++) pHat += cRx[(reservation.bootBlocks[BOOT_L * t + i] << 6) | 1] * (0.5 * signs[i]);
        headerLlrs[t] = computeLatticeLlr(pHat, dither, delta, ext.qTable[1]);
    }
    checkpoints.bootstrapLlrDigest = sha256Hex(new Uint8Array(headerLlrs.buffer));
    checkpoints.bootstrapLlrSample = Array.from(headerLlrs.subarray(0, 4));
    const [decodedHeader, polarErr] = decodePolarCA_SCL8(headerLlrs);
    if (polarErr || !decodedHeader) throw polarErr || new Error('trace polar decode failed');
    checkpoints.decodedHeaderBytes = hex(decodedHeader);
    const [plainOut, plainErr] = await decodeAegisJpeg(jpeg, MASTER_KEY);
    if (plainErr || !plainOut) throw plainErr || new Error('trace plaintext decode failed');
    checkpoints.plaintextDigest = sha256Hex(plainOut);
    checkpoints.plaintextSample = Array.from(plainOut.subarray(0, 8));
    return { stage0, ...checkpoints };
}

const vectors = await generate();
Object.assign(vectors, { stageTrace: await generateStageTrace() });
const outPath = path.join(ROOT, 'test/fixtures/aegis-golden-vectors.json');
fs.writeFileSync(outPath, JSON.stringify(vectors, null, 2) + '\n');
console.log(`Wrote ${outPath}`);
