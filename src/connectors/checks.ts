// @feature local-source-review

import { createHash } from 'node:crypto';
import type {
    ConnectorChecks,
    ConnectorResult,
    ContentCheck,
    ContentCheckKind,
    InputCheckEntry,
    InputPresenceStatus,
    InputSchemaStatus,
    MissingInputReport,
    RevisionCheck,
} from './model';

/** Default 64 MiB cap per inert input file so oversized captures (e.g. 300 MB profiles) are refused before reading. */
export const DEFAULT_MAX_INPUT_BYTES = 64 * 1024 * 1024;

// @topic external-input-connectors
export interface CaptureContext {
    headRevision?: string;
    /** Which capture revision `headRevision` represents (`'head'` by default, or `'base'` for base profiles). */
    revisionSide?: 'head' | 'base';
    /** Captured UTF-8 file contents keyed by normalized repo-relative path. */
    capturedFiles?: Record<string, string>;
    /** Captured file SHA-256 hex digests keyed by normalized repo-relative path. */
    capturedHashes?: Record<string, string>;
    /** Captured line counts keyed by normalized repo-relative path. */
    capturedLineCounts?: Record<string, number>;
    /** Known captured repo-relative paths when full file contents are unavailable. */
    capturedPaths?: readonly string[];
    allowRevisionMismatch?: boolean;
    maxFileBytes?: number;
}

// @topic sha256-hashing
export function sha256Hex(data: string | Buffer): string {
    return createHash('sha256').update(data).digest('hex');
}

// @topic path-safety-normalization
export function normalizeSlash(value: string): string {
    return value.replace(/\\/g, '/');
}

// @topic external-input-connectors
export function revisionsAgree(a: string, b: string): boolean {
    const la = a.trim().toLowerCase();
    const lb = b.trim().toLowerCase();
    if (!la || !lb) return false;
    return la.startsWith(lb) || lb.startsWith(la);
}

// @topic external-input-connectors
export function checkRevision(
    expectedRevision?: string,
    actualRevision?: string,
    expectedSide?: 'head' | 'base',
): RevisionCheck {
    const expected = expectedRevision?.trim() || undefined;
    const actual = actualRevision?.trim() || undefined;
    const sideField = expectedSide === 'base' ? { expectedSide: 'base' as const } : {};
    if (!actual) {
        return {
            status: 'missing',
            ...(expected ? { expectedRevision: expected } : {}),
            ...sideField,
        };
    }
    if (!expected) {
        return {
            status: 'unchecked',
            actualRevision: actual,
            ...sideField,
        };
    }
    if (revisionsAgree(expected, actual)) {
        return {
            status: 'matched',
            expectedRevision: expected,
            actualRevision: actual,
            ...sideField,
        };
    }
    return {
        status: 'mismatch',
        expectedRevision: expected,
        actualRevision: actual,
        ...sideField,
    };
}

// @topic external-input-connectors
export interface RevisionComparisonInput {
    expectedRevision?: string;
    declaredRevision?: string;
    embeddedRevision?: string;
    expectedSide?: 'head' | 'base';
}

// @topic external-input-connectors
/**
 * Compares both a manifest-declared revision and an embedded payload revision against
 * the capture revision. Any disagreement between claims or with the capture is a mismatch.
 */
export function compareRevisions(input: RevisionComparisonInput): RevisionCheck {
    const expected = input.expectedRevision?.trim() || undefined;
    const declared = input.declaredRevision?.trim() || undefined;
    const embedded = input.embeddedRevision?.trim() || undefined;
    const sideField = input.expectedSide === 'base' ? { expectedSide: 'base' as const } : {};

    if (!declared && !embedded) {
        return checkRevision(expected, undefined, input.expectedSide);
    }
    if (declared && !embedded) {
        return checkRevision(expected, declared, input.expectedSide);
    }
    if (!declared && embedded) {
        return checkRevision(expected, embedded, input.expectedSide);
    }

    const claimsAgree = revisionsAgree(declared!, embedded!);
    if (!expected) {
        if (claimsAgree) {
            return { status: 'unchecked', actualRevision: declared, ...sideField };
        }
        return {
            status: 'mismatch',
            actualRevision: embedded,
            ...sideField,
            detail: `declared revision ${declared} conflicts with embedded revision ${embedded}`,
        };
    }

    const declaredMatches = revisionsAgree(expected, declared!);
    const embeddedMatches = revisionsAgree(expected, embedded!);
    if (declaredMatches && embeddedMatches && claimsAgree) {
        return {
            status: 'matched',
            expectedRevision: expected,
            actualRevision: declared,
            ...sideField,
        };
    }
    if (declaredMatches && embeddedMatches) {
        // Omit expectedRevision because validateRevisionCheck rejects mismatch when expected and actual agree.
        const side = input.expectedSide ?? 'head';
        return {
            status: 'mismatch',
            actualRevision: declared,
            ...sideField,
            detail: `declared revision ${declared} conflicts with embedded revision ${embedded} (capture ${side} is ${expected})`,
        };
    }
    if (declaredMatches && !embeddedMatches) {
        return {
            status: 'mismatch',
            expectedRevision: expected,
            actualRevision: embedded,
            ...sideField,
            detail: `embedded revision ${embedded} conflicts with declared revision ${declared}`,
        };
    }
    if (!declaredMatches && embeddedMatches) {
        return {
            status: 'mismatch',
            expectedRevision: expected,
            actualRevision: declared,
            ...sideField,
            detail: `declared revision ${declared} conflicts with embedded revision ${embedded}`,
        };
    }
    if (!claimsAgree) {
        return {
            status: 'mismatch',
            expectedRevision: expected,
            actualRevision: declared,
            ...sideField,
            detail: `declared revision ${declared} also conflicts with embedded revision ${embedded}`,
        };
    }
    return {
        status: 'mismatch',
        expectedRevision: expected,
        actualRevision: declared,
        ...sideField,
    };
}

