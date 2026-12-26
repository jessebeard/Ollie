#!/usr/bin/env node
/**
 * Bespoke dependency-free linter for Ollie.
 *
 * Replaces ESLint (a documented exception to the zero-dependency
 * constitution). A tokenizer scans each file while skipping strings,
 * template literals, regex literals, and comments, then applies:
 *
 *   Syntactic rules (errors — precise, no scope analysis):
 *     eqeqeq            == / != outside strings/comments
 *     no-var           var declarations
 *     no-console       console.* in src/ (except src/utils/logger.js)
 *     no-eval          eval() in src/ + app/
 *     no-new-function  new Function() in src/ + app/
 *     no-math-random   Math.random() in src/ + app/
 *     unused-import    Import binding never referenced outside its
 *                      declaration (property accesses do not count).
 *     unused-function  Top-level non-exported function declaration
 *                      never referenced outside its declaration.
 *     layer-boundary   Import-direction enforcement (see BOUNDARY_STRICT):
 *                      app/ + scripts/cli.mjs (Layer 3) import only
 *                      src/workflow/; src/workflow/ (Layer 2) never
 *                      imports app/ or scripts/; core layers never
 *                      import src/workflow/ or app/.
 *
 * Scope is deliberately syntactic + security only, and fully
 * self-contained: no rule depends on an external service. Unused
 * imports/functions are caught locally by the unused-binding pass
 * (see unusedBindingDiagnostics); undefined identifiers are covered
 * by tsc checkJs for src/ + scripts/. CodeQL is an independent
 * CI cross-check against this linter, not a substitute for it:
 * if CodeQL flags something this linter should catch, that is a
 * gap to close here, not a category to leave to CodeQL.
 *
 * Layering mirrors the old eslint.config.js: src/ strictest, app/ browser
 * globals, scripts/ Node globals, test/ relaxed (console allowed).
 *
 * Usage: node scripts/lint.mjs [file...]   (defaults to the repo tree)
 * Exit code 1 if any diagnostic is found (all rules are error-severity).
 */
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const IGNORES = [
    'node_modules/', 'test/fixtures/', 'docs/', 'src/vendor/',
    '.git/', '.agents/', '.qwen/',
];
const FILE_EXTS = ['.js', '.mjs'];

// Phase 1: layer-boundary violations are warnings (the UI has not
// been migrated yet). Phase 3 flips this to true and violations
// become errors once app/ calls only the workflow layer.
const BOUNDARY_STRICT = true;

const BROWSER_GLOBALS = new Set([
    'window', 'document', 'location', 'navigator', 'localStorage', 'FileReader',
    'Blob', 'File', 'URL', 'URLSearchParams', 'crypto', 'btoa', 'atob',
    'requestAnimationFrame', 'getComputedStyle', 'Event', 'CustomEvent',
    'WebAssembly', 'CompressionStream', 'DecompressionStream', 'Response',
    'Image', 'ImageData', 'ImageBitmap', 'HTMLElement', 'Node', 'Element',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
    'fetch', 'alert', 'confirm', 'prompt', 'getComputedStyle', 'console',
    'JSON', 'Math', 'Number', 'String', 'Boolean', 'Array', 'Object', 'Map',
    'Set', 'WeakMap', 'WeakSet', 'Promise', 'Symbol', 'BigInt', 'Date', 'RegExp',
    'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
    'ArrayBuffer', 'DataView', 'Uint8Array', 'Uint8ClampedArray', 'Int8Array',
    'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array', 'Float32Array',
    'Float64Array', 'TextEncoder', 'TextDecoder', 'URLSearchParams', 'AbortController',
    'undefined', 'NaN', 'Infinity', 'globalThis', 'parseInt', 'parseFloat',
    'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent',
]);
const NODE_GLOBALS = new Set([
    ...BROWSER_GLOBALS, 'process', 'Buffer', 'performance', 'console',
    'setImmediate', 'clearImmediate', '__dirname', '__filename', 'module',
    'require', 'exports', 'global',
]);

function layerFor(relPath) {
    if (relPath.startsWith('src/')) return { name: 'src', globals: new Set([...BROWSER_GLOBALS, ...NODE_GLOBALS]) };
    if (relPath.startsWith('app/')) return { name: 'app', globals: BROWSER_GLOBALS };
    if (relPath.startsWith('scripts/')) return { name: 'scripts', globals: NODE_GLOBALS };
    if (relPath.startsWith('test/')) return { name: 'test', globals: new Set([...BROWSER_GLOBALS, ...NODE_GLOBALS]) };
    return { name: 'other', globals: NODE_GLOBALS };
}

