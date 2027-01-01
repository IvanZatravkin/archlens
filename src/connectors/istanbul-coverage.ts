// @feature local-source-review

import type { ConnectorChecks, ConnectorResult, CoverageInput, IstanbulFileCoverage } from './model';
import {
    buildConnectorResult,
    buildContentCheck,
    byteSizeOfRaw,
    capturedLineCountFor,
    capturedPathSet,
    compareRevisions,
    DEFAULT_MAX_INPUT_BYTES,
    makeFailedConnectorResult,
    normalizeSlash,
    notAvailableContentCheck,
    type CaptureContext,
} from './checks';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const TAGGED_SHA_RE =
    /^(?:[a-z0-9._]+[-_])?(?:coverage|cov|rev|revision|commit|sha|git|head|master|main)[-_]([0-9a-f]{7,40})$/i;
const METADATA_KEYS = new Set(['revision', 'gitRevision', 'commit', 'sha']);
const ISTANBUL_ENTRY_KEYS = ['s', 'f', 'b', 'statementMap', 'fnMap', 'branchMap', 'path'];

// @topic external-input-connectors
export interface IstanbulCoverageRawInput {
    raw: string | Buffer;
    sourcePath?: string;
    coverageRoot?: string;
    revision?: string;
}

interface LineSpan {
    start?: { line?: number };
    end?: { line?: number };
}

