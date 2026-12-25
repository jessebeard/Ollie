/**
 * Shared fact helpers for the detailed-outline tooling.
 *
 * Single source of truth for partition/validate/assemble:
 *  - parseOutlineXml(): src/specs/outline.xml -> structured file entries
 *  - diskSrcFiles(): every .js file under src/ (for drift checking)
 *  - fileFacts(): per-file LOC, exports, sha256
 *  - extractExports(): named-export extraction from source text
 *
 * Scripts resolve the project root by walking up from this file to the
 * nearest package.json, so they work from any cwd.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Walk up from this module's directory to the nearest package.json.
 * @returns {string} absolute project root
 */
export function findProjectRoot() {
    let dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    for (;;) {
        if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) throw new Error('Could not find package.json above ' + dir);
        dir = parent;
    }
}

/**
 * Parse an outline.xml document into file entries with their directory stack.
 * Hand-rolled (no XML parser dependency). Only <directory> and <file> tags
 * are interpreted; every other tag is ignored.
 *
 * @param {string} xmlText full outline.xml content
 * @returns {Array<{name:string, relPath:string, description:string, dir:string, layer:string, line:number}>}
 */
export function parseOutlineXml(xmlText) {
    const files = [];
    const dirStack = [];
    const tagRe = /<(\/?)(directory|file)\b([^>]*?)(\/?)>/g;
    let m;
    while ((m = tagRe.exec(xmlText)) !== null) {
        const leadingSlash = m[1];
        const tag = m[2];
        const attrs = m[3];
        const selfClosing = m[4] === '/';
        if (tag === 'directory') {
            if (leadingSlash === '/') {
                dirStack.pop();
                continue;
            }
            if (selfClosing) continue; // empty self-closed directory: nothing to record
            const name = (attrs.match(/name="([^"]*)"/) || [])[1] ?? '';
            dirStack.push(name);
        } else if (tag === 'file') {
            const name = (attrs.match(/name="([^"]*)"/) || [])[1] ?? '';
            const description = (attrs.match(/description="([^"]*)"/) || [])[1] ?? '';
            const dirs = [...dirStack];
            const relPath = 'src/' + dirs.join('/') + (dirs.length ? '/' : '') + name;
            files.push({
                name,
                relPath,
                description,
                dir: dirs.join('/'),
                layer: dirs[0] ?? '',
                line: xmlText.slice(0, m.index).split(/\r?\n/).length,
            });
        }
    }
    return files;
}

/**
 * Every .js file under src/, relative POSIX paths, sorted.
 * @param {string} root project root
 * @returns {string[]}
 */
export function diskSrcFiles(root) {
    const out = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js')) out.push(full);
        }
    };
    walk(path.join(root, 'src'));
    return out.map((f) => path.relative(root, f).replace(/\\/g, '/')).sort();
}

/**
 * Extract named export names from source text.
 * Handles: export function/class/const/let/var <name>, grouped export { a, b as c },
 * default export function/class <name>, and default exports without a name.
 * Barrel files (export * / export { ... } from './x.js') yield the aliased names.
 *
 * @param {string} text source text
 * @returns {string[]} sorted unique names
 */
export function extractExports(text) {
    const names = new Set();
    for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
        names.add(m[1]);
    }
    for (const m of text.matchAll(/^export\s*\{([^}]+)\}/gm)) {
        for (const piece of m[1].split(',')) {
            const trimmed = piece.trim();
            if (!trimmed || trimmed === 'default' || trimmed.startsWith('default,')) continue;
            const alias = trimmed.match(/\bas\s+([A-Za-z_$][\w$]*)/);
            if (alias) names.add(alias[1]);
            else names.add(trimmed.split(/\s+/)[0]);
        }
    }
    for (const m of text.matchAll(/^export\s+default\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/gm)) {
        names.add(m[1]);
    }
    return [...names].sort();
}

/**
 * Per-file facts: LOC, exports, sha256.
 * @param {string} root project root
 * @param {string} relPath src-relative POSIX path
 * @returns {{relPath:string, abs:string, loc:number, exports:string[], sha256:string}}
 */
export function fileFacts(root, relPath) {
    const abs = path.join(root, relPath);
    const buffer = fs.readFileSync(abs);
    const text = buffer.toString('utf8');
    return {
        relPath,
        abs,
        loc: text.split(/\r?\n/).length,
        exports: relPath.endsWith('.js') ? extractExports(text) : [],
        // Hash line-ending-normalized content (CRLF -> LF) so the hash
        // matches regardless of the checkout's autocrlf setting (Windows
        // CRLF vs Linux LF). assemble.mjs's freshness check normalizes
        // identically.
        sha256: crypto.createHash('sha256').update(buffer.toString('utf8').replace(/\r\n/g, '\n'), 'utf8').digest('hex'),
    };
}

/**
 * Load the outline file list with per-file facts.
 * @param {string} root project root
 * @param {string} [xmlPath] outline path (default src/specs/outline.xml)
 */
/**
 * @param {string} root
 * @param {string} [xmlPath]
 * @returns {{xmlPath: string, files: Array<{name:string, relPath:string, description:string, dir:string, layer:string, line:number, loc:number, exports:string[], sha256:string, isBarrel?: boolean}>, errors: Array<{relPath:string, kind:string}>}}
 */
export function loadOutline(root, xmlPath) {
    const xmlFile = xmlPath ?? path.join(root, 'src/specs/outline.xml');
    const xmlText = fs.readFileSync(xmlFile, 'utf8');
    const entries = parseOutlineXml(xmlText);
    const files = [];
    const errors = [];
    for (const entry of entries) {
        const abs = path.join(root, entry.relPath);
        if (!fs.existsSync(abs)) {
            errors.push({ relPath: entry.relPath, kind: 'missing-on-disk' });
            continue;
        }
        const facts = fileFacts(root, entry.relPath);
        files.push({ ...entry, ...facts });
    }
    // disk files missing from the outline
    const outlined = new Set(entries.map((e) => e.relPath));
    for (const diskRel of diskSrcFiles(root)) {
        if (!outlined.has(diskRel)) errors.push({ relPath: diskRel, kind: 'not-in-outline' });
    }
    return { xmlPath: xmlFile, files, errors };
}
