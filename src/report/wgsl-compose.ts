// @feature checked-change-reports

import type { EngineProvider } from 'arch-engine/engine';
import { collectFactCatalog, type FactQuery } from 'arch-engine/querying';
import type { SnapshotFileSystem } from 'arch-engine/snapshot';
import {
    createWgslFactsQuery,
    normaliseWgsl,
    wgsl,
    wgslFactsKey,
    type WgslByteSpan,
    type WgslFileFact,
    type WgslFacts,
    type WgslIrSpan,
    type WgslParser,
    type WgslParserResult,
    type WgslSyntaxResult,
} from 'arch-engine/wgsl';
import type { WgslComposeRule, WgslConfig } from '../core/model';
import { globSet } from '../core/util';

type WgslIrResult = Extract<WgslParserResult, { readonly syntaxUnavailable: string }>['ir'];

const DEFAULT_GLOBS = ['**/*.wgsl'] as const;
const DEFAULT_EXCLUDED = ['dist', 'target'] as const;
const UNCOMPOSED_NAGA_HINT = 'no wgsl.compose rule matched — configure wgsl.compose if shader requires a preamble';

const CONTEXT_FLAGS = {
    collectCommonJs: true,
    includeEndPositions: true,
    includeHeritageKinds: true,
    includeNestedDeclarations: true,
    includeOutOfScopeEdges: true,
    includeSymbolRelations: true,
    includeTypeImportEdges: true,
    layers: [] as readonly { name: string; root: string }[],
    sourceRoots: ['.'] as readonly string[],
};

const utf8Encoder = new TextEncoder();

// @topic wgsl-shader-analysis
// @feature rust-and-wgsl-analysis
export interface WgslComposedProviderOptions {
    readonly parser: WgslParser;
    readonly parserKey?: string;
    readonly wgslConfig?: WgslConfig;
    readonly globs?: readonly string[];
    readonly excludedDirectories?: readonly string[];
}

interface PreambleSegmentInfo {
    readonly desc: string;
    readonly startLine: number;
    readonly endLine: number;
}

type RustConstExtractResult =
    | { readonly ok: true; readonly text: string }
    | { readonly ok: false; readonly reason: string };

