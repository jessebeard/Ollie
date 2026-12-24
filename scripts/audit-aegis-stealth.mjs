#!/usr/bin/env node
/**
 * Aegis-DCT forensic / deniability telemetry harness (Format v5.0).
 *
 * Measures single-image and album-level forensic signatures of the
 * Aegis encoder across 16 synthetic covers at 25/50/85% carrier fill,
 * for both profiles. No production code is modified; the harness only
 * drives the public stage0/encoder/decoder APIs and reads back JPEGs.
 *
 * Usage:
 *   node scripts/audit-aegis-stealth.mjs [--output <path.json>]
 *
 * Without --output, a text summary goes to stdout. With --output, a
 * JSON report is written to that path (not committed by default).
 *
 * @module scripts/audit-aegis-stealth
 */
import fs from 'node:fs';
import {
    normalizeCarrierGeometry, rgbToYcbcr420, buildLumaGrid, buildChromaGrids,
    emitAegisJpeg, extractLumaGridFromCoefficients
} from '../src/information-theory/steganography/aegis-stage0.js';
import { embedAegisGrid } from '../src/information-theory/steganography/aegis-encoder.js';
import { buildAegisTuples, buildBootReservation } from '../src/information-theory/steganography/aegis-tuples.js';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../src/information-theory/cryptography/aegis-key-schedule.js';
import { turboCodedLength } from '../src/information-theory/steganography/aegis-turbo.js';
import { JpegDecoder } from '../src/codec/decoder.js';
import { Q_OUT_92_LUMA, ZIGZAG_TO_RASTER } from '../src/algebraic/discrete-cosine/aegis-constants.js';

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

/** 16 varied synthetic covers: gradients, textures, shadow/highlight, noise. */
function makeCover(index, w, h) {
    const data = new Uint8ClampedArray(w * h * 4);
    const rnd = mulberry32(9000 + index * 131);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        let r, g, b;
        switch (index % 8) {
            case 0: { const v = (y / h) * 255; r = g = b = Math.round(v); break; }
            case 1: { const v = (x / w) * 255; r = Math.round(v); g = 128; b = 255 - Math.round(v); break; }
            case 2: { const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 40 : 210; r = tx; g = (tx * 2) % 256; b = 255 - tx; break; }
            case 3: { const v = Math.floor(rnd() * 256); r = g = b = v; break; }
            case 4: { // high-contrast: 40% near-black, 40% near-white, 20% mid
                const pick = rnd();
                const v = pick < 0.4 ? Math.floor(rnd() * 6) : pick < 0.8 ? 250 + Math.floor(rnd() * 6) : 110 + Math.floor(rnd() * 40);
                r = g = b = v; break;
            }
            case 5: { const v = 128 + 90 * Math.sin(x / 17) * Math.cos(y / 23); r = clamp(Math.round(v)); g = clamp(Math.round(v * 0.7)); b = clamp(Math.round(255 - v)); break; }
            case 6: { const v = ((x * 3 + y * 5) % 256); r = v; g = (v * 2) % 256; b = (v * 3) % 256; break; }
            default: { const v = 60 + (y / h) * 130 + Math.floor((rnd() - 0.5) * 6); r = clamp(Math.round(v)); g = clamp(Math.round(v + 10)); b = clamp(Math.round(v + 20)); break; }
        }
        data[idx] = r; data[idx + 1] = g; data[idx + 2] = b; data[idx + 3] = 255;
    }
    return data;
}

function plainFor(seed, len) {
    const plain = new Uint8Array(len);
    for (let i = 0; i < len; i++) plain[i] = (i * 31 + seed * 13 + 7) & 0xff;
    return plain;
}

function saltFor(seed) {
    const salt = new Uint8Array(16);
    for (let i = 0; i < 16; i++) salt[i] = (seed * 7 + i * 3 + 1) & 0xff;
    return salt;
}

