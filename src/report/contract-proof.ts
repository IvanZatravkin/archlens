// @feature checked-change-reports

import type { WgslIrEntryAccessMode, WgslIrResourceClass, WgslIrStorageAccess } from 'arch-engine/wgsl';
import type { FrameAccessMode } from '../connectors/model';
import {
    SYNTACTIC_PROOF_LEVELS,
    type ArrowProofLevel,
    type ReportDocument,
    type ReportElement,
    type ReportElementSpec,
    type ReportPortSpec,
    type SyntacticProofLevel,
} from './model';

// @topic wgsl-shader-analysis
export interface WgslSlotInfo {
    group?: number;
    binding?: number;
    stage?: 'vertex' | 'fragment' | 'compute';
}

// @topic report-claim-checking
export interface SignatureArity {
    min: number;
    max: number;
}

// @topic wgsl-shader-analysis
export interface NagaFrameModeCheck {
    readonly compatible: readonly FrameAccessMode[];
    contradicts(mode: FrameAccessMode): boolean;
}

// @topic wgsl-shader-analysis
export type NagaModeCompatibility = 'compatible' | 'contradiction' | 'unsupported';

const WRITE_MODES = new Set<FrameAccessMode>(['clear-write', 'load-write', 'storage-write', 'cpu-upload']);
const READ_MODES = new Set<FrameAccessMode>(['sample', 'storage-read', 'blit-read']);

// @topic report-claim-checking
/** Normalizes a port identifier using an explicit non-empty `id` or a deterministic slug of `name`. */
export function normalizePortId(port: Pick<ReportPortSpec, 'id' | 'name'>): string {
    const rawId = typeof port.id === 'string' ? port.id.trim() : '';
    if (rawId.length > 0) return rawId;
    const slug = port.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return slug || 'port';
}

// @topic wgsl-shader-analysis
/** Parses WGSL `@group(G)`, `@binding(B)`, and `@vertex`/`@fragment`/`@compute` attributes from text. */
export function parseWgslSlot(text: string): WgslSlotInfo {
    const out: WgslSlotInfo = {};
    const groupMatch = /@group\(\s*(\d+)[ui]?\s*\)/i.exec(text);
    if (groupMatch) out.group = Number(groupMatch[1]);
    const bindingMatch = /@binding\(\s*(\d+)[ui]?\s*\)/i.exec(text);
    if (bindingMatch) out.binding = Number(bindingMatch[1]);
    const stageMatch = /@(vertex|fragment|compute)\b/i.exec(text);
    if (stageMatch) out.stage = stageMatch[1]!.toLowerCase() as 'vertex' | 'fragment' | 'compute';
    return out;
}

// @topic wgsl-shader-analysis
/** Maps Naga IR resource class and access modes to compatible FrameAccessMode values and contradiction checks. */
export function nagaAccessToFrameModes(
    resourceClass: WgslIrResourceClass,
    storageAccess: WgslIrStorageAccess | null,
    entryAccess?: WgslIrEntryAccessMode,
): NagaFrameModeCheck {
    if (resourceClass === 'sampled-texture' || resourceClass === 'sampler') {
        return {
            compatible: ['sample', 'blit-read'],
            contradicts: (mode) => WRITE_MODES.has(mode),
        };
    }
    if (resourceClass === 'uniform-buffer') {
        return {
            compatible: ['sample'],
            contradicts: (mode) => WRITE_MODES.has(mode),
        };
    }
    if (resourceClass === 'storage-texture' || resourceClass === 'storage-buffer') {
        let canRead =
            storageAccess === null ||
            storageAccess === 'load' ||
            storageAccess === 'load_store' ||
            storageAccess === 'atomic';
        let canWrite =
            storageAccess === null ||
            storageAccess === 'store' ||
            storageAccess === 'load_store' ||
            storageAccess === 'atomic';

        if (entryAccess === 'read') canWrite = false;
        else if (entryAccess === 'write') canRead = false;

        if (canRead && !canWrite) {
            const bindingIsReadOnly = storageAccess === 'load' || storageAccess === null;
            return {
                compatible: ['storage-read', 'sample'],
                contradicts: (mode) => (bindingIsReadOnly ? WRITE_MODES.has(mode) : mode === 'storage-write'),
            };
        }
        if (!canRead && canWrite) {
            const bindingIsWriteOnly = resourceClass === 'storage-texture' || storageAccess === 'store';
            return {
                compatible: ['storage-write'],
                contradicts: (mode) => (bindingIsWriteOnly ? mode === 'storage-read' || mode === 'sample' : false),
            };
        }
        return {
            compatible: ['storage-read', 'storage-write'],
            contradicts: () => false,
        };
    }
    return {
        compatible: [],
        contradicts: () => false,
    };
}