function isIdentChar(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function skipWsAndComments(source: string, start: number): number {
    let i = start;
    const n = source.length;
    while (i < n) {
        const ch = source[i]!;
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === '/' && source[i + 1] === '/') {
            i += 2;
            while (i < n && source[i] !== '\n') i += 1;
            continue;
        }
        if (ch === '/' && source[i + 1] === '*') {
            let depth = 1;
            i += 2;
            while (i < n && depth > 0) {
                if (source[i] === '/' && source[i + 1] === '*') {
                    depth += 1;
                    i += 2;
                } else if (source[i] === '*' && source[i + 1] === '/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        break;
    }
    return i;
}

function parseRawStringLiteral(
    source: string,
    start: number,
):
    | { readonly ok: true; readonly text: string; readonly nextIndex: number }
    | { readonly ok: false; readonly reason: string }
    | undefined {
    if (source[start] !== 'r') return undefined;
    let pos = start + 1;
    let hashes = 0;
    while (source[pos] === '#') {
        hashes += 1;
        pos += 1;
    }
    if (source[pos] !== '"') return undefined;
    pos += 1;
    const contentStart = pos;
    const closing = `"${'#'.repeat(hashes)}`;
    const closeIndex = source.indexOf(closing, contentStart);
    if (closeIndex === -1) {
        return { ok: false, reason: 'Unterminated Rust raw string literal' };
    }
    return {
        ok: true,
        text: source.slice(contentStart, closeIndex),
        nextIndex: closeIndex + closing.length,
    };
}

function parseStandardStringLiteral(
    source: string,
    start: number,
    constName: string,
):
    | { readonly ok: true; readonly text: string; readonly nextIndex: number }
    | { readonly ok: false; readonly reason: string } {
    let pos = start + 1;
    const n = source.length;
    let out = '';
    while (pos < n) {
        const ch = source[pos]!;
        if (ch === '"') {
            return { ok: true, text: out, nextIndex: pos + 1 };
        }
        if (ch !== '\\') {
            out += ch;
            pos += 1;
            continue;
        }
        pos += 1;
        if (pos >= n) return { ok: false, reason: `Unterminated escape in Rust string const ${constName}` };
        const esc = source[pos]!;
        pos += 1;
        switch (esc) {
            case 'n':
                out += '\n';
                break;
            case 'r':
                out += '\r';
                break;
            case 't':
                out += '\t';
                break;
            case '"':
                out += '"';
                break;
            case "'":
                out += "'";
                break;
            case '\\':
                out += '\\';
                break;
            case '0':
                out += '\0';
                break;
            case '\r':
                if (source[pos] === '\n') pos += 1;
                while (pos < n && (source[pos] === ' ' || source[pos] === '\t')) pos += 1;
                break;
            case '\n':
                while (pos < n && (source[pos] === ' ' || source[pos] === '\t')) pos += 1;
                break;
            case 'x': {
                const hex = source.slice(pos, pos + 2);
                if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
                    return { ok: false, reason: `Invalid \\x escape in Rust string const ${constName}` };
                }
                const code = Number.parseInt(hex, 16);
                if (code > 0x7f) {
                    return { ok: false, reason: `Non-ASCII \\x${hex} escape in Rust string const ${constName}` };
                }
                out += String.fromCharCode(code);
                pos += 2;
                break;
            }
            case 'u': {
                if (source[pos] !== '{') {
                    return { ok: false, reason: `Invalid \\u escape in Rust string const ${constName}` };
                }
                const closeBrace = source.indexOf('}', pos + 1);
                if (closeBrace === -1) {
                    return { ok: false, reason: `Unterminated \\u{...} escape in Rust string const ${constName}` };
                }
                const hex = source.slice(pos + 1, closeBrace).replace(/_/g, '');
                if (!/^[0-9A-Fa-f]{1,6}$/.test(hex)) {
                    return { ok: false, reason: `Invalid \\u{${hex}} escape in Rust string const ${constName}` };
                }
                const codePoint = Number.parseInt(hex, 16);
                if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
                    return {
                        ok: false,
                        reason: `Invalid Unicode scalar \\u{${hex}} in Rust string const ${constName}`,
                    };
                }
                out += String.fromCodePoint(codePoint);
                pos = closeBrace + 1;
                break;
            }
            default:
                return { ok: false, reason: `Unsupported escape \\${esc} in Rust string const ${constName}` };
        }
    }
    return { ok: false, reason: `Unterminated Rust string literal for const ${constName}` };
}

function skipStandardStringInScan(source: string, start: number): number {
    let pos = start + 1;
    const n = source.length;
    while (pos < n) {
        const ch = source[pos]!;
        if (ch === '"') return pos + 1;
        if (ch === '\\') {
            pos += 2;
            continue;
        }
        pos += 1;
    }
    return n;
}

function skipCharLiteralOrLifetime(source: string, start: number): number {
    const n = source.length;
    if (start + 1 >= n) return start + 1;
    if (source[start + 1] === '\\') {
        const pos = start + 2;
        if (pos < n) {
            if (source[pos] === 'u' && source[pos + 1] === '{') {
                const closeBrace = source.indexOf('}', pos + 2);
                if (closeBrace !== -1 && source[closeBrace + 1] === "'") return closeBrace + 2;
            } else if (source[pos] === 'x' && pos + 3 < n && source[pos + 3] === "'") {
                return pos + 4;
            } else if (source[pos + 1] === "'") {
                return pos + 2;
            }
        }
        return start + 1;
    }
    if (
        start + 2 < n &&
        source[start + 1] !== "'" &&
        source[start + 1] !== '\n' &&
        source[start + 1] !== '\r' &&
        source[start + 2] === "'"
    ) {
        return start + 3;
    }
    return start + 1;
}

// @topic [wgsl-shader-analysis, rust-cargo-analysis]
// @feature rust-and-wgsl-analysis
/**
 * Inert lexical extractor for Rust `const NAME: &str = "..." | r#*"..."#*` string constants.
 * Fails closed on expressions, macros, missing definitions, or multiple definitions.
 */
export function extractRustStringConst(source: string, constName: string): RustConstExtractResult {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(constName)) {
        return { ok: false, reason: `Invalid Rust constant name "${constName}"` };
    }
    const declRe =
        /(?:pub(?:\s*\([^)]*\))?\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?str\s*=/y;
    const matches: RustConstExtractResult[] = [];
    const n = source.length;
    let i = 0;

    while (i < n) {
        const ch = source[i]!;
        if (ch === '/' && source[i + 1] === '/') {
            i += 2;
            while (i < n && source[i] !== '\n') i += 1;
            continue;
        }
        if (ch === '/' && source[i + 1] === '*') {
            let depth = 1;
            i += 2;
            while (i < n && depth > 0) {
                if (source[i] === '/' && source[i + 1] === '*') {
                    depth += 1;
                    i += 2;
                } else if (source[i] === '*' && source[i + 1] === '/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if (ch === '"') {
            i = skipStandardStringInScan(source, i);
            continue;
        }
        if (ch === "'") {
            i = skipCharLiteralOrLifetime(source, i);
            continue;
        }
        if (ch === 'r') {
            const prev = i > 0 ? source[i - 1] : undefined;
            const prev2 = i > 1 ? source[i - 2] : undefined;
            const canStartRaw = !isIdentChar(prev) || ((prev === 'b' || prev === 'c') && !isIdentChar(prev2));
            if (canStartRaw) {
                const raw = parseRawStringLiteral(source, i);
                if (raw !== undefined) {
                    i = raw.ok ? raw.nextIndex : n;
                    continue;
                }
            }
        }

        if (i === 0 || !isIdentChar(source[i - 1])) {
            declRe.lastIndex = i;
            const m = declRe.exec(source);
            if (m && m[1] === constName) {
                const rhsStart = skipWsAndComments(source, declRe.lastIndex);
                if (source[rhsStart] === 'r') {
                    const raw = parseRawStringLiteral(source, rhsStart);
                    if (raw === undefined) {
                        matches.push({
                            ok: false,
                            reason: `Rust const ${constName} must be a plain or raw string literal`,
                        });
                        i = rhsStart + 1;
                        continue;
                    }
                    if (!raw.ok) {
                        matches.push(raw);
                        i = n;
                        continue;
                    }
                    const after = skipWsAndComments(source, raw.nextIndex);
                    if (source[after] !== ';') {
                        matches.push({
                            ok: false,
                            reason: `Rust const ${constName} must terminate with ';' after string literal`,
                        });
                    } else {
                        matches.push({ ok: true, text: raw.text });
                    }
                    i = raw.nextIndex;
                    continue;
                }
                if (source[rhsStart] === '"') {
                    const std = parseStandardStringLiteral(source, rhsStart, constName);
                    if (!std.ok) {
                        matches.push(std);
                        i = skipStandardStringInScan(source, rhsStart);
                        continue;
                    }
                    const after = skipWsAndComments(source, std.nextIndex);
                    if (source[after] !== ';') {
                        matches.push({
                            ok: false,
                            reason: `Rust const ${constName} must terminate with ';' after string literal`,
                        });
                    } else {
                        matches.push({ ok: true, text: std.text });
                    }
                    i = std.nextIndex;
                    continue;
                }
                matches.push({ ok: false, reason: `Rust const ${constName} must be a plain or raw string literal` });
                i = declRe.lastIndex;
                continue;
            }
        }
        i += 1;
    }

    if (matches.length === 0) {
        return { ok: false, reason: `Rust string const ${constName} not found` };
    }
    if (matches.length > 1) {
        return { ok: false, reason: `Rust string const ${constName} has ${matches.length} definitions; expected 1` };
    }
    return matches[0]!;
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (typeof value !== 'object' || value === null) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
        Object.keys(record)
            .sort()
            .filter((key) => record[key] !== undefined)
            .map((key) => [key, canonicalize(record[key])]),
    );
}

function countNewlines(text: string): number {
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text[i] === '\n') count += 1;
    }
    return count;
}

