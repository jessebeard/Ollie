/**
 * Hand-rolled XML well-formedness and escaping checker.
 *
 * Zero-dependency by design: the tooling must run in the same Node process
 * as the scripts, so we do not pull in an XML parser. What this checks:
 *   - well-formed tag structure (balanced, single root, no text outside root)
 *   - attributes quoted with matching quotes, no raw '<' inside attribute values
 *   - unescaped raw '<'/'&' outside tags (text and attribute values)
 *   - single-line tag attributes (signature discipline for the schema)
 *   - well-formed comment/CDATA/PI/declaration syntax
 *
 * @param {string} text XML document text
 * @returns {{ok: boolean, errors: Array<{pos:number, line:number, column:number, message:string}>}}
 */

/**
 * Convert a 0-based offset into 1-based {line, column} within a text.
 * @param {string} text
 * @param {number} pos
 */
function positionOf(text, pos) {
    let line = 1;
    let col = 1;
    for (let i = 0; i < pos; i++) {
        if (text[i] === '\n') { line++; col = 1; }
        else col++;
    }
    return { line, column: col };
}

/**
 * @param {string} text
 * @returns {{ok: boolean, errors: Array<{pos:number, line:number, column:number, message:string}>}}
 */
export function checkXml(text) {
    const errors = [];
    const n = text.length;
    const stack = [];          // tag names currently open
    let rootName = null;       // name of the root element once seen
    let rootClosed = false;    // root has been closed; only whitespace/comments/PIs allowed after
    let i = 0;

    const err = (pos, message) => {
        const { line, column } = positionOf(text, pos);
        errors.push({ pos, line, column, message });
    };

    while (i < n) {
        const c = text[i];

        // Text outside any tag: if the root has closed, only whitespace may follow
        if (c !== '<' && rootClosed) {
            let j = i;
            while (j < n && text[j] !== '<') j++;
            if (/S/.test(text.slice(i, j))) {
                err(i, `text outside root element (only whitespace allowed after </${rootName}>)`);
            }
            i = j;
            continue;
        }
        // Text outside any tag: '&' must be an entity, '<' handled below
        if (c === '&') {
            const m = text.slice(i).match(/^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/);
            if (!m) { err(i, 'unescaped ampersand in text'); i++; continue; }
            i += m[0].length;
            continue;
        }
        if (c !== '<') { i++; continue; }

        // Comments
        if (text.startsWith('<!--', i)) {
            const end = text.indexOf('-->', i + 4);
            if (end === -1) { err(i, 'unterminated comment'); break; }
            i = end + 3;
            continue;
        }
        // CDATA
        if (text.startsWith('<![CDATA[', i)) {
            const end = text.indexOf(']]>', i + 9);
            if (end === -1) { err(i, 'unterminated CDATA section'); break; }
            i = end + 3;
            continue;
        }
        // Processing instructions
        if (text.startsWith('<?', i)) {
            const end = text.indexOf('?>', i + 2);
            if (end === -1) { err(i, 'unterminated processing instruction'); break; }
            i = end + 2;
            continue;
        }
        // Declarations (<!DOCTYPE ...>, <!ENTITY ...>) — not expected in our generated XML
        if (text.startsWith('<!', i)) {
            const end = text.indexOf('>', i);
            if (end === -1) { err(i, 'unterminated declaration'); break; }
            i = end + 1;
            continue;
        }

        // Tag
        const tagStart = i;
        const m = text.slice(i).match(/^<(\/?)([A-Za-z][\w.-]*)/);
        if (!m) { err(i, 'malformed tag'); i++; continue; }
        const closing = m[1] === '/';
        const name = m[2];
        i += m[0].length;

        if (closing) {
            // Match against the open stack
            const top = stack.pop();
            if (top === undefined) {
                err(tagStart, `unmatched closing tag </${name}> (stack is empty)`);
            } else if (top !== name) {
                err(tagStart, `mismatched closing tag </${name}> (expected </${top}>)`);
            }
            // After the root closes, only whitespace/comments/PIs may follow
            if (rootName !== null && stack.length === 0) rootClosed = true;
            // Skip whitespace between the tag and the next token
            while (i < n && /\s/.test(text[i])) i++;
            continue;
        }

        // Opening tag: parse attributes
        let selfClosing = false;
        const attrs = [];
        let ok = true;
        for (;;) {
            while (i < n && /\s/.test(text[i])) i++;
            if (i >= n) { err(i, `unterminated tag <${name}>`); ok = false; break; }
            if (text[i] === '>') { i++; break; }
            if (text[i] === '/' && text[i + 1] === '>') { selfClosing = true; i += 2; break; }
            if (text[i] === '>' || text[i] === '/') { err(i, 'malformed tag: stray character'); ok = false; i++; break; }
            // Attribute name
            const attrM = text.slice(i).match(/^[A-Za-z_][\w.-]*/);
            if (!attrM) { err(i, `unexpected character '${text[i]}' inside tag <${name}>`); ok = false; i++; break; }
            const attrName = attrM[0];
            i += attrName.length;
            while (i < n && /\s/.test(text[i])) i++;
            let attrValue = null;
            if (text[i] === '=') {
                i++;
                while (i < n && /\s/.test(text[i])) i++;
                const quote = text[i];
                if (quote !== '"' && quote !== "'") {
                    err(i, `unquoted attribute value for '${attrName}'`);
                    ok = false;
                    // Recover: skip to next attribute-ish token
                    while (i < n && text[i] !== '>' && text[i] !== '/') i++;
                    break;
                }
                const endQ = text.indexOf(quote, i + 1);
                if (endQ === -1) { err(i, `unterminated attribute value for '${attrName}'`); ok = false; break; }
                const rawValue = text.slice(i + 1, endQ);
                if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(rawValue)) {
                    err(i, `unescaped ampersand in attribute '${attrName}'`);
                    ok = false;
                }
                if (rawValue.includes('<')) {
                    err(i, `raw '<' in attribute '${attrName}'`);
                    ok = false;
                }
                if (/[\r\n]/.test(rawValue)) {
                    err(i, `raw newline in single-line attribute '${attrName}'`);
                    ok = false;
                }
                attrValue = rawValue;
                i = endQ + 1;
            } else {
                // Bare attribute with no value — allowed but pointless; flag it
                err(i, `bare attribute '${attrName}' (quote it)`);
                ok = false;
                break;
            }
            attrs.push({ name: attrName, value: attrValue });
        }
        if (!ok) {
            // Recovery: resync to the next tag boundary
            const next = text.slice(i).search(/</);
            i = next === -1 ? n : i + next;
            continue;
        }

        if (!selfClosing) {
            if (rootName === null) {
                rootName = name;
            } else if (stack.length === 0 && rootClosed) {
                err(tagStart, `unexpected root-level element <${name}> after root closed`);
            }
            stack.push(name);
        } else {
            // Self-closing: root may be this element; root is complete
            if (rootName === null) rootName = name;
            if (rootName === name && stack.length === 0) rootClosed = true;
        }
    }

    // End-of-document checks
    if (rootName === null) err(0, 'no root element found');
    if (stack.length > 0) err(0, `unclosed tag <${stack[stack.length - 1]}>`);

    // Whitespace-only text allowed between the root's children; anywhere else
    // (e.g. text outside the root) should have been reported above.

    return { ok: errors.length === 0, errors };
}
