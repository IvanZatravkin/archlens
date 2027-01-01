// @feature checked-change-reports

import type { Engine, Entity } from 'arch-engine/engine';
import type { WgslIrStructFact } from 'arch-engine/wgsl';
import type { SourceNode } from '../core/model';
import { sideNode } from '../review/anchors';
import type { FlowSide } from '../review/model';
import { parseWgslSlot } from './contract-proof';
import type { ReportFacts } from './facts';
import type { ReportPortSpec, ReportTypeModel, ResolvedAnchor, ResolvedPortTypeDef } from './model';

const MAX_EXTRACTED_DEF_LINES = 40;
const TS_JS_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;

const BUILTIN_TYPE_NAMES = new Set([
    'Any',
    'Arc',
    'Array',
    'ArrayBuffer',
    'Awaited',
    'BTreeMap',
    'BTreeSet',
    'BigInt',
    'Boolean',
    'Box',
    'Cell',
    'ConstructorParameters',
    'Cow',
    'DataView',
    'Date',
    'Duration',
    'Err',
    'Error',
    'Exclude',
    'Extract',
    'False',
    'Float32Array',
    'Float64Array',
    'Function',
    'HashMap',
    'HashSet',
    'ImageBitmap',
    'ImageData',
    'InstanceType',
    'Instant',
    'Int16Array',
    'Int32Array',
    'Int8Array',
    'Map',
    'MessagePort',
    'Mutex',
    'Never',
    'NonNullable',
    'None',
    'Number',
    'Object',
    'OffscreenCanvas',
    'Ok',
    'Omit',
    'Option',
    'Parameters',
    'Partial',
    'PhantomData',
    'Pick',
    'Pin',
    'Promise',
    'PromiseLike',
    'RangeError',
    'Rc',
    'Readonly',
    'ReadonlyArray',
    'Record',
    'RefCell',
    'RegExp',
    'Required',
    'Result',
    'ReturnType',
    'RwLock',
    'Self',
    'Set',
    'SharedArrayBuffer',
    'Slice',
    'Some',
    'Str',
    'String',
    'Symbol',
    'True',
    'TypeError',
    'Uint16Array',
    'Uint32Array',
    'Uint8Array',
    'Unknown',
    'Vec',
    'VecDeque',
    'Void',
    'WeakMap',
    'WeakSet',
    'Worker',
]);

const HEADER_KEYWORDS = new Set([
    'export',
    'default',
    'declare',
    'abstract',
    'static',
    'readonly',
    'public',
    'private',
    'protected',
    'override',
    'async',
    'unsafe',
    'const',
    'function',
    'fn',
    'new',
    'get',
    'set',
    'constructor',
]);

/** Advances past a string literal, Rust raw string, lifetime, or comment at `index`. */
function skipLiteralOrComment(text: string, index: number): number {
    const ch = text[index];
    if (ch === 'r' && (text[index + 1] === '"' || text[index + 1] === '#')) {
        let hashes = 0;
        let j = index + 1;
        while (text[j] === '#') {
            hashes++;
            j++;
        }
        if (text[j] === '"') {
            j++;
            const closing = `"${'#'.repeat(hashes)}`;
            const end = text.indexOf(closing, j);
            return end === -1 ? text.length : end + closing.length;
        }
    }
    if (ch === '"' || ch === '`') {
        let i = index + 1;
        while (i < text.length) {
            if (text[i] === '\\') {
                i += 2;
                continue;
            }
            if (text[i] === ch) return i + 1;
            i++;
        }
        return text.length;
    }
    if (ch === "'") {
        const next = text[index + 1];
        if (next === '\\') {
            let i = index + 2;
            if (i < text.length) i++;
            while (i < text.length && text[i] !== "'" && text[i] !== '\n') i++;
            return text[i] === "'" ? i + 1 : index;
        }
        if (next !== undefined && next !== "'" && next !== '\n' && text[index + 2] === "'") {
            return index + 3;
        }
        if (next !== undefined && /[A-Za-z_]/.test(next)) {
            const close = text.indexOf("'", index + 1);
            const nl = text.indexOf('\n', index + 1);
            if (close !== -1 && (nl === -1 || close < nl)) {
                const afterClose = text[close + 1];
                if (afterClose === undefined || !/[A-Za-z0-9_]/.test(afterClose)) {
                    return close + 1;
                }
            }
            return index;
        }
        return index;
    }
    if (ch === '/' && text[index + 1] === '/') {
        const nl = text.indexOf('\n', index + 2);
        return nl === -1 ? text.length : nl + 1;
    }
    if (ch === '/' && text[index + 1] === '*') {
        let depth = 1;
        let i = index + 2;
        while (i < text.length && depth > 0) {
            if (text[i] === '/' && text[i + 1] === '*') {
                depth++;
                i += 2;
                continue;
            }
            if (text[i] === '*' && text[i + 1] === '/') {
                depth--;
                i += 2;
                continue;
            }
            i++;
        }
        return i;
    }
    return index;
}