function remapSpan(span: WgslIrSpan, preambleBytes: number, sourceBytes: number): WgslIrSpan {
    if (span.end <= preambleBytes) return { start: 0, end: 0 };
    return {
        start: Math.max(0, span.start - preambleBytes),
        end: Math.min(sourceBytes, span.end - preambleBytes),
    };
}

function remapByteSpan(span: WgslByteSpan, preambleBytes: number, sourceBytes: number): WgslByteSpan {
    if (span[1] <= preambleBytes) return [0, 0];
    return [Math.max(0, span[0] - preambleBytes), Math.min(sourceBytes, span[1] - preambleBytes)];
}

function remapNagaError(error: string, preambleLines: number, preambleSources: readonly PreambleSegmentInfo[]): string {
    const re = /\bwgsl:(\d+):(\d+)\b/g;
    let out = '';
    let lastIndex = 0;
    let match = re.exec(error);
    while (match !== null) {
        out += error.slice(lastIndex, match.index);
        const line = Number(match[1]);
        const col = Number(match[2]);
        if (line > preambleLines) {
            out += `wgsl:${line - preambleLines}:${col}`;
        } else {
            const seg = preambleSources.find((s) => line >= s.startLine && line <= s.endLine);
            out += seg ? `(preamble ${seg.desc}:${line - seg.startLine + 1}:${col})` : `(preamble:${line}:${col})`;
        }
        lastIndex = re.lastIndex;
        match = re.exec(error);
    }
    return out + error.slice(lastIndex);
}

