/**
 * Segment validator: parse and structurally check a mapper-produced
 * .agents/outline/segments/batch-NN.xml against a manifest batch.
 *
 * Zero-dependency. Reports { ok, errors, warnings, stats }.
 * Parser is quote-aware so raw '>' inside signature attributes is handled
 * correctly (e.g. arrow-function signatures `=>`).
 * Never mutates the segment or the sources.
 */

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { checkXml } from './xml-check.mjs';

const ALLOWED_KINDS = new Set(['export', 'internal', 'constant', 'class', 'async']);
const FORBIDDEN_TAGS = /<(?:code|pre|script|style|svg|table|hr|video|audio)\b/i;

/**
 * Extract top-level <tagName> blocks with quote-aware opening-tag scanning.
 * @param {string} xml source document
 * @param {string} tagName tag local-name to extract (case-insensitive)
 * @returns {Array<{opening:string, content:string, start:number}>}
 */
export function extractBlocks(xml, tagName) {
    const blocks = [];
    const openRe = new RegExp('<' + tagName + '\\b', 'gi');
    let m;
    while ((m = openRe.exec(xml)) !== null) {
        // Scan from after the tag name to the end of the opening tag, tracking quotes
        let i = m.index + m[0].length;
        let quote = null;
        for (; i < xml.length; i++) {
            const c = xml[i];
            if (quote) {
                if (c === quote) quote = null;
                continue;
            }
            if (c === '"' || c === "'") { quote = c; continue; }
            if (c === '>') break;
        }
        if (i >= xml.length) break; // unterminated opening tag — xml-check will flag it
        // Self-closing tag: no content and no closing tag
        const selfClosing = xml[i - 1] === '/';
        const opening = xml.slice(m.index + m[0].length, i);
        if (selfClosing) {
            blocks.push({ opening, content: '', start: m.index });
            openRe.lastIndex = i + 1;
            continue;
        }
        // Find the matching closing tag
        // Search the remainder slice: a non-global regex ignores lastIndex,
        // so matching in the remainder is the reliable way to find the close.
        const remainder = xml.slice(i + 1);
        const closeRe = new RegExp('</' + tagName + '\\s*>', 'i');
        const close = closeRe.exec(remainder);
        if (!close) break; // malformed — xml-check already flagged it
        const content = remainder.slice(0, close.index);
        blocks.push({ opening, content, start: m.index });
        openRe.lastIndex = i + 1 + close.index + close[0].length;
    }
    return blocks;
}

/**
 * Parse a raw opening-tag attribute string (e.g. ' name="a" kind="b"')
 * into an object. Values are entity-decoded; stops after the closing quote.
 * @param {string} opening attribute text (without the leading tag name)
 * @returns {{[key:string]: string}}
 */
export function attrMap(opening) {
    const attrs = {};
    const decode = (s) => s
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&gt;/g, '>')
        .replace(/&lt;/g, '<')
        .replace(/&amp;/g, '&');
    let i = 0;
    const len = opening.length;
    for (;;) {
        while (i < len && /\s/.test(opening[i])) i++;
        if (i >= len) break;
        const m = opening.slice(i).match(/^[A-Za-z_][\w.-]*/);
        if (!m) { i++; continue; }
        const name = m[0];
        i += name.length;
        while (i < len && /\s/.test(opening[i])) i++;
        if (opening[i] !== '=') { i++; continue; }
        i++;
        while (i < len && /\s/.test(opening[i])) i++;
        const quote = opening[i];
        if (quote !== '"' && quote !== "'") { i++; continue; }
        const endQ = opening.indexOf(quote, i + 1);
        const value = endQ === -1 ? opening.slice(i + 1) : opening.slice(i + 1, endQ);
        attrs[name] = decode(value);
        i = endQ === -1 ? len : endQ + 1;
    }
    return attrs;
}

function attrOf(opening, name) {
    const attrs = attrMap(String(opening ?? ''));
    return name in attrs ? attrs[name] : null;
}

function textOf(block, tagName) {
    const blocks = extractBlocks(String(block ?? ''), tagName);
    return blocks.length > 0 ? blocks[0].content.trim() : null;
}

function allBlocks(block, tagName) {
    return extractBlocks(String(block ?? ''), tagName);
}

/**
 * Collect the opening-tag names inside a content string (opening tags only).
 * Used to require structured children (no unknown or bare tags inside sections).
 * @param {string} content
 * @returns {string[]} tag names, lower-cased
 */
