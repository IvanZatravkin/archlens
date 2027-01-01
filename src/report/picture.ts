// @feature checked-change-reports

import ELK, { type ElkExtendedEdge, type ElkNode } from 'elkjs/lib/elk.bundled.js';
import {
    PARALLEL_WIRE_GAP,
    PIN_CLEARANCE,
    buildCrossLaneRoute,
    gapSegmentY,
    lineHitRect,
    parseBracketSegments,
    placeLabelClear,
    pointsToSegments,
    routeInLaneBundle,
    routeInLaneCall,
    separateVerticalSegments,
    type RouteSegment,
} from './picture-route';
import { selectArrowBundles, isVerifiedProof, worstProof } from './contract-proof';
import {
    escSvg,
    proofWireClasses,
    renderBadgePillSvg,
    renderBundleBracketSvg,
    renderPortRowSvg,
    type BundleBracketGeometry,
    type PortRowGeometry,
} from './contract-svg';
import {
    ARROW_KINDS,
    NOT_ANALYSED,
    PROOF_DISPLAY,
    VISIBLE_WIRE_PROOF_TAGS,
    feedbackLabel,
    type ArrowKind,
    type ArrowProofLevel,
    type PortBundleSummary,
    type PortModel,
    type ReportElement,
    type ReportModel,
    type ReportTypeModel,
} from './model';

type Lane = ReportModel['lanes'][number];
type Picture = ReportModel['pictures'][number];
export interface Point {
    x: number;
    y: number;
}
export interface Rect extends Point {
    w: number;
    h: number;
}
/** One line of SVG text: `x`/`y` are the left end of its baseline; `w` is the estimated advance width. */
export interface TextLine {
    text: string;
    cls: TextClass;
    x: number;
    y: number;
    w: number;
    proofFor?: string;
}
type LabelBlock = [TextClass, string, proofFor?: string];
export interface LaneGeometry {
    lane: Lane;
    /** Full column, header included. */
    frame: Rect;
    header: Rect;
    lines: TextLine[];
    /** Set only when a cross-lane wire crosses this lane above its first box, forcing the offset. */
    topWireConstraint?: string;
}
export interface ZoomLinkGeometry {
    text: string;
    targetId: string;
    x: number;
    y: number;
    w: number;
}
export interface BoxGeometry {
    element: ReportElement;
    frame: Rect;
    lines: TextLine[];
    badge?: Rect & { text: string };
    ports?: PortRowGeometry[];
    zoomLink?: ZoomLinkGeometry;
}
export interface WireGeometry {
    element: ReportElement;
    /** Orthogonal polyline; the first point lies on `ports[0]`, the last on `ports[1]`. */
    points: Point[];
    ports: [Point, Point];
    lines: TextLine[];
    /** False when an endpoint box already shows the same marker word. */
    badge: boolean;
    proofPill?: Rect & { text: string; cls: string };
    /** Panel ids of the producer's output port and the consumer's input port, when the arrow names them. */
    fromPanelId?: string;
    toPanelId?: string;
}
export type BundleGeometry = BundleBracketGeometry;
export type { PortRowGeometry };
// @topic svg-diagram-drawing
export interface PictureGeometry {
    picture: Picture;
    width: number;
    height: number;
    lanes: LaneGeometry[];
    boxes: BoxGeometry[];
    wires: WireGeometry[];
    bundles?: BundleGeometry[];
    empty: TextLine[];
}

/** Font sizes and weights of every SVG text class; widths are estimated from them, never measured. */
const FONTS = {
    lane: { size: 15, weight: 600, mono: false },
    caption: { size: 13, weight: 400, mono: false },
    note: { size: 12, weight: 400, mono: false },
    title: { size: 14, weight: 600, mono: false },
    sub: { size: 13, weight: 400, mono: false },
    ref: { size: 11, weight: 400, mono: true },
    label: { size: 12, weight: 400, mono: true },
    badge: { size: 11, weight: 700, mono: false },
} as const;
export type TextClass = keyof typeof FONTS;
export const PICTURE_FONTS = FONTS;
const LINE = 1.5;

const BOX_W = 250;
const PAD = 10;
const LANE_PAD = 14;
const LABEL_W = 140;
const NODE_GAP = 30;
const PORT_GAP = 46;
const MAX_RATIO = 2;
const PORT_ROW_H = 22;
const PORT_ROW_LINE_STEP = 18;
const PORT_ROW_GAP = 4;
const PORT_TOP_PAD = 8;
const PORT_ITEM_GAP = 6;
const PORT_NAME_FONT = { size: 12, weight: 600, mono: false } as const;
const MAX_PORT_TYPE_CHARS = 44;

// @topic svg-diagram-drawing
export const text = (t: TextLine, cls = '') =>
    `<text class="t-${t.cls}${cls ? ` ${cls}` : ''}" x="${t.x}" y="${t.y}">${escSvg(t.text)}</text>`;
const path = (ps: Point[]) => 'M' + ps.map((p) => `${p.x},${p.y}`).join('L');
export const KINDS: readonly ArrowKind[] = ARROW_KINDS;
export const TIP_PATHS: Record<ArrowKind, string> = {
    call: 'M0,0L10,5L0,10z',
    return: 'M0,1L10,5L0,9L3,5z',
    message: 'M0,0L10,5L0,10',
    transfer: 'M0,5L5,0L10,5L5,10z',
    gpu: 'M0,0L7,0L10,5L7,10L0,10z',
    render: 'M0,0L5,5L0,10M5,0L10,5L5,10',
    channel: 'M0,5A5,5 0 1 0 10,5A5,5 0 1 0 0,5z',
};
export const KIND_WORDS: Record<ArrowKind, string> = {
    call: 'call in one thread',
    return: 'data return',
    message: 'message (a copy)',
    transfer: 'transfer (the sender loses it)',
    gpu: 'GPU commands',
    render: 'renders (JSX)',
    channel: 'declared channel (pattern only, not proof)',
};

/**
 * Character advance in em, generous for the widest common UI sans (DejaVu Sans, the Linux system-ui fallback), so an
 * estimate is never narrower than the rendered text; the browser suite measures the real widths.
 */
function em(ch: string, bold: boolean): number {
    const w = /[MW@%]/.test(ch)
        ? 1
        : /[mw]/.test(ch)
          ? 0.92
          : /[A-Z]/.test(ch)
            ? 0.76
            : /[ijlI.,:;'!|]/.test(ch)
              ? 0.34
              : /[ frt()[\]\-/]/.test(ch)
                ? 0.45
                : 0.64;
    return bold ? w * 1.1 : w;
}
function advanceFont(f: { size: number; weight: number; mono: boolean }, value: string): number {
    const ems = f.mono ? value.length * 0.61 : [...value].reduce((n, ch) => n + em(ch, f.weight >= 600), 0);
    return Math.ceil(ems * f.size);
}
// @topic svg-diagram-drawing
export const advance = (cls: TextClass, value: string) => advanceFont(FONTS[cls], value);
const portNameAdvance = (value: string) => advanceFont(PORT_NAME_FONT, value);

function splitWordCharsNoOrphan(word: string, cls: TextClass, width: number): string[] {
    const chunks: string[] = [];
    let cur = '';
    for (const ch of word) {
        if (cur && advance(cls, cur + ch) > width) {
            chunks.push(cur);
            cur = '';
        }
        cur += ch;
    }
    if (cur) chunks.push(cur);
    if (chunks.length >= 2) {
        const last = chunks[chunks.length - 1]!;
        const prev = chunks[chunks.length - 2]!;
        if (last.length <= 2 && prev.length >= 5) {
            const shift = Math.min(3 - last.length, prev.length - 4);
            if (shift > 0 && advance(cls, prev.slice(prev.length - shift) + last) <= width) {
                chunks[chunks.length - 2] = prev.slice(0, prev.length - shift);
                chunks[chunks.length - 1] = prev.slice(prev.length - shift) + last;
            }
        }
    }
    return chunks;
}

const TRAILING_PUNCT_TOKEN = /^(?:\s+|\s*(?:\(\)|\[\]|[)\].,;:]+)+\s*)$/;

/** Splits on natural delimiters while keeping trailing punctuation attached to the preceding token. */
function wrapTokens(value: string): string[] {
    const tokens: string[] = [];
    for (const part of value.split(/(?<=[ (,/_]|::|->)/)) {
        if (!part) continue;
        if (tokens.length > 0 && TRAILING_PUNCT_TOKEN.test(part)) {
            tokens[tokens.length - 1] += part;
        } else {
            tokens.push(part);
        }
    }
    return tokens;
}

// @topic svg-diagram-drawing
/** Greedy wrap on natural token boundaries (` `, `(`, `,`, `/`, `_`, `::`, `->`, camelCase); avoids tiny orphans. */
export function wrap(value: string, cls: TextClass, width: number): string[] {
    const fits = (t: string) => advance(cls, t.trimEnd()) <= width;
    const out: string[] = [];
    let cur = '';
    for (const word of wrapTokens(value)) {
        if (fits(cur + word)) {
            cur += word;
            continue;
        }
        if (cur.trim()) out.push(cur.trimEnd());
        if (fits(word)) {
            cur = word;
            continue;
        }
        cur = '';
        for (const sub of word.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[^.]{3}\.)(?=[^.]{4})/)) {
            if (fits(cur + sub)) {
                cur += sub;
                continue;
            }
            if (cur.trim()) out.push(cur.trimEnd());
            if (fits(sub)) {
                cur = sub;
                continue;
            }
            const parts = splitWordCharsNoOrphan(sub, cls, width);
            for (let i = 0; i < parts.length - 1; i++) out.push(parts[i]!);
            cur = parts[parts.length - 1] ?? '';
        }
    }
    if (cur.trim()) out.push(cur.trimEnd());
    return out.length ? out : [''];
}

/** Stacks wrapped blocks top-down from `y`, returning lines and the height used. */
function stack(
    blocks: Array<[TextClass, string, number]>,
    x: number,
    y: number,
): { lines: TextLine[]; height: number } {
    const lines: TextLine[] = [];
    let at = y;
    for (const [cls, value, width] of blocks)
        for (const t of wrap(value, cls, width)) {
            const h = FONTS[cls].size * LINE;
            lines.push({ text: t, cls, x, y: at + FONTS[cls].size, w: advance(cls, t) });
            at += h;
        }
    return { lines, height: at - y };
}

const badgeWidth = (marker: string) => advance('badge', marker) + 14;
const hasExplicitPorts = (e: ReportElement) => (e.inputs?.length ?? 0) > 0 || (e.outputs?.length ?? 0) > 0;
const zoomReserveWidth = (e: ReportElement) => (e.zoom ? advance('badge', 'zoom ↗') + 12 : 0);

const CALLABLE_MODIFIERS = new Set(['export', 'default', 'declare', 'pub', 'async', 'unsafe', 'const']);
const WGSL_STAGE_ATTRS = new Set(['vertex', 'fragment', 'compute']);

function skipQuotedOrLifetime(text: string, index: number): number {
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
        const next = text[index + 1];
        if (next === '\\') {
            let i = index + 2;
            if (i < text.length) i++;
            while (i < text.length && text[i] !== "'" && text[i] !== '\n') i++;
            return text[i] === "'" ? i + 1 : index + 1;
        }
        if (next !== undefined && next !== "'" && next !== '\n' && text[index + 2] === "'") {
            return index + 3;
        }
        if (next !== undefined && /[A-Za-z_]/.test(next)) {
            let j = index + 2;
            while (j < text.length && /[A-Za-z0-9_]/.test(text[j]!)) j++;
            return j;
        }
    }
    return index;
}

function skipAngleGroup(s: string, start: number): number {
    if (s[start] !== '<') return -1;
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    for (let i = start; i < s.length; i++) {
        const after = skipQuotedOrLifetime(s, i);
        if (after > i) {
            i = after - 1;
            continue;
        }
        const ch = s[i]!;
        if (ch === '<') angle++;
        else if (ch === '>' && s[i - 1] !== '=' && s[i - 1] !== '-') {
            angle--;
            if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) return i + 1;
        } else if (ch === '(') paren++;
        else if (ch === ')' && paren > 0) paren--;
        else if (ch === '{') brace++;
        else if (ch === '}' && brace > 0) brace--;
        else if (ch === '[') bracket++;
        else if (ch === ']' && bracket > 0) bracket--;
    }
    return -1;
}

function findMatchingParen(s: string, start: number): number {
    let paren = 0;
    let angle = 0;
    let brace = 0;
    let bracket = 0;
    for (let i = start; i < s.length; i++) {
        const after = skipQuotedOrLifetime(s, i);
        if (after > i) {
            i = after - 1;
            continue;
        }
        const ch = s[i]!;
        if (ch === '(') paren++;
        else if (ch === ')') {
            paren--;
            if (paren === 0 && angle === 0 && brace === 0 && bracket === 0) return i;
        } else if (ch === '<') angle++;
        else if (ch === '>' && angle > 0 && s[i - 1] !== '=' && s[i - 1] !== '-') angle--;
        else if (ch === '{') brace++;
        else if (ch === '}' && brace > 0) brace--;
        else if (ch === '[') bracket++;
        else if (ch === ']' && bracket > 0) bracket--;
    }
    return -1;
}