async function maxPlaintextFor(blocksW, blocksH, profileId, salt) {
    const [K_boot] = await deriveAegisBootstrapKey(KEY);
    const [payloadKeys] = await deriveAegisPayloadKeys(KEY, salt);
    const [tuples] = buildAegisTuples(blocksW, blocksH, profileId, K_boot, payloadKeys.KFeistel, 0);
    let capacityBits = 0;
    for (let z = 1; z <= (profileId === 0 ? 9 : 14); z++) capacityBits += tuples.tupleCounts[z];
    const fits = (len) => {
        const [lengths, err] = turboCodedLength((len + 16) * 8, profileId);
        return !err && lengths.N_coded <= capacityBits;
    };
    let lo = 0; let hi = Math.floor(capacityBits / 8);
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(mid)) lo = mid; else hi = mid - 1;
    }
    return lo;
}

async function extractGrid(jpeg) {
    const [dec] = await new JpegDecoder().decode(jpeg, { coefficientsOnly: true, skipExtraction: true });
    const [ext] = extractLumaGridFromCoefficients(dec.coefficients, dec.quantizationTables, dec.width, dec.height);
    return ext;
}

async function decodeRgb(jpeg) {
    const [dec] = await new JpegDecoder().decode(jpeg, { skipExtraction: true });
    return dec;
}

function lumaStats(a, b) {
    let se = 0;
    let maxDiff = 0;
    for (let i = 0; i < a.data.length; i += 4) {
        const d = a.data[i] - b.data[i];
        se += d * d;
        if (Math.abs(d) > maxDiff) maxDiff = Math.abs(d);
    }
    const mse = se / (a.data.length / 4);
    return { psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse), maxDiff };
}

function boundaryGradientDelta(clean, stego) {
    // Mean |horizontal gradient| on 8px block boundaries vs interior,
    // averaged over the image; delta = stego - clean.
    const grad = (img) => {
        let boundary = 0; let boundaryN = 0; let interior = 0; let interiorN = 0;
        for (let y = 0; y < img.height; y++) for (let x = 1; x < img.width; x++) {
            const d = Math.abs(img.data[(y * img.width + x) * 4] - img.data[(y * img.width + x - 1) * 4]);
            if (x % 8 === 0) { boundary += d; boundaryN++; } else { interior += d; interiorN++; }
        }
        return boundary / boundaryN - interior / interiorN;
    };
    return grad(stego) - grad(clean);
}

function histogramDivergence(qClean, qStego, blocks, r, range = 256) {
    const bins = new Float64Array(2 * range + 1);
    const binsS = new Float64Array(2 * range + 1);
    for (let b = 0; b < blocks; b++) {
        const v = qClean[(b << 6) | r];
        if (Math.abs(v) <= range) bins[v + range]++;
        const s = qStego[(b << 6) | r];
        if (Math.abs(s) <= range) binsS[s + range]++;
    }
    const n = blocks;
    let l1 = 0; let kl = 0;
    for (let i = 0; i < bins.length; i++) {
        const p = bins[i] / n; const q = binsS[i] / n;
        l1 += Math.abs(p - q);
        if (p > 0) kl += p * Math.log((p + 1e-12) / (q + 1e-12));
    }
    return { l1, kl };
}

function tailCounts(data, w, h) {
    let low = 0; let high = 0;
    for (let i = 0; i < w * h; i++) {
        if (data[i * 4] <= 5) low++;
        if (data[i * 4] >= 250) high++;
    }
    return { low, high };
}

