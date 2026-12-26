#!/usr/bin/env node
/**
 * Dependency-free mutation testing harness for Ollie.
 *
 * Generates one-at-a-time source mutations of security-critical modules,
 * runs the mapped test files against each, and reports the mutation
 * score (killed / total). Survivors are listed for triage — some are
 * equivalent mutants, others are genuine test gaps.
 *
 * Mutators (tokenizer-based, never touches strings/comments/regexes):
 *   arithmetic  + <-> -, * <-> /, += -> -=, *= -> /=, ++ -> --, -- -> ++
 *   relational  < <-> >, <= <-> >=, === <-> !==, == <-> !=
 *   logical     && <-> ||
 *   negation    remove unary !
 *   literal     integer literal +/- 1
 *
 * Usage: node scripts/mutation.mjs [--files a.js,b.js] [--threshold 70]
 *        [--timeout 30000] [--limit N]
 * Exit code 1 if the mutation score is below --threshold (default 0,
 * i.e. report-only). The mutated file is always restored, even on
 * interruption (SIGINT/SIGTERM handlers).
 */
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { tokenize } from './lint.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);

const ARITHMETIC = { '+': '-', '-': '+', '*': '/', '/': '*', '+=': '-=', '-=': '+=', '*=': '/=', '/=': '*=', '++': '--', '--': '++' };
const RELATIONAL = { '<': '>', '>': '<', '<=': '>=', '>=': '<=', '===': '!==', '!==': '===', '==': '!=', '!=': '==' };
const LOGICAL = { '&&': '||', '||': '&&' };

/**
 * Generate mutants for a source string.
 * @param {string} source
 * @returns {{rule:string, line:number, start:number, end:number, replacement:string, description:string}[]}
 */
export function generateMutants(source) {
    const tokens = tokenize(source);
    const mutants = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.type === 'punct') {
            if (ARITHMETIC[t.value]) {
                mutants.push({ rule: 'arithmetic', line: t.line, start: t.start, end: t.end, replacement: ARITHMETIC[t.value], description: `${t.value} -> ${ARITHMETIC[t.value]}` });
            } else if (RELATIONAL[t.value]) {
                mutants.push({ rule: 'relational', line: t.line, start: t.start, end: t.end, replacement: RELATIONAL[t.value], description: `${t.value} -> ${RELATIONAL[t.value]}` });
            } else if (LOGICAL[t.value]) {
                mutants.push({ rule: 'logical', line: t.line, start: t.start, end: t.end, replacement: LOGICAL[t.value], description: `${t.value} -> ${LOGICAL[t.value]}` });
            } else if (t.value === '!' && tokens[i + 1]?.type === 'ident') {
                mutants.push({ rule: 'negation', line: t.line, start: t.start, end: t.end, replacement: '', description: 'remove unary !' });
            }
        } else if (t.type === 'number' && /^[0-9]+$/.test(t.value)) {
            const n = Number(t.value);
            if (Number.isSafeInteger(n)) {
                mutants.push({ rule: 'literal', line: t.line, start: t.start, end: t.end, replacement: String(n + 1), description: `${t.value} -> ${n + 1}` });
                mutants.push({ rule: 'literal', line: t.line, start: t.start, end: t.end, replacement: String(n - 1), description: `${t.value} -> ${n - 1}` });
            }
        }
    }
    return mutants;
}

/** Apply one mutant to a source string. */
export function applyMutant(source, mutant) {
    return source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end);
}

/**
 * Security-critical modules and the test files that must kill their
 * mutants. Add entries here, not in the runner.
 */
export const TARGETS = [
    { source: 'src/information-theory/cryptography/aes-gcm.js', tests: ['test/information-theory/cryptography/aes-gcm.test.js', 'test/information-theory/cryptography/key-commitment.test.js'] },
    { source: 'src/information-theory/cryptography/kdf-chain.js', tests: ['test/information-theory/cryptography/kdf-chain.test.js'] },
    { source: 'src/information-theory/cryptography/hmac.js', tests: ['test/information-theory/cryptography/hmac.test.js'] },
    { source: 'src/information-theory/cryptography/crypto-provider.js', tests: ['test/information-theory/cryptography/kdf-chain.test.js'] },
    { source: 'src/information-theory/steganography/carrier-manifest.js', tests: ['test/security/carrier-manifest.test.js', 'test/security/manifest-enforcement.test.js'] },
    { source: 'src/information-theory/steganography/opaque-container.js', tests: ['test/information-theory/steganography/opaque-container.test.js'] },
    { source: 'src/information-theory/steganography/stc-matrix.js', tests: ['test/information-theory/steganography/stc-matrix.test.js'] },
    { source: 'src/information-theory/steganography/carrier-salt.js', tests: ['test/information-theory/steganography/carrier-salt.test.js'] },
    { source: 'src/information-theory/steganography/stego-engine.js', tests: ['test/information-theory/steganography/stego-engine.test.js'] },
    { source: 'src/information-theory/secret-sharing/cauchy-ec.js', tests: ['test/security/cauchy-ec.test.js', 'test/security/proportional-cauchy-ec.test.js'] },
    { source: 'src/information-theory/secret-sharing/css-envelope.js', tests: ['test/security/css-envelope.test.js'] },
    { source: 'src/information-theory/secret-sharing/gf-shamir.js', tests: ['test/security/gf-shamir.test.js'] },
    { source: 'src/utils/encoding.js', tests: ['test/utils/encoding.test.js'] },
    { source: 'src/utils/compression.js', tests: ['test/utils/compression.test.js'] },
];

