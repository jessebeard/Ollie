#!/usr/bin/env node
/**
 * Builds the round-trip test corpus from Wikimedia Commons.
 *
 * The photo files are NOT committed: test/fixtures/corpus/ is gitignored.
 * What IS committed is the curated source list (scripts/corpus-list.json),
 * so any checkout can regenerate an identical corpus.
 *
 * Modes:
 *   --curate [--count N] [--category NAME]
 *       Search Commons for public-domain/CC0 JPEGs (original width >= 2048)
 *       and (re)write scripts/corpus-list.json. Metadata only, no downloads.
 *   (default) [--category NAME] [--tier WIDTH]
 *       Download each curated source via Special:FilePath (all of
 *       256/512/1024/2048 px, or only --tier WIDTH), validate (SOI +
 *       JpegDecoder decode + stego capacity), and write
 *       test/fixtures/corpus/corpus-manifest.json. Idempotent: existing
 *       valid files are kept. CI uses --tier 1024 for the E2E job and the
 *       full set for the long job, with actions/cache keyed on the
 *       curated list, so Commons is hit at most once per list change.
 *
 * Only CC0 / public-domain files are accepted (strict LicenseShortName
 * filter). The round-trip test uses the generated manifest; when the
 * corpus has not been built it skips with a warning.
 *
 * Usage: node scripts/build-corpus.mjs [--curate] [--count N] [--category NAME]
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JpegDecoder } from '../src/codec/decoder.js';
import { StegoEngine } from '../src/information-theory/steganography/stego-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'test', 'fixtures', 'corpus');
const MANIFEST_PATH = path.join(OUT_DIR, 'corpus-manifest.json');
const LIST_PATH = path.join(ROOT, 'scripts', 'corpus-list.json');
const WIDTHS = [256, 512, 1024, 2048];
const MIN_ORIGINAL_WIDTH = 2048; // so the 2048px thumbnail is never upscaled
const USER_AGENT = 'OllieCorpusBuilder/1.0 (local test fixture tool)';

/** Texture-diverse categories; queries are CirrusSearch strings. */
export const CATEGORIES = [
    { name: 'flat', queries: ['sky clouds texture', 'plain wall texture', 'solid color background', 'blue sky', 'white wall', 'empty room wall', 'clouds', 'foggy sky', 'overcast sky', 'horizon line', 'minimalist landscape', 'abstract minimal', 'white background', 'plain surface', 'fog', 'misty'] },
    { name: 'noisy', queries: ['gravel rock texture', 'sand texture close up', 'foliage leaves close up', 'grass texture', 'bark texture', 'stone wall texture', 'snow texture', 'water ripple texture'] },
    { name: 'photographic', queries: ['portrait photograph person', 'landscape photograph mountains', 'city street photograph', 'portrait woman', 'portrait man', 'landscape sea', 'village street', 'market scene'] },
    { name: 'gradient', queries: ['sunset sky gradient', 'sunrise sky', 'ocean horizon sunset', 'sunset over sea', 'dusk sky', 'rainbow sky', 'sunset clouds', 'twilight'] },
    { name: 'text', queries: ['newspaper', 'printed document page', 'road sign', 'handwritten manuscript', 'old book page', 'poster text', 'typewriter page', 'map text'] },
    { name: 'high-frequency', queries: ['brick wall texture', 'fabric weave texture', 'chain link fence', 'rope texture', 'metal mesh', 'tiled floor', 'wood grain', 'leather texture'] },
    { name: 'low-light', queries: ['night street lights', 'dark interior candles', 'night sky stars', 'candlelight', 'moonlight', 'night city', 'dark cave', 'lantern night'] },
];

