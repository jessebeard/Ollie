#!/usr/bin/env node
/**
 * partition.mjs — compute mapper batches from outline.xml + disk inventory.
 *
 * Reads src/specs/outline.xml (the source of truth), loads per-file facts,
 * enforces drift parity (outline <-> disk), and packs readable files into
 * layer-grouped batches (Policy A: ~700 LOC / 1000 max / 8 files,
 * largest-first greedy). Summary-only files (wasm-binaries.js, LICENSE) are
 * excluded from batches and listed as summary-only entries.
 *
 * Writes:
 *   src/specs/detailed-outline/manifest.json — committed batch manifest (provenance)
 *   .agents/outline/work-orders/batch-NN.md — per-batch work orders (subagent input)
 *
 * Exit codes: 0 = ok, 2 = drift/setup error (missing or stale outline, no manifest)
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
    findProjectRoot,
    loadOutline,
} from './lib/sources.mjs';

const POLICY = Object.freeze({
    targetLoc: 700,      // target batch size
    maxLoc: 1000,         // hard ceiling per batch
    maxFiles: 8,          // hard ceiling per batch
    summaryOnly: ['src/vendor/argon2/wasm-binaries.js', 'src/vendor/argon2/LICENSE'],
});

const root = findProjectRoot();
const outline = loadOutline(root);

// ── Drift enforcement (outline <-> disk must be in parity) ──────────────────
const drift = { missingOnDisk: [], notInOutline: [] };
for (const e of outline.errors) {
    if (e.kind === 'missing-on-disk') drift.missingOnDisk.push(e.relPath);
    else if (e.kind === 'not-in-outline') drift.notInOutline.push(e.relPath);
}
// loadOutline already compares outline entries to disk; disk files not in outline
// are reported by loadOutline as well. Report and stop.
if (drift.missingOnDisk.length > 0 || drift.notInOutline.length > 0) {
    console.error('outline.xml drift detected — fix the outline before partitioning:');
    for (const p of drift.missingOnDisk) console.error(`  in outline but MISSING on disk: ${p}`);
    for (const p of drift.notInOutline) console.error(`  on disk but NOT in outline:    ${p}`);
    console.error('\nRefusing to partition. See docs for the fix.');
    process.exit(2);
}

// ── Separate summary-only files ────────────────────────────────────────────
const summaryFiles = [];
const readableFiles = [];
for (const f of outline.files) {
    if (POLICY.summaryOnly.includes(f.relPath)) {
        summaryFiles.push({ relPath: f.relPath, name: f.name, loc: f.loc, sha256: f.sha256 });
    } else {
        // isBarrel: re-exports only (export ... from './x.js') — no local function docs
        const srcPath = path.join(root, f.relPath);
        const src = fs.readFileSync(srcPath, 'utf8');
        f.isBarrel = /export\s*[^;]*?from\s*['"]/.test(src);
        readableFiles.push(f);
    }
}

// ── Layer-grouped greedy packing (largest-first within each layer) ─────────
const layers = [];
for (const f of readableFiles) {
    if (!layers.includes(f.layer)) layers.push(f.layer);
}
/** @type {{layer: string, files: Array<{relPath:string, loc:number, exports:string[], isBarrel?: boolean, sha256:string}>, loc?: number, id?: string}[]} */
const batches = [];
for (const layer of layers) {
    const layerFiles = readableFiles.filter((f) => f.layer === layer).sort((a, b) => b.loc - a.loc);
    let current = null;
    for (const file of layerFiles) {
        if (current && current.loc + file.loc <= POLICY.maxLoc && current.files.length < POLICY.maxFiles) {
            current.files.push(file);
            current.loc += file.loc;
        } else {
            if (current) batches.push(current);
            current = { layer, files: [file], loc: file.loc };
        }
    }
    if (current) batches.push(current);
}
batches.forEach((b, i) => {
    b.id = `batch-${String(i + 1).padStart(2, '0')}`;
});

// ── Write manifest ──────────────────────────────────────────────────────────
let commit = 'unknown';
try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
} catch { /* git unavailable */ }

const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    commit,
    policy: { ...POLICY },
    root: '.',
    summary: {
        files: outline.files.length,
        readableFiles: readableFiles.length,
        summaryOnly: summaryFiles.length,
        loc: readableFiles.reduce((s, f) => s + f.loc, 0),
        exports: readableFiles.reduce((s, f) => s + f.exports.length, 0),
        batches: batches.length,
    },
    summaryOnly: summaryFiles.map((f) => ({ relPath: f.relPath, name: f.name, loc: f.loc, sha256: f.sha256 })),
    batches: batches.map((b) => ({
        id: b.id,
        layer: b.layer,
        loc: b.loc,
        files: b.files.map((f) => ({
            relPath: f.relPath,
            loc: f.loc,
            exports: f.exports,
            isBarrel: Boolean(f.isBarrel),
            sha256: f.sha256,
        })),
    })),
};