/**
 * Tokenize JS source, skipping strings, template literals (including
 * ${} nesting), regex literals, and comments. Returns a list of tokens
 * { type: 'ident'|'number'|'punct'|'string'|'regex', value, line }.
 * Regex detection uses the standard heuristic: '/' opens a regex unless
 * the previous significant token can end an expression.
 */
export function tokenize(src) {
    const tokens = [];
    let i = 0;
    let line = 1;
    const n = src.length;
    const push = (type, value, start = i) => tokens.push({ type, value, line, start, end: start + (value === '0' || value === 're' ? 1 : value.length) });

    const canEndExpression = (t) => {
        if (!t) return false;
        if (t.type === 'ident' || t.type === 'number' || t.type === 'string' || t.type === 'regex') return true;
        return [' )', ']', '}'].includes(t.value) || t.value === ')' || t.value === ']' || t.value === '}' || t.value === '++' || t.value === '--';
    };

    while (i < n) {
        const c = src[i];
        if (c === '\n') { line++; i++; continue; }
        if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }

        // Line comment
        if (c === '/' && src[i + 1] === '/') {
            while (i < n && src[i] !== '\n') i++;
            continue;
        }
        // Block comment
        if (c === '/' && src[i + 1] === '*') {
            i += 2;
            while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                if (src[i] === '\n') line++;
                i++;
            }
            i += 2;
            continue;
        }
        // String literals
        if (c === "'" || c === '"') {
            const quote = c;
            i++;
            while (i < n && src[i] !== quote) {
                if (src[i] === '\\') i++;
                if (src[i] === '\n') line++;
                i++;
            }
            i++;
            push('string', quote);
            continue;
        }
        // Template literal: skip raw text, but tokenize ${...} interpolations
        // as real code (variables used only there are still uses).
        if (c === '`') {
            i++;
            while (i < n) {
                const ch = src[i];
                if (ch === '\\') { i += 2; continue; }
                if (ch === '\n') { line++; i++; continue; }
                if (ch === '`') { i++; break; }
                if (ch === '$' && src[i + 1] === '{') {
                    // Find the matching } (string/template aware).
                    let depth = 1;
                    let j = i + 2;
                    while (j < n && depth > 0) {
                        const cj = src[j];
                        if (cj === '\n') { line++; j++; continue; }
                        if (cj === '\\') { j += 2; continue; }
                        if (cj === "'" || cj === '"') {
                            const q = cj; j++;
                            while (j < n && src[j] !== q) { if (src[j] === '\\') j++; if (src[j] === '\n') line++; j++; }
                            j++; continue;
                        }
                        if (cj === '`') {
                            j++;
                            while (j < n && src[j] !== '`') { if (src[j] === '\\') j++; if (src[j] === '\n') line++; j++; }
                            j++; continue;
                        }
                        if (cj === '{') depth++;
                        if (cj === '}') depth--;
                        j++;
                    }
                    const inner = src.slice(i + 2, j - 1);
                    for (const tok of tokenize(inner)) tokens.push({ ...tok, line: line - (inner.split('\n').length - 1) + tok.line - 1 });
                    i = j;
                    continue;
                }
                i++;
            }
            push('string', '`');
            continue;
        }
        // Regex or division
        if (c === '/') {
            const prev = tokens[tokens.length - 1];
            if (!canEndExpression(prev)) {
                const startIdx = i;
                i++;
                let inClass = false;
                while (i < n && src[i] !== '\n') {
                    if (src[i] === '\\') { i += 2; continue; }
                    if (src[i] === '[') inClass = true;
                    if (src[i] === ']') inClass = false;
                    if (src[i] === '/' && !inClass) { i++; break; }
                    i++;
                }
                while (i < n && /[a-z]/i.test(src[i])) i++;
                push('regex', src.slice(startIdx, i), startIdx);
                continue;
            }
            if (src[i + 1] === '=') { push('punct', '/='); i += 2; continue; }
            push('punct', '/'); i++; continue;
        }
        // Numbers
        if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
            const startIdx = i;
            while (i < n && /[0-9a-fA-FxXoObB._eE+-]/.test(src[i])) {
                // Stop a +/- that is not part of an exponent
                if ((src[i] === '+' || src[i] === '-') && !/[eE]/.test(src[i - 1])) break;
                i++;
            }
            push('number', src.slice(startIdx, i), startIdx);
            continue;
        }
        // Identifiers / keywords
        if (/[A-Za-z_$]/.test(c)) {
            let j = i;
            while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
            push('ident', src.slice(i, j), i);
            i = j;
            continue;
        }
        // Punctuators (longest first)
        const three = src.slice(i, i + 3);
        const two = src.slice(i, i + 2);
        if (['===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??='].includes(three)) {
            push('punct', three, i); i += 3; continue;
        }
        if (['==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '<<', '>>', '=>'].includes(two)) {
            push('punct', two, i); i += 2; continue;
        }
        push('punct', c, i);
        i++;
    }
    return tokens;
}