function charOffsetToByteOffset(source: string, charIndex: number): number {
    return utf8Encoder.encode(source.slice(0, charIndex)).length;
}

/** Finds UTF-8 byte spans `[fn ... }]` for `fn <name>` declarations in original WGSL text. */
function scanWgslLocalFunctionSpans(source: string): Map<string, WgslIrSpan> {
    const out = new Map<string, WgslIrSpan>();
    const n = source.length;
    let i = 0;
    while (i < n) {
        const nextWs = skipWsAndComments(source, i);
        if (nextWs > i) {
            i = nextWs;
            continue;
        }
        const ch = source[i]!;
        if (/[A-Za-z_]/.test(ch)) {
            const wordStart = i;
            while (i < n && isIdentChar(source[i])) i += 1;
            const word = source.slice(wordStart, i);
            if (word === 'fn') {
                const nameStart = skipWsAndComments(source, i);
                let nameEnd = nameStart;
                while (nameEnd < n && isIdentChar(source[nameEnd])) nameEnd += 1;
                const fnName = source.slice(nameStart, nameEnd);
                if (fnName) {
                    let j = skipWsAndComments(source, nameEnd);
                    let parenDepth = 0;
                    let braceStart = -1;
                    while (j < n) {
                        const afterSkip = skipWsAndComments(source, j);
                        if (afterSkip > j) {
                            j = afterSkip;
                            continue;
                        }
                        const c = source[j]!;
                        if (c === '(') parenDepth += 1;
                        else if (c === ')' && parenDepth > 0) parenDepth -= 1;
                        else if (c === '{' && parenDepth === 0) {
                            braceStart = j;
                            break;
                        } else if (c === ';' && parenDepth === 0) {
                            break;
                        }
                        j += 1;
                    }
                    if (braceStart !== -1) {
                        let depth = 1;
                        let k = braceStart + 1;
                        while (k < n && depth > 0) {
                            const afterSkip = skipWsAndComments(source, k);
                            if (afterSkip > k) {
                                k = afterSkip;
                                continue;
                            }
                            if (source[k] === '{') depth += 1;
                            else if (source[k] === '}') depth -= 1;
                            k += 1;
                        }
                        if (depth === 0 && !out.has(fnName)) {
                            out.set(fnName, {
                                start: charOffsetToByteOffset(source, wordStart),
                                end: charOffsetToByteOffset(source, k),
                            });
                            i = k;
                            continue;
                        }
                    }
                }
            }
            continue;
        }
        i += 1;
    }
    return out;
}

function remapIrResult(
    ir: WgslIrResult,
    originalSource: string,
    sourceBytes: number,
    preambleBytes: number,
    preambleLines: number,
    preambleSources: readonly PreambleSegmentInfo[],
): WgslIrResult {
    if (!ir.ok) {
        return { ...ir, error: remapNagaError(ir.error, preambleLines, preambleSources) };
    }
    const localFnSpans = scanWgslLocalFunctionSpans(originalSource);
    return {
        ...ir,
        functions: ir.functions
            .filter((fn) => fn.span.end > preambleBytes || localFnSpans.has(fn.name))
            .map((fn) => ({
                ...fn,
                span:
                    fn.span.end > preambleBytes
                        ? remapSpan(fn.span, preambleBytes, sourceBytes)
                        : localFnSpans.get(fn.name)!,
                calls: fn.calls.map((c) => ({
                    ...c,
                    span: remapSpan(c.span, preambleBytes, sourceBytes),
                })),
            })),
        ...(ir.bindings === undefined
            ? {}
            : { bindings: ir.bindings.map((b) => ({ ...b, span: remapSpan(b.span, preambleBytes, sourceBytes) })) }),
        ...(ir.structs === undefined
            ? {}
            : { structs: ir.structs.map((s) => ({ ...s, span: remapSpan(s.span, preambleBytes, sourceBytes) })) }),
        ...(ir.entryPoints === undefined
            ? {}
            : {
                  entryPoints: ir.entryPoints.map((ep) => ({
                      ...ep,
                      span:
                          ep.span.end > preambleBytes
                              ? remapSpan(ep.span, preambleBytes, sourceBytes)
                              : (localFnSpans.get(ep.name) ?? { start: 0, end: 0 }),
                  })),
              }),
    };
}