function skipBalanced(text: string, start: number, open: string, close: string): number {
    if (text[start] !== open) return start;
    let depth = 1;
    let i = start + 1;
    while (i < text.length && depth > 0) {
        const afterLit = skipLiteralOrComment(text, i);
        if (afterLit > i) {
            i = afterLit;
            continue;
        }
        const ch = text[i];
        if (ch === open) depth++;
        else if (ch === close) {
            if (close === '>' && (text[i - 1] === '=' || text[i - 1] === '-')) {
                i++;
                continue;
            }
            depth--;
        }
        i++;
    }
    return depth === 0 ? i : -1;
}

function skipWhitespaceAndComments(text: string, start: number): number {
    let i = start;
    while (i < text.length) {
        while (i < text.length && /\s/.test(text[i]!)) i++;
        if (text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
            const next = skipLiteralOrComment(text, i);
            if (next > i) {
                i = next;
                continue;
            }
        }
        break;
    }
    return i;
}

function stripComments(text: string): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
            const next = skipLiteralOrComment(text, i);
            out += ' ';
            i = next > i ? next : i + 1;
            continue;
        }
        if (ch === '"' || ch === '`' || ch === "'") {
            const next = skipLiteralOrComment(text, i);
            if (next > i) {
                out += text.slice(i, next);
                i = next;
                continue;
            }
        }
        out += ch;
        i++;
    }
    return out;
}

function extractDeclaredNameAndStrip(raw: string): { declaredName?: string; body: string } {
    let text = stripComments(raw).replace(/\s+/g, ' ').trim();
    let changed = true;
    while (changed) {
        changed = false;
        const modMatch = /^(?:export|default|declare)\s+/.exec(text);
        if (modMatch) {
            text = text.slice(modMatch[0].length).trimStart();
            changed = true;
            continue;
        }
        const pubMatch = /^pub(?:\s*\([^)]*\))?\s+/.exec(text);
        if (pubMatch) {
            text = text.slice(pubMatch[0].length).trimStart();
            changed = true;
        }
    }

    const blockDecl = /^(interface|struct|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(text);
    if (blockDecl) {
        const declaredName = blockDecl[2]!;
        let i = skipWhitespaceAndComments(text, blockDecl[0].length);
        if (text[i] === '<') {
            const next = skipBalanced(text, i, '<', '>');
            if (next > i) i = skipWhitespaceAndComments(text, next);
        }
        if (text[i] === '{') {
            return { declaredName, body: text.slice(i).replace(/;+$/, '').trim() };
        }
        return { declaredName, body: text };
    }

    const typeDecl = /^type\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(text);
    if (typeDecl) {
        const declaredName = typeDecl[1]!;
        let i = skipWhitespaceAndComments(text, typeDecl[0].length);
        if (text[i] === '<') {
            const next = skipBalanced(text, i, '<', '>');
            if (next > i) i = skipWhitespaceAndComments(text, next);
        }
        if (text[i] === '=') {
            return {
                declaredName,
                body: text
                    .slice(i + 1)
                    .replace(/;+$/, '')
                    .trim(),
            };
        }
        return { declaredName, body: text };
    }

    return { body: text };
}

function normalizeBodyDelimiters(text: string): string {
    const stack: string[] = [];
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i]!;
        if (ch === '"' || ch === '`' || ch === "'") {
            const next = skipLiteralOrComment(text, i);
            if (next > i) {
                out += text.slice(i, next);
                i = next;
                continue;
            }
        }
        if (ch === '{' || ch === '(' || ch === '[') {
            stack.push(ch);
            out += ch;
        } else if (ch === '<' && text[i + 1] !== '=' && text[i - 1] !== '=') {
            stack.push('<');
            out += ch;
        } else if (ch === '}' || ch === ')' || ch === ']') {
            stack.pop();
            out += ch;
        } else if (ch === '>' && text[i - 1] !== '=' && text[i - 1] !== '-') {
            if (stack[stack.length - 1] === '<') stack.pop();
            out += ch;
        } else if (ch === ',' && stack[stack.length - 1] === '{') {
            out += ';';
        } else {
            out += ch;
        }
        i++;
    }
    return out
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\s*(=>|->|[(),:;<>{}[\]|&?])\s*/g, '$1')
        .replace(/;\}/g, '}')
        .replace(/;+$/, '');
}

// @topic report-claim-checking
/**
 * Strips outer declaration wrappers (`export`, `declare`, `pub`, `interface <Name>`, `type <Name> =`,
 * `struct <Name>`) and normalizes whitespace, punctuation spacing, and `{...}` field delimiters (`;` vs `,`).
 */
export function normalizeTypeDefForComparison(text: string): string {
    const { body } = extractDeclaredNameAndStrip(text);
    return normalizeBodyDelimiters(body);
}