/**
 * Extracts import specifiers from raw source (static + dynamic).
 * The main tokenizer deliberately hides string contents, so this
 * pass works on the raw text; import statements are syntactic.
 *
 * @param {string} src
 * @returns {Array<{specifier: string, line: number}>}
 */
function extractImportSpecifiers(src) {
    const found = [];
    const lineOf = (idx) => src.slice(0, idx).split('\n').length;
    const staticRe = /\bimport\s+(?:[^'"`]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
    const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]/g;
    for (const re of [staticRe, dynamicRe]) {
        let m;
        while ((m = re.exec(src)) !== null) found.push({ specifier: m[1], line: lineOf(m.index) });
    }
    return found;
}

/**
 * Resolves a relative import specifier to a repo-relative path.
 *
 * @param {string} relPath - Importing file, repo-relative
 * @param {string} specifier - Relative specifier starting with '.'
 * @returns {string|null}
 */
function resolveImportTarget(relPath, specifier) {
    if (!specifier.startsWith('.')) return null;
    return path.posix.normalize(path.posix.join(path.posix.dirname(relPath), specifier));
}

/**
 * Import-direction boundary rules (3-layer architecture).
 *
 * @param {string} src
 * @param {string} relPath
 * @returns {Array<{severity: string, rule: string, line: number, message: string}>}
 */
function boundaryDiagnostics(src, relPath) {
    const isLayer3 = relPath.startsWith('app/') || relPath === 'scripts/cli.mjs';
    const isLayer2 = relPath.startsWith('src/workflow/');
    const isCore = relPath.startsWith('src/') && !isLayer2;
    if (!isLayer3 && !isLayer2 && !isCore) return [];
    const severity = BOUNDARY_STRICT ? 'error' : 'warning';
    const diags = [];
    for (const { specifier, line } of extractImportSpecifiers(src)) {
        const target = resolveImportTarget(relPath, specifier);
        if (!target) continue;
        if (isLayer3 && target.startsWith('src/') && !target.startsWith('src/workflow/')) {
            diags.push({ severity, rule: 'layer-boundary', line, message: `Layer 3 (${relPath}) must import only src/workflow/, not ${target}` });
        }
        if (isLayer2 && (target.startsWith('app/') || target.startsWith('scripts/'))) {
            diags.push({ severity, rule: 'layer-boundary', line, message: `Layer 2 (${relPath}) must not import ${target}` });
        }
        if (isCore && (target.startsWith('src/workflow/') || target.startsWith('app/'))) {
            diags.push({ severity, rule: 'layer-boundary', line, message: `Layer 1 (${relPath}) must not import ${target}` });
        }
    }
    return diags;
}

/** Lint one file's source. Returns [{ severity, rule, line, message }]. */
export function lintSource(src, relPath) {
    const layer = layerFor(relPath);
    const tokens = tokenize(src);
    const diagnostics = [];
    const add = (severity, rule, line, message) => diagnostics.push({ severity, rule, line, message });

    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        const next = tokens[i + 1];

        if (t.type === 'punct' && (t.value === '==' || t.value === '!=')) {
            // ESLint 'smart' eqeqeq allows == null / != null.
            if (tokens[i - 1]?.value === 'null' || tokens[i + 1]?.value === 'null') continue;
            add('error', 'eqeqeq', t.line, `Use '${t.value}=' instead of '${t.value}'`);
        }
        if (t.type === 'ident' && t.value === 'var') {
            add('error', 'no-var', t.line, "Use 'const' or 'let' instead of 'var'");
        }
        if (layer.name === 'src' && !relPath.endsWith('src/utils/logger.js')
            && t.type === 'ident' && t.value === 'console' && next?.value === '.') {
            add('error', 'no-console', t.line, 'Use the leveled logger instead of console.*');
        }
        if ((layer.name === 'src' || layer.name === 'app')
            && t.type === 'ident' && t.value === 'eval' && next?.value === '(') {
            add('error', 'no-eval', t.line, 'eval() is forbidden');
        }
        if ((layer.name === 'src' || layer.name === 'app')
            && t.type === 'ident' && t.value === 'new' && next?.type === 'ident' && next.value === 'Function') {
            add('error', 'no-new-function', t.line, 'new Function() is forbidden');
        }
        if ((layer.name === 'src' || layer.name === 'app')
            && t.type === 'ident' && t.value === 'Math' && next?.value === '.' && tokens[i + 2]?.value === 'random') {
            add('error', 'no-math-random', t.line, 'Math.random() is forbidden in src/ + app/; use crypto.getRandomValues');
        }
    }

    diagnostics.push(...unusedBindingDiagnostics(tokens, relPath));
    diagnostics.push(...boundaryDiagnostics(src, relPath));
    return diagnostics;
}

