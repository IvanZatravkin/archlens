// @feature runtime-profile-attribution

import {
    buildConnectorResult,
    buildContentCheck,
    byteSizeOfRaw,
    capturedPathSet,
    checkRevision,
    DEFAULT_MAX_INPUT_BYTES,
    makeFailedConnectorResult,
    normalizeSlash,
    notAvailableContentCheck,
    sha256Hex,
    type CaptureContext,
} from './checks';
import type { ConnectorChecks, ConnectorResult, InputCheckEntry, MissingInputReport, RuntimeManifest } from './model';
import { validateRuntimeManifest } from './validate';

const B64_LOOKUP = new Int8Array(128).fill(-1);
{
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    for (let i = 0; i < chars.length; i++) {
        B64_LOOKUP[chars.charCodeAt(i)] = i;
    }
}

// @topic source-map-runtime
export interface CpuProfileCallFrame {
    functionName: string;
    scriptId: string;
    url: string;
    lineNumber: number;
    columnNumber: number;
}

// @topic source-map-runtime
export interface CpuProfileNode {
    id: number;
    callFrame: CpuProfileCallFrame;
    hitCount?: number;
    children?: number[];
}

// @topic source-map-runtime
export interface CpuProfileData {
    nodes: CpuProfileNode[];
    startTime?: number;
    endTime?: number;
    samples: number[];
    timeDeltas?: number[];
}

// @topic source-map-runtime
export interface V8CoverageRange {
    startOffset: number;
    endOffset: number;
    count: number;
}

// @topic source-map-runtime
export interface V8FunctionCoverage {
    functionName: string;
    ranges: V8CoverageRange[];
    isBlockCoverage?: boolean;
}

// @topic source-map-runtime
export interface V8ScriptCoverage {
    scriptId: string;
    url: string;
    functions: V8FunctionCoverage[];
}

// @topic source-map-runtime
export interface DecodedSourceMapSegment {
    generatedColumn: number;
    sourceIndex: number;
    originalLine: number;
    originalColumn: number;
    nameIndex?: number;
}

// @topic source-map-runtime
export interface ParsedSourceMap {
    version: 3;
    file?: string;
    sourceRoot?: string;
    sources: string[];
    sourcesContent?: (string | null)[];
    lines: DecodedSourceMapSegment[][];
}

// @topic source-map-runtime
export interface ParsedRuntimeBundle {
    bundlePath: string;
    sourceMapPath?: string;
    fileName: string;
    bundleText?: string;
    sourceMap?: ParsedSourceMap;
}

// @topic source-map-runtime
export interface RuntimeInputFacts {
    schemaVersion: 1;
    manifest: RuntimeManifest;
    cpuProfile: CpuProfileData;
    v8Coverage: V8ScriptCoverage[] | null;
    bundles: ParsedRuntimeBundle[];
    /** Maps raw source-map `sources` strings to normalized repo-relative paths when resolved. */
    sourcePathMap: Record<string, string>;
}

// @topic source-map-runtime
export interface RuntimeBundleRawInput {
    bundlePath: string;
    sourceMapPath?: string;
    bundleRaw?: string | Buffer;
    sourceMapRaw?: string | Buffer;
    bundleMissingReason?: MissingInputReport['reason'];
    sourceMapMissingReason?: MissingInputReport['reason'];
    bundleBytes?: number;
    sourceMapBytes?: number;
}

// @topic source-map-runtime
export interface RuntimeRawInput {
    manifest: RuntimeManifest;
    manifestPath?: string;
    cpuProfileRaw: string | Buffer;
    cpuProfileBytes?: number;
    coverageRaw?: string | Buffer;
    coverageBytes?: number;
    coverageMissingReason?: MissingInputReport['reason'];
    bundles: RuntimeBundleRawInput[];
}