function splitTopLevelParams(inner: string): string[] {
    const parts: string[] = [];
    let start = 0;
    let parens = 0;
    let brackets = 0;
    let braces = 0;
    let angles = 0;
    let i = 0;
    while (i < inner.length) {
        const afterLit = skipLiteralOrComment(inner, i);
        if (afterLit > i) {
            i = afterLit;
            continue;
        }
        const ch = inner[i];
        if (ch === '(') parens++;
        else if (ch === ')') parens = Math.max(0, parens - 1);
        else if (ch === '[') brackets++;
        else if (ch === ']') brackets = Math.max(0, brackets - 1);
        else if (ch === '{') braces++;
        else if (ch === '}') braces = Math.max(0, braces - 1);
        else if (ch === '<') angles++;
        else if (ch === '>' && inner[i - 1] !== '=' && inner[i - 1] !== '-') angles = Math.max(0, angles - 1);
        else if (ch === ',' && parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
            parts.push(inner.slice(start, i).trim());
            start = i + 1;
        }
        i++;
    }
    const tail = inner.slice(start).trim();
    if (tail.length > 0) parts.push(tail);
    return parts;
}

function hasTopLevelParamFeature(inner: string): boolean {
    let parens = 0;
    let brackets = 0;
    let braces = 0;
    let angles = 0;
    let i = 0;
    while (i < inner.length) {
        const afterLit = skipLiteralOrComment(inner, i);
        if (afterLit > i) {
            i = afterLit;
            continue;
        }
        const ch = inner[i];
        if (ch === '(') parens++;
        else if (ch === ')') parens = Math.max(0, parens - 1);
        else if (ch === '[') brackets++;
        else if (ch === ']') brackets = Math.max(0, brackets - 1);
        else if (ch === '{') braces++;
        else if (ch === '}') braces = Math.max(0, braces - 1);
        else if (ch === '<') angles++;
        else if (ch === '>' && inner[i - 1] !== '=' && inner[i - 1] !== '-') angles = Math.max(0, angles - 1);
        else if (parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
            if (ch === ',' || ch === ':' || ch === '?') return true;
            if (inner.startsWith('...', i)) return true;
        }
        i++;
    }
    return false;
}

function isReceiverParam(param: string, isRustOrMethodContext: boolean): boolean {
    const trimmed = param.trim();
    if (/^(?:&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?|mut\s+)?self$/.test(trimmed)) return true;
    if (/^this(?:\s*:[\s\S]+)?$/.test(trimmed)) return true;
    if (isRustOrMethodContext && /^self\s*:[\s\S]+$/.test(trimmed)) return true;
    return false;
}

function findTopLevelColon(param: string): number {
    let parens = 0;
    let brackets = 0;
    let braces = 0;
    let angles = 0;
    let i = 0;
    while (i < param.length) {
        const afterLit = skipLiteralOrComment(param, i);
        if (afterLit > i) {
            i = afterLit;
            continue;
        }
        const ch = param[i];
        if (ch === '(') parens++;
        else if (ch === ')') parens = Math.max(0, parens - 1);
        else if (ch === '[') brackets++;
        else if (ch === ']') brackets = Math.max(0, brackets - 1);
        else if (ch === '{') braces++;
        else if (ch === '}') braces = Math.max(0, braces - 1);
        else if (ch === '<') angles++;
        else if (ch === '>' && param[i - 1] !== '=' && param[i - 1] !== '-') angles = Math.max(0, angles - 1);
        else if (
            ch === ':' &&
            param[i + 1] !== ':' &&
            param[i - 1] !== ':' &&
            parens === 0 &&
            brackets === 0 &&
            braces === 0 &&
            angles === 0
        ) {
            return i;
        }
        i++;
    }
    return -1;
}

function elideSingleParam(param: string, isRustOrMethodContext: boolean): string {
    const trimmed = param.trim();
    if (!trimmed) return '';
    if (isReceiverParam(trimmed, isRustOrMethodContext)) return trimmed;

    const colonIdx = findTopLevelColon(trimmed);
    if (colonIdx === -1) return elideParamNames(trimmed);

    const isOptional = colonIdx > 0 && trimmed[colonIdx - 1] === '?';
    const rawLhs = trimmed.slice(0, isOptional ? colonIdx - 1 : colonIdx).trim();
    const rhs = trimmed.slice(colonIdx + 1).trim();
    const elidedRhs = elideParamNames(rhs);
    const suffix = isOptional ? '?' : '';

    // Preserve WGSL @attr(...) prefixes while eliding the local parameter identifier.
    let attrPos = 0;
    while (attrPos < rawLhs.length) {
        attrPos = skipWhitespaceAndComments(rawLhs, attrPos);
        if (rawLhs[attrPos] !== '@') break;
        attrPos++;
        while (attrPos < rawLhs.length && /[A-Za-z0-9_:]/.test(rawLhs[attrPos]!)) attrPos++;
        attrPos = skipWhitespaceAndComments(rawLhs, attrPos);
        if (rawLhs[attrPos] === '(') {
            const next = skipBalanced(rawLhs, attrPos, '(', ')');
            if (next < 0) break;
            attrPos = next;
        }
    }
    const attrPrefix = rawLhs.slice(0, attrPos).trim();
    const namePart = rawLhs.slice(attrPos).trim();

    if (namePart === '' || /^(?:mut\s+)?[A-Za-z_$][A-Za-z0-9_$]*$/.test(namePart)) {
        if (namePart === 'self' || namePart === 'mut self') return trimmed;
        return `${attrPrefix ? `${attrPrefix} ` : ''}${elidedRhs}${suffix}`;
    }
    if (namePart.startsWith('...')) {
        const restName = namePart.slice(3).trim();
        if (restName === '' || /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(restName)) {
            return `...${elidedRhs}${suffix}`;
        }
    }
    if (namePart.startsWith('{') || namePart.startsWith('[')) {
        return `${elidedRhs}${suffix}`;
    }
    return `${rawLhs}${suffix}: ${elidedRhs}`;
}