// @topic external-input-connectors
export function enforceRevisionMatch(
    connectorId: string,
    revision: RevisionCheck,
    allowRevisionMismatch = false,
): void {
    if (revision.status === 'mismatch' && !allowRevisionMismatch) {
        const side = revision.expectedSide ?? 'head';
        if (!revision.expectedRevision && revision.detail) {
            throw new Error(
                `${connectorId}: revision mismatch (${revision.detail}). Pass --allow-revision-mismatch to proceed.`,
            );
        }
        const suffix = revision.detail ? ` ${revision.detail}.` : '';
        throw new Error(
            `${connectorId}: revision mismatch (${revision.actualRevision} does not match capture ${side} revision ${revision.expectedRevision ?? 'unknown'}).${suffix} Pass --allow-revision-mismatch to proceed.`,
        );
    }
}

// @topic external-input-connectors
export function notAvailableContentCheck(detail?: string): ContentCheck {
    return {
        status: 'not-available',
        kind: 'not-available',
        matchedFiles: 0,
        mappedFiles: 0,
        ...(detail ? { detail } : {}),
    };
}

// @topic external-input-connectors
export function buildContentCheck(params: {
    kind: Exclude<ContentCheckKind, 'not-available'>;
    matchedFiles: number;
    mappedFiles: number;
    mismatchedFiles?: string[];
    missingFromCapture?: string[];
    detail?: string;
}): ContentCheck {
    const mismatched = params.mismatchedFiles?.length ? [...new Set(params.mismatchedFiles)].sort() : undefined;
    const missing = params.missingFromCapture?.length ? [...new Set(params.missingFromCapture)].sort() : undefined;
    const status = params.matchedFiles === params.mappedFiles ? 'matched' : 'mismatch';
    return {
        status,
        kind: params.kind,
        matchedFiles: params.matchedFiles,
        mappedFiles: params.mappedFiles,
        ...(mismatched ? { mismatchedFiles: mismatched } : {}),
        ...(missing ? { missingFromCapture: missing } : {}),
        ...(params.detail ? { detail: params.detail } : {}),
    };
}

// @topic external-input-connectors
export function formatRevisionStatusLine(revision: RevisionCheck): string {
    const side = revision.expectedSide ?? 'head';
    if (revision.status === 'matched') {
        return `Revision: matched (${revision.actualRevision}).`;
    }
    if (revision.status === 'mismatch') {
        if (!revision.expectedRevision && revision.detail) {
            return `Revision: mismatch (${revision.detail}).`;
        }
        const suffix = revision.detail ? ` ${revision.detail}.` : '';
        return `Revision: mismatch (${revision.actualRevision} does not match capture ${side} ${revision.expectedRevision ?? 'unknown'}).${suffix}`;
    }
    if (revision.status === 'unchecked') {
        return `Revision: unchecked (${revision.actualRevision ?? 'input'} could not be checked against capture ${side}).`;
    }
    return `Revision: missing (no revision recorded; capture ${side} is ${revision.expectedRevision ?? 'unknown'}).`;
}

// @topic external-input-connectors
export function formatContentStatusLine(content: ContentCheck): string {
    if (content.status === 'not-available') {
        return 'Content check: not available.';
    }
    if (content.kind === 'embedded-source') {
        if (content.status === 'matched') {
            return `Content check: ${content.matchedFiles} of ${content.mappedFiles} mapped files match captured blobs.`;
        }
        const mismatched = content.mismatchedFiles?.length ?? 0;
        const missing = content.missingFromCapture?.length ?? 0;
        return `Content check: ${content.matchedFiles} of ${content.mappedFiles} mapped files match captured blobs (${mismatched} mismatched, ${missing} missing from capture).`;
    }
    if (content.status === 'matched') {
        return `Content check: ${content.matchedFiles} of ${content.mappedFiles} mapped files match captured paths and line bounds.`;
    }
    const mismatched = content.mismatchedFiles?.length ?? 0;
    const missing = content.missingFromCapture?.length ?? 0;
    return `Content check: ${content.matchedFiles} of ${content.mappedFiles} mapped files match captured paths and line bounds (${mismatched} out of bounds, ${missing} missing from capture).`;
}