function decodeVlqMappings(mappings: string): DecodedSourceMapSegment[][] {
    const rawLines = mappings.split(';');
    const lines: DecodedSourceMapSegment[][] = new Array(rawLines.length);
    let sourceIndex = 0;
    let originalLine = 0;
    let originalColumn = 0;
    let nameIndex = 0;

    for (let li = 0; li < rawLines.length; li++) {
        const lineStr = rawLines[li]!;
        if (!lineStr) {
            lines[li] = [];
            continue;
        }
        const segs: DecodedSourceMapSegment[] = [];
        let genCol = 0;
        let i = 0;
        while (i < lineStr.length) {
            if (lineStr.charCodeAt(i) === 44) {
                i++;
                continue;
            }
            const vals: number[] = [];
            while (i < lineStr.length && lineStr.charCodeAt(i) !== 44) {
                let shift = 0;
                let acc = 0;
                let cont = true;
                while (cont) {
                    if (i >= lineStr.length) throw new Error('Truncated VLQ segment in source map');
                    const code = lineStr.charCodeAt(i++);
                    const digit = code < 128 ? B64_LOOKUP[code]! : -1;
                    if (digit < 0) throw new Error('Invalid base64 character in source map VLQ');
                    cont = (digit & 32) !== 0;
                    acc += (digit & 31) << shift;
                    shift += 5;
                }
                vals.push(acc & 1 ? -(acc >> 1) : acc >> 1);
            }
            if (vals.length === 0) continue;
            genCol += vals[0]!;
            if (vals.length >= 4) {
                sourceIndex += vals[1]!;
                originalLine += vals[2]!;
                originalColumn += vals[3]!;
                const seg: DecodedSourceMapSegment = {
                    generatedColumn: genCol,
                    sourceIndex,
                    originalLine,
                    originalColumn,
                };
                if (vals.length >= 5) {
                    nameIndex += vals[4]!;
                    seg.nameIndex = nameIndex;
                }
                segs.push(seg);
            } else {
                // Record 1-field unmapped segments so subsequent generated columns do not inherit the previous mapping.
                segs.push({
                    generatedColumn: genCol,
                    sourceIndex: -1,
                    originalLine: -1,
                    originalColumn: -1,
                });
            }
            if (i < lineStr.length && lineStr.charCodeAt(i) === 44) i++;
        }
        lines[li] = segs;
    }
    return lines;
}

// @topic source-map-runtime
export function parseSourceMapText(raw: string | Buffer): ParsedSourceMap {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const json = JSON.parse(text) as Record<string, unknown>;
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('Source map must be a JSON object');
    }
    if (json.version !== 3) {
        throw new Error(`Unsupported source map version: ${String(json.version)}`);
    }
    if (!Array.isArray(json.sources) || !json.sources.every((s) => typeof s === 'string')) {
        throw new Error('Source map sources must be an array of strings');
    }
    if (typeof json.mappings !== 'string') {
        throw new Error('Source map mappings must be a string');
    }
    if (json.sourcesContent !== undefined && !Array.isArray(json.sourcesContent)) {
        throw new Error('Source map sourcesContent must be an array when present');
    }
    return {
        version: 3,
        ...(typeof json.file === 'string' ? { file: json.file } : {}),
        ...(typeof json.sourceRoot === 'string' ? { sourceRoot: json.sourceRoot } : {}),
        sources: json.sources as string[],
        ...(json.sourcesContent ? { sourcesContent: json.sourcesContent as (string | null)[] } : {}),
        lines: decodeVlqMappings(json.mappings),
    };
}

// @topic source-map-runtime
export function resolveSourceMapLocation(
    map: ParsedSourceMap,
    lineZeroBased: number,
    colZeroBased: number,
): { source: string; line: number; column: number } | undefined {
    const segs = map.lines[lineZeroBased];
    if (!segs || !segs.length) return undefined;
    let lo = 0;
    let hi = segs.length - 1;
    if (segs[0]!.generatedColumn > colZeroBased) return undefined;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (segs[mid]!.generatedColumn <= colZeroBased) lo = mid;
        else hi = mid - 1;
    }
    const seg = segs[lo]!;
    if (seg.sourceIndex < 0) return undefined;
    const source = map.sources[seg.sourceIndex];
    if (!source) return undefined;
    return { source, line: seg.originalLine + 1, column: seg.originalColumn };
}