function normalizeRevisionCandidate(value: string): string | undefined {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return HEX_SHA_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function extractEmbeddedCoverageRevision(coverage?: CoverageInput): string | undefined {
    if (!coverage) return undefined;
    const rawEntries = coverage.entries as Record<string, unknown>;
    for (const k of ['revision', 'gitRevision', 'commit', 'sha']) {
        const val = rawEntries[k];
        if (typeof val === 'string') {
            const norm = normalizeRevisionCandidate(val);
            if (norm) return norm;
        }
    }
    for (const hint of [coverage.sourcePath, coverage.coverageRoot]) {
        if (!hint) continue;
        const segments = normalizeSlash(hint).split('/').filter(Boolean).reverse();
        for (const rawSeg of segments) {
            const seg = rawSeg.replace(/(?:\.json|\.gz)+$/i, '');
            if (!seg || UUID_RE.test(seg)) continue;
            if (HEX_SHA_RE.test(seg)) return seg.toLowerCase();
            const tagged = TAGGED_SHA_RE.exec(seg);
            if (tagged?.[1]) return tagged[1].toLowerCase();
        }
    }
    return undefined;
}

// @topic external-input-connectors
export function extractCoverageRevision(coverage?: CoverageInput): string | undefined {
    if (!coverage) return undefined;
    const embedded = extractEmbeddedCoverageRevision(coverage);
    if (embedded) return embedded;
    if (coverage.revision && HEX_SHA_RE.test(coverage.revision.trim())) {
        return coverage.revision.trim().toLowerCase();
    }
    return undefined;
}

function inferCoverageRoot(entries: Record<string, IstanbulFileCoverage>, knownPaths: Set<string>): string | undefined {
    if (!knownPaths.size) return undefined;
    const prefixCounts = new Map<string, number>();
    const sortedKnown = [...knownPaths].sort((a, b) => b.length - a.length);
    for (const [rawKey, entry] of Object.entries(entries)) {
        if (!entry || typeof entry !== 'object') continue;
        const cand = typeof entry.path === 'string' && entry.path ? entry.path : rawKey;
        const norm = normalizeSlash(cand);
        if (knownPaths.has(norm.replace(/^\.\//, ''))) continue;
        for (const p of sortedKnown) {
            const suffix = '/' + p;
            if (norm.endsWith(suffix)) {
                const prefix = norm.slice(0, norm.length - p.length);
                prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
                break;
            }
        }
    }
    let bestPrefix: string | undefined;
    let bestCount = 0;
    for (const [prefix, count] of prefixCounts) {
        if (count > bestCount || (count === bestCount && bestPrefix && prefix.length < bestPrefix.length)) {
            bestPrefix = prefix;
            bestCount = count;
        }
    }
    return bestPrefix;
}

// @topic external-input-connectors
export function resolveCoverageEntries(
    coverage: CoverageInput,
    knownPaths?: Iterable<string>,
): Map<string, IstanbulFileCoverage> {
    const covByPath = new Map<string, IstanbulFileCoverage>();
    const knownSet = knownPaths ? new Set([...knownPaths].map(normalizeSlash)) : new Set<string>();
    const explicitPrefix = coverage.coverageRoot
        ? normalizeSlash(coverage.coverageRoot).replace(/\/+$/, '') + '/'
        : undefined;
    const inferredPrefix = explicitPrefix ? undefined : inferCoverageRoot(coverage.entries, knownSet);
    const prefix = explicitPrefix ?? inferredPrefix ?? '';

    for (const [rawKey, entry] of Object.entries(coverage.entries)) {
        if (!entry || typeof entry !== 'object') continue;
        for (const cand of [rawKey, entry.path]) {
            if (typeof cand !== 'string' || !cand) continue;
            const norm = normalizeSlash(cand);
            if (prefix) {
                if (norm.startsWith(prefix)) {
                    covByPath.set(norm.slice(prefix.length), entry);
                }
            } else {
                covByPath.set(norm.replace(/^\.\//, ''), entry);
            }
        }
    }
    return covByPath;
}

function isIstanbulEntry(value: unknown): value is IstanbulFileCoverage {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    return ISTANBUL_ENTRY_KEYS.some((key) => key in obj);
}

function lineSpansInEntry(entry: IstanbulFileCoverage): LineSpan[] {
    const raw = entry as Record<string, unknown>;
    const spans: LineSpan[] = [];
    const pushSpan = (v: unknown) => {
        if (v && typeof v === 'object') spans.push(v as LineSpan);
    };
    if (raw.statementMap && typeof raw.statementMap === 'object') {
        for (const s of Object.values(raw.statementMap as Record<string, unknown>)) pushSpan(s);
    }
    if (raw.fnMap && typeof raw.fnMap === 'object') {
        for (const f of Object.values(raw.fnMap as Record<string, unknown>)) {
            if (f && typeof f === 'object') {
                const fn = f as Record<string, unknown>;
                pushSpan(fn.loc);
                pushSpan(fn.decl);
            }
        }
    }
    if (raw.branchMap && typeof raw.branchMap === 'object') {
        for (const b of Object.values(raw.branchMap as Record<string, unknown>)) {
            if (b && typeof b === 'object') {
                const br = b as Record<string, unknown>;
                pushSpan(br.loc);
                if (Array.isArray(br.locations)) {
                    for (const loc of br.locations) pushSpan(loc);
                }
            }
        }
    }
    return spans;
}

function linesFitInFile(entry: IstanbulFileCoverage, lineCount: number): boolean {
    for (const span of lineSpansInEntry(entry)) {
        const start = span.start?.line;
        const end = span.end?.line;
        if (typeof start === 'number' && (!Number.isFinite(start) || start < 1 || start > lineCount)) return false;
        if (typeof end === 'number' && (!Number.isFinite(end) || end < 1 || end > lineCount)) return false;
    }
    return true;
}

function checkCoverageContent(coverage: CoverageInput, context?: CaptureContext) {
    const known = capturedPathSet(context);
    if (!known.size) return notAvailableContentCheck();

    const explicitPrefix = coverage.coverageRoot
        ? normalizeSlash(coverage.coverageRoot).replace(/\/+$/, '') + '/'
        : undefined;
    const inferredPrefix = explicitPrefix ? undefined : inferCoverageRoot(coverage.entries, known);
    const prefix = explicitPrefix ?? inferredPrefix ?? '';

    let mappedFiles = 0;
    let matchedFiles = 0;
    const mismatchedFiles: string[] = [];
    const missingFromCapture: string[] = [];

    for (const [rawKey, entry] of Object.entries(coverage.entries)) {
        if (!entry || typeof entry !== 'object') continue;
        const cand = typeof entry.path === 'string' && entry.path ? entry.path : rawKey;
        const norm = normalizeSlash(cand);
        const rel = prefix ? (norm.startsWith(prefix) ? norm.slice(prefix.length) : norm) : norm.replace(/^\.\//, '');
        mappedFiles++;
        if (!known.has(rel)) {
            missingFromCapture.push(rel);
            continue;
        }
        const lineCount = capturedLineCountFor(rel, context);
        if (lineCount !== undefined && !linesFitInFile(entry, lineCount)) {
            mismatchedFiles.push(rel);
            continue;
        }
        matchedFiles++;
    }

    if (mappedFiles === 0) return notAvailableContentCheck();
    return buildContentCheck({
        kind: 'path-and-line-bounds',
        matchedFiles,
        mappedFiles,
        mismatchedFiles,
        missingFromCapture,
    });
}

// @topic external-input-connectors
export function checkParsedCoverage(coverage: CoverageInput, context?: CaptureContext): ConnectorResult<CoverageInput> {
    const embeddedRev = extractEmbeddedCoverageRevision(coverage);
    const revision = compareRevisions({
        expectedRevision: context?.headRevision,
        declaredRevision: coverage.revision,
        embeddedRevision: embeddedRev,
        expectedSide: context?.revisionSide,
    });
    const content = checkCoverageContent(coverage, context);
    const checks: ConnectorChecks = {
        revision,
        content,
        presence: 'present',
        schema: 'accepted',
        inputs: [
            {
                kind: 'istanbul-coverage',
                ...(coverage.sourcePath ? { path: coverage.sourcePath } : {}),
                presence: 'present',
                schema: 'accepted',
            },
        ],
        missingInputs: [],
    };
    return buildConnectorResult('istanbul-coverage', coverage, checks);
}

// @topic external-input-connectors
export function parseIstanbulCoverage(
    input: IstanbulCoverageRawInput | string | Buffer,
    context?: CaptureContext,
): ConnectorResult<CoverageInput> {
    const normalized: IstanbulCoverageRawInput =
        typeof input === 'string' || Buffer.isBuffer(input) ? { raw: input } : input;
    const bytes = byteSizeOfRaw(normalized.raw);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;
    if (bytes > cap) {
        return makeFailedConnectorResult({
            connectorId: 'istanbul-coverage',
            kind: 'istanbul-coverage',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'too-large',
            reason: 'too-large',
            impact: 'Coverage view omits hit counts and states coverage missing.',
            detail: `File size ${bytes} bytes exceeds ${cap} byte cap.`,
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    let parsed: unknown;
    try {
        const text = typeof normalized.raw === 'string' ? normalized.raw : normalized.raw.toString('utf8');
        parsed = JSON.parse(text);
    } catch (error) {
        return makeFailedConnectorResult({
            connectorId: 'istanbul-coverage',
            kind: 'istanbul-coverage',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Coverage view omits hit counts and states coverage missing.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return makeFailedConnectorResult({
            connectorId: 'istanbul-coverage',
            kind: 'istanbul-coverage',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Coverage view omits hit counts and states coverage missing.',
            detail: 'Istanbul coverage JSON must be an object keyed by file path.',
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    for (const [k, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (METADATA_KEYS.has(k) && typeof val === 'string') continue;
        if (!isIstanbulEntry(val)) {
            return makeFailedConnectorResult({
                connectorId: 'istanbul-coverage',
                kind: 'istanbul-coverage',
                path: normalized.sourcePath,
                presence: 'present',
                schema: 'unknown-format',
                reason: 'unknown-format',
                impact: 'Coverage view omits hit counts and states coverage missing.',
                detail: `Invalid Istanbul entry at key ${k}.`,
                bytes,
                expectedRevision: context?.headRevision,
                actualRevision: normalized.revision,
                expectedSide: context?.revisionSide,
            });
        }
    }

    const coverage: CoverageInput = {
        entries: parsed as Record<string, IstanbulFileCoverage>,
        ...(normalized.coverageRoot ? { coverageRoot: normalized.coverageRoot } : {}),
        ...(normalized.revision ? { revision: normalized.revision } : {}),
        ...(normalized.sourcePath ? { sourcePath: normalized.sourcePath } : {}),
    };
    const result = checkParsedCoverage(coverage, context);
    result.checks.inputs[0]!.bytes = bytes;
    return result;
}

export const istanbulCoverageConnector = {
    id: 'istanbul-coverage',
    version: 1 as const,
    kinds: ['istanbul-coverage', 'coverage'] as const,
    parse: parseIstanbulCoverage,
};