function tagNames(content) {
    const names = [];
    const re = /<([A-Za-z][\w.-]*)/g;
    let m;
    while ((m = re.exec(content)) !== null) names.push(m[1].toLowerCase());
    return names;
}

/**
 * True when the content contains prose outside the child elements.
 * @param {string} content
 * @param {string} childName
 */
function hasProseOutside(content, childName) {
    const stripped = content
        .replace(new RegExp('<' + childName + '\\b[^>]*>[\\s\\S]*?<\\/' + childName + '\\s*>', 'gi'), ' ')
        .replace(new RegExp('<' + childName + '\\b[^>]*/>', 'gi'), ' ')
        .replace(/<[^>]+>/g, ' ');
    return /\S/.test(stripped);
}

/**
 * Check a prose-only block (module-summary/description/algorithm/api-notes).
 * Returns the trimmed content, or null when missing; records errors.
 */
function proseBlock(content, tagName, prefix, errors) {
    const text = textOf(content, tagName);
    if (!(text || '').trim()) {
        errors.push(`${prefix}: <${tagName}> missing or empty`);
        return null;
    }
    const tags = tagNames(text);
    if (tags.length > 0) {
        errors.push(`${prefix}: <${tagName}> must be prose only (found <${tags[0]}>)`);
    }
    return text;
}

/**
 * Require a structured section whose children are <childName> elements:
 *  - children must exist (>= 1)
 *  - children must not contain other tags
 *  - bare prose outside children is rejected
 *  - each child must carry non-empty prose (unless nameOnly)
 *
 * @returns {Array<{opening:string, content:string}>} the child blocks
 */
function structuredSection(prefix, sectionName, childName, content, errors, { requireName = false, nameOnly = false, allowNone = false } = {}) {
    const allowed = new Set([childName]);
    if (allowNone) allowed.add('none');
    const tags = tagNames(content);
    for (const t of tags) {
        if (!allowed.has(t)) {
            errors.push(`${prefix}: <${sectionName}> may only contain <${childName}> elements (found <${t}>)`);
        }
    }
    const noneBlocks = allBlocks(content, 'none');
    const children = allBlocks(content, childName);
    if (allowNone && noneBlocks.length > 0 && children.length === 0) {
        // Honest empty list: a single self-closing <none/> and nothing else.
        if (noneBlocks.length !== 1 || noneBlocks[0].content.trim()) {
            errors.push(`${prefix}: <${sectionName}> must contain a single self-closing <none/> with no other content`);
        } else {
            for (const [k, v] of Object.entries(attrMap(noneBlocks[0].opening))) {
                if (v.trim() || k) errors.push(`${prefix}: <none/> must not carry attributes or prose`);
            }
            if (hasProseOutside(content, childName)) {
                errors.push(`${prefix}: <${sectionName}> contains bare prose outside <none/> — <none/> must stand alone`);
            }
        }
        return [];
    }
    if (noneBlocks.length > 0) {
        errors.push(`${prefix}: <${sectionName}>: <none/> may only appear alone — do not mix <none/> with <${childName}> elements`);
        return [];
    }
    const children2 = children;
    if (children2.length === 0) {
        errors.push(`${prefix}: <${sectionName}> must contain at least one <${childName}> element`);
        return [];
    }
    if (hasProseOutside(content, childName)) {
        errors.push(`${prefix}: <${sectionName}> contains bare prose — wrap each item in a <${childName}> element`);
    }
    for (const child of children2) {
        const childAttrs = attrMap(child.opening);
        if (requireName && !(childAttrs.name || '').trim()) {
            errors.push(`${prefix}: <${childName}> missing required name attribute`);
        }
        if (nameOnly) {
            if (child.content.trim()) {
                errors.push(`${prefix}: <${childName}> must not carry prose (expected self-closing <${childName} name="..."/>)`);
            }
        } else if (!child.content.trim()) {
            errors.push(`${prefix}: empty <${childName}> element`);
        }
    }
    return children;
}

/**
 * Extract all top-level <file> blocks from a <segments> document.
 * @param {string} xml raw segment XML
 * @returns {Array<{openingAttrs:string, content:string}>}
 */
function fileBlocks(xml) {
    return extractBlocks(xml, 'file').map((b) => ({ openingAttrs: b.opening, content: b.content }));
}

/**
 * Extract top-level <segments> block content (or treat the document as bare
 * <file> blocks if no <segments> wrapper exists).
 * @param {string} xml
 */
function segments(xml) {
    const blocks = extractBlocks(xml, 'segments');
    return blocks.length > 0 ? blocks[0].content : xml;
}