function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main() {
    const args = process.argv.slice(2);
    const outIdx = args.indexOf('--output');
    const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
    const report = { covers: [], slotDiversity: null, profiles: {} };
    const W = 1024; const H = 768;

    for (let coverIndex = 0; coverIndex < 16; coverIndex++) {
        const pixels = makeCover(coverIndex, W, H);
        const [geo] = normalizeCarrierGeometry(pixels, W, H);
        const [planes] = rgbToYcbcr420(geo.data, geo.width, geo.height);
        const [chroma] = buildChromaGrids(planes.Cb, planes.Cr, geo.width / 2, geo.height / 2);
        const baseGrid = buildLumaGrid(planes.Y, geo.width, geo.height);
        const [baselineJpeg] = await emitAegisJpeg(baseGrid, chroma.cb, chroma.cr, geo.width, geo.height);
        const baselineRgb = await decodeRgb(baselineJpeg);
        const baselineExt = await extractGrid(baselineJpeg);
        const coverTails = tailCounts(baselineRgb.data, baselineRgb.width, baselineRgb.height);
        for (const profileId of [0, 1]) {
            const maxPlain = await maxPlaintextFor(geo.width / 8, geo.height / 8, profileId, saltFor(coverIndex + 1));
            for (const fill of [0.25, 0.5, 0.85]) {
                const len = Math.floor(maxPlain * fill);
                const grid = new Float64Array(baseGrid);
                const salt = saltFor(coverIndex * 3 + 1);
                // applyBpoa: false isolates embedding distortion from the
                // Stage 1 saturation alleviation (which the engine applies
                // automatically on >70% saturated covers).
                const [info, err] = await embedAegisGrid(grid, geo.width / 8, geo.height / 8, plainFor(coverIndex + 1, len), KEY, profileId, { carrierSalt: salt, applyBpoa: false });
                if (err) throw err;
                const [stegoJpeg] = await emitAegisJpeg(grid, chroma.cb, chroma.cr, geo.width, geo.height);
                const stegoRgb = await decodeRgb(stegoJpeg);
                const stegoExt = await extractGrid(stegoJpeg);
                const { psnr, maxDiff } = lumaStats(stegoRgb, baselineRgb);
                const blocks = (geo.width / 8) * (geo.height / 8);
                const perMode = [];
                for (let z = 1; z <= (profileId === 0 ? 9 : 14); z++) {
                    const r = ZIGZAG_TO_RASTER[z];
                    perMode.push({ z, r, ...histogramDivergence(baselineExt.qGrid, stegoExt.qGrid, blocks, r) });
                }
                const stegoTails = tailCounts(stegoRgb.data, stegoRgb.width, stegoRgb.height);
                // Tuple footprint: |Delta c| per coordinate, before vs after.
                const deltas = [];
                let tuplesNudged = 0; let tuplesTotal = 0;
                const [K_boot] = await deriveAegisBootstrapKey(KEY);
                const [payloadKeys] = await deriveAegisPayloadKeys(KEY, salt);
                const [tuples] = buildAegisTuples(geo.width / 8, geo.height / 8, profileId, K_boot, payloadKeys.KFeistel, info.slotId);
                for (let z = 1; z <= (profileId === 0 ? 9 : 14); z++) {
                    const r = ZIGZAG_TO_RASTER[z];
                    const arr = tuples.tuplesByZ[z];
                    for (let j = 0; j < tuples.tupleCounts[z]; j++) {
                        let any = false;
                        for (let i = 0; i < 8; i++) {
                            const idx = (arr[j * 8 + i] << 6) | r;
                            const d = Math.abs(grid[idx] - baseGrid[idx]);
                            deltas.push(d);
                            if (d > 0) any = true;
                        }
                        if (any) tuplesNudged++;
                        tuplesTotal++;
                    }
                }
                deltas.sort((a, b) => a - b);
                report.covers.push({
                    cover: coverIndex, profile: profileId === 0 ? 'FORTRESS' : 'VAULT', fill,
                    psnr, maxDiff, boundaryDelta: boundaryGradientDelta(baselineRgb, stegoRgb),
                    perMode, tails: { cover: coverTails, stego: stegoTails },
                    footprint: {
                        tuplesNudgedPct: (100 * tuplesNudged / tuplesTotal).toFixed(1),
                        meanAbsDc: (deltas.reduce((a, b) => a + b, 0) / deltas.length).toFixed(3),
                        p95AbsDc: percentile(deltas, 95).toFixed(2),
                        maxAbsDc: deltas[deltas.length - 1].toFixed(2)
                    }
                });
            }
        }
    }

    // Album-level z=1 slot diversity: 16 encodes with random slotId.
    const [K_bootAlbum] = await deriveAegisBootstrapKey(KEY);
    const sets = [];
    for (let e = 0; e < 16; e++) {
        const pixels = makeCover(e, 512, 512);
        const [geo] = normalizeCarrierGeometry(pixels, 512, 512);
        const [planes] = rgbToYcbcr420(geo.data, geo.width, geo.height);
        const grid = buildLumaGrid(planes.Y, geo.width, geo.height);
        const [info, err] = await embedAegisGrid(grid, geo.width / 8, geo.height / 8, plainFor(e + 1, 100), KEY, 0, { carrierSalt: saltFor(e + 1), applyBpoa: false });
        if (err) throw err;
        const [res] = buildBootReservation((geo.width / 8) * (geo.height / 8), K_bootAlbum, info.slotId);
        sets.push(new Set(Array.from(res.bootBlocks)));
    }
    let totalOverlap = 0; let pairs = 0;
    for (let a = 0; a < 16; a++) for (let b = a + 1; b < 16; b++) {
        let overlap = 0;
        for (const v of sets[a]) if (sets[b].has(v)) overlap++;
        totalOverlap += overlap / 2048;
        pairs++;
    }
    report.slotDiversity = { meanPairwiseOverlapPct: (100 * totalOverlap / pairs).toFixed(2), pairs, randomExpectPct: (100 * 2048 / 4096).toFixed(1) };

    // Profile aggregates.
    for (const profile of ['FORTRESS', 'VAULT']) {
        const rows = report.covers.filter((c) => c.profile === profile);
        report.profiles[profile] = {
            meanPsnr: (rows.reduce((a, c) => a + c.psnr, 0) / rows.length).toFixed(2),
            minPsnr: Math.min(...rows.map((c) => c.psnr)).toFixed(2),
            maxMeanL1: Math.max(...rows.flatMap((c) => c.perMode.map((m) => m.l1))).toFixed(4),
            maxMeanKl: Math.max(...rows.flatMap((c) => c.perMode.map((m) => m.kl))).toFixed(4),
            meanFootprint: rows.reduce((a, c) => ({ nudged: a.nudged + Number(c.footprint.tuplesNudgedPct), mean: a.mean + Number(c.footprint.meanAbsDc), p95: a.p95 + Number(c.footprint.p95AbsDc), max: a.max + Number(c.footprint.maxAbsDc) }), { nudged: 0, mean: 0, p95: 0, max: 0 })
        };
        report.profiles[profile].meanFootprint = {
            tuplesNudgedPct: (report.profiles[profile].meanFootprint.nudged / rows.length).toFixed(1),
            meanAbsDc: (report.profiles[profile].meanFootprint.mean / rows.length).toFixed(3),
            p95AbsDc: (report.profiles[profile].meanFootprint.p95 / rows.length).toFixed(2),
            maxAbsDc: (report.profiles[profile].meanFootprint.max / rows.length).toFixed(2)
        };
    }

    if (outPath) {
        fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
        console.log(`Wrote stealth report to ${outPath}`);
    }
    console.log('=== Aegis-DCT stealth telemetry ===');
    for (const [profile, agg] of Object.entries(report.profiles)) {
        console.log(`${profile}: mean Luma PSNR ${agg.meanPsnr} dB (min ${agg.minPsnr} dB), max per-mode L1 ${agg.maxMeanL1}, max KL ${agg.maxMeanKl}`);
        console.log(`  footprint: ${agg.meanFootprint.tuplesNudgedPct}% tuples nudged, mean |Dc| ${agg.meanFootprint.meanAbsDc}, p95 ${agg.meanFootprint.p95AbsDc}, max ${agg.meanFootprint.maxAbsDc}`);
    }
    console.log(`Slot diversity: mean pairwise boot-block overlap ${report.slotDiversity.meanPairwiseOverlapPct}% over ${report.slotDiversity.pairs} pairs (random expectation ~${report.slotDiversity.randomExpectPct}%)`);
    const highContrast = report.covers.filter((c) => c.cover % 8 === 4);
    const avgLow = (rows) => (rows.reduce((a, c) => a + c.tails.cover.low, 0) / rows.length).toFixed(0);
    const avgLowStego = (rows) => (rows.reduce((a, c) => a + c.tails.stego.low, 0) / rows.length).toFixed(0);
    const avgHigh = (rows) => (rows.reduce((a, c) => a + c.tails.cover.high, 0) / rows.length).toFixed(0);
    const avgHighStego = (rows) => (rows.reduce((a, c) => a + c.tails.stego.high, 0) / rows.length).toFixed(0);
    console.log(`Shadow/highlight tails (high-contrast covers, vs clean baseline): low 0..5 baseline ${avgLow(highContrast)} -> stego ${avgLowStego(highContrast)}; high 250..255 baseline ${avgHigh(highContrast)} -> stego ${avgHighStego(highContrast)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