// @topic report-claim-checking
/**
 * Strips parameter identifiers before `:` in function signatures (`(doc: A, f?: B) => R` -> `(A, B?) => R`)
 * while preserving Rust receiver parameters (`self`, `&self`, `&mut self`, `&'a mut self`) and non-signature types.
 */
export function elideParamNames(sig: string): string {
    const text = sig.trim();
    if (!text || text.startsWith('{') || text.startsWith('[')) return sig;

    let i = skipWhitespaceAndComments(text, 0);
    let hasFnKeyword = false;
    let hasCallableHeader = false;

    while (i < text.length) {
        i = skipWhitespaceAndComments(text, i);
        const ch = text[i];
        if (ch === undefined) return sig;

        if (ch === '@') {
            i++;
            while (i < text.length && /[A-Za-z0-9_:]/.test(text[i]!)) i++;
            i = skipWhitespaceAndComments(text, i);
            if (text[i] === '(') {
                const next = skipBalanced(text, i, '(', ')');
                if (next < 0) return sig;
                i = next;
            }
            continue;
        }
        if (ch === '<') {
            const next = skipBalanced(text, i, '<', '>');
            if (next < 0) return sig;
            hasCallableHeader = true;
            i = next;
            continue;
        }
        if (ch === '(') break;

        if (/[A-Za-z_$]/.test(ch)) {
            const wordStart = i;
            while (i < text.length && /[A-Za-z0-9_$]/.test(text[i]!)) i++;
            const word = text.slice(wordStart, i);

            if (word === 'pub') {
                i = skipWhitespaceAndComments(text, i);
                if (text[i] === '(') {
                    const next = skipBalanced(text, i, '(', ')');
                    if (next < 0) return sig;
                    i = next;
                }
                continue;
            }
            if (word === 'extern') {
                i = skipWhitespaceAndComments(text, i);
                if (text[i] === '"') {
                    const next = skipLiteralOrComment(text, i);
                    if (next <= i) return sig;
                    i = next;
                }
                continue;
            }
            if (word === 'type') {
                i = skipWhitespaceAndComments(text, i);
                while (i < text.length && /[A-Za-z0-9_$]/.test(text[i]!)) i++;
                i = skipWhitespaceAndComments(text, i);
                if (text[i] === '<') {
                    const next = skipBalanced(text, i, '<', '>');
                    if (next < 0) return sig;
                    i = skipWhitespaceAndComments(text, next);
                }
                if (text[i] === '=') {
                    i++;
                    hasCallableHeader = true;
                    continue;
                }
                return sig;
            }
            if (HEADER_KEYWORDS.has(word)) {
                if (word === 'fn' || word === 'function') hasFnKeyword = true;
                if (word === 'const' || word === 'let' || word === 'var') {
                    const lookahead = skipWhitespaceAndComments(text, i);
                    if (text.startsWith('fn', lookahead) && !/[A-Za-z0-9_$]/.test(text[lookahead + 2] ?? '')) {
                        continue;
                    }
                    if (/[A-Za-z_$]/.test(text[lookahead] ?? '')) {
                        let j = lookahead;
                        while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]!)) j++;
                        j = skipWhitespaceAndComments(text, j);
                        if (text[j] === ':' || text[j] === '=') {
                            i = j + 1;
                            hasCallableHeader = true;
                            continue;
                        }
                    }
                }
                hasCallableHeader = true;
                continue;
            }

            hasCallableHeader = true;
            i = skipWhitespaceAndComments(text, i);
            if (text[i] === '<') {
                const next = skipBalanced(text, i, '<', '>');
                if (next < 0) return sig;
                i = skipWhitespaceAndComments(text, next);
            }
            if (text[i] === '(') break;
            if (text[i] === ':' || text[i] === '=') {
                i++;
                continue;
            }
            return sig;
        }
        return sig;
    }

    if (text[i] !== '(') return sig;
    const closeIdx = skipBalanced(text, i, '(', ')');
    if (closeIdx < 0) return sig;

    const prefix = text.slice(0, i);
    const inner = text.slice(i + 1, closeIdx - 1);
    const afterRaw = text.slice(closeIdx);
    const afterTrimmed = afterRaw.trim();
    const hasReturn = afterTrimmed.startsWith('=>') || afterTrimmed.startsWith('->') || afterTrimmed.startsWith(':');

    if (!hasFnKeyword && !hasCallableHeader && !hasReturn) {
        if (afterTrimmed.length > 0) return sig;
        const trimmedInner = inner.trim();
        if (
            trimmedInner.length > 0 &&
            !hasTopLevelParamFeature(trimmedInner) &&
            !isReceiverParam(trimmedInner, false)
        ) {
            return sig;
        }
    }

    const isRustOrMethod = hasFnKeyword || afterTrimmed.startsWith('->');
    const params = splitTopLevelParams(inner).map((p) => elideSingleParam(p, isRustOrMethod));

    let elidedAfter = afterRaw;
    const arrowMatch = /^(\s*(?:=>|->|:)\s*)([\s\S]+)$/.exec(afterRaw);
    if (arrowMatch) {
        elidedAfter = `${arrowMatch[1]}${elideParamNames(arrowMatch[2]!)}`;
    }

    return `${prefix}(${params.join(', ')})${elidedAfter}`;
}