// @topic line-offset-indexing
export function computeLineStarts(text: string): number[] {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    return starts;
}

// @topic line-offset-indexing
export function offsetToLineCol(lineStarts: readonly number[], offset: number): [number, number] {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid]! <= offset) lo = mid;
        else hi = mid - 1;
    }
    return [lo, offset - lineStarts[lo]!];
}

function parseCpuProfile(raw: string | Buffer): CpuProfileData {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const json = JSON.parse(text) as Record<string, unknown>;
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('CPU profile must be a JSON object');
    }
    if (!Array.isArray(json.nodes) || !Array.isArray(json.samples)) {
        throw new Error('CPU profile missing required nodes or samples arrays');
    }
    if (json.startTime !== undefined && typeof json.startTime !== 'number') {
        throw new Error('CPU profile startTime must be a number when present');
    }
    if (json.endTime !== undefined && typeof json.endTime !== 'number') {
        throw new Error('CPU profile endTime must be a number when present');
    }
    if (json.timeDeltas !== undefined && !Array.isArray(json.timeDeltas)) {
        throw new Error('CPU profile timeDeltas must be an array when present');
    }
    for (let i = 0; i < json.nodes.length; i++) {
        const n = json.nodes[i] as Record<string, unknown> | null;
        if (
            !n ||
            typeof n !== 'object' ||
            typeof n.id !== 'number' ||
            !n.callFrame ||
            typeof n.callFrame !== 'object'
        ) {
            throw new Error(`Invalid CPU profile node at index ${i}`);
        }
    }
    return json as unknown as CpuProfileData;
}

function parseV8Coverage(raw: string | Buffer): V8ScriptCoverage[] {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const json = JSON.parse(text) as unknown;
    const arr = Array.isArray(json)
        ? json
        : json && typeof json === 'object' && Array.isArray((json as Record<string, unknown>).result)
          ? ((json as Record<string, unknown>).result as unknown[])
          : null;
    if (!arr) {
        throw new Error('V8 coverage JSON must be an array or { result: [...] }');
    }
    for (let i = 0; i < arr.length; i++) {
        const script = arr[i] as Record<string, unknown> | null;
        if (!script || typeof script !== 'object' || !Array.isArray(script.functions)) {
            throw new Error(`Invalid V8 coverage script entry at index ${i}`);
        }
    }
    return arr as V8ScriptCoverage[];
}

function isNonProjectSource(normSource: string): boolean {
    if (!normSource) return true;
    if (normSource.includes('/node_modules/') || normSource.startsWith('node_modules/')) return true;
    if (normSource.startsWith('webpack/') || normSource.startsWith('rspack/')) return true;
    if (normSource.startsWith('node:') || normSource.startsWith('data:') || normSource.startsWith('blob:')) return true;
    if (normSource === '<anonymous>') return true;
    return false;
}

