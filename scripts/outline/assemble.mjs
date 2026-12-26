#!/usr/bin/env node
/**
 * assemble.mjs — build src/specs/detailed-outline/detailed-outline.xml from per-batch segments.
 *
 * Usage:
 *   node scripts/outline/assemble.mjs assemble    Build detailed-outline.xml
 *   node scripts/outline/assemble.mjs check       Verify freshness + validity (no write; needs local segments)
 *   node scripts/outline/assemble.mjs check-ci    CI-safe check: manifest hashes vs sources + artifact XML (no segments)
 *
 * Exit codes: 0 = ok, 1 = validation/staleness failure, 2 = setup/missing input
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { findProjectRoot } from './lib/sources.mjs';
import { checkXml } from './lib/xml-check.mjs';
import { validateSegment } from './lib/segment-validator.mjs';
import { injectLineNumbers } from './lib/line-numbers.mjs';

const root = findProjectRoot();
const mode = process.argv[2] || 'assemble';

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'specs', 'detailed-outline', 'manifest.json'), 'utf8'));

function fileSha256(relPath) {
    // Line-ending-normalized hash, matching lib/sources.mjs fileFacts.
    return createHash('sha256').update(fs.readFileSync(path.join(root, relPath), 'utf8').replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const SUMMARY_ONLY_PROSE = {
    'src/vendor/argon2/LICENSE': 'MIT-style license text for the vendored Argon2id library (Copyright (c) 2022 Proton AG; Copyright (c) 2017 Emil Bay; blake2b derived from https://github.com/emilbayes/blake2b). Never read or documented in full.',
    'src/vendor/argon2/wasm-binaries.js': 'Vendored Argon2id WebAssembly binary resources. The file is a base64-encoded binary blob (3 KB line of data), never read in full and never documented in code. Used by argon2id.js to instantiate the vendored WebAssembly module.',
};

function buildSummaryOnlyFile(f) {
    const prose = SUMMARY_ONLY_PROSE[f.relPath];
    const body = prose
        ? `<module-summary>${esc(prose)}</module-summary>`
        : `<module-summary>Summary-only file (${esc(f.name)}): never read in full; not documented as code.</module-summary>`;
    let locAttr = '';
    try {
        const loc = fs.readFileSync(path.join(root, f.relPath), 'utf8').split(/\r?\n/).length;
        locAttr = ` loc="${loc}"`;
    } catch { locAttr = ''; }
    return `  <file name="${esc(f.name)}" path="${esc(f.relPath)}" summary-only="true"${locAttr}>\n    ${body}\n  </file>`;
}

function freshnessErrors() {
    const errors = [];
    for (const batch of manifest.batches) {
        for (const f of batch.files) {
            const current = fileSha256(f.relPath);
            if (current !== f.sha256) {
                errors.push(`STALE: ${f.relPath} changed since the manifest was built (hash mismatch)`);
            }
        }
    }
    for (const f of manifest.summaryOnly) {
        const current = fileSha256(f.relPath);
        if (current !== f.sha256) {
            errors.push(`STALE: ${f.relPath} changed since the manifest was built (hash mismatch)`);
        }
    }
    return errors;
}

function loadSegments() {
    const result = [];
    for (const batch of manifest.batches) {
        const rel = `.agents/outline/segments/${batch.id}.xml`;
        let text;
        try {
            text = fs.readFileSync(path.join(root, rel), 'utf8');
        } catch {
            result.push({ batch, error: `missing segment: ${rel}` });
            continue;
        }
        result.push({ batch, text, rel });
    }
    return result;
}

if (mode === 'check-ci') {
    // CI-safe freshness gate: works on a fresh checkout where the gitignored
    // .agents/outline/segments/ do not exist. Compares the committed manifest's
    // per-file sha256 hashes against the checked-out sources and verifies the
    // committed artifact is well-formed XML.
    const artifact = path.join(root, 'src', 'specs', 'detailed-outline', 'detailed-outline.xml');
    let artifactText;
    try {
        artifactText = fs.readFileSync(artifact, 'utf8');
    } catch {
        console.error('error: committed artifact missing: ' + artifact);
        process.exit(1);
    }
    const xmlCheck = checkXml(artifactText);
    if (!xmlCheck.ok) {
        console.error('error: artifact is not well-formed XML:');
        for (const e of xmlCheck.errors.slice(0, 5)) console.error(`  line ${e.line}, col ${e.column}: ${e.message}`);
        process.exit(1);
    }
    const fresh = freshnessErrors();
    if (fresh.length) {
        for (const e of fresh) console.error(`  error: ${e}`);
        console.error('\ndetailed-outline.xml is STALE — rebuild with the outline pipeline and commit');
        process.exit(1);
    }
    console.log('detailed-outline.xml is current (CI check: manifest hashes + artifact XML) — OK');
    process.exit(0);
}

if (mode === 'check') {
    let failed = false;
    const fresh = freshnessErrors();
    if (fresh.length) {
        failed = true;
        for (const e of fresh) console.error(`  error: ${e}`);
    }
    const loaded = loadSegments();
    for (const { batch, error, text, rel } of loaded) {
        if (error) {
            failed = true;
            console.error(`  error: batch ${batch.id}: ${error}`);
            continue;
        }
        const check = checkXml(text);
        if (!check.ok) {
            failed = true;
            console.error(`  error: batch ${batch.id}: not well-formed XML (${check.errors.length} problem(s))`);
            for (const e of check.errors.slice(0, 5)) console.error(`    line ${e.line}, col ${e.column}: ${e.message}`);
            continue;
        }
        const validation = validateSegment({ root, segmentPath: rel, manifest, batch });
        if (!validation.ok) {
            failed = true;
            console.error(`  error: batch ${batch.id}: ${validation.errors.length} validation problem(s)`);
            for (const e of validation.errors.slice(0, 10)) console.error(`    ${e}`);
        }
        const warnings = validation.warnings.length;
        if (warnings) console.log(`  note: batch ${batch.id}: ${warnings} warning(s)`);
    }
    for (const f of manifest.summaryOnly) {
        const check = checkXml(buildSummaryOnlyFile(f));
        if (!check.ok) { failed = true; console.error(`  error: summary-only ${f.name}: not well-formed (${check.errors[0]?.message})`); }
    }
    if (failed) {
        console.error('\ndetailed-outline.xml is STALE or INVALID — rebuild it (npm run outline:assemble)');
        process.exit(1);
    }
    console.log('detailed-outline.xml is fresh and valid — OK');
    process.exit(0);
}

// ── assemble mode ──────────────────────────────────────────────────────────
const fresh = freshnessErrors();
if (fresh.length) {
    console.error('Source files changed since the manifest was built — re-run `npm run outline:partition`:');
    for (const e of fresh) console.error(`  ${e}`);
    process.exit(2);
}
const loaded = loadSegments();
const errors = loaded.filter((l) => l.error).map((l) => l.error);
if (errors.length) {
    console.error('Missing/unreadable segments — rebuild with `outline:validate` first:');
    for (const e of errors) console.error(`  ${e}`);
    process.exit(2);
}

// Fail closed: every batch must validate before assembly
const validationErrors = [];
for (const { batch, rel } of loaded) {
    const validation = validateSegment({ root, segmentPath: rel, manifest, batch });
    for (const e of validation.errors) validationErrors.push(`batch ${batch.id}: ${e}`);
}
if (validationErrors.length) {
    console.error('Segment validation failed — assembly aborted:');
    for (const e of validationErrors) console.error(`  ${e}`);
    process.exit(1);
}

let commit = manifest.commit || 'unknown';
try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
} catch { /* keep manifest value */ }

