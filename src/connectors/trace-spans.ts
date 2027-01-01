// @feature local-source-review

import {
    asObject,
    assertBoolean,
    assertFiniteNumber,
    assertNonEmptyString,
    assertOneOf,
    assertOptionalString,
} from '../core/validate';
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
import type {
    ConnectorChecks,
    ConnectorResult,
    TraceInstantFact,
    TraceSpanFact,
    TraceSpansFacts,
    TraceTrackId,
    TraceTrackProcess,
    TraceTrackThread,
} from './model';

// @topic external-input-connectors
export interface TraceSpansRawInput {
    raw: string | Buffer;
    sourcePath?: string;
    revision?: string;
}

interface ParsedEventArgs {
    unmeasured?: boolean;
    resolutionUs?: number;
    file?: string;
    line?: number;
    trackName?: string;
    rawArgs?: Record<string, unknown>;
}

interface OpenBeginEvent {
    name: string;
    cat?: string;
    pid: TraceTrackId;
    tid: TraceTrackId;
    ts: number;
    args: ParsedEventArgs;
}

function validateTrackId(value: unknown, where: string): TraceTrackId {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && !value.includes('\0')) return value;
    throw new Error(`${where} must be a finite number or nonempty string`);
}

function validateEventArgs(rawArgs: unknown, where: string): ParsedEventArgs {
    if (rawArgs === undefined) return {};
    const obj = asObject(rawArgs, where);
    const out: ParsedEventArgs = { rawArgs: obj };
    if (obj.unmeasured !== undefined) {
        out.unmeasured = assertBoolean(obj.unmeasured, `${where}.unmeasured`);
    }
    if (obj.resolutionUs !== undefined) {
        const res = assertFiniteNumber(obj.resolutionUs, `${where}.resolutionUs`);
        if (res <= 0) throw new Error(`${where}.resolutionUs must be > 0`);
        out.resolutionUs = res;
    }
    if (obj.file !== undefined) {
        out.file = assertNonEmptyString(obj.file, `${where}.file`);
    }
    if (obj.line !== undefined) {
        if (typeof obj.line !== 'number' || !Number.isSafeInteger(obj.line) || obj.line < 1) {
            throw new Error(`${where}.line must be a positive integer`);
        }
        out.line = obj.line;
    }
    if (obj.name !== undefined) {
        out.trackName = assertNonEmptyString(obj.name, `${where}.name`);
    }
    return out;
}

function trackKey(pid: TraceTrackId, tid: TraceTrackId): string {
    return `${typeof pid}:${String(pid)}\0${typeof tid}:${String(tid)}`;
}

function mergeArgs(
    begin: Record<string, unknown> | undefined,
    end: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
    if (!begin && !end) return undefined;
    return { ...(begin ?? {}), ...(end ?? {}) };
}

function buildTraceEventFields(
    args: ParsedEventArgs,
    overrideRaw?: Record<string, unknown>,
): Pick<TraceSpanFact, 'unmeasured' | 'resolutionUs' | 'file' | 'line' | 'args'> {
    const raw = overrideRaw ?? args.rawArgs;
    return {
        ...(args.unmeasured !== undefined ? { unmeasured: args.unmeasured } : {}),
        ...(args.resolutionUs !== undefined ? { resolutionUs: args.resolutionUs } : {}),
        ...(args.file !== undefined ? { file: args.file } : {}),
        ...(args.line !== undefined ? { line: args.line } : {}),
        ...(raw !== undefined ? { args: raw } : {}),
    };
}

