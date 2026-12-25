import { describe, it, expect } from '../utils/test-runner.js';
import fs from 'fs';
import path from 'path';
import { BatchEmbedder } from '../../src/information-theory/steganography/batch-embedder.js';
import { BatchExtractor } from '../../src/information-theory/steganography/batch-extractor.js';

const MANIFEST_PATH = path.resolve('test/fixtures/corpus/corpus-manifest.json');
const PASSWORD = 'corpus-batch-e2e-password';
const FILENAME = 'corpus-e2e.bin';
const THRESHOLD = 2; // k-of-n recovery across the carrier set

/** Minimal File-like wrapper around on-disk corpus JPEG bytes. */
class DiskFile {
    constructor(filePath) {
        this.name = path.basename(filePath);
        this._bytes = fs.readFileSync(filePath);
    }
    async arrayBuffer() {
        return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength);
    }
}

/** Deterministic payload bytes (LCG) so failures reproduce exactly. */
function deterministicPayload(length, seed = 0xBEEF) {
    const out = new Uint8Array(length);
    let state = seed >>> 0;
    for (let i = 0; i < length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) & 0xFF;
    }
    return out;
}

function loadCorpus() {
    if (!fs.existsSync(MANIFEST_PATH)) return null;
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

/** Pick the first 1024px entry in a category with capacity >= minCapacity. */
function pickCarrier(manifest, category, minCapacity) {
    const entry = manifest.entries.find(
        e => e.category === category && e.path.includes('-1024px.') && e.capacity >= minCapacity
    );
    if (!entry) throw new Error(`no ${category} 1024px carrier with capacity >= ${minCapacity}`);
    return new DiskFile(path.resolve('test/fixtures', entry.path));
}

function toDiskFiles(embeddedFiles) {
    return embeddedFiles.map(f => new DiskFileFromBytes(f.data, f.name));
}

/** File-like wrapper around in-memory embedded bytes. */
class DiskFileFromBytes {
    constructor(bytes, name) {
        this.name = name;
        this._bytes = Buffer.from(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    }
    async arrayBuffer() {
        return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength);
    }
}

describe('Corpus BatchEmbedder E2E (generated corpus, Node only)', () => {
    // The corpus is generated locally (gitignored) and read from disk, so
    // this file is registered in test-files.js only, not app/test.html.
    function requireCorpus() {
        const m = loadCorpus();
        if (!m) {
            console.warn('Corpus not built — run `node scripts/build-corpus.mjs`. Skipping corpus batch E2E.');
            return null;
        }
        return m;
    }

    it('embeds and extracts byte-exact payloads across corpus carriers with threshold recovery', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        // Three carriers from three texture categories, each able to hold
        // the 2 KB payload at threshold 2 (stripe = ceil(2048 / 2) bytes).
        const carriers = [
            pickCarrier(manifest, 'photographic', 2048),
            pickCarrier(manifest, 'noisy', 2048),
            pickCarrier(manifest, 'high-frequency', 2048),
        ];
        const payload = deterministicPayload(2048);

        const [embedded, embedErr] = await new BatchEmbedder().embed(payload, carriers, {
            password: PASSWORD,
            filename: FILENAME,
            threshold: THRESHOLD,
            manifest: { revision: 0 },
            multithreaded: false,
        }, () => {});
        expect(embedErr).toBe(null);
        expect(embedded.length).toBe(3);

        const [result, extractErr] = await new BatchExtractor().extract(
            toDiskFiles(embedded), PASSWORD, () => {}, { multithreaded: false }
        );
        expect(extractErr).toBe(null);
        expect(result.filename).toBe(FILENAME);
        expect(Array.from(result.data)).toEqual(Array.from(payload));
    }, { timeout: 300000 });

    it('recovers from any k of n carriers (subset recovery) and fails closed below k', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        const carriers = [
            pickCarrier(manifest, 'photographic', 2048),
            pickCarrier(manifest, 'noisy', 2048),
            pickCarrier(manifest, 'high-frequency', 2048),
        ];
        const payload = deterministicPayload(2048, 0xCAFE);
        const [embedded, embedErr] = await new BatchEmbedder().embed(payload, carriers, {
            password: PASSWORD, filename: FILENAME, threshold: THRESHOLD, manifest: { revision: 0 }, multithreaded: false,
        }, () => {});
        expect(embedErr).toBe(null);
        const files = toDiskFiles(embedded);

        // Every k=2 subset recovers the identical bytes.
        for (const subset of [[0, 1], [0, 2], [1, 2]]) {
            const [result, err] = await new BatchExtractor().extract(
                subset.map(i => files[i]), PASSWORD, () => {}, { multithreaded: false }
            );
            expect(err).toBe(null);
            expect(Array.from(result.data)).toEqual(Array.from(payload));
        }

        // Below threshold (1 carrier) must fail closed with no plaintext.
        const [result, err] = await new BatchExtractor().extract(
            [files[0]], PASSWORD, () => {}, { multithreaded: false }
        );
        expect(result).toBe(null);
        expect(err instanceof Error).toBe(true);
    }, { timeout: 300000 });

    it('fails closed on wrong password and on a tampered carrier', async () => {
        const manifest = requireCorpus();
        if (!manifest) return;
        const carriers = [
            pickCarrier(manifest, 'photographic', 2048),
            pickCarrier(manifest, 'noisy', 2048),
        ];
        const payload = deterministicPayload(1024, 0xDEAD);
        const [embedded, embedErr] = await new BatchEmbedder().embed(payload, carriers, {
            password: PASSWORD, filename: FILENAME, threshold: 2, manifest: { revision: 0 }, multithreaded: false,
        }, () => {});
        expect(embedErr).toBe(null);
        const files = toDiskFiles(embedded);

        // Wrong password: no plaintext, explicit error.
        const [wrongResult, wrongErr] = await new BatchExtractor().extract(
            files, 'not-the-password', () => {}, { multithreaded: false }
        );
        expect(wrongResult).toBe(null);
        expect(wrongErr instanceof Error).toBe(true);

        // Tampered carrier: corrupt a wide band of bytes across the
        // embedded JPEG. A single-byte flip can be repaired by the
        // ECC layer (by design), so the tamper must exceed the
        // correction capability to fail closed deterministically.
        const tampered = files.map((f, i) => {
            if (i !== 0) return f;
            const bytes = new Uint8Array(f._bytes);
            const start = Math.floor(bytes.length * 0.25);
            const end = Math.floor(bytes.length * 0.75);
            for (let b = start; b < end; b += 7) bytes[b] ^= 0xFF;
            return new DiskFileFromBytes(bytes, f.name);
        });
        const [tamperedResult, tamperedErr] = await new BatchExtractor().extract(
            tampered, PASSWORD, () => {}, { multithreaded: false }
        );
        expect(tamperedResult).toBe(null);
        expect(tamperedErr instanceof Error).toBe(true);
    }, { timeout: 300000 });
});