const now = new Date().toISOString();
const totalLoc = manifest.batches.reduce((s, b) => s + b.loc, 0);
const totalFiles = manifest.batches.reduce((s, b) => s + b.files.length, 0) + manifest.summaryOnly.length;
const totalExports = manifest.summary.exports;

const lines = [];
lines.push('<?xml version="1.0" encoding="UTF-8"?>');
lines.push(`<detailed-outline version="2.0" generated-at="${esc(now)}" commit="${esc(commit)}" sources="src/specs/outline.xml" policy="target=${manifest.policy.targetLoc} max=${manifest.policy.maxLoc} files=${manifest.policy.maxFiles}">`);
lines.push('  <provenance>');
lines.push(`    <generated-at>${esc(now)}</generated-at>`);
lines.push(`    <commit>${esc(commit)}</commit>`);
lines.push(`    <source>src/specs/outline.xml</source>`);
lines.push(`    <policy>target=${manifest.policy.targetLoc} max=${manifest.policy.maxLoc} files=${manifest.policy.maxFiles}</policy>`);
lines.push(`    <files>${totalFiles} (${totalFiles - manifest.summaryOnly.length} documented + ${manifest.summaryOnly.length} summary-only)</files>`);
lines.push(`    <loc>${totalLoc} readable</loc>`);
lines.push(`    <exports>${totalExports}</exports>`);
lines.push('  </provenance>');
lines.push('');

for (const { batch, text } of loaded) {
    // Lift the inner <file> blocks out of the <segments> wrapper
    const inner = text.match(/<segments?\b[^>]*>([\s\S]*?)<\/segments?>/i);
    if (!inner) { console.error(`batch ${batch.id}: segment missing <segments> wrapper — skipping`); process.exit(1); }
    // Inject assembly-derived line numbers (never written by the mapper)
    const injectWarnings = [];
    const blocks = injectLineNumbers(inner[1].trim(), root, injectWarnings);
    for (const w of injectWarnings) console.error(`  note: batch ${batch.id}: ${w}`);
    lines.push(`  <!-- ${esc(batch.id)} · ${esc(batch.layer)} · ${batch.files.length} file(s) -->`);
    lines.push(indent(blocks, '  '));
    lines.push('');
}

for (const f of manifest.summaryOnly) {
    lines.push(buildSummaryOnlyFile(f));
}

lines.push('</detailed-outline>');

const xml = lines.join('\n') + '\n';

const check = checkXml(xml);
if (!check.ok) {
    console.error('assembled XML failed well-formedness check — refusing to write:');
    for (const e of check.errors) console.error(`  line ${e.line} col ${e.column}: ${e.message}`);
    process.exit(1);
}

const outPath = path.join(root, 'src', 'specs', 'detailed-outline', 'detailed-outline.xml');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, xml, 'utf8');
console.log(`assembled ${outPath} (${xml.split('\n').length} lines, ${totalFiles} files)`);

function indent(text, spaces) {
    return text.split('\n').map((l) => l.trim() ? spaces + l : l).join('\n');
}
