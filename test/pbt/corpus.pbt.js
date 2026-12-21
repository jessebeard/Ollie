import { describe, it, expect } from '../utils/test-runner.js';
import fs from 'fs';
import path from 'path';
import { Arbitrary, assertProperty } from '../utils/pbt.js';
import { JpegDecoder } from '../../src/codec/decoder.js';
import { StegoEngine } from '../../src/information-theory/steganography/stego-engine.js';
import { selectBucketSize } from '../../src/information-theory/steganography/opaque-container.js';
import { BatchEmbedder } from '../../src/information-theory/steganography/batch-embedder.js';
import { BatchExtractor } from '../../src/information-theory/steganography/batch-extractor.js';

const MANIFEST_PATH = path.resolve('test/fixtures/corpus/corpus-manifest.json');
const PASSWORD = 'corpus-pbt-password';

function loadCorpus() {
    if (!fs.existsSync(MANIFEST_PATH)) return null;
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

function usableEntries(manifest) {
    // Only carriers whose scanned capacity can hold at least one bucket.
    return manifest.entries.filter(e => e.capacity >= 1024);
}

async function decodeBlocks(relPath) {
    const buf = fs.readFileSync(path.resolve('test/fixtures', relPath));
    const jpegBytes = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const [info, err] = await new JpegDecoder().decode(jpegBytes, { skipExtraction: true, coefficientsOnly: true });
    if (err) throw err;
    const blocks = [];
    for (const compId in info.coefficients) {
        const comp = info.coefficients[compId];
        if (comp?.blocks) for (let i = 0; i < comp.blocks.length; i++) blocks.push(comp.blocks[i]);
    }
    return blocks;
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

describe('Corpus PBT (generated corpus, Node only)', () => {
    // Corpus files are generated locally (gitignored) and read from disk, so
    // this file is registered in test-files.js only, not app/test.html.

    it('Property: StegoEngine round-trip identity for payloads bounded by carrier capacity', async () => {
        const manifest = loadCorpus();
        if (!manifest) {
            console.warn('Corpus not built — run `node scripts/build-corpus.mjs`. Skipping corpus PBT.');
            return;
        }
        const entries = usableEntries(manifest);
        await assertProperty(
            [Arbitrary.integer(0, entries.length - 1), Arbitrary.integer(10, 80), Arbitrary.integer(1, 100000)],
            async (carrierIndex, fillPercent, seed) => {
                const entry = entries[carrierIndex % entries.length];
                // Generator bounding (test-specs Rule 13): payload length is a
                // fraction of the carrier's scanned capacity, never above it.
                const length = Math.max(256, Math.floor(entry.capacity * (fillPercent / 100)));
                const payload = deterministicPayload(length, seed);
                const blocks = await decodeBlocks(entry.path);
                expect(StegoEngine.calculateCapacity(blocks, {})).toBe(entry.capacity);
                const [ok, embedErr] = await StegoEngine.embed(blocks, payload, PASSWORD, {
                    useCarrierSalt: true,
                    bucketSize: selectBucketSize(payload.length),
                });
                expect(embedErr).toBe(null);
                expect(ok).toBe(true);
                const [extracted, extractErr] = await StegoEngine.extract(blocks, PASSWORD, { useCarrierSalt: true });
                expect(extractErr).toBe(null);
                expect(Array.from(extracted)).toEqual(Array.from(payload));
            },
            10
        );
    }, { timeout: 300000 });

    it('Metamorphic: any k-subset and any carrier permutation recover identical bytes', async () => {
        const manifest = loadCorpus();
        if (!manifest) {
            console.warn('Corpus not built — run `node scripts/build-corpus.mjs`. Skipping corpus PBT.');
            return;
        }
        const candidates = usableEntries(manifest).filter(e => e.path.includes('-1024px.') && e.capacity >= 2048);
        await assertProperty(
            [Arbitrary.integer(0, candidates.length - 1), Arbitrary.integer(512, 2048), Arbitrary.integer(1, 100000)], // length >= 512 so k=2 stripes stay >= the 256-byte bucket floor
            async (start, length, seed) => {
                // Three distinct carriers starting at a generated offset.
                const carriers = [0, 1, 2].map(d => candidates[(start + d * 7) % candidates.length]);
                const distinct = new Set(carriers.map(c => c.path));
                if (distinct.size < 3) return true; // degenerate draw; nothing to check
                const payload = deterministicPayload(length, seed);
                const [embedded, embedErr] = await new BatchEmbedder().embed(payload, carriers.map(c => new DiskFile(path.resolve('test/fixtures', c.path))), {
                    password: PASSWORD, filename: 'corpus-pbt.bin', threshold: 2,
                    manifest: { revision: 0 }, multithreaded: false,
                }, () => {});
                expect(embedErr).toBe(null);
                const files = embedded.map(f => new BytesFile(f.data, f.name));

                // Every 2-subset recovers the identical bytes (subset equivalence).
                for (const subset of [[0, 1], [0, 2], [1, 2]]) {
                    const [result, err] = await new BatchExtractor().extract(
                        subset.map(i => files[i]), PASSWORD, () => {}, { multithreaded: false }
                    );
                    expect(err).toBe(null);
                    expect(Array.from(result.data)).toEqual(Array.from(payload));
                }
                // Permuted carrier order recovers the identical bytes.
                const [permuted, permErr] = await new BatchExtractor().extract(
                    [files[2], files[0], files[1]], PASSWORD, () => {}, { multithreaded: false }
                );
                expect(permErr).toBe(null);
                expect(Array.from(permuted.data)).toEqual(Array.from(payload));
            },
            3
        );
    }, { timeout: 300000 });
});