function remapSyntaxResult(syntax: WgslSyntaxResult, sourceBytes: number, preambleBytes: number): WgslSyntaxResult {
    if ('error' in syntax || 'gap' in syntax) return syntax;
    return {
        ...syntax,
        functions: syntax.functions
            .filter((fn) => fn.span[1] > preambleBytes)
            .map((fn) => ({
                ...fn,
                span: remapByteSpan(fn.span, preambleBytes, sourceBytes),
                bindings: fn.bindings.map((b) => ({
                    ...b,
                    nameSpan: remapByteSpan(b.nameSpan, preambleBytes, sourceBytes),
                })),
                calls: fn.calls.map((c) => ({
                    ...c,
                    nameSpan: remapByteSpan(c.nameSpan, preambleBytes, sourceBytes),
                    phrase: remapByteSpan(c.phrase, preambleBytes, sourceBytes),
                })),
            })),
    };
}

function remapParserResult(
    raw: WgslParserResult,
    originalSource: string,
    sourceBytes: number,
    preambleBytes: number,
    preambleLines: number,
    preambleSources: readonly PreambleSegmentInfo[],
): WgslParserResult {
    if ('syntaxUnavailable' in raw) {
        return {
            syntaxUnavailable: raw.syntaxUnavailable,
            ir: remapIrResult(raw.ir, originalSource, sourceBytes, preambleBytes, preambleLines, preambleSources),
        };
    }
    return {
        syntax: remapSyntaxResult(raw.syntax, sourceBytes, preambleBytes),
        ...(raw.ir === undefined
            ? {}
            : {
                  ir: remapIrResult(raw.ir, originalSource, sourceBytes, preambleBytes, preambleLines, preambleSources),
              }),
    };
}

function appendUncomposedHint(raw: WgslParserResult): WgslParserResult {
    if ('syntaxUnavailable' in raw) {
        if (raw.ir.ok || raw.ir.error.includes(UNCOMPOSED_NAGA_HINT)) return raw;
        return { ...raw, ir: { ...raw.ir, error: `${raw.ir.error}; ${UNCOMPOSED_NAGA_HINT}` } };
    }
    if (raw.ir !== undefined && !raw.ir.ok && !raw.ir.error.includes(UNCOMPOSED_NAGA_HINT)) {
        return { ...raw, ir: { ...raw.ir, error: `${raw.ir.error}; ${UNCOMPOSED_NAGA_HINT}` } };
    }
    return raw;
}

function resolvePreambleText(
    files: SnapshotFileSystem,
    rule: WgslComposeRule,
):
    | { readonly ok: true; readonly text: string; readonly segments: readonly PreambleSegmentInfo[] }
    | { readonly ok: false; readonly reason: string } {
    let text = '';
    let currentLine = 1;
    const segments: PreambleSegmentInfo[] = [];

    for (const rawEntry of rule.preamble) {
        const entry = typeof rawEntry === 'string' ? { file: rawEntry } : rawEntry;
        const desc = entry.rustConst ? `${entry.file}::${entry.rustConst}` : entry.file;
        const snapshotText = files.text(entry.file);
        if (snapshotText === undefined) {
            return { ok: false, reason: `WGSL preamble ${desc} unavailable in captured snapshot` };
        }
        let fragment: string;
        if (entry.rustConst !== undefined) {
            const extracted = extractRustStringConst(snapshotText, entry.rustConst);
            if (!extracted.ok) {
                return { ok: false, reason: `WGSL preamble ${desc} invalid: ${extracted.reason}` };
            }
            fragment = extracted.text;
        } else {
            fragment = snapshotText;
        }
        const normalized = fragment.length === 0 || fragment.endsWith('\n') ? fragment : `${fragment}\n`;
        const lines = countNewlines(normalized);
        if (lines > 0) {
            segments.push({ desc, startLine: currentLine, endLine: currentLine + lines - 1 });
            currentLine += lines;
        }
        text += normalized;
    }

    return { ok: true, text, segments };
}