// @topic external-input-connectors
export function validateTraceEventsDocument(
    parsed: unknown,
    sourcePath?: string,
    manifestRevision?: string,
): TraceSpansFacts {
    const root = asObject(parsed, 'traceEvents');
    if (!Array.isArray(root.traceEvents)) {
        throw new Error('traceEvents.traceEvents must be an array');
    }
    const displayTimeUnit =
        root.displayTimeUnit !== undefined
            ? assertOneOf(root.displayTimeUnit, ['ms', 'ns'] as const, 'traceEvents.displayTimeUnit')
            : undefined;
    const metadata = root.metadata !== undefined ? asObject(root.metadata, 'traceEvents.metadata') : undefined;
    const metaRevision = metadata
        ? assertOptionalString(metadata.revision, 'traceEvents.metadata.revision')
        : undefined;
    const command = metadata ? assertOptionalString(metadata.command, 'traceEvents.metadata.command') : undefined;

    const processMap = new Map<string, TraceTrackProcess>();
    const threadMap = new Map<string, TraceTrackThread>();
    const openStacks = new Map<string, OpenBeginEvent[]>();
    const spans: TraceSpanFact[] = [];
    const instants: TraceInstantFact[] = [];

    const ensureProcess = (pid: TraceTrackId, name?: string) => {
        const key = `${typeof pid}:${String(pid)}`;
        const prev = processMap.get(key);
        processMap.set(key, { pid, ...(name ? { name } : prev?.name ? { name: prev.name } : {}) });
    };
    const ensureThread = (pid: TraceTrackId, tid: TraceTrackId, name?: string) => {
        const key = trackKey(pid, tid);
        const prev = threadMap.get(key);
        threadMap.set(key, { pid, tid, ...(name ? { name } : prev?.name ? { name: prev.name } : {}) });
    };

    for (const [i, rawEvent] of root.traceEvents.entries()) {
        const where = `traceEvents[${i}]`;
        const ev = asObject(rawEvent, where);
        const ph = assertOneOf(ev.ph, ['M', 'X', 'B', 'E', 'i'] as const, `${where}.ph`);
        const pid = validateTrackId(ev.pid, `${where}.pid`);
        const tid = ph === 'M' && ev.tid === undefined ? 0 : validateTrackId(ev.tid, `${where}.tid`);
        const name =
            ph === 'E'
                ? assertOptionalString(ev.name, `${where}.name`)
                : assertNonEmptyString(ev.name, `${where}.name`);
        let cat: string | undefined;
        if (ev.cat !== undefined) {
            if (typeof ev.cat !== 'string' || ev.cat.includes('\0')) {
                throw new Error(`${where}.cat must be a string`);
            }
            cat = ev.cat;
        }
        const args = validateEventArgs(ev.args, `${where}.args`);

        if (ph === 'M') {
            if (ev.ts !== undefined) assertFiniteNumber(ev.ts, `${where}.ts`, 0);
            if (ev.dur !== undefined) throw new Error(`${where}.dur is only valid on ph='X' events`);
            if (name === 'process_name') {
                if (!args.trackName) throw new Error(`${where}.args.name must be a nonempty string for process_name`);
                ensureProcess(pid, args.trackName);
            } else if (name === 'thread_name') {
                if (!args.trackName) throw new Error(`${where}.args.name must be a nonempty string for thread_name`);
                ensureProcess(pid);
                ensureThread(pid, tid, args.trackName);
            } else {
                ensureProcess(pid);
            }
            continue;
        }

        ensureProcess(pid);
        ensureThread(pid, tid);
        const ts = assertFiniteNumber(ev.ts, `${where}.ts`, 0);

        if (ph === 'X') {
            const dur = assertFiniteNumber(ev.dur, `${where}.dur`, 0);
            spans.push({
                name: name!,
                ...(cat !== undefined ? { cat } : {}),
                pid,
                tid,
                ts,
                dur,
                ...buildTraceEventFields(args),
            });
            continue;
        }

        if (ev.dur !== undefined) {
            throw new Error(`${where}.dur is only valid on ph='X' events`);
        }

        if (ph === 'B') {
            const key = trackKey(pid, tid);
            const stack = openStacks.get(key) ?? [];
            stack.push({ name: name!, ...(cat !== undefined ? { cat } : {}), pid, tid, ts, args });
            openStacks.set(key, stack);
        } else if (ph === 'E') {
            const key = trackKey(pid, tid);
            const stack = openStacks.get(key);
            const open = stack?.pop();
            if (!open) {
                throw new Error(`${where}: unmatched 'E' event for pid=${String(pid)}, tid=${String(tid)}`);
            }
            if (name !== undefined && name !== open.name) {
                throw new Error(`${where}: 'E' event name "${name}" does not match open 'B' "${open.name}"`);
            }
            if (ts < open.ts) {
                throw new Error(`${where}: 'E' timestamp ${ts} precedes 'B' timestamp ${open.ts}`);
            }
            const mergedArgs: ParsedEventArgs = {
                unmeasured: args.unmeasured ?? open.args.unmeasured,
                resolutionUs: args.resolutionUs ?? open.args.resolutionUs,
                file: args.file ?? open.args.file,
                line: args.line ?? open.args.line,
            };
            const mergedRaw = mergeArgs(open.args.rawArgs, args.rawArgs);
            spans.push({
                name: open.name,
                ...(open.cat !== undefined ? { cat: open.cat } : cat !== undefined ? { cat } : {}),
                pid,
                tid,
                ts: open.ts,
                dur: ts - open.ts,
                ...buildTraceEventFields(mergedArgs, mergedRaw),
            });
        } else {
            const scope = ev.s === undefined ? 't' : assertOneOf(ev.s, ['g', 'p', 't'] as const, `${where}.s`);
            instants.push({
                name: name!,
                ...(cat !== undefined ? { cat } : {}),
                pid,
                tid,
                ts,
                scope,
                ...buildTraceEventFields(args),
            });
        }
    }

    for (const stack of openStacks.values()) {
        if (stack.length > 0) {
            const first = stack[0]!;
            throw new Error(
                `Unclosed 'B' event "${first.name}" for pid=${String(first.pid)}, tid=${String(first.tid)}`,
            );
        }
    }

    let minTsUs: number | null = null;
    let maxTsUs: number | null = null;
    for (const s of spans) {
        minTsUs = minTsUs === null ? s.ts : Math.min(minTsUs, s.ts);
        maxTsUs = maxTsUs === null ? s.ts + s.dur : Math.max(maxTsUs, s.ts + s.dur);
    }
    for (const inst of instants) {
        minTsUs = minTsUs === null ? inst.ts : Math.min(minTsUs, inst.ts);
        maxTsUs = maxTsUs === null ? inst.ts : Math.max(maxTsUs, inst.ts);
    }

    // Embedded metadata revision wins so manifest metadata cannot relabel stale evidence.
    const revision = metaRevision ?? manifestRevision;
    return {
        schemaVersion: 1,
        ...(sourcePath ? { sourcePath } : {}),
        ...(revision ? { revision } : {}),
        ...(displayTimeUnit ? { displayTimeUnit } : {}),
        ...(command ? { command } : {}),
        minTsUs,
        maxTsUs,
        processes: [...processMap.values()],
        threads: [...threadMap.values()],
        spans,
        instants,
    };
}