/**
 * Unused-binding pass over the token stream: flags import bindings
 * and top-level non-exported function declarations whose name never
 * occurs outside their own declaration. Property accesses
 * (`obj.name`) do not count as uses. Shadowing can mask a genuinely
 * unused import (false negative — safe direction); exported
 * functions are never flagged (externally visible).
 *
 * @param {Array<{type: string, value: string, line: number}>} tokens
 * @param {string} relPath
 * @returns {Array<{severity: string, rule: string, line: number, message: string}>}
 */
function unusedBindingDiagnostics(tokens, relPath) {
    const importBindingIndices = new Set();
    const bindings = []; // { name, line, rule, declIndex }
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.type === 'punct' && t.value === '{') depth++;
        else if (t.type === 'punct' && t.value === '}') depth--;
        if (depth !== 0 || t.type !== 'ident') continue;
        if (t.value === 'import' && tokens[i + 1]?.value !== '(' && tokens[i + 1]?.value !== '.') {
            let j = i + 1;
            let inBraces = false;
            while (j < tokens.length && tokens[j].value !== ';' && tokens[j].type !== 'string') {
                importBindingIndices.add(j);
                if (tokens[j].value === '{') inBraces = true;
                if (tokens[j].value === '}') inBraces = false;
                if (tokens[j].type === 'ident' && tokens[j].value !== 'from' && tokens[j].value !== 'as') {
                    const prev = tokens[j - 1];
                    const next = tokens[j + 1];
                    if (inBraces && (next?.value === ',' || next?.value === '}')) {
                        bindings.push({ name: tokens[j].value, line: tokens[j].line, rule: 'unused-import', declIndex: j });
                    }
                    if (!inBraces && (next?.value === ',' || next?.value === 'from')) {
                        const isNamespaceAlias = prev?.value === 'as' && tokens[j - 2]?.value === '*';
                        const isDefault = prev?.value === 'import';
                        if (isNamespaceAlias || isDefault) {
                            bindings.push({ name: tokens[j].value, line: tokens[j].line, rule: 'unused-import', declIndex: j });
                        }
                    }
                }
                j++;
            }
            i = j;
            continue;
        }
        if (t.value === 'function' && tokens[i - 1]?.value !== 'export' && tokens[i - 1]?.value !== 'async' && tokens[i - 1]?.value !== '(') {
            const nameTok = tokens[i + 1];
            // A preceding '(' marks a function expression (IIFE or
            // callback literal), invoked by construction; skip those.
            if (nameTok?.type === 'ident') {
                bindings.push({ name: nameTok.value, line: nameTok.line, rule: 'unused-function', declIndex: i + 1 });
            }
        }
    }
    const diags = [];
    for (const b of bindings) {
        let uses = 0;
        for (let k = 0; k < tokens.length; k++) {
            if (k === b.declIndex || importBindingIndices.has(k)) continue;
            const tk = tokens[k];
            // Property access (obj.name) does not count; a spread
            // argument (...name) does (the tokenizer emits '...' as
            // three '.' tokens, so require a lone dot).
            const isPropertyAccess = tokens[k - 1]?.value === '.' && tokens[k - 2]?.value !== '.';
            if (tk.type === 'ident' && tk.value === b.name && !isPropertyAccess) uses++;
        }
        if (uses === 0) {
            diags.push({
                severity: 'error', rule: b.rule, line: b.line,
                message: b.rule === 'unused-import'
                    ? `Imported binding '${b.name}' is never used`
                    : `Function '${b.name}' is declared but never called`
            });
        }
    }
    return diags;
}

function collectFiles(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = path.relative(ROOT, path.join(dir, entry.name)).replace(/\\/g, '/');
        if (IGNORES.some(p => rel.startsWith(p) || rel.includes(p))) continue;
        if (entry.isDirectory()) collectFiles(path.join(dir, entry.name), out);
        else if (FILE_EXTS.includes(path.extname(entry.name))) out.push(rel);
    }
    return out.sort();
}

function main() {
    const args = process.argv.slice(2).filter(a => !a.startsWith('-'));
    const files = args.length > 0
        ? args.map(a => a.replace(/\\/g, '/'))
        : collectFiles(ROOT);
    let errors = 0;
    for (const rel of files) {
        let src;
        try { src = fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
        catch { console.error(`lint: cannot read ${rel}`); errors++; continue; }
        for (const d of lintSource(src, rel)) {
            if (d.severity === 'error') errors++;
            console.log(`${rel}:${d.line}  ${d.severity}  ${d.rule}  ${d.message}`);
        }
    }
    console.log(`\nlint: ${errors} error(s) across ${files.length} file(s)`);
    process.exit(errors > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