function splitTopLevel(raw: string, sep: string): string[] {
    const out: string[] = [];
    let paren = 0;
    let angle = 0;
    let brace = 0;
    let bracket = 0;
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
        const after = skipQuotedOrLifetime(raw, i);
        if (after > i) {
            i = after - 1;
            continue;
        }
        const ch = raw[i]!;
        if (ch === '(') paren++;
        else if (ch === ')' && paren > 0) paren--;
        else if (ch === '<') angle++;
        else if (ch === '>' && angle > 0 && raw[i - 1] !== '=' && raw[i - 1] !== '-') angle--;
        else if (ch === '{') brace++;
        else if (ch === '}' && brace > 0) brace--;
        else if (ch === '[') bracket++;
        else if (ch === ']' && bracket > 0) bracket--;
        else if (ch === sep && paren === 0 && angle === 0 && brace === 0 && bracket === 0) {
            out.push(raw.slice(start, i).trim());
            start = i + 1;
        }
    }
    const tail = raw.slice(start).trim();
    if (tail) out.push(tail);
    return out;
}

function stripWgslAttributes(text: string): string {
    return text.replace(/@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*/g, '').trim();
}

function stripRustNoise(text: string): string {
    return text
        .replace(/&'[A-Za-z_][A-Za-z0-9_]*\s+/g, '&')
        .replace(/<\s*'[A-Za-z_][A-Za-z0-9_]*\s*,\s*/g, '<')
        .replace(/,\s*'[A-Za-z_][A-Za-z0-9_]*\s*>/g, '>')
        .replace(/<\s*'[A-Za-z_][A-Za-z0-9_]*\s*>/g, '')
        .replace(/'[A-Za-z_][A-Za-z0-9_]*\s+/g, '')
        .replace(/\b(?:[a-z_][a-z0-9_]*::)+([A-Za-z_][A-Za-z0-9_]*)/g, '$1');
}

function collapseLongBraces(text: string): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
        if (text[i] !== '{') {
            out += text[i]!;
            i++;
            continue;
        }
        let depth = 0;
        let end = -1;
        for (let j = i; j < text.length; j++) {
            const after = skipQuotedOrLifetime(text, j);
            if (after > j) {
                j = after - 1;
                continue;
            }
            const ch = text[j]!;
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    end = j;
                    break;
                }
            }
        }
        if (end >= 0 && end - i + 1 > 12) {
            out += '{…}';
            i = end + 1;
        } else {
            out += text[i]!;
            i++;
        }
    }
    return out;
}

function cleanCompactType(rawType: string): string {
    return collapseLongBraces(stripRustNoise(stripWgslAttributes(rawType.replace(/\s+/g, ' ').trim())));
}

function stripCallablePrefix(sig: string): string | null {
    const text = sig.trim();
    if (!text) return null;
    if (text.startsWith('(')) return text;

    let i = 0;
    let sawStageAttr = false;
    let sawFnKeyword = false;
    let sawAsync = false;

    while (i < text.length) {
        while (i < text.length && /\s/.test(text[i]!)) i++;
        const ch = text[i];
        if (ch === undefined) return null;

        if (ch === '@') {
            i++;
            const attrStart = i;
            while (i < text.length && /[A-Za-z0-9_:]/.test(text[i]!)) i++;
            if (WGSL_STAGE_ATTRS.has(text.slice(attrStart, i).toLowerCase())) sawStageAttr = true;
            while (i < text.length && /\s/.test(text[i]!)) i++;
            if (text[i] === '(') {
                const close = findMatchingParen(text, i);
                if (close < 0) return null;
                i = close + 1;
            }
            continue;
        }

        if (ch === '<') {
            if (!sawStageAttr && !sawFnKeyword && !sawAsync) return null;
            const close = skipAngleGroup(text, i);
            if (close < 0) return null;
            i = close;
            continue;
        }

        if (ch === '(') {
            if (sawFnKeyword || sawStageAttr) return text.slice(i);
            if (sawAsync) {
                const close = findMatchingParen(text, i);
                if (close < 0) return null;
                const rest = text.slice(close + 1).trim();
                if (/^(?:=>|->|:)/.test(rest)) return text.slice(i);
            }
            return null;
        }

        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            while (i < text.length && /[A-Za-z0-9_$]/.test(text[i]!)) i++;
            const word = text.slice(start, i);

            if (word === 'pub') {
                while (i < text.length && /\s/.test(text[i]!)) i++;
                if (text[i] === '(') {
                    const close = findMatchingParen(text, i);
                    if (close < 0) return null;
                    i = close + 1;
                }
                continue;
            }
            if (word === 'extern') {
                while (i < text.length && /\s/.test(text[i]!)) i++;
                if (text[i] === '"') i = skipQuotedOrLifetime(text, i);
                continue;
            }
            if (word === 'async') {
                sawAsync = true;
                continue;
            }
            if (CALLABLE_MODIFIERS.has(word)) {
                continue;
            }
            if (word === 'fn' || word === 'function') {
                sawFnKeyword = true;
                while (i < text.length && /\s/.test(text[i]!)) i++;
                if (/[A-Za-z_$]/.test(text[i] ?? '')) {
                    while (i < text.length && /[A-Za-z0-9_$]/.test(text[i]!)) i++;
                }
                continue;
            }
            return null;
        }

        return null;
    }
    return null;
}

function compactParamType(param: string): string {
    const noAttr = stripWgslAttributes(param.trim());
    if (/^(?:&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?|mut\s+)?self(?:\s*:[\s\S]+)?$/.test(noAttr)) {
        return '';
    }
    if (/^this(?:\s*:[\s\S]+)?$/.test(noAttr)) {
        return '';
    }
    const colonParts = splitTopLevel(noAttr, ':');
    if (colonParts.length >= 2) {
        const rawName = colonParts[0]!.trim();
        const rawType = colonParts.slice(1).join(':').trim();
        const optional = rawName.endsWith('?');
        const cleanType = cleanCompactType(rawType);
        return optional && !cleanType.endsWith('?') ? `${cleanType}?` : cleanType;
    }
    return cleanCompactType(noAttr);
}

function compactParamForTightBudget(param: string): string {
    return param
        .replace(/\b(?:impl\s+)?Fn(?:Mut|Once)?\s*\([^)]*\)\s*(?:->\s*\S+(?:<[^>]*>)?)?/g, 'Fn(…)')
        .replace(/<[^>]{13,}>/g, '<…>');
}

function capChars(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    let sliced = text.slice(0, Math.max(1, maxChars - 1)).trimEnd();
    if (sliced.endsWith('→')) sliced = sliced.slice(0, -1).trimEnd();
    else if (sliced.endsWith('->')) sliced = sliced.slice(0, -2).trimEnd();
    return `${sliced || text.slice(0, 1)}…`;
}

function compactSignature(sig: string, maxChars: number): string {
    const callable = stripCallablePrefix(sig);
    if (!callable) return cleanCompactType(sig);
    const close = findMatchingParen(callable, 0);
    if (close < 0) return cleanCompactType(callable);
    const rawParams = callable.slice(1, close).trim();
    const rawRest = callable.slice(close + 1).trim();
    const arrowMatch = /^(?:=>|->|:)\s*(.*)$/.exec(rawRest);
    const retClean = arrowMatch ? cleanCompactType(arrowMatch[1] ?? '') : '';
    const suffix = arrowMatch ? (retClean ? ` → ${retClean}` : '') : rawRest ? ` ${cleanCompactType(rawRest)}` : '';
    const rawParamList = rawParams ? splitTopLevel(rawParams, ',') : [];
    let params = rawParamList.map(compactParamType).filter((p) => p.length > 0);
    if (rawParamList.length > 0 && params.length === 0) params = ['self'];
    const full = `(${params.join(', ')})${suffix}`;
    if (full.length <= maxChars) return full;
    for (let keep = params.length - 1; keep >= 1; keep--) {
        const cand = `(${params.slice(0, keep).join(', ')}, …)${suffix}`;
        if (cand.length <= maxChars) return cand;
    }
    if (params.length >= 1) {
        const firstCompact = compactParamForTightBudget(params[0]!);
        const cand = `(${firstCompact}${params.length > 1 ? ', …' : ''})${suffix}`;
        if (cand.length <= maxChars) return cand;
    }
    const minForm = `(${params.length ? '…' : ''})${suffix}`;
    return minForm.length <= maxChars ? minForm : capChars(minForm, maxChars);
}

function truncateTypeToWidth(text: string, maxPx: number): string {
    if (advance('ref', text) <= maxPx) return text;
    let k = Math.min(text.length - 1, Math.floor(maxPx / (0.61 * FONTS.ref.size)));
    while (k > 3 && advance('ref', `${text.slice(0, k).trimEnd()}…`) > maxPx) k--;
    let prefix = text.slice(0, Math.max(1, k)).trimEnd();
    if (prefix.endsWith('→')) prefix = prefix.slice(0, -1).trimEnd();
    else if (prefix.endsWith('->')) prefix = prefix.slice(0, -2).trimEnd();
    return `${prefix || text.slice(0, 1)}…`;
}

interface PortChip {
    text: string;
    w: number;
}

interface PlannedPortRow {
    typeLabel?: string;
    twoLine: boolean;
    rowH: number;
    requiredW: number;
    inlineChip?: PortChip;
    feedbackChips: PortChip[];
}

function planPortRow(p: PortModel, typeDefs: Map<string, ReportTypeModel>, targetBoxW: number): PlannedPortRow {
    const chip = (text: string): PortChip => ({ text, w: advance('badge', text) + 10 });
    const feedbackChips = (p.feedback ?? []).map((entry) => chip(feedbackLabel([entry])));
    const inlineChip = p.sourceTag && !feedbackChips.length ? chip(p.sourceTag) : undefined;
    const chips = { inlineChip, feedbackChips };
    const padW = 2 * (PAD + 4);
    const nameW = portNameAdvance(p.name) + PORT_ITEM_GAP;
    const toTagW = p.toTag ? advance('badge', p.toTag) + PORT_ITEM_GAP : 0;
    const proofW = isVerifiedProof(p.proof) ? 0 : advance('badge', PROOF_DISPLAY[p.proof].shortTag) + 10;
    const fixedW = padW + nameW + toTagW + proofW + (inlineChip ? inlineChip.w + PORT_ITEM_GAP : 0);
    const chipLineW = padW + Math.max(0, ...feedbackChips.map(({ w }) => w));
    const rowH = PORT_ROW_H + feedbackChips.length * PORT_ROW_LINE_STEP;
    const raw = p.displayType ?? p.typeRef;
    const clean = raw ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!clean) {
        return { ...chips, twoLine: false, rowH, requiredW: Math.max(fixedW, chipLineW) };
    }
    const fullLineMaxPx = Math.max(80, targetBoxW - 2 * (PAD + 4));
    const fullLineMaxChars = Math.max(24, Math.floor(fullLineMaxPx / (0.61 * FONTS.ref.size)));
    const td = p.typeRef ? typeDefs.get(p.typeRef) : undefined;
    const compacted = compactSignature(clean, fullLineMaxChars);
    const useNamedRef = Boolean(
        td &&
        td.label &&
        td.label !== p.name &&
        (clean.length > 20 || compacted !== clean) &&
        td.label.length < clean.length,
    );
    let typeLabel = useNamedRef && td ? capChars(td.label.replace(/\s+/g, ' ').trim(), fullLineMaxChars) : compacted;
    typeLabel = truncateTypeToWidth(typeLabel, fullLineMaxPx);

    const typeW = advance('ref', typeLabel);
    const singleLineW = fixedW + typeW + PORT_ITEM_GAP;
    if (singleLineW <= targetBoxW) {
        return { ...chips, typeLabel, twoLine: false, rowH, requiredW: Math.max(singleLineW, chipLineW) };
    }
    const line2W = PAD + 4 + typeW + PAD + 4;
    return {
        ...chips,
        typeLabel,
        twoLine: true,
        rowH: rowH + PORT_ROW_LINE_STEP,
        requiredW: Math.max(fixedW, line2W, chipLineW),
    };
}

function boxMinWidth(e: ReportElement, typeDefs: Map<string, ReportTypeModel>, targetBoxW: number): number {
    const ports = [...(e.inputs ?? []), ...(e.outputs ?? [])];
    return Math.max(BOX_W, ...ports.map((p) => planPortRow(p, typeDefs, targetBoxW).requiredW));
}

function boxText(e: ReportElement, boxW: number): Array<[TextClass, string, number]> {
    const titleW = boxW - 2 * PAD - zoomReserveWidth(e);
    const bodyW = boxW - 2 * PAD;
    const blocks: Array<[TextClass, string, number]> = [['title', e.title, Math.max(80, titleW)]];
    if (e.sub) blocks.push(['sub', e.sub, bodyW]);
    if (e.refs.length) blocks.push(['ref', e.refs.join(' · '), bodyW]);
    return blocks;
}

function portBlockHeight(e: ReportElement, typeDefs: Map<string, ReportTypeModel>, targetBoxW: number): number {
    const ports = [...(e.inputs ?? []), ...(e.outputs ?? [])];
    if (ports.length === 0) return 0;
    const rowsH = ports.reduce((sum, p) => sum + planPortRow(p, typeDefs, targetBoxW).rowH, 0);
    return PORT_TOP_PAD + rowsH + (ports.length - 1) * PORT_ROW_GAP;
}

