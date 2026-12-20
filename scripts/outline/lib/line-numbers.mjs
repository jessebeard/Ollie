/**
 * line-numbers.mjs — compute and inject source line numbers into assembled XML.
 *
 * Line numbers are assembly-time derived (never hand-written by mappers):
 *   - <file> elements carry loc="N" with the source line count.
 *   - <function> elements carry line="N" with the 1-based declaration line.
 *
 * Zero-dependency by design. Never mutates the sources.
 */

import fs from 'node:fs';
import path from 'node:path';
import { attrMap } from './segment-validator.mjs';

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Return every 1-based line in the source that plausibly declares the given
 * identifier, in file order. Used for the <function line="N"> attribute.
 *
 * Detection patterns (line-start anchored):
 *   - export function/class/default (module-level declarations)
 *   - plain module/inner function declaration
 *   - class method/constructor ("async"/"static"/"get"/"set" modifiers allowed)
 *   - class declaration (module-level)
 *   - export/plain const/let/var declaration
 *   - class field / arrow property declaration ("name = ...", "name: ...")
 *
 * @param {string} sourceText full source of the file
 * @param {string} name identifier name
 * @returns {number[]} sorted ascending, deduplicated 1-based lines
 */
export function resolveFunctionLines(sourceText, name) {
    const lines = sourceText.split(/\r?\n/);
    // Class-member names are documented with the class prefix (e.g.
    // "WorkerPool._runTaskOnWorker" or "Blake2b.constructor"). Resolve the
    // basename and scope the search to the class's declaration so a member
    // name cannot collide with a module-level identifier of the same shape.
    const dotted = name.includes('.');
    const className = dotted ? name.slice(0, name.indexOf('.')) : null;
    const base = dotted ? name.slice(name.indexOf('.') + 1) : name;
    const esc = escRe(base);

    const classPattern = className === null ? null
        : new RegExp(`^\\s*(?:export\\s+)?(?:abstract\\s+|declare\\s+)?class\\s+${escRe(className)}\\b`);
    const classIdx = classPattern === null ? 0 : lines.findIndex((l) => classPattern.test(l));
    const searchFrom = classIdx === -1 ? 0 : classIdx + 1;

    const patterns = [
        new RegExp(`^\\s*export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|class)\\s+${esc}\\b`),
        new RegExp(`^\\s*(?:async\\s+)?function\\s*\\*\\s+${esc}\\b`),
        new RegExp(`^\\s*(?:async\\s+)?function\\s+${esc}\\b`),
        new RegExp(`^\\s*(?:async\\s+|static\\s+|get\\s+|set\\s+)*${esc}\\s*\\(`),
        new RegExp(`^\\s*(?:export\\s+)?(?:abstract\\s+|declare\\s+)?class\\s+${esc}\\b`),
        new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*[=:(]`),
        new RegExp(`^\\s*${esc}\\s*[=:]`),
        new RegExp(`^\\s*static\\s+${esc}\\s*[=:(]`),
        new RegExp(`^\\s*\\(\\s*function\\s*\\*?\\s+${esc}\\b`),
    ];
    const found = new Set();
    for (let i = searchFrom; i < lines.length; i++) {
        for (const p of patterns) {
            if (p.test(lines[i])) {
                found.add(i + 1);
                break;
            }
        }
    }
    return [...found].sort((a, b) => a - b);
}

/**
 * Inject loc="N" into every <file> opening tag and line="N" into every
 * <function> opening tag in the segment content (already unwrapped from
 * <segments>). Returns the rewritten text.
 *
 * Honest behavior: if a function name cannot be resolved to a declaration
 * line, the line attribute is omitted and a warning is recorded. Duplicate
 * names (e.g. one <function> per class constructor) are matched in source
 * order: the i-th <function name="X"> element receives the i-th declaration.
 *
 * @param {string} inner segment content (between <segments> and </segments>)
 * @param {string} root absolute project root
 * @param {string[]} [warnings=[]] caller-held warnings, appended with failures
 * @returns {string} rewritten content
 */
export function injectLineNumbers(inner, root, warnings = []) {
    let out = '';
    let i = 0;
    const n = inner.length;
    while (i < n) {
        const m = /<file\b/.exec(inner.slice(i));
        if (!m) {
            out += inner.slice(i);
            break;
        }
        const fileStart = i + m.index;
        out += inner.slice(i, fileStart);

        // Scan end of the <file> opening tag (quote-aware)
        let j = fileStart + '<file'.length;
        let quote = null;
        for (; j < n; j++) {
            const c = inner[j];
            if (quote) {
                if (c === quote) quote = null;
                continue;
            }
            if (c === '"' || c === "'") { quote = c; continue; }
            if (c === '>') break;
        }
        if (j >= n) {
            out += inner.slice(fileStart);
            return out;
        }

        const rawTag = inner.slice(fileStart, j + 1);
        const rawAttrBody = inner.slice(fileStart + '<file'.length, j);
        const attrs = attrMap(rawAttrBody);
        const relPath = attrs.path ? attrs.path.replace(/\\/g, '/') : null;
        const fname = attrs.name || '?';

        let source = null;
        let loc = null;
        if (relPath) {
            try {
                source = fs.readFileSync(path.join(root, relPath), 'utf8');
                loc = source.split(/\r?\n/).length;
            } catch (e) {
                warnings.push(`<file name="${fname}">: unreadable source ${relPath} (${e.message})`);
            }
        }

        const selfClosing = rawTag.endsWith('/>');
        let newTag = rawTag;
        if (loc !== null && !attrs.loc) {
            const body = rawAttrBody.replace(/\s+$/, '').replace(/\/$/, '');
            newTag = selfClosing
                ? '<file' + body + ` loc="${loc}"/>`
                : '<file' + body + ` loc="${loc}">`;
        }
        out += newTag;

        if (selfClosing) {
            i = j + 1;
            continue;
        }

        // Find the matching </file> — <file> never nests.
        const close = inner.indexOf('</file>', j + 1);
        if (close === -1) {
            out += inner.slice(j + 1);
            return out;
        }
        const body = inner.slice(j + 1, close);
        out += processFunctions(body, source, relPath, fname, warnings);
        out += '</file>';
        i = close + '</file>'.length;
    }
    return out;
}

/**
 * Rewrite the <function> opening tags in a file body, adding line="N".
 * Duplicate names are matched in source order: the k-th <function name="X">
 * element receives the k-th declaration line of X in the file.
 */
function processFunctions(body, source, relPath, fname, warnings) {
    if (!source) return body;
    let out = '';
    let i = 0;
    const n = body.length;
    const seen = new Map(); // fnName -> occurrence index (0-based)
    while (i < n) {
        const m = /<function\b/.exec(body.slice(i));
        if (!m) {
            out += body.slice(i);
            break;
        }
        const fnStart = i + m.index;
        out += body.slice(i, fnStart);

        let j = fnStart + '<function'.length;
        let quote = null;
        for (; j < n; j++) {
            const c = body[j];
            if (quote) {
                if (c === quote) quote = null;
                continue;
            }
            if (c === '"' || c === "'") { quote = c; continue; }
            if (c === '>') break;
        }
        if (j >= n) {
            out += body.slice(fnStart);
            break;
        }
        const selfClosing = body[j - 1] === '/';
        const rawAttrBody = body.slice(fnStart + '<function'.length, j);
        const attrs = attrMap(rawAttrBody);
        const fnName = attrs.name;

        let newRawTag = body.slice(fnStart, j + 1);
        if (fnName && !attrs.line) {
            const occurrence = (seen.get(fnName) ?? 0);
            seen.set(fnName, occurrence + 1);
            const lines = resolveFunctionLines(source, fnName);
            const line = lines[occurrence];
            if (lines.length === 0) {
                warnings.push(`function "${fnName}" (file ${fname}): no declaration line found in ${relPath}`);
            } else if (!line) {
                warnings.push(`function "${fnName}" (file ${fname}): no declaration line for occurrence ${occurrence + 1} in ${relPath}`);
            } else {
                const cleanBody = rawAttrBody
                    .replace(/\s+$/, '')
                    .replace(/\/$/, '');
                newRawTag = selfClosing
                    ? `<function${cleanBody} line="${line}"/>`
                    : `<function${cleanBody} line="${line}">`;
            }
        }
        out += newRawTag;
        i = j + 1;
    }
    return out;
}
