import { describe, it, expect } from '../utils/test-runner.js';
import fs from 'fs';
import path from 'path';
import { JpegDecoder } from '../../src/codec/decoder.js';
import { StegoEngine } from '../../src/information-theory/steganography/stego-engine.js';
import { selectBucketSize } from '../../src/information-theory/steganography/opaque-container.js';

const MANIFEST_PATH = path.resolve('test/fixtures/corpus/corpus-manifest.json');
const PASSWORD = 'corpus-roundtrip-password';

/** Deterministic payload bytes (LCG) so failures reproduce exactly. */
function deterministicPayload(length, seed = 0x5EED) {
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

describe('Corpus round-trip (Wikimedia CC0/public domain)', () => {
    // CORPUS_FULL sweeps all 4 tiers (366 entries); default tier needs ~35s.
    const corpusTimeout = process.env.CORPUS_FULL === '1' ? 900000 : 300000;
    it('embeds and extracts byte-exact payloads across every corpus category', async () => {
        const manifest = loadCorpus();
        if (!manifest) {
            // The corpus is generated, not committed (test/fixtures/corpus/
            // is gitignored). Skip visibly instead of failing fresh clones.
            console.warn('Corpus not built — run `node scripts/build-corpus.mjs` to generate it. Skipping corpus round-trip.');
            return;
        }
        expect(manifest.entries.length).toBeGreaterThan(20);

        // Default: first 3 entries per category at 1024px (fast enough for
        // the default suite). CORPUS_FULL=1 runs every tier and every entry.
        const full = process.env.CORPUS_FULL === '1';
        const perCategory = new Map();
        const categories = new Set();
        let tested = 0;
        let skippedZeroCapacity = 0;
        for (const entry of manifest.entries) {
            if (!full) {
                if (!entry.path.includes('-1024px.')) continue;
                const seen = perCategory.get(entry.category) || 0;
                if (seen >= 3) continue;
                perCategory.set(entry.category, seen + 1);
            }
            categories.add(entry.category);
            if (entry.capacity === 0) {
                // Flat tiny images legitimately report zero capacity; the
                // harness asserts that instead of attempting an embed.
                const blocks = await decodeBlocks(entry.path);
                expect(StegoEngine.calculateCapacity(blocks, {})).toBe(0);
                skippedZeroCapacity++;
                continue;
            }
            const probeBlocks = await decodeBlocks(entry.path);
            const capacity = StegoEngine.calculateCapacity(probeBlocks, {});
            expect(capacity).toBe(entry.capacity);
            // Minimum usable bucket is 256 bytes + 68 bytes of wire overhead.
            if (capacity < 324) { skippedZeroCapacity++; continue; }
            // Full mode trades fill depth for breadth: all tiers at 0.75.
            for (const fill of full ? [0.75] : [0.25, 0.75]) {
                // Re-decode per fill: embedding mutates blocks in place.
                const blocks = await decodeBlocks(entry.path);
                const payload = deterministicPayload(Math.floor(capacity * fill), 0x5EED + tested);
                const [ok, embedErr] = await StegoEngine.embed(blocks, payload, PASSWORD, {
                    useCarrierSalt: true,
                    bucketSize: selectBucketSize(payload.length),
                });
                expect(embedErr).toBe(null);
                expect(ok).toBe(true);
                const [extracted, extractErr] = await StegoEngine.extract(blocks, PASSWORD, {
                    useCarrierSalt: true,
                });
                expect(extractErr).toBe(null);
                expect(Array.from(extracted)).toEqual(Array.from(payload));
                tested++;
            }
        }
        expect(categories.size).toBeGreaterThanOrEqual(7);
        expect(tested).toBeGreaterThanOrEqual(full ? 200 : 14);
    }, { timeout: corpusTimeout });
});