function stripCallableWrapperForCompare(text: string): { fnName?: string; body: string } {
    const clean = stripComments(text)
        .replace(/@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    let i = 0;
    let sawFn = false;
    let fnName: string | undefined;
    const mods = new Set(['export', 'default', 'declare', 'pub', 'async', 'unsafe', 'const']);
    while (i < clean.length) {
        while (i < clean.length && /\s/.test(clean[i]!)) i++;
        if (clean[i] === '<' && sawFn) {
            const next = skipBalanced(clean, i, '<', '>');
            if (next < 0) break;
            i = next;
            continue;
        }
        if (clean[i] === '(' && sawFn) {
            return { ...(fnName ? { fnName } : {}), body: clean.slice(i) };
        }
        if (/[A-Za-z_$]/.test(clean[i] ?? '')) {
            const start = i;
            while (i < clean.length && /[A-Za-z0-9_$]/.test(clean[i]!)) i++;
            const word = clean.slice(start, i);
            if (word === 'pub') {
                while (i < clean.length && /\s/.test(clean[i]!)) i++;
                if (clean[i] === '(') {
                    const next = skipBalanced(clean, i, '(', ')');
                    if (next < 0) break;
                    i = next;
                }
                continue;
            }
            if (mods.has(word)) continue;
            if (word === 'fn' || word === 'function') {
                sawFn = true;
                while (i < clean.length && /\s/.test(clean[i]!)) i++;
                if (/[A-Za-z_$]/.test(clean[i] ?? '')) {
                    const nStart = i;
                    while (i < clean.length && /[A-Za-z0-9_$]/.test(clean[i]!)) i++;
                    fnName = clean.slice(nStart, i);
                }
                continue;
            }
        }
        break;
    }
    return { body: clean };
}

function normalizeSingleArgArrowParens(norm: string): string {
    if (!norm.startsWith('(')) return norm;
    const close = skipBalanced(norm, 0, '(', ')');
    if (close < 0) return norm;
    const inner = norm.slice(1, close - 1);
    const rest = norm.slice(close);
    if (
        (rest.startsWith('->') || rest.startsWith('=>')) &&
        inner.length > 0 &&
        splitTopLevelParams(inner).length === 1
    ) {
        return `${inner}${rest}`;
    }
    return norm;
}

// @topic report-claim-checking
/**
 * Compares authored and derived type/signature texts semantically: strips matching outer declaration
 * wrappers (`export interface Name`, `struct Name`, `type Name =`), normalizes `{...}` field delimiters,
 * and tolerates elided parameter identifiers (while keeping Rust `self`/`&self`/`&mut self` receivers strict).
 */
export function typesMatchSemantically(authoredText: string, derivedText: string): boolean {
    const aInfo = extractDeclaredNameAndStrip(authoredText);
    const dInfo = extractDeclaredNameAndStrip(derivedText);
    if (aInfo.declaredName && dInfo.declaredName && aInfo.declaredName !== dInfo.declaredName) {
        return false;
    }
    if (normalizeBodyDelimiters(aInfo.body) === normalizeBodyDelimiters(dInfo.body)) {
        return true;
    }
    const aElided = normalizeTypeDefForComparison(elideParamNames(authoredText));
    const dElided = normalizeTypeDefForComparison(elideParamNames(derivedText));
    if (aElided === dElided) return true;

    const aCall = stripCallableWrapperForCompare(elideParamNames(authoredText));
    const dCall = stripCallableWrapperForCompare(elideParamNames(derivedText));
    if (aCall.fnName && dCall.fnName && aCall.fnName !== dCall.fnName) {
        return false;
    }
    const aNorm = normalizeSingleArgArrowParens(normalizeBodyDelimiters(aCall.body));
    const dNorm = normalizeSingleArgArrowParens(normalizeBodyDelimiters(dCall.body));
    return aNorm === dNorm;
}

function countNewlines(text: string): number {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') n++;
    }
    return n;
}

