// @feature local-source-review

import {
    asObject,
    assertAllowedKeys,
    assertBoolean,
    assertFiniteNumber,
    assertNonEmptyString,
    assertNonNegativeInt,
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
import {
    FRAME_ACCESS_MODES,
    FRAME_LOAD_OPS,
    FRAME_STEP_KINDS,
    FRAME_STORE_OPS,
    type ConnectorChecks,
    type ConnectorResult,
    type GpuFrameAccessFact,
    type GpuFrameFacts,
    type GpuFrameMeasuredFlags,
    type GpuFramePassAnchor,
    type GpuFramePassFact,
    type GpuFrameScenario,
} from './model';

// @topic external-input-connectors
export interface GpuFrameRawInput {
    raw: string | Buffer;
    sourcePath?: string;
    revision?: string;
}

function assertPositiveInt(value: unknown, where: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${where} must be a positive integer`);
    }
    return value;
}

function validateScenario(value: unknown, where: string): GpuFrameScenario {
    const obj = asObject(value, where);
    const out: GpuFrameScenario = {};
    for (const [key, raw] of Object.entries(obj)) {
        assertNonEmptyString(key, `${where} key`);
        if (typeof raw === 'string') {
            out[key] = assertNonEmptyString(raw, `${where}.${key}`);
        } else if (typeof raw === 'number') {
            out[key] = assertFiniteNumber(raw, `${where}.${key}`);
        } else if (typeof raw === 'boolean') {
            out[key] = raw;
        } else {
            throw new Error(`${where}.${key} must be a string, finite number or boolean`);
        }
    }
    return out;
}

function validateMeasuredFlags(value: unknown, where: string): GpuFrameMeasuredFlags {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['passCounts', 'timestamps', 'resourceAccesses'], where);
    return {
        passCounts: assertBoolean(obj.passCounts, `${where}.passCounts`),
        timestamps: assertBoolean(obj.timestamps, `${where}.timestamps`),
        resourceAccesses: assertBoolean(obj.resourceAccesses, `${where}.resourceAccesses`),
    };
}

function validatePassAnchor(value: unknown, where: string): GpuFramePassAnchor {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['file', 'line', 'endLine'], where);
    const file = assertNonEmptyString(obj.file, `${where}.file`);
    const line = assertPositiveInt(obj.line, `${where}.line`);
    const endLine = obj.endLine !== undefined ? assertPositiveInt(obj.endLine, `${where}.endLine`) : undefined;
    if (endLine !== undefined && endLine < line) {
        throw new Error(`${where}.endLine (${endLine}) precedes line (${line})`);
    }
    return { file, line, ...(endLine !== undefined ? { endLine } : {}) };
}

function validateAccessFact(value: unknown, where: string): GpuFrameAccessFact {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['resource', 'mode', 'slot', 'version'], where);
    const resource = assertNonEmptyString(obj.resource, `${where}.resource`);
    const mode = assertOneOf(obj.mode, FRAME_ACCESS_MODES, `${where}.mode`);
    const slot = assertOptionalString(obj.slot, `${where}.slot`);
    const version = assertOptionalString(obj.version, `${where}.version`);
    return {
        resource,
        mode,
        ...(slot !== undefined ? { slot } : {}),
        ...(version !== undefined ? { version } : {}),
    };
}

// @topic external-input-connectors
export function validateGpuFrameDocument(
    parsed: unknown,
    sourcePath?: string,
    manifestRevision?: string,
): GpuFrameFacts {
    const root = asObject(parsed, 'gpuFrameDocument');
    assertAllowedKeys(
        root,
        ['schemaVersion', 'revision', 'backend', 'scope', 'scenario', 'measured', 'command', 'createdAt', 'passes'],
        'gpuFrameDocument',
    );
    if (root.schemaVersion !== 1) {
        throw new Error('gpuFrameDocument.schemaVersion must be 1');
    }
    const docRevision = assertOptionalString(root.revision, 'gpuFrameDocument.revision');
    const backend = assertNonEmptyString(root.backend, 'gpuFrameDocument.backend');
    const scope = assertOneOf(root.scope, ['partial', 'full-frame'] as const, 'gpuFrameDocument.scope');
    const scenario = validateScenario(root.scenario, 'gpuFrameDocument.scenario');
    const measured = validateMeasuredFlags(root.measured, 'gpuFrameDocument.measured');
    const command = assertOptionalString(root.command, 'gpuFrameDocument.command');
    const createdAt = assertOptionalString(root.createdAt, 'gpuFrameDocument.createdAt');
    if (!Array.isArray(root.passes)) {
        throw new Error('gpuFrameDocument.passes must be an array');
    }

    const seenIds = new Set<string>();
    const passes: GpuFramePassFact[] = [];
    for (const [i, rawPass] of root.passes.entries()) {
        const where = `gpuFrameDocument.passes[${i}]`;
        const p = asObject(rawPass, where);
        assertAllowedKeys(
            p,
            [
                'id',
                'kind',
                'recordedOps',
                'encodedPasses',
                'target',
                'targets',
                'loadOp',
                'storeOp',
                'executed',
                'durationUs',
                'accesses',
                'anchor',
            ],
            where,
        );
        const id = assertNonEmptyString(p.id, `${where}.id`);
        if (seenIds.has(id)) {
            throw new Error(`Duplicate pass id: ${id}`);
        }
        seenIds.add(id);
        const kind = assertOneOf(p.kind, FRAME_STEP_KINDS, `${where}.kind`);

        let recordedOps: number | undefined;
        let encodedPasses: number | undefined;
        if (p.recordedOps !== undefined || p.encodedPasses !== undefined) {
            if (!measured.passCounts) {
                throw new Error(
                    `${where}: recordedOps/encodedPasses cannot be supplied when measured.passCounts is false`,
                );
            }
            if (p.recordedOps !== undefined) {
                recordedOps = assertNonNegativeInt(p.recordedOps, `${where}.recordedOps`);
            }
            if (p.encodedPasses !== undefined) {
                encodedPasses = assertNonNegativeInt(p.encodedPasses, `${where}.encodedPasses`);
            }
        }

        const target = assertOptionalString(p.target, `${where}.target`);
        let targets: string[] | undefined;
        if (p.targets !== undefined) {
            if (!Array.isArray(p.targets) || !p.targets.length) {
                throw new Error(`${where}.targets must be a nonempty array`);
            }
            targets = p.targets.map((t, idx) => assertNonEmptyString(t, `${where}.targets[${idx}]`));
        }
        const loadOp = p.loadOp !== undefined ? assertOneOf(p.loadOp, FRAME_LOAD_OPS, `${where}.loadOp`) : undefined;
        const storeOp =
            p.storeOp !== undefined ? assertOneOf(p.storeOp, FRAME_STORE_OPS, `${where}.storeOp`) : undefined;
        const executed = p.executed !== undefined ? assertBoolean(p.executed, `${where}.executed`) : undefined;

        let durationUs: number | undefined;
        if (p.durationUs !== undefined) {
            if (!measured.timestamps) {
                throw new Error(`${where}.durationUs cannot be supplied when measured.timestamps is false`);
            }
            durationUs = assertFiniteNumber(p.durationUs, `${where}.durationUs`, 0);
        }

        let accesses: GpuFrameAccessFact[] | undefined;
        if (p.accesses !== undefined) {
            if (!measured.resourceAccesses) {
                throw new Error(`${where}.accesses cannot be supplied when measured.resourceAccesses is false`);
            }
            if (!Array.isArray(p.accesses)) {
                throw new Error(`${where}.accesses must be an array`);
            }
            accesses = p.accesses.map((a, idx) => validateAccessFact(a, `${where}.accesses[${idx}]`));
        }

        const anchor = validatePassAnchor(p.anchor, `${where}.anchor`);

        passes.push({
            id,
            kind,
            ...(recordedOps !== undefined ? { recordedOps } : {}),
            ...(encodedPasses !== undefined ? { encodedPasses } : {}),
            ...(target !== undefined ? { target } : {}),
            ...(targets !== undefined ? { targets } : {}),
            ...(loadOp !== undefined ? { loadOp } : {}),
            ...(storeOp !== undefined ? { storeOp } : {}),
            ...(executed !== undefined ? { executed } : {}),
            ...(durationUs !== undefined ? { durationUs } : {}),
            ...(accesses !== undefined ? { accesses } : {}),
            anchor,
        });
    }

    // The document's own revision wins: the manifest's value is a fallback, so a disagreement reaches checkRevision.
    const revision = docRevision ?? manifestRevision;
    return {
        schemaVersion: 1,
        ...(sourcePath ? { sourcePath } : {}),
        ...(revision ? { revision } : {}),
        backend,
        scope,
        scenario,
        measured,
        ...(command ? { command } : {}),
        ...(createdAt ? { createdAt } : {}),
        passes,
    };
}

function checkGpuFrameContent(facts: GpuFrameFacts, context?: CaptureContext): ConnectorChecks['content'] {
    const known = capturedPathSet(context);
    if (!known.size || !facts.passes.length) return notAvailableContentCheck();

    const maxLinesByFile = new Map<string, number>();
    const files = new Set<string>();
    for (const pass of facts.passes) {
        const norm = normalizeSlash(pass.anchor.file).replace(/^\.\//, '');
        files.add(norm);
        const needLine = pass.anchor.endLine ?? pass.anchor.line;
        maxLinesByFile.set(norm, Math.max(maxLinesByFile.get(norm) ?? 0, needLine));
    }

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
export function parseGpuFrame(
    input: GpuFrameRawInput | string | Buffer,
    context?: CaptureContext,
): ConnectorResult<GpuFrameFacts> {
    const normalized: GpuFrameRawInput = typeof input === 'string' || Buffer.isBuffer(input) ? { raw: input } : input;
    const bytes = byteSizeOfRaw(normalized.raw);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;

    if (bytes > cap) {
        return makeFailedConnectorResult({
            connectorId: 'gpu-frame',
            kind: 'gpu-frame',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'too-large',
            reason: 'too-large',
            impact: 'Frame block reports GPU pass counts as unmeasured.',
            detail: `GPU frame file (${bytes} bytes) exceeds ${cap} byte cap.`,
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
            connectorId: 'gpu-frame',
            kind: 'gpu-frame',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Frame block reports GPU pass counts as unmeasured.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    let docFacts: GpuFrameFacts;
    try {
        docFacts = validateGpuFrameDocument(parsed, normalized.sourcePath);
    } catch (error) {
        return makeFailedConnectorResult({
            connectorId: 'gpu-frame',
            kind: 'gpu-frame',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Frame block reports GPU pass counts as unmeasured.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    const embeddedRevision = docFacts.revision;
    const facts: GpuFrameFacts =
        !docFacts.revision && normalized.revision ? { ...docFacts, revision: normalized.revision } : docFacts;
    const revision = compareRevisions({
        expectedRevision: context?.headRevision,
        declaredRevision: normalized.revision,
        embeddedRevision,
        expectedSide: context?.revisionSide,
    });
    const checks: ConnectorChecks = {
        revision,
        content: checkGpuFrameContent(facts, context),
        presence: 'present',
        schema: 'accepted',
        inputs: [
            {
                kind: 'gpu-frame',
                ...(normalized.sourcePath ? { path: normalized.sourcePath } : {}),
                presence: 'present',
                schema: 'accepted',
                bytes,
            },
        ],
        missingInputs: [],
    };
    return buildConnectorResult('gpu-frame', facts, checks);
}

export const gpuFrameConnector = {
    id: 'gpu-frame',
    version: 1 as const,
    kinds: ['gpu-frame'] as const,
    parse: parseGpuFrame,
};