function checkTraceSpansContent(facts: TraceSpansFacts, context?: CaptureContext): ConnectorChecks['content'] {
    const known = capturedPathSet(context);
    if (!known.size) return notAvailableContentCheck();

    const maxLinesByFile = new Map<string, number>();
    const files = new Set<string>();
    for (const entry of [...facts.spans, ...facts.instants]) {
        if (!entry.file) continue;
        const norm = normalizeSlash(entry.file).replace(/^\.\//, '');
        files.add(norm);
        if (entry.line !== undefined) {
            maxLinesByFile.set(norm, Math.max(maxLinesByFile.get(norm) ?? 0, entry.line));
        }
    }
    if (!files.size) return notAvailableContentCheck();

    let matchedFiles = 0;
    const mismatchedFiles: string[] = [];
    const missingFromCapture: string[] = [];
    for (const f of files) {
        if (!known.has(f)) {
            missingFromCapture.push(f);
            continue;
        }
        const maxLine = maxLinesByFile.get(f);
        const lineCount = capturedLineCountFor(f, context);
        if (maxLine !== undefined && lineCount !== undefined && maxLine > lineCount) {
            mismatchedFiles.push(f);
            continue;
        }
        matchedFiles++;
    }
    return buildContentCheck({
        kind: 'path-and-line-bounds',
        matchedFiles,
        mappedFiles: files.size,
        mismatchedFiles,
        missingFromCapture,
    });
}

// @topic external-input-connectors
export function parseTraceSpans(
    input: TraceSpansRawInput | string | Buffer,
    context?: CaptureContext,
): ConnectorResult<TraceSpansFacts> {
    const normalized: TraceSpansRawInput = typeof input === 'string' || Buffer.isBuffer(input) ? { raw: input } : input;
    const bytes = byteSizeOfRaw(normalized.raw);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;

    if (bytes > cap) {
        return makeFailedConnectorResult({
            connectorId: 'trace-spans',
            kind: 'trace-events',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'too-large',
            reason: 'too-large',
            impact: 'Time-axis lanes report spans as not measured.',
            detail: `Trace events file (${bytes} bytes) exceeds ${cap} byte cap.`,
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
            connectorId: 'trace-spans',
            kind: 'trace-events',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Time-axis lanes report spans as not measured.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    let docFacts: TraceSpansFacts;
    try {
        docFacts = validateTraceEventsDocument(parsed, normalized.sourcePath);
    } catch (error) {
        return makeFailedConnectorResult({
            connectorId: 'trace-spans',
            kind: 'trace-events',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Time-axis lanes report spans as not measured.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    const embeddedRevision = docFacts.revision;
    const facts: TraceSpansFacts =
        !docFacts.revision && normalized.revision ? { ...docFacts, revision: normalized.revision } : docFacts;
    const revision = compareRevisions({
        expectedRevision: context?.headRevision,
        declaredRevision: normalized.revision,
        embeddedRevision,
        expectedSide: context?.revisionSide,
    });
    const checks: ConnectorChecks = {
        revision,
        content: checkTraceSpansContent(facts, context),
        presence: 'present',
        schema: 'accepted',
        inputs: [
            {
                kind: 'trace-events',
                ...(normalized.sourcePath ? { path: normalized.sourcePath } : {}),
                presence: 'present',
                schema: 'accepted',
                bytes,
            },
        ],
        missingInputs: [],
    };
    return buildConnectorResult('trace-spans', facts, checks);
}

export const traceSpansConnector = {
    id: 'trace-spans',
    version: 1 as const,
    kinds: ['trace-events'] as const,
    parse: parseTraceSpans,
};