async function runTests(testFiles, timeoutMs) {
    // One invocation per test file: a pattern filter would match by
    // substring, so pass exact relative paths sequentially.
    for (const file of testFiles) {
        try {
            await execFileAsync('node', ['test/runner.js', '--suite=all', file], { cwd: ROOT, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
        } catch {
            return false; // non-zero exit or timeout => mutant killed
        }
    }
    return true; // all test files passed => mutant survived
}

/**
 * Run mutation testing over the given targets.
 * @param {{targets?: object[], timeoutMs?: number, limit?: number, concurrency?: number, verbose?: boolean}} [options]
 * @returns {Promise<{perFile: object[], total: number, killed: number, survived: number, score: number}>}
 */
export async function runMutation(options = {}) {
    const targets = options.targets || TARGETS;
    const timeoutMs = options.timeoutMs || 30000;
    const limit = options.limit || Infinity;
    const concurrency = options.concurrency || 4;
    const perFile = [];
    let total = 0;
    let killed = 0;

    // Mutants within one file run sequentially (the file is mutated in
    // place); different files run concurrently.
    const runOneTarget = async (target) => {
        const absPath = path.join(ROOT, target.source);
        const original = fs.readFileSync(absPath, 'utf8');
        let mutants = generateMutants(original);
        if (limit < Infinity) mutants = mutants.slice(0, limit);
        const survivors = [];
        let fileKilled = 0;
        let restored = false;
        const restore = () => { if (!restored) { fs.writeFileSync(absPath, original); restored = true; } };
        const onSignal = () => { restore(); process.exit(130); };
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        try {
            for (const mutant of mutants) {
                fs.writeFileSync(absPath, applyMutant(original, mutant));
                const survived = await runTests(target.tests, timeoutMs);
                if (survived) survivors.push(mutant);
                else fileKilled++;
                if (options.verbose) console.log(`  ${survived ? 'SURVIVED' : 'killed'}  ${target.source}:${mutant.line}  ${mutant.rule} ${mutant.description}`);
            }
        } finally {
            restore();
            process.removeListener('SIGINT', onSignal);
            process.removeListener('SIGTERM', onSignal);
        }
        return { source: target.source, total: mutants.length, killed: fileKilled, survived: survivors };
    };

    const queue = [...targets];
    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
        while (queue.length > 0) {
            const target = queue.shift();
            const result = await runOneTarget(target);
            perFile.push(result);
            total += result.total;
            killed += result.killed;
        }
    });
    await Promise.all(workers);
    const score = total > 0 ? Math.round((killed / total) * 1000) / 10 : 0;
    return { perFile, total, killed, survived: total - killed, score };
}

function main() {
    const args = process.argv.slice(2);
    const opt = (name, fallback) => {
        const arg = args.find(a => a.startsWith(`--${name}=`));
        return arg ? arg.split('=')[1] : fallback;
    };
    const files = opt('files', null);
    const threshold = Number(opt('threshold', '0'));
    const timeoutMs = Number(opt('timeout', '30000'));
    const limit = opt('limit', null) ? Number(opt('limit')) : undefined;
    const concurrency = Number(opt('concurrency', '4'));
    const targets = files
        ? TARGETS.filter(t => files.split(',').includes(t.source))
        : TARGETS;
    if (targets.length === 0) {
        console.error(`No targets matched --files=${files}`);
        process.exit(1);
    }
    runMutation({ targets, timeoutMs, limit, concurrency, verbose: args.includes('--verbose') }).then(result => {
        console.log('\nMutation score report');
        console.log('=====================');
        for (const f of result.perFile) {
            const pct = f.total > 0 ? Math.round((f.killed / f.total) * 1000) / 10 : 0;
            console.log(`${f.source}: ${f.killed}/${f.total} killed (${pct}%)`);
            for (const s of f.survived) console.log(`    SURVIVED  ${s.line}: ${s.rule} ${s.description}`);
        }
        console.log(`\nOverall: ${result.killed}/${result.total} killed (${result.score}%)`);
        if (result.score < threshold) {
            console.error(`Mutation score ${result.score}% is below threshold ${threshold}%`);
            process.exit(1);
        }
        process.exit(0);
    }).catch(err => {
        console.error('Mutation run failed:', err);
        process.exit(1);
    });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) main();