function parseArgs(argv) {
    const args = { curate: false, count: 20, category: null, tier: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--curate') args.curate = true;
        if (argv[i] === '--count') args.count = parseInt(argv[++i], 10);
        if (argv[i] === '--category') args.category = argv[++i];
        if (argv[i] === '--tier') args.tier = parseInt(argv[++i], 10);
    }
    return args;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Fetch with exponential backoff on 429 / 5xx (Commons rate limits). */
async function fetchWithBackoff(url, attempts = 4) {
    for (let i = 0; i < attempts; i++) {
        const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
        if (res.ok) return res;
        if (res.status !== 429 && res.status < 500) throw new Error(`HTTP ${res.status} for ${url}`);
        await sleep(Math.min(30000, 3000 * 2 ** i));
    }
    throw new Error(`HTTP 429/5xx persisted after ${attempts} attempts for ${url}`);
}

async function commonsApi(params) {
    const res = await fetchWithBackoff(`https://commons.wikimedia.org/w/api.php?${params}`);
    return res.json();
}

function isPublicDomain(ii) {
    const short = (ii.extmetadata?.LicenseShortName?.value || '').trim().toLowerCase();
    const lic = (ii.extmetadata?.License?.value || '').trim().toLowerCase();
    return short === 'cc0' || short === 'public domain' || lic === 'cc0' || lic === 'public domain';
}

/** Search one query; return imageinfo records that pass all filters. */
async function searchQuery(query, limit = 20) {
    const data = await commonsApi(new URLSearchParams({
        action: 'query', format: 'json', generator: 'search',
        gsrsearch: query, gsrnamespace: '6', gsrlimit: String(limit),
        prop: 'imageinfo', iiprop: 'size|mime|url|extmetadata', iiurlwidth: '1024',
    }));
    const pages = Object.values(data.query?.pages ?? {});
    return pages
        .map(p => ({ title: p.title, ii: p.imageinfo?.[0] }))
        .filter(({ ii }) => ii && ii.mime === 'image/jpeg' && ii.width >= MIN_ORIGINAL_WIDTH && isPublicDomain(ii));
}

/** Curate: search and write scripts/corpus-list.json. */
async function curate(args) {
    const categories = args.category ? CATEGORIES.filter(c => c.name === args.category) : CATEGORIES;
    if (categories.length === 0) throw new Error(`unknown category: ${args.category}`);
    let list = { version: 1, source: 'Wikimedia Commons (CC0 / public domain)', categories: {} };
    if (fs.existsSync(LIST_PATH)) {
        try { list = JSON.parse(fs.readFileSync(LIST_PATH, 'utf8')); } catch { /* rebuild */ }
    }
    for (const category of categories) {
        const found = [];
        for (const query of category.queries) {
            if (found.length >= args.count) break;
            const hits = await searchQuery(query);
            for (const { title, ii } of hits) {
                if (found.length >= args.count) break;
                if (found.some(f => f.title === title)) continue;
                found.push({
                    title,
                    sourceUrl: ii.url,
                    license: ii.extmetadata?.LicenseShortName?.value || 'public domain',
                    originalWidth: ii.width,
                    originalHeight: ii.height,
                });
            }
            await sleep(500); // be polite to the API
        }
        list.categories[category.name] = found;
        console.log(`[${category.name}] curated ${found.length} source file(s)`);
    }
    writeFileAtomic(LIST_PATH, JSON.stringify(list, null, 2) + '\n');
    console.log(`Wrote curated list to ${LIST_PATH}`);
}

/**
 * Atomic file write: write to a sibling temp file, then rename over
 * the destination. Rename is atomic on POSIX and Windows, so no
 * reader can observe a partial file and no existsSync check-then-
 * write race exists (CodeQL js/file-system-race).
 */
function writeFileAtomic(filePath, data) {
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
}

/** Build a server-side resized download URL at `width` for a File: title. */
function thumbUrlAtWidth(title, width) {
    const fileName = title.replace(/^File:/, '');
    return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(fileName)}?width=${width}`;
}

async function download(url, dest) {
    // Single trusted host: every URL is built by thumbUrlAtWidth()
    // from a hardcoded Wikimedia template. Refuse anything else so
    // a future refactor cannot silently widen the fetch surface.
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'commons.wikimedia.org') {
        throw new Error(`refusing to download from untrusted host: ${parsed.hostname}`);
    }
    const res = await fetchWithBackoff(url);
    const buf = Buffer.from(await res.arrayBuffer());
    // Validate-before-write: refuse anything that is not a JPEG
    // (SOI marker) before it touches the filesystem. Full
    // decodability/capacity validation still runs after the write
    // in validateCorpusFile().
    if (buf.length < 2 || buf[0] !== 0xFF || buf[1] !== 0xD8) {
        throw new Error(`refusing to write non-JPEG response from ${url}`);
    }
    writeFileAtomic(dest, buf);
    return buf;
}

/** Validate a corpus file: SOI, decodable, non-zero stego capacity. */
async function validateCorpusFile(filePath) {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 2 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
    const jpegBytes = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const [info, err] = await new JpegDecoder().decode(jpegBytes, { skipExtraction: true, coefficientsOnly: true });
    if (err || !info?.coefficients) return null;
    const blocks = [];
    for (const compId in info.coefficients) {
        const comp = info.coefficients[compId];
        if (comp?.blocks) for (let i = 0; i < comp.blocks.length; i++) blocks.push(comp.blocks[i]);
    }
    return { width: info.width, height: info.height, capacity: StegoEngine.calculateCapacity(blocks, {}) };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.curate) return curate(args);

    if (!fs.existsSync(LIST_PATH)) {
        throw new Error(`No curated list at ${LIST_PATH} — run: node scripts/build-corpus.mjs --curate`);
    }
    const list = JSON.parse(fs.readFileSync(LIST_PATH, 'utf8'));
    const categories = args.category
        ? Object.entries(list.categories).filter(([name]) => name === args.category)
        : Object.entries(list.categories);
    if (categories.length === 0) throw new Error(`unknown category: ${args.category}`);

    let manifest = { version: 1, source: 'Wikimedia Commons (CC0 / public domain)', entries: [] };
    if (fs.existsSync(MANIFEST_PATH)) {
        try { manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch { /* rebuild */ }
    }
    const byPath = new Map(manifest.entries.map(e => [e.path, e]));

    for (const [categoryName, sources] of categories) {
        const outDir = path.join(OUT_DIR, categoryName);
        fs.mkdirSync(outDir, { recursive: true });
        const widths = args.tier ? [args.tier] : WIDTHS;
        if (args.tier && !WIDTHS.includes(args.tier)) throw new Error(`unknown tier: ${args.tier} (expected one of ${WIDTHS.join(', ')})`);
        for (const source of sources) {
            const slug = source.title.replace(/^File:\s*/, '').replace(/\.jpe?g$/i, '').replace(/[^\w-]+/g, '_').replace(/^-+/, '').slice(0, 60);
            for (const width of widths) {
                const fileName = `${slug}-${width}px.jpg`;
                const relPath = `corpus/${categoryName}/${fileName}`;
                const dest = path.join(OUT_DIR, categoryName, fileName);
                if (fs.existsSync(dest)) {
                    // Already downloaded (possibly by a run whose manifest
                    // write was lost): revalidate and adopt into the manifest
                    // instead of re-downloading.
                    if (byPath.has(relPath)) continue;
                    const validated = await validateCorpusFile(dest);
                    if (!validated) { fs.unlinkSync(dest); continue; }
                    byPath.set(relPath, {
                        path: relPath, category: categoryName,
                        width: validated.width, height: validated.height,
                        capacity: validated.capacity, bytes: fs.statSync(dest).size,
                        sourceTitle: source.title, sourceUrl: source.sourceUrl,
                        license: source.license, originalWidth: source.originalWidth,
                        originalHeight: source.originalHeight,
                    });
                    continue;
                }
                try {
                    await download(thumbUrlAtWidth(source.title, width), dest);
                    const validated = await validateCorpusFile(dest);
                    if (!validated) {
                        fs.unlinkSync(dest);
                        console.log(`  skip (invalid): ${fileName}`);
                        continue;
                    }
                    const entry = {
                        path: relPath,
                        category: categoryName,
                        width: validated.width,
                        height: validated.height,
                        capacity: validated.capacity,
                        bytes: fs.statSync(dest).size,
                        sourceTitle: source.title,
                        sourceUrl: source.sourceUrl,
                        license: source.license,
                        originalWidth: source.originalWidth,
                        originalHeight: source.originalHeight,
                    };
                    byPath.set(relPath, entry);
                    console.log(`  + ${fileName} (${validated.width}x${validated.height}, capacity ${validated.capacity})`);
                } catch (e) {
                    console.log(`  skip (error): ${fileName}: ${e.message}`);
                }
                await sleep(300); // be polite to the thumbnail server
            }
        }
        manifest.entries = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
        writeFileAtomic(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
    }
    console.log(`Wrote ${manifest.entries.length} corpus entries to ${MANIFEST_PATH}`);
}

main().catch(err => {
    console.error('Corpus build failed:', err);
    process.exit(1);
});