// @topic wgsl-shader-analysis
export function nagaModeCompatibility(
    resourceClass: WgslIrResourceClass,
    storageAccess: WgslIrStorageAccess | null,
    entryAccess: WgslIrEntryAccessMode | undefined,
    mode: FrameAccessMode,
): NagaModeCompatibility {
    const check = nagaAccessToFrameModes(resourceClass, storageAccess, entryAccess);
    if (check.contradicts(mode)) return 'contradiction';
    return check.compatible.includes(mode) ? 'compatible' : 'unsupported';
}

/** Advances past a string, char literal, or comment at `index`, returning the index after it (or `index` if none). */
function skipLiteralOrComment(text: string, index: number): number {
    const ch = text[index];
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
        // Distinguish Rust lifetimes ('a, 'static) from char/JS single-quoted literals.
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
                // A Rust lifetime ('a, 'b) precedes an identifier after the next quote; a JS string quote does not.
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
        const end = text.indexOf('*/', index + 2);
        return end === -1 ? text.length : end + 2;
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
            // Do not let `=>` or `->` close an angle-bracket generic list.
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
    if (tail.length > 0 || parts.length === 0) {
        if (tail.length > 0) parts.push(tail);
    }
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

function hasTopLevelOptionalOrDefault(param: string): boolean {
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
        else if (parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
            if (ch === '?') return true;
            if (
                ch === '=' &&
                param[i + 1] !== '>' &&
                param[i + 1] !== '=' &&
                param[i - 1] !== '=' &&
                param[i - 1] !== '!' &&
                param[i - 1] !== '<' &&
                param[i - 1] !== '>'
            ) {
                return true;
            }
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

function parseSingleSignatureArity(sig: string): SignatureArity | undefined {
    const text = sig.trim();
    if (!text || text.startsWith('{') || text.startsWith('[')) return undefined;

    let i = skipWhitespaceAndComments(text, 0);
    let hasFnKeyword = false;
    let hasCallableHeader = false;

    while (i < text.length) {
        i = skipWhitespaceAndComments(text, i);
        const ch = text[i];
        if (ch === undefined) return undefined;

        if (ch === '@') {
            i++;
            while (i < text.length && /[A-Za-z0-9_:]/.test(text[i]!)) i++;
            i = skipWhitespaceAndComments(text, i);
            if (text[i] === '(') {
                const next = skipBalanced(text, i, '(', ')');
                if (next < 0) return undefined;
                i = next;
            }
            continue;
        }

        if (ch === '<') {
            const next = skipBalanced(text, i, '<', '>');
            if (next < 0) return undefined;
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
                    if (next < 0) return undefined;
                    i = next;
                }
                continue;
            }

            if (word === 'extern') {
                i = skipWhitespaceAndComments(text, i);
                if (text[i] === '"') {
                    const next = skipLiteralOrComment(text, i);
                    if (next <= i) return undefined;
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
                    if (next < 0) return undefined;
                    i = next;
                    i = skipWhitespaceAndComments(text, i);
                }
                if (text[i] === '=') {
                    i++;
                    hasCallableHeader = true;
                    continue;
                }
                return undefined;
            }

            if (HEADER_KEYWORDS.has(word)) {
                if (word === 'fn' || word === 'function') hasFnKeyword = true;
                if (word === 'const' || word === 'let' || word === 'var') {
                    const lookahead = skipWhitespaceAndComments(text, i);
                    if (text.startsWith('fn', lookahead) && !/[A-Za-z0-9_$]/.test(text[lookahead + 2] ?? '')) {
                        continue;
                    }
                    // Handle `const foo: (a: T) => R` or `const foo = (a: T) => R`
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

            // Identifier: either callable name before optional `<...>` and `(`, or `name: (...) => ...`
            hasCallableHeader = true;
            i = skipWhitespaceAndComments(text, i);
            if (text[i] === '<') {
                const next = skipBalanced(text, i, '<', '>');
                if (next < 0) return undefined;
                i = skipWhitespaceAndComments(text, next);
            }
            if (text[i] === '(') break;
            if (text[i] === ':' || text[i] === '=') {
                i++;
                continue;
            }
            return undefined;
        }

        return undefined;
    }

    if (text[i] !== '(') return undefined;
    const closeIdx = skipBalanced(text, i, '(', ')');
    if (closeIdx < 0) return undefined;

    const inner = text.slice(i + 1, closeIdx - 1);
    const after = text.slice(closeIdx).trim();
    const hasReturn = after.startsWith('=>') || after.startsWith('->') || after.startsWith(':');

    if (!hasFnKeyword && !hasCallableHeader && !hasReturn) {
        if (after.length > 0) return undefined;
        const trimmedInner = inner.trim();
        if (
            trimmedInner.length > 0 &&
            !hasTopLevelParamFeature(trimmedInner) &&
            !isReceiverParam(trimmedInner, false)
        ) {
            return undefined;
        }
    }

    const rawParams = splitTopLevelParams(inner);
    const isRustOrMethod = hasFnKeyword || after.startsWith('->');
    const params =
        rawParams.length > 0 && isReceiverParam(rawParams[0]!, isRustOrMethod) ? rawParams.slice(1) : rawParams;

    let lastRequiredIdx = -1;
    let hasRest = false;
    for (let idx = 0; idx < params.length; idx++) {
        const param = params[idx]!;
        if (param.startsWith('...')) {
            hasRest = true;
        } else if (!hasTopLevelOptionalOrDefault(param)) {
            lastRequiredIdx = idx;
        }
    }
    return {
        min: lastRequiredIdx + 1,
        max: hasRest ? Infinity : params.length,
    };
}

function splitTopLevelLines(sig: string): string[] {
    const lines: string[] = [];
    let start = 0;
    let parens = 0;
    let brackets = 0;
    let braces = 0;
    let angles = 0;
    let i = 0;
    while (i < sig.length) {
        const afterLit = skipLiteralOrComment(sig, i);
        if (afterLit > i) {
            i = afterLit;
            continue;
        }
        const ch = sig[i];
        if (ch === '(') parens++;
        else if (ch === ')') parens = Math.max(0, parens - 1);
        else if (ch === '[') brackets++;
        else if (ch === ']') brackets = Math.max(0, brackets - 1);
        else if (ch === '{') braces++;
        else if (ch === '}') braces = Math.max(0, braces - 1);
        else if (ch === '<') angles++;
        else if (ch === '>' && sig[i - 1] !== '=' && sig[i - 1] !== '-') angles = Math.max(0, angles - 1);
        else if (ch === '\n' && parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
            const part = sig.slice(start, i).trim();
            if (part) lines.push(part);
            start = i + 1;
        }
        i++;
    }
    const tail = sig.slice(start).trim();
    if (tail) lines.push(tail);
    return lines;
}

// @topic report-claim-checking
/**
 * Extracts `[min, max]` argument arity from a TS, WGSL, or Rust callable signature.
 * Strips Rust `&self`/`&mut self`/`self` and TS `this` receivers and respects nested generics/tuples/callbacks.
 */
export function parseSignatureArity(sig: string): SignatureArity | undefined {
    const parts = splitTopLevelLines(sig);
    if (parts.length > 1) {
        const arities = parts.map(parseSingleSignatureArity);
        if (arities.every((a): a is SignatureArity => a !== undefined)) {
            return {
                min: Math.min(...arities.map((a) => a.min)),
                max: Math.max(...arities.map((a) => a.max)),
            };
        }
    }
    return parseSingleSignatureArity(sig);
}

export const FRAME_READ_MODES = READ_MODES;
export const FRAME_WRITE_MODES = WRITE_MODES;

/**
 * Severity of each verdict, used wherever report stages combine proofs: a higher rank is a worse verdict,
 * so a combined proof is the worst of its parts and a fault always wins.
 */
const SYNTACTIC_PROOF_RANK = Object.fromEntries(SYNTACTIC_PROOF_LEVELS.map((level) => [level, 3])) as Record<
    SyntacticProofLevel,
    number
>;

export const PROOF_RANK: Record<ArrowProofLevel, number> = {
    fault: 6,
    'not-checked': 5,
    authored: 4,
    ...SYNTACTIC_PROOF_RANK,
    'ir-wgsl': 2,
    'verified-message': 1,
    'verified-ts': 0,
};

// @topic report-claim-checking
/** Folds from `verified-ts`, the best verdict, so an empty list yields `verified-ts`. */
export function worstProof(levels: readonly ArrowProofLevel[]): ArrowProofLevel {
    let worst: ArrowProofLevel = 'verified-ts';
    for (const level of levels) {
        if (PROOF_RANK[level] > PROOF_RANK[worst]) worst = level;
    }
    return worst;
}

const VERIFIED_PROOFS: ReadonlySet<ArrowProofLevel> = new Set<ArrowProofLevel>([
    'verified-ts',
    'ir-wgsl',
    'verified-message',
    ...SYNTACTIC_PROOF_LEVELS,
]);

// @topic report-claim-checking
/** True only for proofs confirmed by a checker; `authored`, `not-checked` and `fault` are not. */
export function isVerifiedProof(level: ArrowProofLevel): boolean {
    return VERIFIED_PROOFS.has(level);
}

// @topic wgsl-shader-analysis
/** Returns the sample or storage scalar (`f32`, `u32`, `i32`) of a WGSL texture type, or `null` if it has none. */
export function wgslTextureScalar(typeText: string): 'f32' | 'u32' | 'i32' | null {
    const t = typeText.trim();
    const sampled = /^texture_(?:1d|2d|2d_array|3d|cube|cube_array|multisampled_2d)\s*<\s*(f32|u32|i32)\s*>$/.exec(t);
    if (sampled) return sampled[1] as 'f32' | 'u32' | 'i32';
    if (/^texture_(?:depth_(?:2d|2d_array|cube|cube_array|multisampled_2d)|external)$/.test(t)) return 'f32';
    const storage = /^texture_storage_(?:1d|2d|2d_array|3d)\s*<\s*([a-z0-9_]+)\s*,/i.exec(t);
    if (storage) {
        const fmt = storage[1]!.toLowerCase();
        if (fmt.endsWith('float') || fmt.includes('unorm') || fmt.endsWith('snorm')) return 'f32';
        if (fmt.endsWith('uint')) return 'u32';
        if (fmt.endsWith('sint')) return 'i32';
    }
    return null;
}

export interface EndpointProblem {
    what: string;
    message: string;
}

type EndpointSplit = { box: string; port: string } | { problem: string };

/**
 * Splits a `box.port` endpoint against the boxes declared in its picture. The longest matching box id wins,
 * so a box whose own id contains a dot keeps its whole id. A value that is itself a declared box is never
 * split, and a value that no box owns is left as written for the checker to reject.
 */
function splitEndpoint(
    value: string,
    boxIds: readonly string[],
    explicitPort: string | undefined,
): EndpointSplit | undefined {
    if (boxIds.includes(value)) return undefined;
    let owner: string | undefined;
    for (const id of boxIds) {
        if (value.startsWith(`${id}.`) && (owner === undefined || id.length > owner.length)) owner = id;
    }
    if (owner === undefined) return undefined;
    // An explicit port field beside a dotted endpoint would name two ports; the author must pick one form.
    if (explicitPort !== undefined) return { problem: `${value} already names a port` };
    const port = value.slice(owner.length + 1);
    if (port === '') return { problem: `${value} names box ${owner} with an empty port` };
    return { box: owner, port };
}

// @topic report-claim-checking
/**
 * Rewrites `box.port` arrow endpoints into a box and a port, once per report, so no later stage parses dots.
 * Returns copies and never mutates the input. An endpoint that cannot be read is left as written and reported.
 */
export function canonicalizeArrowEndpoints(doc: ReportDocument): { doc: ReportDocument; problems: EndpointProblem[] } {
    const problems: EndpointProblem[] = [];
    const pictures = doc.pictures?.map((pic) => {
        const boxIds = (pic.boxes ?? []).map((box) => box.id);
        const arrows = pic.arrows?.map((arrow) => {
            const copy: ReportElementSpec = { ...arrow };
            const ends = [
                ['from', 'fromPort'],
                ['to', 'toPort'],
            ] as const;
            for (const [end, portKey] of ends) {
                const value = arrow[end];
                if (value === undefined) continue;
                const split = splitEndpoint(value, boxIds, arrow[portKey]);
                if (split === undefined) continue;
                if ('problem' in split) {
                    problems.push({ what: `${pic.id}/arrow ${arrow.id}`, message: split.problem });
                } else {
                    copy[end] = split.box;
                    copy[portKey] = split.port;
                }
            }
            return copy;
        });
        return { ...pic, arrows };
    });
    return { doc: { ...doc, pictures }, problems };
}

export interface ArrowBundleSelection {
    key: string;
    from: string;
    to: string;
    group?: string;
    arrowIds: string[];
    portNames: string[];
    label: string;
}

interface BundleBucket {
    from: string;
    to: string;
    group?: string;
    arrows: ReportElement[];
}

function describeBundle(bucket: BundleBucket, boxes: readonly ReportElement[]): ArrowBundleSelection {
    const fromBox = boxes.find((box) => box.id === bucket.from);
    const toBox = boxes.find((box) => box.id === bucket.to);
    const portNames = [
        ...new Set(
            bucket.arrows.map((arrow) => {
                const fromPort = fromBox?.outputs?.find((p) => p.id === arrow.fromPort);
                const toPort = toBox?.inputs?.find((p) => p.id === arrow.toPort);
                return fromPort?.name ?? toPort?.name ?? arrow.fromPort ?? arrow.toPort ?? arrow.title;
            }),
        ),
    ];
    const shown = portNames.slice(0, 3).join(', ');
    const more = portNames.length > 3 ? `, +${portNames.length - 3}` : '';
    const counted = `${bucket.arrows.length} ports: ${shown}${more}`;
    const pair = `${bucket.from}-${bucket.to}`;
    return {
        key: bucket.group === undefined ? pair : `${pair}-${bucket.group}`,
        from: bucket.from,
        to: bucket.to,
        group: bucket.group,
        arrowIds: bucket.arrows.map((arrow) => arrow.id),
        portNames,
        label: bucket.group === undefined ? counted : `${bucket.group} · ${counted}`,
    };
}

// @topic report-claim-checking
/**
 * Chooses the parallel arrows that draw as one bundle, with the label and port names the bundle shows.
 * A `group` is the author's claim that its arrows belong together, so it bundles from two arrows at any level.
 * Without a group, two or three parallel wires still show which port feeds which, so only `bundle: true`
 * bundles them early; overview pictures and `bundle: 'auto'` wait for four.
 * Backward arrows never bundle. `resolve` decides backwardness once and this function only reads the flag.
 */
export function selectArrowBundles(
    pic: { level?: 'overview' | 'detail'; bundle?: boolean | 'auto' },
    arrows: readonly ReportElement[],
    boxes: readonly ReportElement[],
): ArrowBundleSelection[] {
    if (pic.bundle === false) return [];
    const pairMinimum = pic.bundle === true ? 2 : pic.bundle === 'auto' || pic.level === 'overview' ? 4 : undefined;
    const groupBuckets = new Map<string, BundleBucket>();
    const pairBuckets = new Map<string, BundleBucket>();
    for (const arrow of arrows) {
        if (arrow.backward === true) continue;
        const from = arrow.from!;
        const to = arrow.to!;
        const pair = `${from}\0${to}`;
        const buckets = arrow.group === undefined ? pairBuckets : groupBuckets;
        const bucketKey = arrow.group === undefined ? pair : `${pair}\0${arrow.group}`;
        const bucket: BundleBucket = buckets.get(bucketKey) ?? { from, to, group: arrow.group, arrows: [] };
        bucket.arrows.push(arrow);
        buckets.set(bucketKey, bucket);
    }
    const selections: ArrowBundleSelection[] = [];
    for (const bucket of groupBuckets.values()) {
        if (bucket.arrows.length >= 2) selections.push(describeBundle(bucket, boxes));
    }
    if (pairMinimum !== undefined) {
        for (const bucket of pairBuckets.values()) {
            if (bucket.arrows.length >= pairMinimum) selections.push(describeBundle(bucket, boxes));
        }
    }
    return selections;
}
