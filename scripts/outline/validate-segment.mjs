#!/usr/bin/env node
/**
 * validate-segment.mjs — verify one mapper-produced segment against its batch.
 *
 * Usage:
 *   node scripts/outline/validate-segment.mjs <segment-path>
 *     e.g. node scripts/outline/validate-segment.mjs .agents/outline/segments/batch-01.xml
 *
 * Exit codes: 0 = pass, 1 = fail (structural/schema violations), 2 = usage/setup error
 */

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { findProjectRoot } from './lib/sources.mjs';
import { validateSegment } from './lib/segment-validator.mjs';

const root = findProjectRoot();

const segmentRel = process.argv[2] || null;
if (!segmentRel) {
    console.error('usage: node scripts/outline/validate-segment.mjs <segment-path>');
    process.exit(2);
}

const manifestPath = path.join(root, 'src', 'specs', 'detailed-outline', 'manifest.json');
let manifest;
try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch (e) {
    console.error('outline manifest not found or unreadable: ' + e.message);
    console.error('run `npm run outline:partition` first');
    process.exit(2);
}

// Resolve the batch from the segment filename (batch-NN.xml)
const match = segmentRel.replace(/\\/g, '/').match(/(batch-\d+)\.xml$/);
const batchId = match ? match[1] : null;
const batch = batchId ? manifest.batches.find((b) => b.id === batchId) : null;
if (!batch) {
    console.error(`No manifest batch matches segment "${segmentRel}" (expected batch-NN.xml)`);
    process.exit(2);
}

const result = validateSegment({ root, segmentPath: segmentRel, manifest, batch });

for (const w of result.warnings) console.log(`  warn: ${w}`);
for (const e of result.errors) console.error(`  error: ${e}`);
console.log(`\n${segmentRel}: ${result.ok ? 'PASS' : 'FAIL'} ` +
    `(${result.stats.files} files, ${result.stats.functions} functions, ${result.stats.exports} exports, ` +
    `${result.errors.length} error(s), ${result.warnings.length} warning(s))`);

process.exit(result.ok ? 0 : 1);