function findBoxPort(e: ReportElement, direction: 'input' | 'output', portId?: string): PortModel | undefined {
    if (!portId) return undefined;
    const list = direction === 'input' ? (e.inputs ?? []) : (e.outputs ?? []);
    return list.find((p) => p.id === portId);
}

function buildPortRows(
    element: ReportElement,
    frame: Rect,
    startY: number,
    typeDefs: Map<string, ReportTypeModel>,
    targetBoxW: number,
): PortRowGeometry[] {
    const allPorts = [...(element.inputs ?? []), ...(element.outputs ?? [])];
    let curRowY = startY;
    return allPorts.map((p) => {
        const plan = planPortRow(p, typeDefs, targetBoxW);
        const rowY = curRowY;
        curRowY += plan.rowH + PORT_ROW_GAP;

        const baseY = rowY + 15;
        const pinX = p.direction === 'input' ? frame.x : frame.x + frame.w;
        const pinY = rowY + PORT_ROW_H / 2;
        let curX = frame.x + PAD + 4;

        const feedbackY = rowY + PORT_ROW_H + (plan.twoLine ? PORT_ROW_LINE_STEP : 0) + 2;
        const sourceTagRects = plan.inlineChip
            ? [{ ...plan.inlineChip, x: curX, y: rowY + 3, h: 16 }]
            : plan.feedbackChips.map((chip, index) => ({
                  ...chip,
                  x: curX,
                  y: feedbackY + index * PORT_ROW_LINE_STEP,
                  h: 16,
              }));
        if (plan.inlineChip) curX += plan.inlineChip.w + PORT_ITEM_GAP;

        const nameW = portNameAdvance(p.name);
        const nameText: PortRowGeometry['nameText'] = {
            text: p.name,
            cls: 'port-name',
            x: curX,
            y: baseY,
            w: nameW,
        };
        curX += nameW + PORT_ITEM_GAP;

        let typeText: PortRowGeometry['typeText'];
        if (plan.typeLabel) {
            const w = advance('ref', plan.typeLabel);
            const panelId = p.typeRef ? (typeDefs.get(p.typeRef)?.panelId ?? `type-${p.typeRef}`) : undefined;
            typeText = {
                text: plan.typeLabel,
                cls: 'port-type',
                x: plan.twoLine ? frame.x + PAD + 4 : curX,
                y: plan.twoLine ? baseY + PORT_ROW_LINE_STEP : baseY,
                w,
                ...(panelId ? { panelId } : {}),
            };
            if (!plan.twoLine) curX += w + PORT_ITEM_GAP;
        }

        let toTagText: PortRowGeometry['toTagText'];
        if (p.toTag) {
            const w = advance('badge', p.toTag);
            toTagText = { text: p.toTag, cls: 'port-tag', x: curX, y: baseY, w };
        }

        const proofMeta = PROOF_DISPLAY[p.proof];
        const pillW = advance('badge', proofMeta.shortTag) + 10;
        const proofPill = isVerifiedProof(p.proof)
            ? undefined
            : {
                  x: frame.x + frame.w - PAD - 4 - pillW,
                  y: rowY + 3,
                  w: pillW,
                  h: 16,
                  text: proofMeta.shortTag,
                  cls: proofMeta.pillClass,
              };

        return {
            port: p,
            boxId: element.id,
            rowRect: { x: frame.x + PAD, y: rowY, w: frame.w - 2 * PAD, h: plan.rowH },
            pin: { x: pinX, y: pinY },
            ...(plan.twoLine ? { twoLine: true } : {}),
            ...(sourceTagRects.length ? { sourceTagRects } : {}),
            nameText,
            ...(typeText ? { typeText } : {}),
            ...(toTagText ? { toTagText } : {}),
            ...(proofPill ? { proofPill } : {}),
        };
    });
}