function capDefLines(text: string): string {
    const lines = text.split(/\r?\n/);
    if (lines.length <= MAX_EXTRACTED_DEF_LINES) return lines.join('\n').trim();
    return [...lines.slice(0, MAX_EXTRACTED_DEF_LINES), '// ...'].join('\n').trim();
}

function findRustTypeDef(src: string, ident: string): { definition: string; line: number } | undefined {
    let i = 0;
    let lastPubStart: number | undefined;
    while (i < src.length) {
        const afterLit = skipLiteralOrComment(src, i);
        if (afterLit > i) {
            lastPubStart = undefined;
            i = afterLit;
            continue;
        }
        const ch = src[i]!;
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const wordStart = i;
            while (i < src.length && /[A-Za-z0-9_]/.test(src[i]!)) i++;
            const word = src.slice(wordStart, i);

            if (word === 'pub') {
                lastPubStart = wordStart;
                let j = skipWhitespaceAndComments(src, i);
                if (src[j] === '(') {
                    const next = skipBalanced(src, j, '(', ')');
                    if (next > j) j = next;
                }
                i = j;
                continue;
            }

            if (word === 'struct' || word === 'enum' || word === 'type') {
                const declStart = lastPubStart ?? wordStart;
                lastPubStart = undefined;
                let j = skipWhitespaceAndComments(src, i);
                const nameStart = j;
                while (j < src.length && /[A-Za-z0-9_]/.test(src[j]!)) j++;
                const name = src.slice(nameStart, j);
                if (name !== ident) {
                    i = j;
                    continue;
                }
                j = skipWhitespaceAndComments(src, j);
                if (src[j] === '<') {
                    const next = skipBalanced(src, j, '<', '>');
                    if (next < 0) {
                        i = j + 1;
                        continue;
                    }
                    j = skipWhitespaceAndComments(src, next);
                }

                if (word === 'type') {
                    if (src[j] !== '=') {
                        i = j;
                        continue;
                    }
                    j++;
                    let parens = 0;
                    let brackets = 0;
                    let braces = 0;
                    let angles = 0;
                    while (j < src.length) {
                        const after = skipLiteralOrComment(src, j);
                        if (after > j) {
                            j = after;
                            continue;
                        }
                        const c = src[j];
                        if (c === '(') parens++;
                        else if (c === ')') parens = Math.max(0, parens - 1);
                        else if (c === '[') brackets++;
                        else if (c === ']') brackets = Math.max(0, brackets - 1);
                        else if (c === '{') braces++;
                        else if (c === '}') braces = Math.max(0, braces - 1);
                        else if (c === '<') angles++;
                        else if (c === '>' && src[j - 1] !== '=' && src[j - 1] !== '-') {
                            angles = Math.max(0, angles - 1);
                        } else if (c === ';' && parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
                            const line = 1 + countNewlines(src.slice(0, declStart));
                            return { definition: capDefLines(src.slice(declStart, j + 1)), line };
                        }
                        j++;
                    }
                    i = j;
                    continue;
                }

                // struct / enum: advance past optional `where ...` up to `{`, `(`, or `;`
                while (j < src.length) {
                    const after = skipLiteralOrComment(src, j);
                    if (after > j) {
                        j = after;
                        continue;
                    }
                    const c = src[j];
                    if (c === '{') {
                        const end = skipBalanced(src, j, '{', '}');
                        if (end > j) {
                            const line = 1 + countNewlines(src.slice(0, declStart));
                            return { definition: capDefLines(src.slice(declStart, end)), line };
                        }
                        break;
                    }
                    if (c === '(' && word === 'struct') {
                        const endParen = skipBalanced(src, j, '(', ')');
                        if (endParen > j) {
                            let k = skipWhitespaceAndComments(src, endParen);
                            if (src[k] === ';') k++;
                            const line = 1 + countNewlines(src.slice(0, declStart));
                            return { definition: capDefLines(src.slice(declStart, k)), line };
                        }
                        break;
                    }
                    if (c === ';' && word === 'struct') {
                        const line = 1 + countNewlines(src.slice(0, declStart));
                        return { definition: capDefLines(src.slice(declStart, j + 1)), line };
                    }
                    j++;
                }
                i = j;
                continue;
            }

            lastPubStart = undefined;
            continue;
        }
        lastPubStart = undefined;
        i++;
    }
    return undefined;
}

// @topic report-claim-checking
export interface ResolvePortDefsInput {
    spec: ReportPortSpec;
    authoredType?: string;
    derivedType?: string;
    referencedType?: ReportTypeModel;
    side: FlowSide;
    boxAnchors: readonly ResolvedAnchor[];
    portAnchors: readonly ResolvedAnchor[];
    wgslFiles?: ReadonlyMap<string, { filePath: string; structs: readonly WgslIrStructFact[] }>;
    f: ReportFacts;
    engines?: Partial<Record<FlowSide, Engine>>;
    typeModels?: readonly ReportTypeModel[];
}