// @topic wgsl-shader-analysis
// @feature rust-and-wgsl-analysis
/**
 * WGSL engine provider supporting data-only `wgsl.compose` preamble rules over captured snapshot files.
 * Preambles are read strictly from `files.text(...)` and mapped back to original shader spans and lines.
 */
export function createComposedWgslProvider(options: WgslComposedProviderOptions): EngineProvider {
    const globs = options.globs ?? [...DEFAULT_GLOBS];
    const excludedDirectories = options.excludedDirectories ?? [...DEFAULT_EXCLUDED];
    const parserKey = options.parserKey ?? options.parser.key;
    const baseProvider = wgsl({
        parser: options.parser,
        ...(options.parserKey ? { parserKey: options.parserKey } : {}),
        globs,
        excludedDirectories,
    });
    const compiledRules = (options.wgslConfig?.compose ?? []).map((rule) => ({
        rule,
        match: globSet(rule.shaders),
    }));

    const configKey = JSON.stringify(
        canonicalize({
            composeRules: options.wgslConfig?.compose ?? [],
            composeVersion: 1,
            excludedDirectories,
            factsVersion: 3,
            globs,
            name: 'wgsl',
            parserKey,
        }),
    );

    return {
        name: 'wgsl',
        sourceGlobs: globs,
        excludedDirectories,
        configKey,
        sources: (files: SnapshotFileSystem) => baseProvider.sources(files),
        collect(files: SnapshotFileSystem) {
            const universe = [...baseProvider.sources(files)];
            const sourceModules = universe
                .filter((filePath) => files.text(filePath) !== undefined)
                .map((filePath) => ({ filePath, kind: 'production' as const }));

            const query: FactQuery<WgslFacts> = {
                key: wgslFactsKey,
                collect(context) {
                    const fileFacts: WgslFileFact[] = context.sourceModules.map((mod) => {
                        const matched = compiledRules.find((r) => r.match(mod.filePath));
                        if (!matched) {
                            const uncomposedParser: WgslParser = {
                                key: options.parser.key,
                                ...(options.parser.syntaxAvailable === undefined
                                    ? {}
                                    : { syntaxAvailable: options.parser.syntaxAvailable }),
                                parse: (source) => appendUncomposedHint(options.parser.parse(source)),
                            };
                            const [fact] = createWgslFactsQuery(uncomposedParser).collect({
                                ...context,
                                sourceModules: [mod],
                            });
                            return fact!.files[0]!;
                        }

                        if (context.files.text(mod.filePath) === undefined) {
                            const [fact] = createWgslFactsQuery(options.parser).collect({
                                ...context,
                                sourceModules: [mod],
                            });
                            return fact!.files[0]!;
                        }

                        const preamble = resolvePreambleText(context.files, matched.rule);
                        if (!preamble.ok) {
                            return {
                                filePath: mod.filePath,
                                types: [],
                                functions: [],
                                irOnly: {
                                    unavailable: 'syntax not collected',
                                    functions: [],
                                    error: preamble.reason,
                                },
                            };
                        }

                        const preambleBytes = utf8Encoder.encode(preamble.text).length;
                        const preambleLines = countNewlines(preamble.text);
                        const composedParser: WgslParser = {
                            key: options.parser.key,
                            ...(options.parser.syntaxAvailable === undefined
                                ? {}
                                : { syntaxAvailable: options.parser.syntaxAvailable }),
                            parse(originalSource: string): WgslParserResult {
                                const raw = options.parser.parse(preamble.text + originalSource);
                                const sourceBytes = utf8Encoder.encode(originalSource).length;
                                return remapParserResult(
                                    raw,
                                    originalSource,
                                    sourceBytes,
                                    preambleBytes,
                                    preambleLines,
                                    preamble.segments,
                                );
                            },
                        };
                        const [fact] = createWgslFactsQuery(composedParser).collect({
                            ...context,
                            sourceModules: [mod],
                        });
                        return fact!.files[0]!;
                    });

                    return [
                        {
                            files: fileFacts,
                            syntaxCollected: options.parser.syntaxAvailable !== false,
                        },
                    ];
                },
            };

            const context = {
                ...CONTEXT_FLAGS,
                files,
                project: undefined,
                rootDirectory: files.root,
                sourceModules,
            };
            const catalog = collectFactCatalog(context, [query]);
            return {
                catalog,
                factKeys: [wgslFactsKey],
                output: normaliseWgsl(catalog.read(wgslFactsKey)[0]!, universe),
            };
        },
    };
}