const outlineDir = path.join(root, '.agents', 'outline');
const workOrdersDir = path.join(outlineDir, 'work-orders');
const specDir = path.join(root, 'src', 'specs', 'detailed-outline');
fs.mkdirSync(outlineDir, { recursive: true });
fs.mkdirSync(workOrdersDir, { recursive: true });
fs.mkdirSync(specDir, { recursive: true });
fs.writeFileSync(path.join(specDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

// ── Work orders ─────────────────────────────────────────────────────────────
for (const batch of manifest.batches) {
    const fileList = batch.files.map((f) =>
        `- \`${f.relPath}\` — ${f.loc} lines — ${f.isBarrel ? '**barrel** re-exporting: ' : 'exports: '}${f.exports.length ? f.exports.join(', ') : '(none)'}`
    ).join('\n');

    const workOrder = `# Work order — ${batch.id} (${batch.layer})

Batch: ${batch.id} · Layer: \`${batch.layer}\` · ${batch.files.length} file(s) · ~${batch.loc} LOC

## Files to document (do NOT invent content — read each file first)
${fileList}

## Output
Write ONE segment XML file to: \`.agents/outline/segments/${batch.id}.xml\`

It MUST be well-formed XML (hand-check escaping) with root element <segments>
containing exactly one <file> per expected file, in this exact schema:

<segments>
  <file name="x.js" path="src/.../x.js">
    <module-summary>Prose: what this module does, the format it is part of, and its place in the pipeline.</module-summary>
    <imports>
      <import from="relative|package">Prose: the named imports and what each provides. One element per import statement from the source.</import>
    </imports>
    <variables>
      <variable name="VAR_NAME">Prose: what this constant/state holds and why it exists. One <variable> per module-level variable.</variable>
    </variables>
    <functions>
      <function name="..." kind="export|internal|constant|class|async" signature="exact verbatim declaration, single-line, XML-escaped" returns="return shape, XML-escaped">
        <description>One to three sentences.</description>
        <algorithm>Prose description of the internal workings: steps, control flow, data flow.</algorithm>
        <internal-variables>
          <variable name="VAR_NAME">Prose: what this local holds and how it is used. One <variable> per real local/state variable.</variable>
        </internal-variables>
        <api-notes>Prose: callers, error paths, invariants, constraints, performance/limits.</api-notes>
      </function>
    </functions>
    <invariants>
      <invariant>Prose: one structural/algorithmic invariant per <invariant> element — at least one per file.</invariant>
    </invariants>
    <exports>
      <export name="EXPORTED_SYMBOL_NAME"/>
    </exports>
  </file>
</segments>

## Rules (non-negotiable)
- Prose only. Never paste source code. Never use <code>/<pre>/<script>/<style>/<table>/<svg> tags.
- EVERY attribute value (name, path, signature, returns, kind) is XML-escaped: raw & < > " ' are forbidden — write &amp; &lt; &gt; &quot; &apos;. signature is the EXACT verbatim export/function declaration, single-line, never containing a raw newline. A signature containing a template literal must keep its interpolation visible as prose (escape only the XML-special characters). Body text (<description> etc.) must also escape any & < > (or write them as words) — never paste code.
- kind: "export" for exported functions; "class" for classes; "constant" for constants; "internal" for significant internal functions; "async" when the symbol is async (combine as needed, e.g. kind="export" for async exports is fine).
- Every exported function/class/constant in the source MUST appear as a <function> element. Barrel files (export ... from './x.js') document the barrel itself as one <function> (kind="export") and list each re-exported symbol as a self-closing <export name="..."/> in <exports>.
- Every <function> element MUST have non-empty <description>, <algorithm>, <internal-variables> and <api-notes> (prose). Use honest prose; if a section genuinely does not apply, write real prose ("none — no shared mutable state") rather than inventing content.
- Structured lists, not prose paragraphs: <variables> contains one <variable name="ID"> per variable (name required); <internal-variables> one <variable> per real local; <invariants> one <invariant> per invariant; <exports> one self-closing <export name="ID"/> per exported symbol (name required, no prose). Do NOT write a bare prose paragraph where structured children are required. Every structured list may instead carry a single self-closing <none/> when the module genuinely has no items (e.g. no module-level variables, no exports, a trivial accessor with no locals) — <none/> must stand alone with no prose or attributes. Do the same for <internal-variables>.
- Never write line or loc attributes — they are computed at assembly time and the validator will warn if they appear.
- Every file MUST have non-empty <module-summary>, <variables>, <functions> (>=1), <invariants>, <exports>. <imports> may be empty but must be present.
- Do NOT modify source files. Do NOT write files outside .agents/outline/segments/${batch.id}.xml.
- Read each source file fully before writing anything. Verify every signature/export against the source; if unsure, say so in the prose rather than guessing.

## Final message
When done, end your message with exactly one line: "${batch.id} done: <N> files".
`;

    fs.writeFileSync(path.join(workOrdersDir, `${batch.id}.md`), workOrder, 'utf8');
}

// ── Summary ───────────────────────────────────────────────────────────────
console.log(`outline partition: ${manifest.summary.batches} batches, ${manifest.summary.readableFiles} readable files, ${manifest.summary.summaryOnly} summary-only files, ~${manifest.summary.loc} LOC`);
for (const b of manifest.batches) {
    console.log(`  ${b.id}  ${b.layer.padEnd(20)} ${String(b.loc).padStart(5)} LOC  ${b.files.length} file(s)`);
}
console.log('summary-only:');
for (const f of manifest.summaryOnly) console.log(`  ${f.relPath} — ${f.loc} line(s), never read in full`);