function resolveWgslStructDef(
    ident: string,
    wgslFiles: ReadonlyMap<string, { filePath: string; structs: readonly WgslIrStructFact[] }> | undefined,
    preferredFiles: readonly string[],
    panelId: string | undefined,
): ResolvedPortTypeDef | undefined {
    if (!wgslFiles || wgslFiles.size === 0) return undefined;
    const orderedFiles = [
        ...preferredFiles
            .map((fp) => wgslFiles.get(fp))
            .filter((wf): wf is { filePath: string; structs: readonly WgslIrStructFact[] } => wf !== undefined),
        ...[...wgslFiles.values()].filter((wf) => !preferredFiles.includes(wf.filePath)),
    ];
    for (const wf of orderedFiles) {
        const st = wf.structs.find((s) => s.name === ident);
        if (!st) continue;
        const fields = st.fields.map((fld) => `${fld.name}: ${fld.wgslType}`).join('; ');
        const definition = fields ? `struct ${st.name} { ${fields} }` : `struct ${st.name} {}`;
        return {
            name: st.name,
            kind: 'wgsl',
            definition,
            source: wf.filePath,
            ...(panelId ? { panelId } : {}),
        };
    }
    return undefined;
}

function sliceLinesForDef(
    f: ReportFacts,
    side: FlowSide,
    file: string,
    line: number,
    endLine: number,
): string | undefined {
    const fileLines = f.lines(side, file);
    if (!fileLines || line < 1 || line > fileLines.length) return undefined;
    const clampedEnd = Math.min(fileLines.length, Math.max(line, endLine));
    const maxEnd = Math.min(clampedEnd, line + MAX_EXTRACTED_DEF_LINES - 1);
    const sliced = fileLines.slice(line - 1, maxEnd);
    if (clampedEnd > maxEnd) sliced.push('// ...');
    const joined = sliced.join('\n').trim();
    return joined || undefined;
}

const TS_TYPE_SUBKINDS = new Set(['interface', 'type', 'enum', 'class']);

function resolveTsTypeDef(
    ident: string,
    side: FlowSide,
    preferredFiles: readonly string[],
    f: ReportFacts,
    engine: Engine | undefined,
    panelId: string | undefined,
): ResolvedPortTypeDef | undefined {
    const preferredSet = new Set(preferredFiles);
    if (engine) {
        const entities: Entity[] = [];
        for (const ent of engine.graph.entities('declaration')) {
            if (ent.provider !== 'typescript') continue;
            if (!TS_TYPE_SUBKINDS.has(ent.subkind)) continue;
            if (ent.name !== ident && ent.qualifiedName !== ident) continue;
            entities.push(ent);
        }
        entities.sort(
            (a, b) =>
                Number(preferredSet.has(b.location.file)) - Number(preferredSet.has(a.location.file)) ||
                Number(Boolean(b.exported)) - Number(Boolean(a.exported)),
        );
        const ent = entities[0];
        if (ent) {
            const def =
                sliceLinesForDef(
                    f,
                    side,
                    ent.location.file,
                    ent.location.line,
                    ent.location.endLine ?? ent.location.line,
                ) ?? (typeof ent.attrs?.signature === 'string' ? ent.attrs.signature : undefined);
            if (def) {
                return {
                    name: ident,
                    kind: 'ts',
                    definition: def,
                    source: `${ent.location.file}:${ent.location.line}`,
                    ...(panelId ? { panelId } : {}),
                };
            }
        }
    }

    const candidates: SourceNode[] = [];
    for (const nd of f.data.review.nodes) {
        const s = sideNode(nd, side);
        if (!s || !TS_TYPE_SUBKINDS.has(s.kind)) continue;
        if (s.name !== ident && s.qualifiedName !== ident) continue;
        candidates.push(s);
    }
    candidates.sort(
        (a, b) =>
            Number(preferredSet.has(b.file)) - Number(preferredSet.has(a.file)) ||
            Number(b.exported) - Number(a.exported),
    );
    const node = candidates[0];
    if (node) {
        const def =
            sliceLinesForDef(f, side, node.file, node.location.line, node.location.endLine) ??
            (node.signature || undefined);
        if (def) {
            return {
                name: ident,
                kind: 'ts',
                definition: def,
                source: `${node.file}:${node.location.line}`,
                ...(panelId ? { panelId } : {}),
            };
        }
    }
    return undefined;
}

function crateRootPrefix(filePath: string): string | undefined {
    const srcIdx = filePath.indexOf('/src/');
    if (srcIdx !== -1) return filePath.slice(0, srcIdx + 1);
    const slash = filePath.lastIndexOf('/');
    return slash !== -1 ? filePath.slice(0, slash + 1) : undefined;
}