/**
 * Validate a segment file against a manifest batch.
 * @param {object} args
 * @param {string} args.root absolute project root
 * @param {string} args.segmentPath relative path of the segment inside the project
 * @param {object} args.manifest manifest from partition.mjs
 * @param {object} args.batch manifest batch object ({ id, layer, files: [...] })
 * @returns {{ok: boolean, errors: string[], warnings: string[], stats: object}}
 */
export function validateSegment({ root, segmentPath, manifest, batch }) {
    const errors = [];
    const warnings = [];
    const stats = { files: 0, functions: 0, exports: 0 };

    if (!batch) {
        return { ok: false, errors: [`Batch not found in manifest: ${segmentPath}`], warnings, stats };
    }

    let xml;
    try {
        xml = readFileSync(path.join(root, segmentPath), 'utf8');
    } catch (e) {
        return { ok: false, errors: [`Segment file unreadable: ${e.message}`], warnings, stats };
    }

    // 1. Well-formedness + escaping
    const xmlCheck = checkXml(xml);
    for (const e of xmlCheck.errors) {
        errors.push(`XML: ${e.message} (line ${e.line}, col ${e.column})`);
    }
    if (xmlCheck.errors.length > 0) {
        // Hard stop on structural breakage; further checks are meaningless
        return { ok: false, errors, warnings, stats };
    }

    // 2. Forbidden raw-code tags
    if (FORBIDDEN_TAGS.test(xml)) {
        errors.push('segment contains a raw-code/markup tag (<code>/<pre>/<script>/...) — prose only');
    }

    const expected = batch.files || [];
    const expectedByName = new Map(expected.map((f) => [f.relPath.split('/').pop(), f]));

    const body = segments(xml);
    const fileBlocksList = fileBlocks(body);

    // 3. Root element must be <segments> with file children
    const rootMatch = xml.match(/<(\w[\w.-]*)\b[^>]*>/);
    if (!rootMatch) errors.push('no root element found');
    else if (rootMatch[1].toLowerCase() !== 'segments') {
        errors.push(`root element must be <segments> (found <${rootMatch[1]}>)`);
    }

    // 4. Extra <file> elements not in the batch
    const seenFiles = new Set();
    for (const block of fileBlocksList) {
        const attrs = attrMap(block.openingAttrs);
        const name = attrs.name;
        if (!name) {
            errors.push('<file> element missing name attribute');
            continue;
        }
        if (seenFiles.has(name)) {
            errors.push(`duplicate <file name="${name}"> in segment`);
            continue;
        }
        seenFiles.add(name);
        if (!expectedByName.has(name)) {
            errors.push(`segment contains <file name="${name}"> which is not in batch ${batch.id}`);
        }
        stats.files++;
    }

    // 5. Missing files
    for (const f of expected) {
        const shortName = f.relPath.split('/').pop();
        if (!seenFiles.has(shortName)) {
            errors.push(`missing <file name="${shortName}"> for ${f.relPath}`);
        }
    }

    // 6. Per-file structural validation
    for (const block of fileBlocksList) {
        const attrs = attrMap(block.openingAttrs);
        const name = attrs.name;
        const file = expectedByName.get(name);
        if (!file) continue; // already reported as extra

        const prefix = `file ${name}`;

        // path attribute must resolve to the expected source file
        const pathAttr = attrs.path;
        if (!pathAttr) {
            errors.push(`${prefix}: missing required path attribute`);
        } else if (pathAttr.replace(/\\/g, '/') !== file.relPath.replace(/\\/g, '/')) {
            errors.push(`${prefix}: path "${pathAttr}" does not match expected "${file.relPath}"`);
        }

        // Assembly-only attributes must not be written by the mapper
        if (attrs.loc !== undefined) {
            warnings.push(`${prefix}: <file> carries "loc" attribute — loc is computed by the assembler, not the mapper`);
        }

        // module-summary (prose only)
        proseBlock(block.content, 'module-summary', prefix, errors);

        // imports section (present; children must be <import>)
        const importsContent = textOf(block.content, 'imports');
        if (importsContent === null) {
            errors.push(`${prefix}: <imports> section missing`);
        } else {
            for (const imp of allBlocks(importsContent, 'import')) {
                const impAttrs = attrMap(imp.opening);
                if (!(impAttrs.from || '').trim()) {
                    errors.push(`${prefix}: <import> missing required from attribute`);
                }
                if (!imp.content.trim()) {
                    errors.push(`${prefix}: <import> missing named-import prose`);
                }
            }
            for (const tag of tagNames(importsContent)) {
                if (tag !== 'import') {
                    errors.push(`${prefix}: <imports> may only contain <import> elements (found <${tag}>)`);
                }
            }
        }

        // variables (structured children — prose per variable)
        const variablesContent = textOf(block.content, 'variables');
        if (variablesContent === null) {
            errors.push(`${prefix}: <variables> section missing`);
        } else {
            structuredSection(prefix, 'variables', 'variable', variablesContent, errors, { requireName: true, allowNone: true });
        }

        // functions wrapper
        const functionsBlocks = allBlocks(block.content, 'functions');
        if (functionsBlocks.length === 0) {
            errors.push(`${prefix}: <functions> section missing`);
        }
        const functionBlocks = allBlocks(block.content, 'function');
        if (functionBlocks.length === 0) {
            errors.push(`${prefix}: <functions> section has no <function> elements`);
        }

        const functionNames = new Set();
        for (const fn of functionBlocks) {
            const fnAttrs = attrMap(fn.opening);
            const fname = fnAttrs.name;
            const kind = fnAttrs.kind;
            const signature = fnAttrs.signature;
            const returns = fnAttrs.returns;
            const fprefix = `${prefix} function "${fname ?? '?'}"`;

            if (!fname) { errors.push(`${prefix}: <function> missing name`); continue; }
            functionNames.add(fname);
            stats.functions++;

            if (fnAttrs.line !== undefined) {
                warnings.push(`${fprefix}: <function> carries "line" attribute — line is computed by the assembler, not the mapper`);
            }
            if (!kind || !ALLOWED_KINDS.has(kind)) {
                errors.push(`${fprefix}: kind must be one of ${[...ALLOWED_KINDS].join('|')} (got "${kind}")`);
            }
            if (!signature || !signature.trim()) {
                errors.push(`${fprefix}: missing or empty signature`);
            } else if (/[\r\n]/.test(signature)) {
                errors.push(`${fprefix}: signature must be single-line (contains raw newline)`);
            }
            if (!returns || !returns.trim()) {
                errors.push(`${fprefix}: missing or empty returns`);
            }
            proseBlock(fn.content, 'description', fprefix, errors);
            proseBlock(fn.content, 'algorithm', fprefix, errors);
            proseBlock(fn.content, 'api-notes', fprefix, errors);

            const internalVariablesContent = textOf(fn.content, 'internal-variables');
            if (internalVariablesContent === null) {
                errors.push(`${fprefix}: <internal-variables> missing`);
            } else {
                structuredSection(fprefix, 'internal-variables', 'variable', internalVariablesContent, errors, { requireName: true, allowNone: true });
            }
        }

        // invariants (structured children — prose per invariant)
        const invariantsContent = textOf(block.content, 'invariants');
        if (invariantsContent === null) {
            errors.push(`${prefix}: <invariants> section missing`);
        } else {
            structuredSection(prefix, 'invariants', 'invariant', invariantsContent, errors);
        }

        // exports (structured children — name-only, no prose)
        const exportsContent = textOf(block.content, 'exports');
        const exportNames = new Set();
        if (exportsContent === null) {
            errors.push(`${prefix}: <exports> section missing`);
        } else {
            for (const exp of structuredSection(prefix, 'exports', 'export', exportsContent, errors, { requireName: true, nameOnly: true, allowNone: true })) {
                const a = attrMap(exp.opening);
                if (a.name) exportNames.add(a.name);
            }
        }

        // 7. Exports must appear as <function name="..."> elements or stand-alone
        //    <export name="..."/> elements (required for barrels)
        const expectedExports = file.exports || [];
        stats.exports += expectedExports.length;
        for (const expName of expectedExports) {
            const inFunctions = functionNames.has(expName);
            const inExports = exportNames.has(expName);
            if (!inFunctions && !inExports) {
                errors.push(`${prefix}: exported "${expName}" appears neither as <function> nor as <export>`);
            } else if (file.isBarrel || !inFunctions) {
                if (!inFunctions) warnings.push(`${prefix}: exported "${expName}" documented via <export> only, not as <function>${file.isBarrel ? ' (barrel)' : ''}`);
            }
        }

        // 8. Barrel files: at least one <function> (the barrel itself) is required
        if (file.isBarrel && functionBlocks.length === 0) {
            errors.push(`${prefix}: barrel file requires at least one <function> element`);
        }
    }

    return { ok: errors.length === 0, errors, warnings, stats };
}