function mapSourceToCapturedPath(
    rawSource: string,
    sourceRoot: string | undefined,
    knownPaths: Set<string>,
    sortedKnown: readonly string[],
): string | undefined {
    const norm = normalizeSlash(rawSource).replace(/^file:\/\//, '');
    if (isNonProjectSource(norm)) return undefined;

    if (sourceRoot) {
        const cleanRoot = normalizeSlash(sourceRoot)
            .replace(/^(?:\.\.?\/)+/, '')
            .replace(/^\/+|\/+$/g, '');
        if (cleanRoot) {
            const marker = `/${cleanRoot}/`;
            const idx = norm.indexOf(marker);
            if (idx >= 0) {
                return norm.slice(idx + marker.length);
            }
            if (norm.startsWith(`${cleanRoot}/`)) {
                return norm.slice(cleanRoot.length + 1);
            }
        }
    }

    const stripped = norm.replace(/^(?:\.\.?\/)+/, '');
    if (knownPaths.has(stripped)) return stripped;

    for (const p of sortedKnown) {
        if (norm.endsWith('/' + p) || norm === p) return p;
    }
    return undefined;
}

function checkRuntimeContent(
    bundles: readonly ParsedRuntimeBundle[],
    sourceRoot: string | undefined,
    context?: CaptureContext,
): { content: ConnectorChecks['content']; sourcePathMap: Record<string, string> } {
    const known = capturedPathSet(context);
    const sortedKnown = [...known].sort((a, b) => b.length - a.length);
    const sourcePathMap: Record<string, string> = {};

    const seen = new Map<string, string | null | undefined>();
    let hasEmbeddedContent = false;
    const hasCaptureEvidence = Boolean(
        (context?.capturedFiles && Object.keys(context.capturedFiles).length > 0) ||
        (context?.capturedHashes && Object.keys(context.capturedHashes).length > 0),
    );

    for (const bundle of bundles) {
        const sm = bundle.sourceMap;
        if (!sm) continue;
        for (let i = 0; i < sm.sources.length; i++) {
            const rawSrc = sm.sources[i]!;
            const norm = normalizeSlash(rawSrc);
            if (isNonProjectSource(norm)) continue;

            const mapped = mapSourceToCapturedPath(rawSrc, sourceRoot ?? sm.sourceRoot, known, sortedKnown);
            if (mapped) {
                sourcePathMap[rawSrc] = mapped;
            }
            const embedded = sm.sourcesContent?.[i];
            if (typeof embedded === 'string') hasEmbeddedContent = true;

            const fallbackRel = norm.replace(/^(?:\.\.?\/)+/, '');
            const key = mapped ?? fallbackRel;
            if (!mapped && !sourceRoot && !hasCaptureEvidence) continue;
            if (mapped || sourceRoot || (hasCaptureEvidence && typeof embedded === 'string')) {
                const existing = seen.get(key);
                if (existing === undefined && typeof embedded === 'string') {
                    seen.set(key, embedded);
                } else if (!seen.has(key)) {
                    seen.set(key, embedded);
                }
            }
        }
    }

    if (!hasCaptureEvidence || !hasEmbeddedContent || seen.size === 0) {
        return { content: notAvailableContentCheck(), sourcePathMap };
    }

    let matchedFiles = 0;
    let mappedFiles = 0;
    const mismatchedFiles: string[] = [];
    const missingFromCapture: string[] = [];

    for (const [repoPath, embedded] of seen) {
        if (typeof embedded !== 'string') continue;
        mappedFiles++;
        const capturedText = context?.capturedFiles?.[repoPath];
        const capturedHash = context?.capturedHashes?.[repoPath];
        if (capturedText === undefined && capturedHash === undefined) {
            missingFromCapture.push(repoPath);
            continue;
        }
        const ok =
            capturedText !== undefined
                ? capturedText === embedded
                : sha256Hex(embedded).toLowerCase() === capturedHash!.toLowerCase();
        if (ok) {
            matchedFiles++;
        } else {
            mismatchedFiles.push(repoPath);
        }
    }

    if (mappedFiles === 0) {
        return { content: notAvailableContentCheck(), sourcePathMap };
    }

    return {
        content: buildContentCheck({
            kind: 'embedded-source',
            matchedFiles,
            mappedFiles,
            mismatchedFiles,
            missingFromCapture,
        }),
        sourcePathMap,
    };
}

// @topic source-map-runtime
export function parseRuntimeInputs(
    input: RuntimeRawInput,
    context?: CaptureContext,
): ConnectorResult<RuntimeInputFacts> {
    const manifest = validateRuntimeManifest(input.manifest);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;
    const cpuBytes = input.cpuProfileBytes ?? byteSizeOfRaw(input.cpuProfileRaw);

    if (cpuBytes > cap) {
        return makeFailedConnectorResult({
            connectorId: 'runtime',
            kind: 'cpuprofile',
            path: manifest.cpuProfilePath,
            presence: 'present',
            schema: 'too-large',
            reason: 'too-large',
            impact: 'Runtime view has no CPU profile data.',
            detail: `CPU profile (${cpuBytes} bytes) exceeds ${cap} byte cap.`,
            bytes: cpuBytes,
            expectedRevision: context?.headRevision,
            actualRevision: manifest.revision,
        });
    }

    let cpuProfile: CpuProfileData;
    try {
        cpuProfile = parseCpuProfile(input.cpuProfileRaw);
    } catch (error) {
        return makeFailedConnectorResult({
            connectorId: 'runtime',
            kind: 'cpuprofile',
            path: manifest.cpuProfilePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Runtime view has no CPU profile data.',
            detail: error instanceof Error ? error.message : String(error),
            bytes: cpuBytes,
            expectedRevision: context?.headRevision,
            actualRevision: manifest.revision,
        });
    }

    const inputEntries: InputCheckEntry[] = [
        {
            kind: 'cpuprofile',
            path: manifest.cpuProfilePath,
            presence: 'present',
            schema: 'accepted',
            bytes: cpuBytes,
        },
    ];
    const missingInputs: MissingInputReport[] = [];
    let overallSchema: ConnectorChecks['schema'] = 'accepted';

    let v8Coverage: V8ScriptCoverage[] | null = null;
    if (manifest.coveragePath) {
        if (input.coverageMissingReason) {
            const covPresence = input.coverageMissingReason === 'unreadable' ? 'unreadable' : 'missing';
            const covSchema =
                input.coverageMissingReason === 'too-large' || input.coverageMissingReason === 'unknown-format'
                    ? input.coverageMissingReason
                    : undefined;
            if (covSchema) overallSchema = covSchema;
            inputEntries.push({
                kind: 'v8-coverage',
                path: manifest.coveragePath,
                presence: covPresence,
                ...(covSchema ? { schema: covSchema } : {}),
                ...(input.coverageBytes !== undefined ? { bytes: input.coverageBytes } : {}),
            });
            missingInputs.push({
                kind: 'v8-coverage',
                path: manifest.coveragePath,
                reason: input.coverageMissingReason,
                impact: 'Call counts are omitted (coverageMissing=true).',
            });
        } else if (input.coverageRaw !== undefined) {
            const covBytes = input.coverageBytes ?? byteSizeOfRaw(input.coverageRaw);
            if (covBytes > cap) {
                overallSchema = 'too-large';
                inputEntries.push({
                    kind: 'v8-coverage',
                    path: manifest.coveragePath,
                    presence: 'present',
                    schema: 'too-large',
                    bytes: covBytes,
                });
                missingInputs.push({
                    kind: 'v8-coverage',
                    path: manifest.coveragePath,
                    reason: 'too-large',
                    impact: 'Call counts are omitted (coverageMissing=true).',
                });
            } else {
                try {
                    v8Coverage = parseV8Coverage(input.coverageRaw);
                    inputEntries.push({
                        kind: 'v8-coverage',
                        path: manifest.coveragePath,
                        presence: 'present',
                        schema: 'accepted',
                        bytes: covBytes,
                    });
                } catch (error) {
                    overallSchema = 'unknown-format';
                    inputEntries.push({
                        kind: 'v8-coverage',
                        path: manifest.coveragePath,
                        presence: 'present',
                        schema: 'unknown-format',
                        bytes: covBytes,
                        detail: error instanceof Error ? error.message : String(error),
                    });
                    missingInputs.push({
                        kind: 'v8-coverage',
                        path: manifest.coveragePath,
                        reason: 'unknown-format',
                        impact: 'Call counts are omitted (coverageMissing=true).',
                    });
                }
            }
        }
    } else {
        missingInputs.push({
            kind: 'v8-coverage',
            reason: 'missing',
            impact: 'Call counts are omitted (coverageMissing=true).',
        });
    }

    const parsedBundles: ParsedRuntimeBundle[] = [];
    for (const b of input.bundles) {
        const fileName = normalizeSlash(b.bundlePath).split('/').pop() ?? b.bundlePath;
        let bundleText: string | undefined;
        if (b.bundleRaw !== undefined) {
            const bBytes = b.bundleBytes ?? byteSizeOfRaw(b.bundleRaw);
            if (bBytes <= cap) {
                bundleText = typeof b.bundleRaw === 'string' ? b.bundleRaw : b.bundleRaw.toString('utf8');
            }
        }

        const expectedMapPath = b.sourceMapPath ?? `${b.bundlePath}.map`;
        if (!b.sourceMapPath || b.sourceMapMissingReason || b.sourceMapRaw === undefined) {
            const reason = b.sourceMapMissingReason ?? 'missing';
            const presence =
                reason === 'unreadable'
                    ? 'unreadable'
                    : reason === 'too-large' || reason === 'unknown-format'
                      ? 'present'
                      : 'missing';
            inputEntries.push({
                kind: 'source-map',
                path: expectedMapPath,
                presence,
                ...(presence === 'present' ? { schema: reason as 'too-large' | 'unknown-format' } : {}),
                ...(b.sourceMapBytes !== undefined ? { bytes: b.sourceMapBytes } : {}),
                detail: `Bundle ${b.bundlePath} has no usable source map; frames treated as external.`,
            });
            missingInputs.push({
                kind: 'source-map',
                path: expectedMapPath,
                reason,
                impact: `Frames in ${b.bundlePath} count as unmapped.`,
            });
            parsedBundles.push({
                bundlePath: b.bundlePath,
                ...(b.sourceMapPath ? { sourceMapPath: b.sourceMapPath } : {}),
                fileName,
                ...(bundleText !== undefined ? { bundleText } : {}),
            });
            continue;
        }

        const mapBytes = b.sourceMapBytes ?? byteSizeOfRaw(b.sourceMapRaw);
        if (mapBytes > cap) {
            overallSchema = 'too-large';
            inputEntries.push({
                kind: 'source-map',
                path: b.sourceMapPath,
                presence: 'present',
                schema: 'too-large',
                bytes: mapBytes,
            });
            missingInputs.push({
                kind: 'source-map',
                path: b.sourceMapPath,
                reason: 'too-large',
                impact: `Frames in ${b.bundlePath} count as unmapped.`,
            });
            parsedBundles.push({
                bundlePath: b.bundlePath,
                sourceMapPath: b.sourceMapPath,
                fileName,
                ...(bundleText !== undefined ? { bundleText } : {}),
            });
            continue;
        }

        try {
            const sourceMap = parseSourceMapText(b.sourceMapRaw);
            inputEntries.push({
                kind: 'source-map',
                path: b.sourceMapPath,
                presence: 'present',
                schema: 'accepted',
                bytes: mapBytes,
            });
            parsedBundles.push({
                bundlePath: b.bundlePath,
                sourceMapPath: b.sourceMapPath,
                fileName,
                ...(bundleText !== undefined ? { bundleText } : {}),
                sourceMap,
            });
        } catch (error) {
            overallSchema = 'unknown-format';
            inputEntries.push({
                kind: 'source-map',
                path: b.sourceMapPath,
                presence: 'present',
                schema: 'unknown-format',
                bytes: mapBytes,
                detail: error instanceof Error ? error.message : String(error),
            });
            missingInputs.push({
                kind: 'source-map',
                path: b.sourceMapPath,
                reason: 'unknown-format',
                impact: `Frames in ${b.bundlePath} count as unmapped.`,
            });
            parsedBundles.push({
                bundlePath: b.bundlePath,
                sourceMapPath: b.sourceMapPath,
                fileName,
                ...(bundleText !== undefined ? { bundleText } : {}),
            });
        }
    }

    const { content, sourcePathMap } = checkRuntimeContent(parsedBundles, manifest.sourceRoot, context);
    const checks: ConnectorChecks = {
        revision: checkRevision(context?.headRevision, manifest.revision, context?.revisionSide),
        content,
        presence: 'present',
        schema: overallSchema,
        inputs: inputEntries,
        missingInputs,
    };

    const facts: RuntimeInputFacts = {
        schemaVersion: 1,
        manifest,
        cpuProfile,
        v8Coverage,
        bundles: parsedBundles,
        sourcePathMap,
    };
    return buildConnectorResult('runtime', facts, checks);
}

export const runtimeConnector = {
    id: 'runtime',
    version: 1 as const,
    kinds: ['runtime', 'runtime-manifest', 'cpuprofile', 'v8-coverage', 'source-map'] as const,
    parse: parseRuntimeInputs,
};