function resolveRustTypeDef(
    ident: string,
    side: FlowSide,
    preferredRsFiles: readonly string[],
    f: ReportFacts,
    panelId: string | undefined,
): ResolvedPortTypeDef | undefined {
    const sources = f.data.review.sources[side];
    const allRs = Object.keys(sources)
        .filter((fp) => fp.endsWith('.rs'))
        .sort();
    if (allRs.length === 0) return undefined;

    const preferredSet = new Set(preferredRsFiles);
    const cratePrefixes = preferredRsFiles.map(crateRootPrefix).filter((p): p is string => Boolean(p));
    const crateLocal = allRs.filter((fp) => !preferredSet.has(fp) && cratePrefixes.some((p) => fp.startsWith(p)));
    const remaining = allRs.filter((fp) => !preferredSet.has(fp) && !crateLocal.includes(fp));
    const ordered = [...preferredRsFiles, ...crateLocal, ...remaining];

    for (const fp of ordered) {
        const text = sources[fp];
        if (!text || !text.includes(ident)) continue;
        const found = findRustTypeDef(text, ident);
        if (found) {
            return {
                name: ident,
                kind: 'rust',
                definition: found.definition,
                source: `${fp}:${found.line}`,
                ...(panelId ? { panelId } : {}),
            };
        }
    }
    return undefined;
}

/**
 * Resolves `typeRef` definitions and referenced PascalCase WGSL/TS/Rust struct/interface/type
 * declarations from captured snapshots and active engines for display inside port click panels.
 */
// @topic report-claim-checking
export function resolveReferencedPortDefinitions(input: ResolvePortDefsInput): ResolvedPortTypeDef[] {
    const {
        spec,
        authoredType,
        derivedType,
        referencedType,
        side,
        boxAnchors,
        portAnchors,
        wgslFiles,
        f,
        engines,
        typeModels,
    } = input;

    const defs: ResolvedPortTypeDef[] = [];
    const seen = new Set<string>();
    const typePanelByName = new Map<string, string>();
    for (const tm of typeModels ?? []) {
        typePanelByName.set(tm.label, tm.panelId);
        typePanelByName.set(tm.id, tm.panelId);
    }

    if (referencedType) {
        seen.add(referencedType.label);
        defs.push({
            name: referencedType.label,
            kind: referencedType.kind,
            definition: referencedType.definition,
            ...(referencedType.authoredDefinition !== undefined
                ? { authoredDefinition: referencedType.authoredDefinition }
                : {}),
            panelId: referencedType.panelId,
        });
    }

    const typeText = [derivedType, authoredType].filter(Boolean).join(' ');
    if (!typeText) return defs;

    const allAnchors = [...portAnchors, ...boxAnchors];
    const wgslAnchorFiles = [...new Set(allAnchors.filter((a) => a.file.endsWith('.wgsl')).map((a) => a.file))];
    const rsAnchorFiles = [...new Set(allAnchors.filter((a) => a.file.endsWith('.rs')).map((a) => a.file))];
    const tsAnchorFiles = [...new Set(allAnchors.filter((a) => TS_JS_RE.test(a.file)).map((a) => a.file))];

    const slot = parseWgslSlot(`${spec.slot ?? ''} ${spec.name}`);
    const hasWgslHint =
        wgslAnchorFiles.length > 0 ||
        referencedType?.kind === 'wgsl' ||
        slot.group !== undefined ||
        slot.binding !== undefined ||
        slot.stage !== undefined;
    const hasRustHint = rsAnchorFiles.length > 0 || referencedType?.kind === 'rust';
    const hasTsHint = tsAnchorFiles.length > 0 || referencedType?.kind === 'ts';

    const searchOrder: Array<'wgsl' | 'ts' | 'rust'> = [];
    if (hasWgslHint) searchOrder.push('wgsl');
    if (hasRustHint) searchOrder.push('rust');
    if (hasTsHint) searchOrder.push('ts');
    if (searchOrder.length === 0) {
        searchOrder.push('ts', 'wgsl', 'rust');
    }

    const idents = typeText.match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? [];
    for (const ident of idents) {
        if (ident.length < 2 || BUILTIN_TYPE_NAMES.has(ident) || seen.has(ident)) continue;
        const linkedPanelId = typePanelByName.get(ident);

        let resolved: ResolvedPortTypeDef | undefined;
        for (const lang of searchOrder) {
            if (lang === 'wgsl') {
                resolved = resolveWgslStructDef(ident, wgslFiles, wgslAnchorFiles, linkedPanelId);
            } else if (lang === 'ts') {
                resolved = resolveTsTypeDef(ident, side, tsAnchorFiles, f, engines?.[side], linkedPanelId);
            } else {
                resolved = resolveRustTypeDef(ident, side, rsAnchorFiles, f, linkedPanelId);
            }
            if (resolved) break;
        }
        if (resolved) {
            seen.add(ident);
            defs.push(resolved);
        }
    }

    return defs;
}
