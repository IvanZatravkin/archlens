'use strict';

function stripAttributeComments(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
        if (text[i] === '/' && text[i + 1] === '*') {
            let depth = 1;
            out += '  ';
            i += 2;
            while (i < text.length && depth > 0) {
                if (text[i] === '/' && text[i + 1] === '*') {
                    depth++;
                    out += '  ';
                    i += 2;
                } else if (text[i] === '*' && text[i + 1] === '/') {
                    depth--;
                    out += '  ';
                    i += 2;
                } else {
                    out += text[i] === '\n' ? '\n' : ' ';
                    i++;
                }
            }
            continue;
        }
        if (text[i] === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') {
                out += ' ';
                i++;
            }
            continue;
        }
        if (text[i] === 'r' && (text[i + 1] === '#' || text[i + 1] === '"')) {
            let hashes = 0;
            let j = i + 1;
            while (text[j] === '#') {
                hashes++;
                j++;
            }
            if (text[j] === '"') {
                const close = '"' + '#'.repeat(hashes);
                const end = text.indexOf(close, j + 1);
                if (end !== -1) {
                    out += text.slice(i, end + close.length);
                    i = end + close.length;
                    continue;
                }
            }
        }
        if (text[i] === '"') {
            let j = i + 1;
            while (j < text.length) {
                if (text[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (text[j] === '"') {
                    j++;
                    break;
                }
                j++;
            }
            out += text.slice(i, j);
            i = j;
            continue;
        }
        out += text[i++];
    }
    return out;
}

function parseAttributeInner(text) {
    const trimmed = text.trim();
    const start = trimmed.startsWith('#![') ? 3 : trimmed.startsWith('#[') ? 2 : -1;
    if (start === -1 || !trimmed.endsWith(']')) return undefined;
    return stripAttributeComments(trimmed.slice(start, -1)).trim();
}

function splitTopLevelArgs(text) {
    const args = [];
    let current = '';
    let depth = 0;
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === 'r' && (text[i + 1] === '#' || text[i + 1] === '"')) {
            let hashes = 0;
            let j = i + 1;
            while (text[j] === '#') {
                hashes++;
                j++;
            }
            if (text[j] === '"') {
                const close = '"' + '#'.repeat(hashes);
                const end = text.indexOf(close, j + 1);
                if (end !== -1) {
                    current += text.slice(i, end + close.length);
                    i = end + close.length;
                    continue;
                }
            }
        }
        if (ch === '"') {
            let j = i + 1;
            while (j < text.length) {
                if (text[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (text[j] === '"') {
                    j++;
                    break;
                }
                j++;
            }
            current += text.slice(i, j);
            i = j;
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth--;
        if (ch === ',' && depth === 0) {
            if (current.trim()) args.push(current.trim());
            current = '';
            i++;
            continue;
        }
        current += ch;
        i++;
    }
    if (current.trim()) args.push(current.trim());
    return args;
}

function decodeRustString(literal) {
    const trimmed = literal.trim();
    const raw = /^r(#*)"([\s\S]*)"\1$/.exec(trimmed);
    if (raw) return raw[2];
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return trimmed
            .slice(1, -1)
            .replace(/\\(["'\\nrt0])/g, (_, ch) =>
                ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch === '0' ? '\0' : ch,
            );
    }
    return undefined;
}

function extractPathAttribute(text) {
    const inner = parseAttributeInner(text);
    if (!inner) return undefined;
    const direct = /^path\s*=\s*(r(#*)"[\s\S]*"\2|"(?:\\.|[^"\\])*")$/.exec(inner);
    if (direct) return decodeRustString(direct[1]);
    const cfgAttr = /^cfg_attr\s*\(([\s\S]*)\)$/.exec(inner);
    if (!cfgAttr) return undefined;
    const args = splitTopLevelArgs(cfgAttr[1]);
    for (let i = 1; i < args.length; i++) {
        const nested = /^path\s*=\s*(r(#*)"[\s\S]*"\2|"(?:\\.|[^"\\])*")$/.exec(args[i]);
        if (nested) return decodeRustString(nested[1]);
        if (/^cfg_attr\s*\(/.test(args[i])) {
            const deep = extractPathAttribute('#[' + args[i] + ']');
            if (deep !== undefined) return deep;
        }
    }
    return undefined;
}

function parseLintCalls(inner) {
    const calls = [];
    if (!inner) return calls;
    const direct = /^(expect|allow)\s*\(([\s\S]*)\)$/.exec(inner);
    if (direct) {
        const args = splitTopLevelArgs(direct[2]);
        const lints = [];
        let reason;
        for (const arg of args) {
            const reasonMatch = /^reason\s*=\s*(r(#*)"[\s\S]*"\2|"(?:\\.|[^"\\])*")$/.exec(arg);
            if (reasonMatch) reason = decodeRustString(reasonMatch[1]);
            else lints.push(arg.replace(/\s+/g, ''));
        }
        calls.push({ directive: direct[1], lints, reason });
        return calls;
    }
    const cfgAttr = /^cfg_attr\s*\(([\s\S]*)\)$/.exec(inner);
    if (cfgAttr) {
        const args = splitTopLevelArgs(cfgAttr[1]);
        for (let i = 1; i < args.length; i++) calls.push(...parseLintCalls(args[i]));
    }
    return calls;
}

function parseLintAttribute(text) {
    return parseLintCalls(parseAttributeInner(text));
}

module.exports = { extractPathAttribute, parseLintAttribute, stripAttributeComments };