/** Formats one side of a wire `out → in` label, keeping it <= `maxChars` and free of ambiguous chained arrows. */
function formatMappingSide(raw: string, maxChars = 22): string {
    const trimmed = raw.trim();
    const stripped = trimmed.replace(
        /^[A-Za-z_$][A-Za-z0-9_$.:]*\s*\/\s*(?=[(@{[]|(?:pub|async|fn|function|impl)\b|.*(?:->|→))/,
        '',
    );
    const compacted = capChars(compactSignature(stripped, maxChars), maxChars);
    if (compacted.includes('→') || compacted.includes('->')) {
        const inner = capChars(compactSignature(stripped, maxChars - 2), maxChars - 2);
        if (inner.includes('→') || inner.includes('->')) {
            if (inner.startsWith('(') && findMatchingParen(inner, 0) === inner.length - 1) return inner;
            return `(${inner})`;
        }
        return inner;
    }
    return compacted;
}

/** The wire's type mapping, `out → in`, each side compacted to 22 characters; two lines when one would not fit. */
function mappingBlocks(a: ReportElement, width: number): Array<[TextClass, string]> {
    const check = a.arrowProof?.typeCheck;
    if (!check?.outType || !check.inType) return [];
    const resource = a.arrowProof?.flowCheck?.resource;
    const out = `${formatMappingSide(check.outType, 22)}${resource ? ` (${resource})` : ''}`;
    const inType = formatMappingSide(check.inType, 22);
    const whole = `${out} → ${inType}`;
    if (advance('label', whole) <= width) return [['label', whole]];
    return [
        ['label', out],
        ['label', `→ ${inType}`],
    ];
}

function makeWireProofPill(
    proof: ArrowProofLevel | undefined,
    anchorX: number,
    lines: TextLine[],
    bottom: number,
    center: boolean,
): (Rect & { text: string; cls: string }) | undefined {
    if (!proof || !VISIBLE_WIRE_PROOF_TAGS.has(proof)) return undefined;
    const meta = PROOF_DISPLAY[proof];
    const pillW = advance('badge', meta.shortTag) + 10;
    const topLine = lines[0];
    const pillY = topLine ? topLine.y - FONTS[topLine.cls].size - 19 : bottom - 16;
    const pillX = center ? anchorX - pillW / 2 : anchorX;
    return { x: pillX, y: pillY, w: pillW, h: 16, text: meta.shortTag, cls: meta.pillClass };
}

interface Placed {
    element: ReportElement;
    lane: number;
    boxW: number;
    textHeight: number;
    headerOffset: number;
}

interface BundleGroup {
    summary: PortBundleSummary;
    arrows: ReportElement[];
    from: string;
    to: string;
    crossLane: boolean;
    arrowKind: ArrowKind;
    srcSide: 'EAST' | 'WEST';
    dstSide: 'EAST' | 'WEST';
    srcElkPortId: string;
    dstElkPortId: string;
}

/**
 * Lays out one picture with ELK layered: one partition per lane, so each lane is one column; boxes keep their
 * authored row order inside a lane; cross-lane wires end on fixed-side or fixed-order ports. Calls inside a lane
 * are drawn as vertical wires between bottom and top ports, in the lane's own column.
 */
// @topic [svg-diagram-drawing, elk-graph-layout]
export async function layoutPicture(model: ReportModel, pic: Picture): Promise<PictureGeometry> {
    const rawBoxes = pic.elements.filter((e) => e.kind === 'box');
    const rawLaneIndex = new Map(model.lanes.map((l, i) => [l.id, i]));
    const activeLaneIndices = model.lanes
        .map((lane, i) => ({ lane, i }))
        .filter(({ lane, i }) => {
            if (rawBoxes.some((b) => rawLaneIndex.get(b.lane!) === i)) return true;
            if (pic.laneEmpty?.[lane.id]) return true;
            if (pic.level === 'detail') return false;
            return Boolean(pic.empty);
        })
        .map(({ i }) => i);
    const activeLanes = (activeLaneIndices.length ? activeLaneIndices : model.lanes.map((_, i) => i)).map(
        (i) => model.lanes[i]!,
    );
    const laneIndex = new Map(activeLanes.map((l, i) => [l.id, i]));
    const typeDefs = new Map((model.types ?? []).map((t) => [t.id, t]));
    const targetPortBoxW = activeLanes.length <= 2 ? 360 : 308;
    const laneBoxW = activeLanes.map((_, i) =>
        Math.max(
            BOX_W,
            ...rawBoxes
                .filter((b) => laneIndex.get(b.lane!) === i)
                .map((b) => boxMinWidth(b, typeDefs, targetPortBoxW)),
        ),
    );

    const boxes: Placed[] = rawBoxes
        .map((element) => {
            const lane = laneIndex.get(element.lane!)!;
            const boxW = laneBoxW[lane]!;
            const headerOffset = element.marker && element.zoom ? 2 : 0;
            return {
                element,
                lane,
                boxW,
                headerOffset,
                textHeight: stack(boxText(element, boxW), 0, 0).height + headerOffset,
            };
        })
        .sort((a, b) => a.lane - b.lane || (a.element.row ?? 0) - (b.element.row ?? 0));
    const byId = new Map(boxes.map((b) => [b.element.id, b]));
    const allArrows = pic.elements.filter((e) => e.kind === 'arrow');

    const arrowById = new Map(allArrows.map((a) => [a.id, a]));
    // Resolve decides a report's bundles; a hand-built picture gets the same rule from the shared selector.
    const bundleSummaries: PortBundleSummary[] =
        pic.bundles ??
        selectArrowBundles(pic, allArrows, rawBoxes).map((sel) => ({
            id: sel.key,
            from: sel.from,
            to: sel.to,
            arrowIds: sel.arrowIds,
            portNames: sel.portNames,
            label: sel.label,
            proof: worstProof(sel.arrowIds.map((id) => arrowById.get(id)!.arrowProof?.proof ?? 'authored')),
            panelId: `${pic.id}-bundle-${sel.key}`,
        }));

    const bundledArrowIds = new Set<string>();
    const bundleGroups: BundleGroup[] = [];
    for (const summary of bundleSummaries) {
        const groupArrows = summary.arrowIds.map((id) => arrowById.get(id)!);
        const { from, to } = summary;
        const fromBox = byId.get(from)!;
        const toBox = byId.get(to)!;
        const crossLane = fromBox.lane !== toBox.lane;
        const right = toBox.lane > fromBox.lane;
        const hasFromOut = groupArrows.some((a) => findBoxPort(fromBox.element, 'output', a.fromPort));
        const hasToIn = groupArrows.some((a) => findBoxPort(toBox.element, 'input', a.toPort));
        const srcSide: 'EAST' | 'WEST' = hasFromOut ? 'EAST' : right ? 'EAST' : 'WEST';
        const dstSide: 'EAST' | 'WEST' = hasToIn ? 'WEST' : right ? 'WEST' : 'EAST';

        const midArrow = groupArrows[Math.floor(groupArrows.length / 2)]!;
        const midFromPort = findBoxPort(fromBox.element, 'output', midArrow.fromPort);
        const midToPort = findBoxPort(toBox.element, 'input', midArrow.toPort);
        const srcElkPortId = midFromPort ? `port:${from}:out:${midFromPort.id}` : `bundle:${summary.id}:s`;
        const dstElkPortId = midToPort ? `port:${to}:in:${midToPort.id}` : `bundle:${summary.id}:t`;

        for (const a of groupArrows) bundledArrowIds.add(a.id);
        bundleGroups.push({
            summary,
            arrows: groupArrows,
            from,
            to,
            crossLane,
            arrowKind: groupArrows[0]!.arrowKind ?? 'call',
            srcSide,
            dstSide,
            srcElkPortId,
            dstElkPortId,
        });
    }

    // A backward arrow draws no wire: its `↺` chip on the consumer's input port is its whole rendering.
    const arrows = allArrows.filter((a) => a.backward !== true && !bundledArrowIds.has(a.id));
    const cross = arrows.filter((a) => byId.get(a.from!)!.lane !== byId.get(a.to!)!.lane);
    const calls = arrows.filter((a) => byId.get(a.from!)!.lane === byId.get(a.to!)!.lane);
    const crossBundles = bundleGroups.filter((bg) => bg.crossLane);
    const callBundles = bundleGroups.filter((bg) => !bg.crossLane);

    const markerOf = (id: string) => byId.get(id)!.element.marker;
    // An arrow without an authored label carries a generated title; the wire's kind already says it.
    const authored = (a: ReportElement) => a.title !== `${a.arrowKind}: ${a.from} → ${a.to}`;
    const channelText = (a: ReportElement) =>
        a.channelLabel && a.channel && a.channelLabel !== a.channel
            ? `${a.channelLabel} (${a.channel})`
            : (a.channelLabel ?? a.channel);
    const showBadge = (a: ReportElement) =>
        !!a.marker && markerOf(a.from!) !== a.marker && markerOf(a.to!) !== a.marker;
    const labelBlock = (t: string): [TextClass, string] => ['label', t];
    const labelBlocks = (a: ReportElement, width: number): Array<[TextClass, string]> => {
        const label = authored(a) ? a.title : a.arrowKind === 'channel' ? channelText(a) : undefined;
        return [
            ...(showBadge(a) ? [['badge', a.marker!] as [TextClass, string]] : []),
            ...(label ? wrap(label, 'label', width).map((t) => ['label', t] as [TextClass, string]) : []),
            ...(a.convert ? wrap(`convert: ${a.convert}`, 'label', width).map(labelBlock) : []),
            ...mappingBlocks(a, width),
        ];
    };
    const blockHeight = (blocks: LabelBlock[]) => blocks.reduce((h, [cls]) => h + FONTS[cls].size * LINE, 0);
    const emptyLanes = activeLanes.map((_, i) => i).filter((i) => !boxes.some((b) => b.lane === i));

    const portsOn = new Map<string, number>();
    const bump = (k: string) => portsOn.set(k, (portsOn.get(k) ?? 0) + 1);
    for (const a of cross) {
        const right = byId.get(a.to!)!.lane > byId.get(a.from!)!.lane;
        bump(`${a.from}:${right ? 'E' : 'W'}`);
        bump(`${a.to}:${right ? 'W' : 'E'}`);
    }
    for (const bg of crossBundles) {
        bump(`${bg.from}:${bg.srcSide === 'EAST' ? 'E' : 'W'}`);
        bump(`${bg.to}:${bg.dstSide === 'EAST' ? 'E' : 'W'}`);
    }
    /** Cross-lane ends that no authored port carries: each anchors on its box side, as its own ELK port. */
    const unaddressedEnds = (box: ReportElement): Array<{ id: string; side: 'EAST' | 'WEST' }> => {
        const ends: Array<{ id: string; side: 'EAST' | 'WEST' }> = [];
        for (const a of cross) {
            const right = byId.get(a.to!)!.lane > byId.get(a.from!)!.lane;
            if (a.from === box.id && !findBoxPort(box, 'output', a.fromPort))
                ends.push({ id: `${a.id}:s`, side: right ? 'EAST' : 'WEST' });
            if (a.to === box.id && !findBoxPort(box, 'input', a.toPort))
                ends.push({ id: `${a.id}:t`, side: right ? 'WEST' : 'EAST' });
        }
        for (const bg of crossBundles) {
            if (bg.from === box.id && bg.srcElkPortId === `bundle:${bg.summary.id}:s`)
                ends.push({ id: bg.srcElkPortId, side: bg.srcSide });
            if (bg.to === box.id && bg.dstElkPortId === `bundle:${bg.summary.id}:t`)
                ends.push({ id: bg.dstElkPortId, side: bg.dstSide });
        }
        return ends;
    };
    /** Each explicit port's pin y relative to its box top, from the rows buildPortRows stacks after ELK runs. */
    const pinOffsets = (b: Placed): Map<PortModel, number> => {
        const offsets = new Map<PortModel, number>();
        let rowY = PAD + b.textHeight + PORT_TOP_PAD;
        for (const p of [...(b.element.inputs ?? []), ...(b.element.outputs ?? [])]) {
            offsets.set(p, rowY + PORT_ROW_H / 2);
            rowY += planPortRow(p, typeDefs, targetPortBoxW).rowH + PORT_ROW_GAP;
        }
        return offsets;
    };
    /** Top of the anchor band under the port block; unaddressed anchors sit one PORT_GAP apart inside it. */
    const anchorBandTop = (b: Placed) => PAD + b.textHeight + portBlockHeight(b.element, typeDefs, targetPortBoxW);

    const heightOf = (b: Placed) => {
        const contentH = b.textHeight + portBlockHeight(b.element, typeDefs, targetPortBoxW) + 2 * PAD;
        if (hasExplicitPorts(b.element)) return contentH + unaddressedEnds(b.element).length * PORT_GAP;
        return Math.max(
            contentH,
            (Math.max(portsOn.get(`${b.element.id}:E`) ?? 0, portsOn.get(`${b.element.id}:W`) ?? 0) + 1) * PORT_GAP,
        );
    };
    const emptyText = (i: number) => {
        const t = pic.laneEmpty?.[activeLanes[i]!.id] ?? pic.empty;
        return t ? wrap(t, 'caption', laneBoxW[i]! - 2 * PAD) : [];
    };

    /** Explicit ports are FIXED_POS at their row pins; unaddressed ends sit below the port block. */
    const elkPortsForBox = (b: Placed): NonNullable<ElkNode['ports']> => {
        const box = b.element;
        const explicit = hasExplicitPorts(box);
        const ends: NonNullable<ElkNode['ports']> = [];
        if (explicit) {
            const pins = pinOffsets(b);
            for (const p of box.inputs ?? [])
                ends.push({
                    id: `port:${box.id}:in:${p.id}`,
                    x: 0,
                    y: pins.get(p)!,
                    layoutOptions: { 'elk.port.side': 'WEST' },
                });
            for (const p of box.outputs ?? [])
                ends.push({
                    id: `port:${box.id}:out:${p.id}`,
                    x: b.boxW,
                    y: pins.get(p)!,
                    layoutOptions: { 'elk.port.side': 'EAST' },
                });
        }
        unaddressedEnds(box).forEach((end, k) =>
            ends.push({
                id: end.id,
                ...(explicit
                    ? {
                          x: end.side === 'EAST' ? b.boxW : 0,
                          y: anchorBandTop(b) + PORT_GAP / 2 + k * PORT_GAP,
                      }
                    : {}),
                layoutOptions: { 'elk.port.side': end.side },
            }),
        );
        return ends;
    };

    const crossArrowSrcPort = (a: ReportElement) => {
        const fromBox = byId.get(a.from!)!.element;
        const p = findBoxPort(fromBox, 'output', a.fromPort);
        return p ? `port:${fromBox.id}:out:${p.id}` : `${a.id}:s`;
    };
    const crossArrowDstPort = (a: ReportElement) => {
        const toBox = byId.get(a.to!)!.element;
        const p = findBoxPort(toBox, 'input', a.toPort);
        return p ? `port:${toBox.id}:in:${p.id}` : `${a.id}:t`;
    };

    const endPanels = (a: ReportElement): Pick<WireGeometry, 'fromPanelId' | 'toPanelId'> => {
        const fromPanelId = findBoxPort(byId.get(a.from!)!.element, 'output', a.fromPort)?.panelId;
        const toPanelId = findBoxPort(byId.get(a.to!)!.element, 'input', a.toPort)?.panelId;
        return { ...(fromPanelId ? { fromPanelId } : {}), ...(toPanelId ? { toPanelId } : {}) };
    };

    const index = new Map(boxes.map((b, i) => [b.element.id, i]));
    const inLaneSideCounts = new Map<string, number>();
    const inLaneHasBundle = new Set<number>();
    const bumpInLaneSide = (laneIdx: number, side: 'L' | 'R') => {
        const key = `${laneIdx}:${side}`;
        inLaneSideCounts.set(key, (inLaneSideCounts.get(key) ?? 0) + 1);
    };
    for (const a of calls) {
        const laneIdx = byId.get(a.from!)!.lane;
        const fromEl = byId.get(a.from!)!.element;
        const toEl = byId.get(a.to!)!.element;
        const hasFromPort = Boolean(a.fromPort && findBoxPort(fromEl, 'output', a.fromPort));
        const hasToPort = Boolean(a.toPort && findBoxPort(toEl, 'input', a.toPort));
        if (hasFromPort || hasToPort) {
            bumpInLaneSide(laneIdx, 'R');
            bumpInLaneSide(laneIdx, 'L');
        } else if (Math.abs(index.get(a.to!)! - index.get(a.from!)!) > 1) {
            bumpInLaneSide(laneIdx, 'L');
        }
    }
    for (const bg of callBundles) {
        const laneIdx = byId.get(bg.from)!.lane;
        inLaneHasBundle.add(laneIdx);
        const first = bg.arrows[0]!;
        const toEl = byId.get(bg.to)!.element;
        const dstSide = first.toPort && findBoxPort(toEl, 'input', first.toPort) ? 'L' : 'R';
        bumpInLaneSide(laneIdx, 'R');
        if (dstSide !== 'R') bumpInLaneSide(laneIdx, dstSide);
    }

    const crossWireSides = (a: ReportElement): { srcSide: 'EAST' | 'WEST'; dstSide: 'EAST' | 'WEST' } => {
        const fromBox = byId.get(a.from!)!;
        const toBox = byId.get(a.to!)!;
        const right = toBox.lane > fromBox.lane;
        return {
            srcSide: findBoxPort(fromBox.element, 'output', a.fromPort) ? 'EAST' : right ? 'EAST' : 'WEST',
            dstSide: findBoxPort(toBox.element, 'input', a.toPort) ? 'WEST' : right ? 'WEST' : 'EAST',
        };
    };

    const lastLaneIdx = Math.max(0, activeLanes.length - 1);
    let outerWestCount = 0;
    let outerWestHasBundle = false;
    let outerEastCount = 0;
    let outerEastHasBundle = false;
    for (const a of cross) {
        const { srcSide, dstSide } = crossWireSides(a);
        if (byId.get(a.to!)!.lane === 0 && dstSide === 'WEST') outerWestCount += 1;
        if (byId.get(a.from!)!.lane === lastLaneIdx && srcSide === 'EAST') outerEastCount += 1;
    }
    for (const bg of crossBundles) {
        if (byId.get(bg.to)!.lane === 0 && bg.dstSide === 'WEST') {
            outerWestCount += 1;
            outerWestHasBundle = true;
        }
        if (byId.get(bg.from)!.lane === lastLaneIdx && bg.srcSide === 'EAST') {
            outerEastCount += 1;
            outerEastHasBundle = true;
        }
    }

    const inLaneMaxOff = (laneIdx: number, side: 'L' | 'R'): number => {
        const count = inLaneSideCounts.get(`${laneIdx}:${side}`) ?? 0;
        if (count === 0) return 0;
        const base = inLaneHasBundle.has(laneIdx) ? 18 : PIN_CLEARANCE;
        return base + (count - 1) * PARALLEL_WIRE_GAP;
    };
    const isOuterSide = (laneIdx: number, side: 'L' | 'R') =>
        (laneIdx === 0 && side === 'L') || (laneIdx === lastLaneIdx && side === 'R');
    const dropOffFor = (laneIdx: number, side: 'L' | 'R'): number => {
        const inMax = inLaneMaxOff(laneIdx, side);
        if (isOuterSide(laneIdx, side)) {
            // Outer edges have no adjacent lane gap, so drop right past any in-lane gutter wire.
            return inMax > 0 ? inMax + PARALLEL_WIRE_GAP : PIN_CLEARANCE;
        }
        return inMax > 0 ? Math.max(LANE_PAD, inMax + 6) + 4 : PIN_CLEARANCE;
    };
    const sidePadFor = (laneIdx: number, side: 'L' | 'R'): number => {
        const inMax = inLaneMaxOff(laneIdx, side);
        const outer =
            laneIdx === 0 && side === 'L'
                ? { count: outerWestCount, hasBundle: outerWestHasBundle }
                : laneIdx === lastLaneIdx && side === 'R'
                  ? { count: outerEastCount, hasBundle: outerEastHasBundle }
                  : { count: 0, hasBundle: false };
        const dropOff = dropOffFor(laneIdx, side);
        const outerMax =
            outer.count > 0
                ? (outer.hasBundle ? Math.max(10 + PARALLEL_WIRE_GAP, dropOff) : dropOff) +
                  (outer.count - 1) * PARALLEL_WIRE_GAP
                : 0;
        const maxWireOff = Math.max(inMax, outerMax);
        return maxWireOff > 0 ? Math.max(LANE_PAD, maxWireOff + 6) : LANE_PAD;
    };
    const dropOffL = activeLanes.map((_, i) => dropOffFor(i, 'L'));
    const dropOffR = activeLanes.map((_, i) => dropOffFor(i, 'R'));
    const sidePadL = activeLanes.map((_, i) => sidePadFor(i, 'L'));
    const sidePadR = activeLanes.map((_, i) => sidePadFor(i, 'R'));

    const gapWireCounts = new Map<number, number>();
    const bumpGapWires = (fromLane: number, toLane: number) => {
        const lo = Math.min(fromLane, toLane);
        const hi = Math.max(fromLane, toLane);
        for (let g = lo; g < hi; g++) gapWireCounts.set(g, (gapWireCounts.get(g) ?? 0) + 1);
    };
    for (const a of cross) bumpGapWires(byId.get(a.from!)!.lane, byId.get(a.to!)!.lane);
    for (const bg of crossBundles) bumpGapWires(byId.get(bg.from)!.lane, byId.get(bg.to)!.lane);

    const bundleBlocks = (bg: BundleGroup, width: number): LabelBlock[] => {
        const from = byId.get(bg.from)!.element;
        const to = byId.get(bg.to)!.element;
        const blocks: LabelBlock[] = wrap(bg.summary.label, 'label', width).map(labelBlock);
        for (const arrow of bg.arrows) {
            const proof = arrow.arrowProof?.proof ?? 'authored';
            if (!VISIBLE_WIRE_PROOF_TAGS.has(proof)) continue;
            const output = findBoxPort(from, 'output', arrow.fromPort)?.name ?? arrow.fromPort;
            const input = findBoxPort(to, 'input', arrow.toPort)?.name ?? arrow.toPort;
            const name =
                output && input && output !== input
                    ? `${output} → ${input}`
                    : (output ?? input ?? (authored(arrow) ? arrow.title : arrow.id));
            const status = `(${PROOF_DISPLAY[proof].shortTag})`;
            const lines = wrap(name.trim() || arrow.id, 'label', width);
            const last = lines.pop()!;
            blocks.push(...lines.map(labelBlock));
            if (advance('label', `${last} ${status}`) <= width) blocks.push(['label', `${last} ${status}`, arrow.id]);
            else blocks.push(['label', last], ['label', status, arrow.id]);
        }
        return blocks;
    };
    const gapLabelW = new Map<number, number>();
    const bumpGapLabel = (g: number, w: number) => gapLabelW.set(g, Math.max(gapLabelW.get(g) ?? 0, w));
    const labelGapFor = (fromLane: number, toLane: number, srcSide: 'EAST' | 'WEST') => {
        const dir = srcSide === 'EAST' ? 1 : -1;
        if (fromLane + dir >= 0 && fromLane + dir < activeLanes.length) return Math.min(fromLane, fromLane + dir);
        return Math.min(fromLane, toLane);
    };
    for (const a of cross) {
        const fromBox = byId.get(a.from!)!;
        const toBox = byId.get(a.to!)!;
        const { srcSide } = crossWireSides(a);
        const g = labelGapFor(fromBox.lane, toBox.lane, srcSide);
        for (const [cls, t] of labelBlocks(a, LABEL_W)) bumpGapLabel(g, advance(cls, t));
        const proof = a.arrowProof?.proof;
        if (proof && VISIBLE_WIRE_PROOF_TAGS.has(proof)) {
            bumpGapLabel(g, advance('badge', PROOF_DISPLAY[proof].shortTag) + 10);
        }
    }
    for (const bg of crossBundles) {
        const fromBox = byId.get(bg.from)!;
        const toBox = byId.get(bg.to)!;
        const g = labelGapFor(fromBox.lane, toBox.lane, bg.srcSide);
        for (const [cls, t] of bundleBlocks(bg, LABEL_W)) bumpGapLabel(g, advance(cls, t));
    }

    const gapBorderW = activeLanes.slice(0, -1).map((_, g) => {
        const wiresInGap = gapWireCounts.get(g) ?? 0;
        const minBoxGapForWires =
            wiresInGap > 0 ? dropOffR[g]! + dropOffL[g + 1]! + Math.max(0, wiresInGap - 1) * PARALLEL_WIRE_GAP : 0;
        const labelNeed = gapLabelW.get(g) ?? 0;
        return Math.max(68, minBoxGapForWires - sidePadR[g]! - sidePadL[g + 1]!, labelNeed > 0 ? labelNeed + 16 : 0);
    });
    const laneW = activeLanes.map((_, i) => sidePadL[i]! + laneBoxW[i]! + sidePadR[i]!);
    const laneX: number[] = [];
    let curLaneX = 0;
    for (let i = 0; i < activeLanes.length; i++) {
        laneX.push(curLaneX);
        curLaneX += laneW[i]! + (i < activeLanes.length - 1 ? gapBorderW[i]! : 0);
    }
    const boxX = activeLanes.map((_, i) => laneX[i]! + sidePadL[i]!);
    const maxGapBox = Math.max(96, ...gapBorderW.map((gw, g) => gw + sidePadR[g]! + sidePadL[g + 1]!));

    const graph = (nodeGap: number, edgeNodeGap: number): ElkNode => ({
        id: pic.id,
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.direction': 'RIGHT',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.randomSeed': '42',
            // Partitions only order layers across one graph; separate components would be packed side by side.
            'elk.separateConnectedComponents': 'false',
            'elk.partitioning.activate': 'true',
            'elk.layered.crossingMinimization.forceNodeModelOrder': 'true',
            'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
            'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
            'elk.spacing.nodeNode': String(nodeGap),
            'elk.spacing.edgeNode': String(edgeNodeGap),
            'elk.spacing.edgeEdge': '14',
            'elk.layered.spacing.nodeNodeBetweenLayers': String(maxGapBox),
            'elk.padding': `[top=0,left=${LANE_PAD},bottom=0,right=${LANE_PAD}]`,
        },
        children: [
            ...boxes.map((b) => ({
                id: b.element.id,
                width: b.boxW,
                height: heightOf(b),
                layoutOptions: {
                    'elk.partitioning.partition': String(b.lane),
                    'elk.portConstraints': hasExplicitPorts(b.element) ? 'FIXED_POS' : 'FIXED_SIDE',
                },
                ports: elkPortsForBox(b),
            })),
            ...emptyLanes.map((i) => ({
                id: `empty:${i}`,
                width: laneBoxW[i]!,
                height: Math.max(60, emptyText(i).length * FONTS.caption.size * LINE + 2 * PAD),
                layoutOptions: { 'elk.partitioning.partition': String(i) },
            })),
        ],
        edges: [
            ...cross.map((a): ElkExtendedEdge => ({
                id: a.id,
                sources: [crossArrowSrcPort(a)],
                targets: [crossArrowDstPort(a)],
            })),
            ...crossBundles.map((bg): ElkExtendedEdge => ({
                id: `bundle:${bg.summary.id}`,
                sources: [bg.srcElkPortId],
                targets: [bg.dstElkPortId],
            })),
        ],
    });

    // Lane headers sit above the columns; their height is the tallest header.
    const laneHeaders = activeLanes.map((l, i) => {
        const hw = laneW[i]! - 2 * PAD;
        return stack(
            [
                ['lane', l.label, hw],
                ...(l.caption ? [['caption', l.caption, hw] as [TextClass, string, number]] : []),
                ...(l.context ? [] : [['note', NOT_ANALYSED, hw] as [TextClass, string, number]]),
            ],
            0,
            0,
        );
    });
    const headerH = Math.max(...laneHeaders.map((h) => h.height)) + 2 * PAD;

    // A call's label sits in the gap beside its source box: below it going down, above it going up. Labels sharing
    // a gap stack there (downward ones from the top, upward ones from the bottom), so the gap holds all of them.
    const callLabelW = (boxId: string) => Math.max(80, Math.floor(byId.get(boxId)!.boxW / 2) - 18);
    const callHeight = (a: ReportElement) => {
        const extra = a.arrowProof && VISIBLE_WIRE_PROOF_TAGS.has(a.arrowProof.proof) ? 20 : 0;
        return blockHeight(labelBlocks(a, callLabelW(a.from!))) + extra;
    };
    const callBundleHeight = (bg: BundleGroup) => blockHeight(bundleBlocks(bg, callLabelW(bg.from))) + 12;
    // Boxes are sorted by (lane, row) and ELK keeps model order, so list position is vertical order even when rows are omitted or equal.
    const isDown = (fromId: string, toId: string) => index.get(toId)! > index.get(fromId)!;
    type GapItem =
        | { kind: 'call'; id: string; from: string; to: string; height: number; turn: boolean }
        | { kind: 'bundle'; id: string; from: string; to: string; height: number; turn: boolean };
    const gaps = new Map<number, GapItem[]>();
    for (const a of calls) {
        const k = index.get(a.from!)! - (isDown(a.from!, a.to!) ? 0 : 1);
        const fromEl = byId.get(a.from!)!.element;
        const toEl = byId.get(a.to!)!.element;
        const turn = Boolean(
            (a.fromPort && findBoxPort(fromEl, 'output', a.fromPort)) ||
            (a.toPort && findBoxPort(toEl, 'input', a.toPort)),
        );
        gaps.set(k, [
            ...(gaps.get(k) ?? []),
            { kind: 'call', id: a.id, from: a.from!, to: a.to!, height: callHeight(a), turn },
        ]);
    }
    for (const bg of callBundles) {
        const k = index.get(bg.from)! - (isDown(bg.from, bg.to) ? 0 : 1);
        const toEl = byId.get(bg.to)!.element;
        const first = bg.arrows[0]!;
        const dstIsEast = !(first.toPort && findBoxPort(toEl, 'input', first.toPort));
        const turn = !dstIsEast;
        gaps.set(k, [
            ...(gaps.get(k) ?? []),
            {
                kind: 'bundle',
                id: `bundle:${bg.summary.id}`,
                from: bg.from,
                to: bg.to,
                height: callBundleHeight(bg),
                turn,
            },
        ]);
    }
    /** Downward: label height stacked above and including this one; upward: label height stacked below this one. */
    const stacked = new Map<string, number>();
    const gapDownCorridor = new Map<number, number>();
    const gapUpCorridor = new Map<number, number>();
    const gapDownUsed = new Map<number, number>();
    const gapUpUsed = new Map<number, number>();
    const gapNeedByGap = new Map<number, number>();
    for (const [k, group] of gaps.entries()) {
        const downItems = group.filter((g) => isDown(g.from, g.to));
        const upItems = group.filter((g) => !isDown(g.from, g.to));
        const downTurnCount = downItems.filter((g) => g.turn).length;
        const upTurnCount = upItems.filter((g) => g.turn).length;
        const downTurnCorridor = downTurnCount > 0 ? 10 + (downTurnCount - 1) * 14 + 16 : 0;
        const upTurnCorridor = upTurnCount > 0 ? 10 + (upTurnCount - 1) * 14 + 16 : 0;
        gapDownCorridor.set(k, downTurnCorridor);
        gapUpCorridor.set(k, upTurnCorridor);
        let down = 0;
        for (const item of downItems) {
            stacked.set(item.id, (down += item.height));
        }
        let up = 0;
        for (const item of [...upItems].reverse()) {
            stacked.set(item.id, up);
            up += item.height;
        }
        const lowerBox = boxes[k + 1];
        const badgeClear = lowerBox && lowerBox.lane === boxes[k]?.lane && lowerBox.element.marker ? 8 : 0;
        gapDownUsed.set(k, downTurnCorridor + down);
        gapUpUsed.set(k, upTurnCorridor + up + badgeClear);
        gapNeedByGap.set(k, Math.ceil(downTurnCorridor + upTurnCorridor + down + up + 14 + badgeClear));
    }

    // Use ELK for crossing-minimized port y offsets on unported boxes, then compact every lane from `top`.
    const elkResult = await new ELK().layout(graph(NODE_GAP, 16));
    const elkPortRelY = new Map<string, number>();
    for (const n of elkResult.children ?? []) {
        for (const p of n.ports ?? []) elkPortRelY.set(p.id, p.y!);
    }

    const top = headerH + PAD;
    const laneBoxes: Placed[][] = activeLanes.map(() => []);
    for (const b of boxes) laneBoxes[b.lane]!.push(b);

    const frameOfBox = new Map<string, Rect>();
    for (let i = 0; i < activeLanes.length; i++) {
        let curY = top;
        const col = laneBoxes[i]!;
        for (let r = 0; r < col.length; r++) {
            const b = col[r]!;
            const h = heightOf(b);
            frameOfBox.set(b.element.id, { x: boxX[i]!, y: curY, w: b.boxW, h });
            if (r + 1 < col.length) {
                const k = index.get(b.element.id)!;
                curY += h + Math.max(NODE_GAP, gapNeedByGap.get(k) ?? 0);
            }
        }
    }

    const resolvePortPos = (
        boxId: string,
        portId: string,
        explicitPort: PortModel | undefined,
        side: 'EAST' | 'WEST',
    ) => {
        const b = byId.get(boxId)!;
        const f = frameOfBox.get(boxId)!;
        if (explicitPort) {
            return { x: side === 'EAST' ? f.x + f.w : f.x, y: f.y + pinOffsets(b).get(explicitPort)! };
        }
        if (hasExplicitPorts(b.element)) {
            const ends = unaddressedEnds(b.element);
            const endIdx = Math.max(
                0,
                ends.findIndex((e) => e.id === portId),
            );
            return {
                x: side === 'EAST' ? f.x + f.w : f.x,
                y: f.y + anchorBandTop(b) + PORT_GAP / 2 + endIdx * PORT_GAP,
            };
        }
        return { x: side === 'EAST' ? f.x + f.w : f.x, y: f.y + (elkPortRelY.get(portId) ?? f.h / 2) };
    };

    interface CrossChannelTask {
        id: string;
        fromLane: number;
        toLane: number;
        srcSide: 'EAST' | 'WEST';
        dstSide: 'EAST' | 'WEST';
        yPref: number;
        crossedLanes: number[];
        slots: Map<number, number>;
    }
    const crossTasks: CrossChannelTask[] = [];
    const registerCrossTask = (
        id: string,
        fromId: string,
        toId: string,
        srcPortId: string,
        dstPortId: string,
        fromPortObj: PortModel | undefined,
        toPortObj: PortModel | undefined,
        srcSide: 'EAST' | 'WEST',
        dstSide: 'EAST' | 'WEST',
    ) => {
        const fromLane = byId.get(fromId)!.lane;
        const toLane = byId.get(toId)!.lane;
        const goRight = toLane > fromLane;
        const crossedLanes: number[] = [];
        if (goRight) {
            if (srcSide === 'WEST') crossedLanes.push(fromLane);
            for (let m = fromLane + 1; m < toLane; m++) crossedLanes.push(m);
            if (dstSide === 'EAST') crossedLanes.push(toLane);
        } else {
            if (srcSide === 'EAST') crossedLanes.push(fromLane);
            for (let m = fromLane - 1; m > toLane; m--) crossedLanes.push(m);
            if (dstSide === 'WEST') crossedLanes.push(toLane);
        }
        if (!crossedLanes.length) return;
        const pSrc = resolvePortPos(fromId, srcPortId, fromPortObj, srcSide);
        const pDst = resolvePortPos(toId, dstPortId, toPortObj, dstSide);
        crossTasks.push({
            id,
            fromLane,
            toLane,
            srcSide,
            dstSide,
            yPref: (pSrc.y + pDst.y) / 2,
            crossedLanes,
            slots: new Map(),
        });
    };
    for (const a of cross) {
        const fromBox = byId.get(a.from!)!;
        const toBox = byId.get(a.to!)!;
        const { srcSide, dstSide } = crossWireSides(a);
        const fromPortObj = findBoxPort(fromBox.element, 'output', a.fromPort);
        const toPortObj = findBoxPort(toBox.element, 'input', a.toPort);
        registerCrossTask(
            a.id,
            a.from!,
            a.to!,
            crossArrowSrcPort(a),
            crossArrowDstPort(a),
            fromPortObj,
            toPortObj,
            srcSide,
            dstSide,
        );
    }
    for (const bg of crossBundles) {
        const midArrow = bg.arrows[Math.floor(bg.arrows.length / 2)]!;
        const fromBox = byId.get(bg.from)!;
        const toBox = byId.get(bg.to)!;
        registerCrossTask(
            bg.summary.id,
            bg.from,
            bg.to,
            bg.srcElkPortId,
            bg.dstElkPortId,
            findBoxPort(fromBox.element, 'output', midArrow.fromPort),
            findBoxPort(toBox.element, 'input', midArrow.toPort),
            bg.srcSide,
            bg.dstSide,
        );
    }

    // Slot index `s` in a non-empty lane `m`: -1 (above box 0, only if row > 0), 0..c-2 (gap s), c-1 (below last box).
    const slotCountMap = new Map<string, number>();
    const laneTopConstraint = new Map<number, string>();
    const bumpSlotCount = (m: number, s: number) => {
        const key = `${m}:${s}`;
        const n = slotCountMap.get(key) ?? 0;
        slotCountMap.set(key, n + 1);
        return n;
    };
    for (const task of [...crossTasks].sort((a, b) => a.yPref - b.yPref)) {
        for (const m of task.crossedLanes) {
            const col = laneBoxes[m]!;
            if (!col.length) continue;
            const cands: Array<{ s: number; previewY: number }> = [];
            const firstBox = col[0]!;
            const firstFrame = frameOfBox.get(firstBox.element.id)!;
            if ((firstBox.element.row ?? 0) > 0 && task.yPref < firstFrame.y + firstFrame.h / 2) {
                cands.push({ s: -1, previewY: top + 16 });
            }
            for (let r = 0; r < col.length - 1; r++) {
                const upper = frameOfBox.get(col[r]!.element.id)!;
                const k = index.get(col[r]!.element.id)!;
                cands.push({ s: r, previewY: upper.y + upper.h + (gapDownUsed.get(k) ?? 0) + 16 });
            }
            const last = frameOfBox.get(col[col.length - 1]!.element.id)!;
            cands.push({ s: col.length - 1, previewY: last.y + last.h + 16 });
            cands.sort((a, b) => Math.abs(a.previewY - task.yPref) - Math.abs(b.previewY - task.yPref));
            const chosen = cands[0]!.s;
            task.slots.set(m, chosen);
            bumpSlotCount(m, chosen);
            if (chosen === -1 && !laneTopConstraint.has(m)) {
                laneTopConstraint.set(m, task.id);
            }
        }
    }

    // Expand any lane gaps (or top slot for row > 0) reserved by skipping wires in one pass.
    const slotChannelY = new Map<string, number[]>();
    const emptyCrossingYs = new Map<number, number[]>();
    for (let m = 0; m < activeLanes.length; m++) {
        const col = laneBoxes[m]!;
        if (!col.length) {
            const ys: number[] = [];
            for (const task of [...crossTasks].sort((a, b) => a.yPref - b.yPref)) {
                if (!task.crossedLanes.includes(m)) continue;
                let y = Math.max(top, Math.round(task.yPref));
                while (ys.some((prev) => Math.abs(prev - y) < 14)) y += 14;
                ys.push(y);
                slotChannelY.set(`${task.id}:${m}`, [y]);
            }
            emptyCrossingYs.set(m, ys);
            continue;
        }
        let shiftDown = 0;
        const topCount = slotCountMap.get(`${m}:-1`) ?? 0;
        if (topCount > 0) {
            const ys = Array.from({ length: topCount }, (_, j) => top + 16 + j * 14);
            slotChannelY.set(`${m}:-1`, ys);
            const first = col[0]!;
            const badgeExtra = first.element.marker ? 8 : 0;
            const reqY = ys[ys.length - 1]! + 16 + badgeExtra;
            const curY = frameOfBox.get(first.element.id)!.y;
            if (reqY > curY) shiftDown += reqY - curY;
        }
        for (let r = 0; r < col.length; r++) {
            const b = col[r]!;
            const f = frameOfBox.get(b.element.id)!;
            f.y += shiftDown;
            if (r + 1 < col.length) {
                const cnt = slotCountMap.get(`${m}:${r}`) ?? 0;
                if (cnt > 0) {
                    const k = index.get(b.element.id)!;
                    const downU = gapDownUsed.get(k) ?? 0;
                    const upU = gapUpUsed.get(k) ?? 0;
                    const ys = Array.from({ length: cnt }, (_, j) => f.y + f.h + downU + 16 + j * 14);
                    slotChannelY.set(`${m}:${r}`, ys);
                    const reqNextY = ys[ys.length - 1]! + 16 + upU;
                    const curNextY = frameOfBox.get(col[r + 1]!.element.id)!.y + shiftDown;
                    if (reqNextY > curNextY) shiftDown += reqNextY - curNextY;
                }
            }
        }
        const belowCount = slotCountMap.get(`${m}:${col.length - 1}`) ?? 0;
        if (belowCount > 0) {
            const last = frameOfBox.get(col[col.length - 1]!.element.id)!;
            const ys = Array.from({ length: belowCount }, (_, j) => last.y + last.h + 16 + j * 14);
            slotChannelY.set(`${m}:${col.length - 1}`, ys);
        }
    }

    const slotCursor = new Map<string, number>();
    const allocChannelY = (task: CrossChannelTask, m: number): number => {
        if (!laneBoxes[m]!.length) {
            const arr = slotChannelY.get(`${task.id}:${m}`)!;
            return arr[0]!;
        }
        const s = task.slots.get(m)!;
        const key = `${m}:${s}`;
        const idx = slotCursor.get(key) ?? 0;
        slotCursor.set(key, idx + 1);
        return slotChannelY.get(key)![idx]!;
    };
    const assignedTaskRoutes = new Map<string, Array<{ lane: number; y: number; nextGapMidX?: number }>>();
    for (const task of [...crossTasks].sort((a, b) => a.yPref - b.yPref)) {
        const list = task.crossedLanes.map((m, idx) => {
            const y = allocChannelY(task, m);
            const nextM = task.crossedLanes[idx + 1];
            let nextGapMidX: number | undefined;
            if (nextM !== undefined) {
                const g = Math.min(m, nextM);
                nextGapMidX = laneX[g]! + laneW[g]! + gapBorderW[g]! / 2;
            }
            return { lane: m, y, ...(nextGapMidX !== undefined ? { nextGapMidX } : {}) };
        });
        assignedTaskRoutes.set(task.id, list);
    }

    const emptyFrames = new Map<number, Rect>();
    for (const i of emptyLanes) {
        const eh = Math.max(60, emptyText(i).length * FONTS.caption.size * LINE + 2 * PAD);
        const crossing = emptyCrossingYs.get(i) ?? [];
        let ey = top;
        for (;;) {
            const conflict = crossing.find((yw) => ey < yw + 16 && ey + eh > yw - 16);
            if (conflict === undefined) break;
            ey = conflict + 16;
        }
        emptyFrames.set(i, { x: boxX[i]!, y: ey, w: laneBoxW[i]!, h: eh });
    }

    const frameOf = (id: string): Rect => {
        if (id.startsWith('empty:')) return emptyFrames.get(Number(id.slice(6)))!;
        return frameOfBox.get(id)!;
    };

    const lanes: LaneGeometry[] = activeLanes.map((lane, i) => {
        const col = laneBoxes[i]!;
        const x = laneX[i]!;
        const w = laneW[i]!;
        const bottoms = col.length
            ? col.map((b) => {
                  const f = frameOfBox.get(b.element.id)!;
                  return f.y + f.h;
              })
            : [emptyFrames.get(i)!.y + emptyFrames.get(i)!.h];
        const laneContentBottom = Math.max(...bottoms);
        const laneH = Math.max(laneContentBottom + PAD, headerH + 2 * PAD);
        const header = { x: x + 1, y: 1, w: w - 2, h: headerH - 2 };
        const constraint = laneTopConstraint.get(i);
        return {
            lane,
            frame: { x, y: 0, w, h: laneH },
            header,
            lines: laneHeaders[i]!.lines.map((t) => ({ ...t, x: x + PAD, y: t.y + PAD })),
            ...(constraint ? { topWireConstraint: constraint } : {}),
        };
    });

    const W = Math.max(1, curLaneX);

    const pinByKey = new Map<string, Point>();
    const boxGeometry: BoxGeometry[] = boxes.map(({ element, boxW, headerOffset }) => {
        const frame = frameOf(element.id);
        const headerY = frame.y + PAD + headerOffset;
        const headerStack = stack(boxText(element, boxW), frame.x + PAD, headerY);
        const badge = element.marker
            ? {
                  // Straddles the top border, above the first text line, as in the approved kit page.
                  x: frame.x + frame.w - badgeWidth(element.marker) - 8,
                  y: frame.y - 8,
                  w: badgeWidth(element.marker),
                  h: 16,
                  text: element.marker,
              }
            : undefined;
        const zoomLink = element.zoom
            ? {
                  text: 'zoom ↗',
                  targetId: element.zoom,
                  x: frame.x + frame.w - PAD,
                  y: headerY + FONTS.badge.size,
                  w: advance('badge', 'zoom ↗'),
              }
            : undefined;
        const portRows = hasExplicitPorts(element)
            ? buildPortRows(element, frame, headerY + headerStack.height + PORT_TOP_PAD, typeDefs, targetPortBoxW)
            : undefined;
        if (portRows) {
            for (const pr of portRows) {
                pinByKey.set(`${element.id}:${pr.port.direction}:${pr.port.id}`, pr.pin);
            }
        }
        return {
            element,
            frame,
            lines: headerStack.lines,
            ...(badge ? { badge } : {}),
            ...(portRows ? { ports: portRows } : {}),
            ...(zoomLink ? { zoomLink } : {}),
        };
    });

    // The caption fills ELK's placeholder node; compute before Pass 2 so labels stay clear of captions.
    const empty = emptyLanes.flatMap((i) => {
        const lane = lanes[i]!;
        const slot = frameOf(`empty:${i}`);
        const linesText = emptyText(i);
        const block = linesText.length * FONTS.caption.size * LINE;
        return stack(
            linesText.map((t): [TextClass, string, number] => ['caption', t, laneBoxW[i]! - 2 * PAD]),
            0,
            slot.y + (slot.h - block) / 2,
        ).lines.map((t) => ({ ...t, x: lane.frame.x + (lane.frame.w - t.w) / 2 }));
    });

    const linesFromBlocks = (blocks: LabelBlock[], x: number, bottom: number, center: boolean): TextLine[] => {
        let y = bottom;
        return [...blocks]
            .reverse()
            .map(([cls, t, proofFor]) => {
                const w = advance(cls, t);
                const line = { text: t, cls, x: center ? x - w / 2 : x, y, w, ...(proofFor ? { proofFor } : {}) };
                y -= FONTS[cls].size * LINE;
                return line;
            })
            .reverse();
    };
    /** Label lines bottom-aligned at `bottom`; a shown marker is its own first line, as a word. */
    const labelLines = (a: ReportElement, x: number, bottom: number, center: boolean, width: number): TextLine[] =>
        linesFromBlocks(labelBlocks(a, width), x, bottom, center);

    const fontSizeOf = (cls: string) => FONTS[cls as TextClass].size;
    const placedRects: Rect[] = [
        ...boxGeometry.map((b) => b.frame),
        ...boxGeometry.flatMap((b) => (b.badge ? [b.badge] : [])),
        ...lanes.map((l) => l.header),
        ...empty.map((t) => lineHitRect(t, FONTS[t.cls].size)),
    ];
    const wireSegments: RouteSegment[] = [];
    const bundleWireSegments: RouteSegment[] = [];
    const pushSegments = (pts: Point[]) => {
        wireSegments.push(...pointsToSegments(pts));
    };
    const laneBorders: RouteSegment[] = lanes.flatMap((l) => {
        const f = l.frame;
        const tl = { x: f.x, y: f.y };
        const tr = { x: f.x + f.w, y: f.y };
        const br = { x: f.x + f.w, y: f.y + f.h };
        const bl = { x: f.x, y: f.y + f.h };
        return [
            [tl, tr],
            [tr, br],
            [br, bl],
            [bl, tl],
        ] as RouteSegment[];
    });

    // Pass 1: route ALL wires & bundles (plus bracket rails) before placing ANY wire or bundle label.
    const downTurnUsed = new Map<number, number>();
    const upTurnUsed = new Map<number, number>();
    const allocTurnGapY = (k: number, down: boolean, fromFrame: Rect): number => {
        const map = down ? downTurnUsed : upTurnUsed;
        const turnIdx = map.get(k) ?? 0;
        map.set(k, turnIdx + 1);
        return down ? fromFrame.y + fromFrame.h + 10 + turnIdx * 14 : fromFrame.y - 10 - turnIdx * 14;
    };

    const inLaneSideSlot = new Map<string, number>();
    const allocInLaneGutter = (laneIdx: number, side: 'L' | 'R'): number => {
        const key = `${laneIdx}:${side}`;
        const slot = inLaneSideSlot.get(key) ?? 0;
        inLaneSideSlot.set(key, slot + 1);
        const base = inLaneHasBundle.has(laneIdx) ? 18 : PIN_CLEARANCE;
        const offset = base + slot * PARALLEL_WIRE_GAP;
        const lane = lanes[laneIdx]!.frame;
        return side === 'L' ? lane.x + sidePadL[laneIdx]! - offset : lane.x + lane.w - sidePadR[laneIdx]! + offset;
    };

    const directGapCounts = new Map<string, number>();
    const directGapSeen = new Map<string, number>();
    const directGapKey = (a: ReportElement): string | undefined => {
        const iFrom = index.get(a.from!)!;
        const iTo = index.get(a.to!)!;
        if (Math.abs(iTo - iFrom) !== 1) return undefined;
        const fromEl = byId.get(a.from!)!.element;
        const toEl = byId.get(a.to!)!.element;
        if (
            (a.fromPort && findBoxPort(fromEl, 'output', a.fromPort)) ||
            (a.toPort && findBoxPort(toEl, 'input', a.toPort))
        ) {
            return undefined;
        }
        return `${Math.min(iFrom, iTo)}:${Math.max(iFrom, iTo)}`;
    };
    for (const a of calls) {
        const key = directGapKey(a);
        if (key) directGapCounts.set(key, (directGapCounts.get(key) ?? 0) + 1);
    }

    const callPlans = calls.map((a) => {
        const from = frameOf(a.from!);
        const to = frameOf(a.to!);
        const down = isDown(a.from!, a.to!);
        const k = index.get(a.from!)! - (down ? 0 : 1);
        const laneIdx = byId.get(a.from!)!.lane;
        const lane = lanes[laneIdx]!.frame;
        const between = boxGeometry.some(
            (b) => b.frame.x === from.x && b.frame.y > Math.min(from.y, to.y) && b.frame.y < Math.max(from.y, to.y),
        );
        const fromPin = a.fromPort ? pinByKey.get(`${a.from!}:output:${a.fromPort}`) : undefined;
        const toPin = a.toPort ? pinByKey.get(`${a.to!}:input:${a.toPort}`) : undefined;
        const baseOff = inLaneHasBundle.has(laneIdx) ? 18 : PIN_CLEARANCE;
        let leftGutter = lane.x + sidePadL[laneIdx]! - baseOff;
        let rightGutter = lane.x + lane.w - sidePadR[laneIdx]! + baseOff;
        let gapY: number | undefined;
        let centerOffset: number | undefined;
        if (fromPin || toPin) {
            const pStart = fromPin ?? { x: from.x + from.w, y: from.y + from.h / 2 };
            const pEnd = toPin ?? { x: to.x, y: to.y + to.h / 2 };
            const startIsEast = pStart.x >= from.x + from.w / 2;
            const endIsEast = pEnd.x >= to.x + to.w / 2;
            if (startIsEast) rightGutter = allocInLaneGutter(laneIdx, 'R');
            else leftGutter = allocInLaneGutter(laneIdx, 'L');
            if (endIsEast !== startIsEast) {
                if (endIsEast) rightGutter = allocInLaneGutter(laneIdx, 'R');
                else leftGutter = allocInLaneGutter(laneIdx, 'L');
                gapY = allocTurnGapY(k, down, from);
            }
        } else if (between) {
            leftGutter = allocInLaneGutter(laneIdx, 'L');
        } else {
            const key = directGapKey(a);
            const total = key ? (directGapCounts.get(key) ?? 1) : 1;
            if (key && total > 1) {
                const slot = directGapSeen.get(key) ?? 0;
                directGapSeen.set(key, slot + 1);
                centerOffset = (slot - (total - 1) / 2) * 20;
            }
        }
        const points = routeInLaneCall({
            from,
            to,
            down,
            between,
            leftGutter,
            rightGutter,
            ...(fromPin ? { fromPin } : {}),
            ...(toPin ? { toPin } : {}),
            ...(gapY !== undefined ? { gapY } : {}),
            ...(centerOffset !== undefined ? { centerOffset } : {}),
        });
        pushSegments(points);
        return { a, from, lane, down, between, k, points };
    });

    const callBundlePlans = callBundles.map((bg) => {
        const fromFrame = frameOf(bg.from);
        const toFrame = frameOf(bg.to);
        const down = isDown(bg.from, bg.to);
        const k = index.get(bg.from)! - (down ? 0 : 1);
        const laneIdx = byId.get(bg.from)!.lane;
        const lane = lanes[laneIdx]!.frame;
        const srcPins = bg.arrows.map(
            (a) =>
                (a.fromPort ? pinByKey.get(`${bg.from}:output:${a.fromPort}`) : undefined) ?? {
                    x: fromFrame.x + fromFrame.w,
                    y: fromFrame.y + fromFrame.h / 2,
                },
        );
        const dstPins = bg.arrows.map(
            (a) =>
                (a.toPort ? pinByKey.get(`${bg.to}:input:${a.toPort}`) : undefined) ?? {
                    x: toFrame.x + toFrame.w,
                    y: toFrame.y + toFrame.h / 2,
                },
        );
        const srcIsEast = srcPins[0]!.x >= fromFrame.x + fromFrame.w / 2;
        const dstIsEast = dstPins[0]!.x >= toFrame.x + toFrame.w / 2;
        let leftGutter = lane.x + sidePadL[laneIdx]! - 18;
        let rightGutter = lane.x + lane.w - sidePadR[laneIdx]! + 18;
        if (srcIsEast) rightGutter = allocInLaneGutter(laneIdx, 'R');
        else leftGutter = allocInLaneGutter(laneIdx, 'L');
        if (dstIsEast !== srcIsEast) {
            if (dstIsEast) rightGutter = allocInLaneGutter(laneIdx, 'R');
            else leftGutter = allocInLaneGutter(laneIdx, 'L');
        }
        const gapY = srcIsEast !== dstIsEast ? allocTurnGapY(k, down, fromFrame) : undefined;
        const { points, bracketPaths } = routeInLaneBundle({
            fromFrame,
            toFrame,
            down,
            leftGutter,
            rightGutter,
            srcPins,
            dstPins,
            ...(gapY !== undefined ? { gapY } : {}),
        });
        bundleWireSegments.push(...pointsToSegments(points));
        wireSegments.push(...parseBracketSegments(bracketPaths));
        return { bg, fromFrame, lane, down, k, points, bracketPaths };
    });

    const crossSrcCounter = new Map<string, number>();
    const crossDstCounter = new Map<string, number>();
    const jogXForEnd = (laneIdx: number, side: 'EAST' | 'WEST', isSrc: boolean, hasRail: boolean): number => {
        const key = `${laneIdx}:${side}`;
        const counter = isSrc ? crossSrcCounter : crossDstCounter;
        const idx = counter.get(key) ?? 0;
        counter.set(key, idx + 1);
        const dropOff = side === 'EAST' ? dropOffR[laneIdx]! : dropOffL[laneIdx]!;
        const base = hasRail ? Math.max(10 + PARALLEL_WIRE_GAP, dropOff) : dropOff;
        const frameLeft = boxX[laneIdx]!;
        const frameRight = boxX[laneIdx]! + laneBoxW[laneIdx]!;
        const off = base + idx * PARALLEL_WIRE_GAP;
        return side === 'EAST' ? frameRight + off : frameLeft - off;
    };

    const crossWirePlans = cross.map((a) => {
        const fromBox = byId.get(a.from!)!;
        const toBox = byId.get(a.to!)!;
        const { srcSide, dstSide } = crossWireSides(a);
        const srcPin =
            (a.fromPort ? pinByKey.get(`${a.from!}:output:${a.fromPort}`) : undefined) ??
            resolvePortPos(a.from!, crossArrowSrcPort(a), undefined, srcSide);
        const dstPin =
            (a.toPort ? pinByKey.get(`${a.to!}:input:${a.toPort}`) : undefined) ??
            resolvePortPos(a.to!, crossArrowDstPort(a), undefined, dstSide);
        const srcJogX = jogXForEnd(fromBox.lane, srcSide, true, false);
        const dstJogX = jogXForEnd(toBox.lane, dstSide, false, false);
        const points = buildCrossLaneRoute({
            srcPin,
            dstPin,
            srcSide,
            dstSide,
            srcJogX,
            dstJogX,
            crossed: assignedTaskRoutes.get(a.id) ?? [],
        });
        const g = labelGapFor(fromBox.lane, toBox.lane, srcSide);
        const gapLeft = lanes[g]!.frame.x + lanes[g]!.frame.w;
        const gapRight = lanes[g + 1]!.frame.x;
        const gapMid = (gapLeft + gapRight) / 2;
        return { a, points, srcPin, dstPin, gapLeft, gapRight, gapMid, segY: 0 };
    });

    const crossBundlePlans = crossBundles.map((bg) => {
        const fromBox = byId.get(bg.from)!;
        const toBox = byId.get(bg.to)!;
        const fromFrame = frameOf(bg.from);
        const toFrame = frameOf(bg.to);

        const srcPins = bg.arrows.map((a) => {
            const portObj = findBoxPort(fromBox.element, 'output', a.fromPort);
            return (
                (a.fromPort ? pinByKey.get(`${bg.from}:output:${a.fromPort}`) : undefined) ??
                resolvePortPos(bg.from, bg.srcElkPortId, portObj, bg.srcSide)
            );
        });
        const dstPins = bg.arrows.map((a) => {
            const portObj = findBoxPort(toBox.element, 'input', a.toPort);
            return (
                (a.toPort ? pinByKey.get(`${bg.to}:input:${a.toPort}`) : undefined) ??
                resolvePortPos(bg.to, bg.dstElkPortId, portObj, bg.dstSide)
            );
        });
        const srcRailX = bg.srcSide === 'EAST' ? fromFrame.x + fromFrame.w + 10 : fromFrame.x - 10;
        const dstRailX = bg.dstSide === 'EAST' ? toFrame.x + toFrame.w + 10 : toFrame.x - 10;

        const srcYs = srcPins.map((p) => p.y);
        const dstYs = dstPins.map((p) => p.y);
        const srcMinY = Math.min(...srcYs);
        const srcMaxY = Math.max(...srcYs);
        const dstMinY = Math.min(...dstYs);
        const dstMaxY = Math.max(...dstYs);
        const srcMid = { x: srcRailX, y: (srcMinY + srcMaxY) / 2 };
        const hasDstRail = dstMaxY - dstMinY > 0.5;
        const dstEnd = hasDstRail ? { x: dstRailX, y: (dstMinY + dstMaxY) / 2 } : dstPins[0]!;

        const bracketPaths: string[] = [];
        for (const yVal of [...new Set(srcYs)]) {
            const px = srcPins.find((p) => p.y === yVal)!.x;
            bracketPaths.push(`M${px},${yVal}L${srcRailX},${yVal}`);
        }
        if (srcMaxY - srcMinY > 0.5) bracketPaths.push(`M${srcRailX},${srcMinY}L${srcRailX},${srcMaxY}`);
        if (hasDstRail) {
            for (const yVal of [...new Set(dstYs)]) {
                const px = dstPins.find((p) => p.y === yVal)!.x;
                bracketPaths.push(`M${dstRailX},${yVal}L${px},${yVal}`);
            }
            bracketPaths.push(`M${dstRailX},${dstMinY}L${dstRailX},${dstMaxY}`);
        }

        const srcJogX = jogXForEnd(fromBox.lane, bg.srcSide, true, true);
        const dstJogX = jogXForEnd(toBox.lane, bg.dstSide, false, hasDstRail);
        const points = buildCrossLaneRoute({
            srcPin: srcMid,
            dstPin: dstEnd,
            srcSide: bg.srcSide,
            dstSide: bg.dstSide,
            srcJogX,
            dstJogX,
            crossed: assignedTaskRoutes.get(bg.summary.id) ?? [],
        });
        const g = labelGapFor(fromBox.lane, toBox.lane, bg.srcSide);
        const gapLeft = lanes[g]!.frame.x + lanes[g]!.frame.w;
        const gapRight = lanes[g + 1]!.frame.x;
        const gapMid = (gapLeft + gapRight) / 2;
        return { bg, bracketPaths, points, gapLeft, gapRight, gapMid, segY: 0 };
    });

    const gapBounds = lanes.slice(0, -1).map((here, i) => ({
        minX: boxX[i]! + laneBoxW[i]! + dropOffR[i]!,
        maxX: boxX[i + 1]! - dropOffL[i + 1]!,
    }));
    separateVerticalSegments(
        [...crossWirePlans.map((p) => p.points), ...crossBundlePlans.map((p) => p.points)],
        gapBounds,
    );
    const maxWireY = Math.max(
        0,
        ...crossWirePlans.flatMap((p) => p.points.map((pt) => pt.y)),
        ...crossBundlePlans.flatMap((p) => p.points.map((pt) => pt.y)),
    );
    const contentH = Math.max(...lanes.map((l) => l.frame.y + l.frame.h), maxWireY + PAD);
    // A wide picture is padded to 2:1 to preserve aspect ratio; rows still start directly below lane headers.
    let H = Math.max(contentH, Math.ceil(W / MAX_RATIO));

    for (const plan of crossWirePlans) {
        plan.segY = gapSegmentY(plan.points, plan.gapMid);
        pushSegments(plan.points);
    }
    for (const plan of crossBundlePlans) {
        plan.segY = gapSegmentY(plan.points, plan.gapMid);
        bundleWireSegments.push(...pointsToSegments(plan.points));
        wireSegments.push(...parseBracketSegments(plan.bracketPaths));
    }

    // Pass 2: place ALL wire & bundle labels via unified placeLabelClear against complete wireSegments and placedRects.
    const wires: WireGeometry[] = [];
    const bundles: BundleGeometry[] = [];

    for (const plan of callPlans) {
        const { a, from, lane, down, between, k, points } = plan;
        const anchorX = from.x + (between ? 4 : 8);
        const preferredBottom = down
            ? from.y + from.h + (gapDownCorridor.get(k) ?? 0) + stacked.get(a.id)!
            : from.y - (gapUpCorridor.get(k) || 6) - stacked.get(a.id)!;
        const placed = placeLabelClear({
            anchorX,
            preferredBottom,
            preferredDir: down ? 1 : -1,
            minX: lane.x,
            maxX: lane.x + lane.w,
            withinRect: lane,
            canvasW: W,
            canvasH: H,
            placedRects,
            wireSegments,
            bundleSegments: bundleWireSegments,
            laneBorders,
            ownSegments: pointsToSegments(points),
            fontSizeOf,
            buildAt: (x, bottom) => {
                const lines = labelLines(a, x, bottom, false, callLabelW(a.from!));
                const proofPill = makeWireProofPill(a.arrowProof?.proof, x, lines, bottom, false);
                return { lines, ...(proofPill ? { proofPill } : {}) };
            },
        });
        wires.push({
            element: a,
            points,
            ports: [points[0]!, points[points.length - 1]!],
            lines: placed.lines,
            badge: showBadge(a),
            ...(placed.proofPill ? { proofPill: placed.proofPill } : {}),
            ...endPanels(a),
        });
    }

    for (const plan of callBundlePlans) {
        const { bg, fromFrame, lane, down, k, points, bracketPaths } = plan;
        const blocks = bundleBlocks(bg, callLabelW(bg.from));
        const stackVal = stacked.get(`bundle:${bg.summary.id}`) ?? 0;
        const preferredBottom = down
            ? fromFrame.y + fromFrame.h + (gapDownCorridor.get(k) ?? 0) + stackVal
            : fromFrame.y - (gapUpCorridor.get(k) || 6) - stackVal;
        const placed = placeLabelClear({
            anchorX: fromFrame.x + 8,
            preferredBottom,
            preferredDir: down ? 1 : -1,
            minX: lane.x,
            maxX: lane.x + lane.w,
            withinRect: lane,
            canvasW: W,
            canvasH: H,
            placedRects,
            wireSegments,
            bundleSegments: bundleWireSegments,
            ownBundle: true,
            laneBorders,
            ownSegments: [...pointsToSegments(points), ...parseBracketSegments(bracketPaths)],
            fontSizeOf,
            buildAt: (x, bottom) => ({ lines: linesFromBlocks(blocks, x, bottom, false) }),
        });
        bundles.push({
            summary: bg.summary,
            pictureId: pic.id,
            arrowKind: bg.arrowKind,
            bracketPaths,
            points,
            lines: placed.lines,
        });
    }

    for (const plan of crossWirePlans) {
        const { a, points, srcPin, dstPin, gapLeft, gapRight, gapMid, segY } = plan;
        const preferredBottom = segY - 9;
        const buildAt = (x: number, bottom: number) => {
            const lines = labelLines(a, x, bottom, true, LABEL_W);
            const proofPill = makeWireProofPill(a.arrowProof?.proof, x, lines, bottom, true);
            return { lines, ...(proofPill ? { proofPill } : {}) };
        };
        const sample = buildAt(gapMid, preferredBottom);
        const sampleRects = [
            ...sample.lines.map((t) => lineHitRect(t, FONTS[t.cls].size)),
            ...(sample.proofPill ? [sample.proofPill] : []),
        ];
        const oppositeBottom = sampleRects.length
            ? segY + 7 + (preferredBottom - Math.min(...sampleRects.map((r) => r.y)))
            : undefined;
        const placed = placeLabelClear({
            anchorX: gapMid,
            preferredBottom,
            ...(oppositeBottom !== undefined ? { oppositeBottom } : {}),
            minX: gapLeft,
            maxX: gapRight,
            canvasW: W,
            canvasH: H,
            placedRects,
            wireSegments,
            bundleSegments: bundleWireSegments,
            laneBorders,
            ownSegments: pointsToSegments(points),
            fontSizeOf,
            buildAt,
        });
        wires.push({
            element: a,
            points,
            ports: [srcPin, dstPin],
            lines: placed.lines,
            badge: showBadge(a),
            ...(placed.proofPill ? { proofPill: placed.proofPill } : {}),
            ...endPanels(a),
        });
    }

    for (const plan of crossBundlePlans) {
        const { bg, bracketPaths, points, gapLeft, gapRight, gapMid, segY } = plan;
        const blocks = bundleBlocks(bg, LABEL_W);
        const preferredBottom = segY - 10;
        const buildAt = (x: number, bottom: number) => ({ lines: linesFromBlocks(blocks, x, bottom, true) });
        const sample = buildAt(gapMid, preferredBottom);
        const sampleRects = sample.lines.map((t) => lineHitRect(t, FONTS[t.cls].size));
        const sampleTop = Math.min(...sampleRects.map((r) => r.y));
        const oppositeBottom = segY + 8 + (preferredBottom - sampleTop);
        // A tall member-label block may need more canvas below the trunk than the lanes and wires alone.
        if (sampleTop < 0) {
            const sampleBottom = Math.max(...sampleRects.map((r) => r.y + r.h));
            H = Math.max(H, Math.ceil(sampleBottom + oppositeBottom - preferredBottom + PAD));
        }
        const placed = placeLabelClear({
            anchorX: gapMid,
            preferredBottom,
            oppositeBottom,
            minX: gapLeft,
            maxX: gapRight,
            canvasW: W,
            canvasH: H,
            placedRects,
            wireSegments,
            bundleSegments: bundleWireSegments,
            ownBundle: true,
            laneBorders,
            ownSegments: [...pointsToSegments(points), ...parseBracketSegments(bracketPaths)],
            fontSizeOf,
            buildAt,
        });
        bundles.push({
            summary: bg.summary,
            pictureId: pic.id,
            arrowKind: bg.arrowKind,
            bracketPaths,
            points,
            lines: placed.lines,
        });
    }

    return {
        picture: pic,
        width: W,
        height: H,
        lanes,
        boxes: boxGeometry,
        wires,
        ...(bundles.length ? { bundles } : {}),
        empty,
    };
}

/** Renders one laid-out picture as a `<section class="picture">` containing inline SVG and optional overview nav. */
// @topic svg-diagram-drawing
export function pictureSvg(g: PictureGeometry): string {
    const id = g.picture.id;
    const wireProofs = [
        ...g.wires.map((w) => w.element.arrowProof?.proof),
        ...(g.bundles ?? []).map((b) => b.summary.proof),
    ];
    const hasFault = wireProofs.includes('fault');
    const hasUnchecked = wireProofs.includes('not-checked');

    const marker = (k: ArrowKind, suffix = '', extraCls = '') =>
        `<marker id="${escSvg(id)}-tip-${k}${suffix}" class="${k}${extraCls ? ` ${extraCls}` : ''}" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto-start-reverse"><path class="tip" d="${TIP_PATHS[k]}"/></marker>`;
    const tips = [
        ...KINDS.map((k) => marker(k)),
        ...(hasFault ? KINDS.map((k) => marker(k, '-fault', 'proof-fault')) : []),
        ...(hasUnchecked ? KINDS.map((k) => marker(k, '-unchecked', 'proof-unchecked')) : []),
    ].join('');

    const lanes = g.lanes
        .map((l) => {
            const head = `<rect class="hd" x="${l.header.x}" y="${l.header.y}" width="${l.header.w}" height="${l.header.h}"/>${l.lines.map((t) => text(t)).join('')}`;
            const constraintAttr = l.topWireConstraint ? ` data-wire-constraint="${escSvg(l.topWireConstraint)}"` : '';
            return `<rect class="lane"${constraintAttr} x="${l.frame.x}" y="${l.frame.y}" width="${l.frame.w}" height="${l.frame.h}"/>${
                l.lane.panelId
                    ? `<g class="lh" data-open="${escSvg(l.lane.panelId)}" tabindex="0" role="button" aria-label="${escSvg(l.lane.label)}: show the code that creates this lane">${head}</g>`
                    : `<g class="lh">${head}</g>`
            }`;
        })
        .join('');

    const boxes = g.boxes
        .map((b) => {
            const e = b.element;
            const badge = b.badge
                ? `<rect class="pill-r ${b.badge.text}" x="${b.badge.x}" y="${b.badge.y}" width="${b.badge.w}" height="${b.badge.h}" rx="8"/><text class="t-badge pill-t" x="${b.badge.x + b.badge.w / 2}" y="${b.badge.y + 12}" text-anchor="middle">${escSvg(b.badge.text)}</text>`
                : '';
            const zoom = b.zoomLink
                ? `<a class="zoom-link" href="#pic-${escSvg(b.zoomLink.targetId)}"><text class="t-badge zoom-link-t" x="${b.zoomLink.x}" y="${b.zoomLink.y}" text-anchor="end">${escSvg(b.zoomLink.text)}</text></a>`
                : '';
            const portsSvg = b.ports?.map(renderPortRowSvg).join('') ?? '';
            return `<g class="bx ${e.marker ?? ''}" data-open="${escSvg(e.panelId)}" tabindex="0" role="button" aria-label="${escSvg(`${e.marker ? `${e.marker}: ` : ''}${e.title}`)}"><rect class="frame" x="${b.frame.x}" y="${b.frame.y}" width="${b.frame.w}" height="${b.frame.h}" rx="6"/>${b.lines.map((t) => text(t)).join('')}${zoom}${portsSvg}${badge}</g>`;
        })
        .join('');

    const wires = g.wires
        .map((w) => {
            const e = w.element;
            const kind = e.arrowKind ?? 'call';
            const proof = e.arrowProof?.proof;
            const proofCls = proof ? proofWireClasses(proof) : [];
            const tipSuffix = proof === 'fault' ? '-fault' : proof === 'not-checked' ? '-unchecked' : '';
            const cls = ['wire', kind, ...proofCls].join(' ');
            const proofPill = w.proofPill ? renderBadgePillSvg(w.proofPill, w.proofPill.text, w.proofPill.cls) : '';
            const endAttrs = `${w.fromPanelId ? ` data-from-port="${escSvg(w.fromPanelId)}"` : ''}${w.toPanelId ? ` data-to-port="${escSvg(w.toPanelId)}"` : ''}`;
            return `<g class="${cls}"${endAttrs} data-open="${escSvg(e.panelId)}" tabindex="0" role="button" aria-label="${escSvg(`${e.marker ? `${e.marker}: ` : ''}${KIND_WORDS[kind]}: ${e.title}`)}" data-wire-id="${escSvg(e.id)}"><path class="w" d="${path(w.points)}" marker-end="url(#${escSvg(id)}-tip-${kind}${tipSuffix})"/><path class="hit" d="${path(w.points)}"/>${proofPill}${w.lines
                .map((t) => text(t, t.cls === 'badge' ? e.marker : ''))
                .join('')}</g>`;
        })
        .join('');

    const bundlesSvg = (g.bundles ?? []).map(renderBundleBracketSvg).join('');
    const nav =
        g.picture.level === 'detail' && g.picture.overview
            ? `<p class="pic-nav"><a href="#pic-${escSvg(g.picture.overview)}">← Back to ${escSvg(g.picture.overview)}</a></p>`
            : '';

    return `<section class="picture" id="pic-${escSvg(id)}"><h2>${escSvg(g.picture.title)}</h2>${nav}<svg class="pic" width="${g.width}" height="${g.height}" viewBox="0 0 ${g.width} ${g.height}" role="group" aria-label="${escSvg(g.picture.title)}"><defs>${tips}</defs>${lanes}${wires}${bundlesSvg}${boxes}${g.empty.map((t) => text(t, 'empty')).join('')}</svg></section>`;
}