// @topic external-input-connectors
export function formatMissingInputStatusLine(missing: MissingInputReport): string {
    const target = missing.path ?? missing.kind;
    const impact = missing.impact.replace(/\.+$/, '');
    if (missing.reason === 'missing') {
        return `Missing input: ${target} (${impact}).`;
    }
    return `Missing input: ${target} (${missing.reason}; ${impact}).`;
}

// @topic external-input-connectors
export function buildConnectorStatusLines(checks: ConnectorChecks): string[] {
    return [
        formatRevisionStatusLine(checks.revision),
        formatContentStatusLine(checks.content),
        ...checks.missingInputs.map(formatMissingInputStatusLine),
    ];
}

// @topic external-input-connectors
export function buildConnectorResult<F>(
    connectorId: string,
    facts: F | null,
    checks: ConnectorChecks,
): ConnectorResult<F> {
    return {
        schemaVersion: 1,
        connectorId,
        facts,
        checks,
        statusLines: buildConnectorStatusLines(checks),
    };
}

// @topic external-input-connectors
export function makeFailedConnectorResult<F>(params: {
    connectorId: string;
    kind: string;
    path?: string;
    suite?: string;
    presence: InputPresenceStatus;
    schema: InputSchemaStatus;
    reason: MissingInputReport['reason'];
    impact: string;
    detail?: string;
    bytes?: number;
    expectedRevision?: string;
    actualRevision?: string;
    expectedSide?: 'head' | 'base';
}): ConnectorResult<F> {
    const input: InputCheckEntry = {
        kind: params.kind,
        ...(params.path ? { path: params.path } : {}),
        ...(params.suite ? { suite: params.suite } : {}),
        presence: params.presence,
        ...(params.presence === 'present' ? { schema: params.schema } : {}),
        ...(params.bytes !== undefined ? { bytes: params.bytes } : {}),
        ...(params.detail ? { detail: params.detail } : {}),
    };
    const missing: MissingInputReport = {
        kind: params.kind,
        ...(params.path ? { path: params.path } : {}),
        reason: params.reason,
        impact: params.impact,
    };
    const checks: ConnectorChecks = {
        revision: checkRevision(params.expectedRevision, params.actualRevision, params.expectedSide),
        content: notAvailableContentCheck(),
        presence: params.presence,
        schema: params.schema,
        inputs: [input],
        missingInputs: [missing],
    };
    return buildConnectorResult<F>(params.connectorId, null, checks);
}

// @topic external-input-connectors
export function capturedPathSet(context?: CaptureContext): Set<string> {
    const set = new Set<string>();
    if (context?.capturedPaths) {
        for (const p of context.capturedPaths) set.add(normalizeSlash(p));
    }
    if (context?.capturedFiles) {
        for (const p of Object.keys(context.capturedFiles)) set.add(normalizeSlash(p));
    }
    if (context?.capturedHashes) {
        for (const p of Object.keys(context.capturedHashes)) set.add(normalizeSlash(p));
    }
    if (context?.capturedLineCounts) {
        for (const p of Object.keys(context.capturedLineCounts)) set.add(normalizeSlash(p));
    }
    return set;
}

// @topic external-input-connectors
export function capturedLineCountFor(path: string, context?: CaptureContext): number | undefined {
    const norm = normalizeSlash(path);
    const explicit = context?.capturedLineCounts?.[norm];
    if (explicit !== undefined) return explicit;
    const text = context?.capturedFiles?.[norm];
    if (text === undefined) return undefined;
    return text.split('\n').length;
}

// @topic external-input-connectors
export function byteSizeOfRaw(raw: string | Buffer): number {
    return typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
}

export const SOFT_FAIL_MEASURED_CONNECTORS = ['trace-spans', 'gates', 'gpu-frame'] as const;

// @topic external-input-connectors
/** Throws when any required connector result is missing, unreadable, unaccepted or has no facts. */
export function assertLoadedConnectorsAccepted(
    results: readonly ConnectorResult[],
    softFailureConnectorIds: readonly string[] = [],
): void {
    const failed = results.filter((r) => {
        const isOptionalMeasuredFailure =
            softFailureConnectorIds.includes(r.connectorId) &&
            (r.checks.presence === 'missing' || r.checks.schema === 'too-large');
        if (isOptionalMeasuredFailure) return false;
        return r.facts === null || r.checks.presence !== 'present' || r.checks.schema !== 'accepted';
    });
    if (failed.length) {
        const summary = failed
            .map((r) => {
                const detail = r.checks.inputs.find((i) => i.detail)?.detail;
                const lines = r.statusLines.join(' ');
                return detail && !lines.includes(detail) ? `${lines} (${detail})` : lines;
            })
            .join('\n');
        throw new Error(summary);
    }
}
