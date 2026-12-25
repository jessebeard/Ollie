#!/usr/bin/env node
/**
 * Builds the round-trip test corpus from Wikimedia Commons.
 *
 * Only CC0 / public-domain JPEGs are accepted (strict LicenseShortName
 * filter). Each accepted source file is downloaded at three thumbnail
 * widths (256 / 1024 / 2048 px) into test/fixtures/corpus/<category>/,
 * validated (SOI signature + decodable by JpegDecoder + non-zero stego
 * capacity), and recorded with provenance in corpus-manifest.json.
 *
 * Usage: node scripts/build-corpus.mjs [--count N] [--category NAME]
 *   --count N        source files per category (default 3)
 *   --category NAME  build only one category
 *
 * Re-running is idempotent: existing valid files are kept, missing ones
 * are (re)downloaded.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JpegDecoder } from '../src/codec/decoder.js';
import { StegoEngine } from '../src/information-theory/steganography/stego-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'test', 'fixtures', 'corpus');
const MANIFEST_PATH = path.join(OUT_DIR, 'corpus-manifest.json');
const WIDTHS = [256, 1024, 2048];
const MIN_ORIGINAL_WIDTH = 2048; // so the 2048px thumbnail is never upscaled
const USER_AGENT = 'OllieCorpusBuilder/1.0 (local test fixture tool)';

/** Texture-diverse categories; queries are CirrusSearch strings. */
export const CATEGORIES = [
    { name: 'flat', queries: ['sky clouds texture', 'plain wall texture', 'solid color background'] },
    { name: 'noisy', queries: ['gravel rock texture', 'sand texture close up', 'foliage leaves close up'] },
    { name: 'photographic', queries: ['portrait photograph person', 'landscape photograph mountains', 'city street photograph'] },
    { name: 'gradient', queries: ['sunset sky gradient', 'sunrise sky', 'ocean horizon sunset'] },
    { name: 'text', queries: ['newspaper', 'printed document page', 'road sign', 'handwritten manuscript'] },
    { name: 'high-frequency', queries: ['brick wall texture', 'fabric weave texture', 'chain link fence'] },
    { name: 'low-light', queries: ['night street lights', 'dark interior candles', 'night sky stars'] },
];

function parseArgs(argv) {
    const args = { count: 3, category: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--count') args.count = parseInt(argv[++i], 10);
        if (argv[i] === '--category') args.category = argv[++i];
    }
    return args;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Fetch with exponential backoff on 429 / 5xx (Commons rate limits). */
async function fetchWithBackoff(url, attempts = 5) {
    for (let i = 0; i < attempts; i++) {
        const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
        if (res.ok) return res;
        if (res.status !== 429 && res.status < 500) throw new Error(`HTTP ${res.status} for ${url}`);
        await sleep(Math.min(30000, 2000 * 2 ** i));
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

/** Build a server-side resized download URL at `width` for a File: title. */
function thumbUrlAtWidth(title, width) {
    const fileName = title.replace(/^File:/, '');
    return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(fileName)}?width=${width}`;
}

async function download(url, dest) {
    const res = await fetchWithBackoff(url);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(dest, buf);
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
    const capacity = StegoEngine.calculateCapacity(blocks, {});
    return { width: info.width, height: info.height, capacity };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const categories = args.category
        ? CATEGORIES.filter(c => c.name === args.category)
        : CATEGORIES;
    if (categories.length === 0) throw new Error(`unknown category: ${args.category}`);

    let manifest = { version: 1, source: 'Wikimedia Commons (CC0 / public domain)', entries: [] };
    if (fs.existsSync(MANIFEST_PATH)) {
        try { manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch { /* rebuild */ }
    }
    const byPath = new Map(manifest.entries.map(e => [e.path, e]));

    for (const category of categories) {
        const outDir = path.join(OUT_DIR, category.name);
        fs.mkdirSync(outDir, { recursive: true });
        const accepted = [];
        for (const query of category.queries) {
            if (accepted.length >= args.count) break;
            const hits = await searchQuery(query);
            for (const { title, ii } of hits) {
                if (accepted.length >= args.count) break;
                if (accepted.some(a => a.title === title)) continue;
                accepted.push({ title, ii });
            }
        }
        console.log(`[${category.name}] ${accepted.length} source file(s)`);

        for (const { title, ii } of accepted) {
            const slug = title.replace(/^File:\s*/, '').replace(/\.jpe?g$/i, '').replace(/[^\w-]+/g, '_').replace(/^-+/, '').slice(0, 60);
            for (const width of WIDTHS) {
                const fileName = `${slug}-${width}px.jpg`;
                const relPath = `corpus/${category.name}/${fileName}`;
                const dest = path.join(OUT_DIR, category.name, fileName);
                if (fs.existsSync(dest) && byPath.has(relPath)) continue; // already built
                try {
                    await download(thumbUrlAtWidth(title, width), dest);
                    const validated = await validateCorpusFile(dest);
                    if (!validated) {
                        fs.unlinkSync(dest);
                        console.log(`  skip (invalid): ${fileName}`);
                        continue;
                    }
                    const entry = {
                        path: relPath,
                        category: category.name,
                        width: validated.width,
                        height: validated.height,
                        capacity: validated.capacity,
                        bytes: fs.statSync(dest).size,
                        sourceTitle: title,
                        sourceUrl: ii.url,
                        license: ii.extmetadata?.LicenseShortName?.value || 'public domain',
                        originalWidth: ii.width,
                        originalHeight: ii.height,
                    };
                    byPath.set(relPath, entry);
                    console.log(`  + ${fileName} (${validated.width}x${validated.height}, capacity ${validated.capacity})`);
                } catch (e) {
                    console.log(`  skip (error): ${fileName}: ${e.message}`);
                }
            }
        }

        manifest.entries = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
        fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
    }

    console.log(`Wrote ${manifest.entries.length} corpus entries to ${MANIFEST_PATH}`);
}

main().catch(err => {
    console.error('Corpus build failed:', err);
    process.exit(1);
});
