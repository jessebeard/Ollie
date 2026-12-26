import { describe, it, expect } from '../utils/test-runner.js';
import fs from 'fs';
import path from 'path';
import { BatchEmbedder } from '../../src/information-theory/steganography/batch-embedder.js';
import { BatchExtractor } from '../../src/information-theory/steganography/batch-extractor.js';
import { JpegDecoder } from '../../src/codec/decoder.js';

const MANIFEST_PATH = path.resolve('test/fixtures/corpus/corpus-manifest.json');
const PASSWORD = 'corpus-combinatorial-password';
const FILENAME = 'corpus-combinatorial.bin';

/** Deterministic PRNG (mulberry32) so carrier selection reproduces. */
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function deterministicPayload(length, seed) {
    const out = new Uint8Array(length);
    let state = seed >>> 0;
    for (let i = 0; i < length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) & 0xFF;
    }
    return out;
}

class DiskFile {
    constructor(filePath) {
        this.name = path.basename(filePath);
        this._bytes = fs.readFileSync(filePath);
    }
    async arrayBuffer() {
        return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength);
    }
}

class BytesFile {
    constructor(bytes, name) {
        this.name = name;
        this._bytes = Buffer.from(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    }
    async arrayBuffer() {
        return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength);
    }
}

function loadCorpus() {
    if (!fs.existsSync(MANIFEST_PATH)) return null;
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

function requireCorpus() {
    const m = loadCorpus();
    if (!m) {
        console.warn('Corpus not built — run `node scripts/build-corpus.mjs`. Skipping combinatorial E2E.');
        return null;
    }
    return m;
}

/** Sample `count` distinct entries matching predicate, deterministically. */
function pickDistinct(manifest, predicate, count, rng) {
    const pool = manifest.entries.filter(predicate);
    const picked = [];
    while (picked.length < count && pool.length > 0) {
        const idx = Math.floor(rng() * pool.length);
        picked.push(pool.splice(idx, 1)[0]);
    }
    return picked;
}

/** Payload bounded by the weakest carrier (planner stripe = ceil(len / k)). */
function boundedPayload(entries, k, seed) {
    const weakest = Math.min(...entries.map(e => e.capacity));
    const length = Math.max(512, Math.min(8192, Math.floor(weakest * 0.5)));
    return deterministicPayload(length, seed);
}

async function embedAndVerify(manifest, entries, { threshold, payload, seed }) {
    const carriers = entries.map(e => new DiskFile(path.resolve('test/fixtures', e.path)));
    const options = { password: PASSWORD, filename: FILENAME, multithreaded: false, manifest: { revision: 0 } };
    if (threshold !== undefined) options.threshold = threshold;
    const [embedded, embedErr] = await new BatchEmbedder().embed(payload, carriers, options, () => {});
    expect(embedErr).toBe(null);
    // The planner may drop carriers too weak to hold a stripe (below the
    // capacity margin); the quorum must still be present.
    expect(embedded.length).toBeGreaterThanOrEqual(threshold ?? 1);
    const files = embedded.map(f => new BytesFile(f.data, f.name));

    const [all, allErr] = await new BatchExtractor().extract(files, PASSWORD, () => {}, { multithreaded: false });
    expect(allErr).toBe(null);
    expect(all.filename).toBe(FILENAME);
    expect(Array.from(all.data)).toEqual(Array.from(payload));

    // One k-subset (or the full set for proportional mode) must recover
    // the identical bytes.
    if (threshold !== undefined && threshold < entries.length) {
        const subset = files.slice(0, threshold);
        const [sub, subErr] = await new BatchExtractor().extract(subset, PASSWORD, () => {}, { multithreaded: false });
        expect(subErr).toBe(null);
        expect(Array.from(sub.data)).toEqual(Array.from(payload));
    }
    return files;
}

describe('Corpus combinatorial E2E (planner stress, Node only)', () => {
    // Generated corpus read from disk: test-files.js only, not test.html.

    it('threshold mode across carrier counts and k values', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        const rng = mulberry32(0xC0FFEE);
        const configs = [
            { n: 2, k: 1 }, { n: 2, k: 2 }, { n: 3, k: 2 }, { n: 4, k: 2 },
            { n: 4, k: 3 }, { n: 5, k: 3 }, { n: 6, k: 4 }, { n: 8, k: 5 },
        ];
        for (const { n, k } of configs) {
            const entries = pickDistinct(manifest, e => e.path.includes('-1024px.') && e.capacity >= 2048, n, rng);
            expect(entries.length).toBe(n);
            await embedAndVerify(manifest, entries, { threshold: k, payload: boundedPayload(entries, k, 0x1000 + n * 10 + k), seed: 0 });
        }
    }, { timeout: 600000 });

    it('mixed image sizes and all-small carriers', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        const rng = mulberry32(0x71E2);
        const mixed = [
            ...pickDistinct(manifest, e => e.path.includes('-256px.') && e.capacity >= 256, 1, rng),
            ...pickDistinct(manifest, e => e.path.includes('-1024px.') && e.capacity >= 2048, 1, rng),
            ...pickDistinct(manifest, e => e.path.includes('-2048px.') && e.capacity >= 4096, 1, rng),
        ];
        // CI builds only the 1024px tier by default; skip (not fail)
        // when 256px/2048px carriers are absent. The long job builds
        // all tiers and exercises this test fully.
        if (mixed.length !== 3) {
            console.warn('Skipping mixed-size test: corpus lacks 256px/2048px carriers (run `npm run corpus:build` for all tiers).');
            return;
        }
        await embedAndVerify(manifest, mixed, { threshold: 2, payload: boundedPayload(mixed, 2, 0x2001), seed: 0 });

        const small = pickDistinct(manifest, e => e.path.includes('-256px.') && e.capacity >= 256, 4, rng);
        if (small.length === 4) {
            await embedAndVerify(manifest, small, { threshold: 3, payload: deterministicPayload(256, 0x2002), seed: 0 });
        }
    }, { timeout: 600000 });

    it('proportional mode (no fixed threshold) across carrier counts', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        const rng = mulberry32(0x5100);
        for (const n of [3, 5, 8]) {
            const entries = pickDistinct(manifest, e => e.path.includes('-1024px.') && e.capacity >= 2048, n, rng);
            expect(entries.length).toBe(n);
            const totalCapacity = entries.reduce((s, e) => s + e.capacity, 0);
            const payload = deterministicPayload(Math.max(512, Math.min(8192, Math.floor(totalCapacity * 0.2))), 0x3000 + n);
            await embedAndVerify(manifest, entries, { threshold: undefined, payload, seed: 0 });
        }
    }, { timeout: 600000 });

    it('grayscale carriers mixed with color carriers', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        const rng = mulberry32(0x6A5);
        // Find grayscale 1024px carriers by decoding (component count).
        const gray = [];
        for (const entry of manifest.entries.filter(e => e.path.includes('-1024px.') && e.capacity >= 2048)) {
            const buf = fs.readFileSync(path.resolve('test/fixtures', entry.path));
            const bytes = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
            const [info, err] = await new JpegDecoder().decode(bytes, { skipExtraction: true, coefficientsOnly: true });
            if (!err && info?.coefficients && Object.keys(info.coefficients).length === 1) gray.push(entry);
            if (gray.length >= 2) break;
        }
        if (gray.length === 0) return; // corpus rebuilt without grayscale: nothing to test
        const color = pickDistinct(manifest, e => e.path.includes('-1024px.') && e.capacity >= 2048 && !gray.includes(e), 2, rng);
        const entries = [gray[0], ...color];
        await embedAndVerify(manifest, entries, { threshold: 2, payload: boundedPayload(entries, 2, 0x4001), seed: 0 });
    }, { timeout: 600000 });

    it('fails closed when the payload exceeds total capacity and when k = n loses a carrier', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        const rng = mulberry32(0xFA11);
        const entries = pickDistinct(manifest, e => e.path.includes('-256px.') && e.capacity >= 256, 2, rng);
        if (entries.length !== 2) {
            console.warn('Skipping fail-closed test: corpus lacks 256px carriers (run `npm run corpus:build` for all tiers).');
            return;
        }
        const oversized = new Uint8Array(65536).fill(0xAB);
        const [oversizedFiles, oversizedErr] = await new BatchEmbedder().embed(oversized, entries.map(e => new DiskFile(path.resolve('test/fixtures', e.path))), {
            password: PASSWORD, filename: FILENAME, threshold: 2, manifest: { revision: 0 }, multithreaded: false,
        }, () => {});
        expect(oversizedFiles).toBe(null);
        expect(oversizedErr instanceof Error).toBe(true);

        // k = n: no redundancy, losing one carrier must fail closed.
        const payload = deterministicPayload(256, 0x5001);
        const files = await embedAndVerify(manifest, entries, { threshold: 2, payload, seed: 0 });
        const [lostResult, lostErr] = await new BatchExtractor().extract([files[0]], PASSWORD, () => {}, { multithreaded: false });
        expect(lostResult).toBe(null);
        expect(lostErr instanceof Error).toBe(true);
    }, { timeout: 600000 });
});
