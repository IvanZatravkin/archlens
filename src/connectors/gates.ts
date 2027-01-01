// @feature local-source-review

import {
    asObject,
    assertAllowedKeys,
    assertBoolean,
    assertNonEmptyString,
    assertOptionalString,
} from '../core/validate';
import {
    buildConnectorResult,
    byteSizeOfRaw,
    compareRevisions,
    DEFAULT_MAX_INPUT_BYTES,
    makeFailedConnectorResult,
    notAvailableContentCheck,
    type CaptureContext,
} from './checks';
import type { ConnectorChecks, ConnectorResult, GateEntryFact, GatesFacts } from './model';

// @topic external-input-connectors
export interface GatesRawInput {
    raw: string | Buffer;
    sourcePath?: string;
    suite?: string;
    revision?: string;
}

// @topic external-input-connectors
export function validateGatesDocument(parsed: unknown, sourcePath?: string, manifestRevision?: string): GatesFacts {
    const root = asObject(parsed, 'gatesDocument');
    assertAllowedKeys(root, ['schemaVersion', 'revision', 'command', 'createdAt', 'gates'], 'gatesDocument');
    if (root.schemaVersion !== 1) {
        throw new Error('gatesDocument.schemaVersion must be 1');
    }
    const docRevision = assertOptionalString(root.revision, 'gatesDocument.revision');
    const command = assertOptionalString(root.command, 'gatesDocument.command');
    assertOptionalString(root.createdAt, 'gatesDocument.createdAt');
    if (!Array.isArray(root.gates)) {
        throw new Error('gatesDocument.gates must be an array');
    }

    const seenIds = new Set<string>();
    const gates: GateEntryFact[] = [];
    let passedGates = 0;
    let failedGates = 0;

    for (const [i, rawGate] of root.gates.entries()) {
        const where = `gates[${i}]`;
        const g = asObject(rawGate, where);
        assertAllowedKeys(g, ['id', 'label', 'passed', 'detail', 'source'], where);
        const id = assertNonEmptyString(g.id, `${where}.id`);
        if (seenIds.has(id)) {
            throw new Error(`Duplicate gate id: ${id}`);
        }
        seenIds.add(id);
        const label = assertOptionalString(g.label, `${where}.label`);
        const passed = assertBoolean(g.passed, `${where}.passed`);
        const detail = assertOptionalString(g.detail, `${where}.detail`);
        const source = assertOptionalString(g.source, `${where}.source`);
        if (passed) passedGates++;
        else failedGates++;
        gates.push({
            id,
            ...(label !== undefined ? { label } : {}),
            passed,
            ...(detail !== undefined ? { detail } : {}),
            ...(source !== undefined ? { source } : {}),
        });
    }

    // Document revision wins so manifest metadata cannot relabel stale evidence.
    const revision = docRevision ?? manifestRevision;
    return {
        schemaVersion: 1,
        ...(sourcePath ? { sourcePath } : {}),
        ...(revision ? { revision } : {}),
        ...(command ? { command } : {}),
        totalGates: gates.length,
        passedGates,
        failedGates,
        gates,
    };
}

// @topic external-input-connectors
export function parseGates(
    input: GatesRawInput | string | Buffer,
    context?: CaptureContext,
): ConnectorResult<GatesFacts> {
    const normalized: GatesRawInput = typeof input === 'string' || Buffer.isBuffer(input) ? { raw: input } : input;
    const bytes = byteSizeOfRaw(normalized.raw);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;

    if (bytes > cap) {
        return makeFailedConnectorResult({
            connectorId: 'gates',
            kind: 'gates',
            path: normalized.sourcePath,
            suite: normalized.suite,
            presence: 'present',
            schema: 'too-large',
            reason: 'too-large',
            impact: 'Outcome check reports gates as not measured.',
            detail: `Gates file (${bytes} bytes) exceeds ${cap} byte cap.`,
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
            connectorId: 'gates',
            kind: 'gates',
            path: normalized.sourcePath,
            suite: normalized.suite,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Outcome check reports gates as not measured.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    let docFacts: GatesFacts;
    try {
        docFacts = validateGatesDocument(parsed, normalized.sourcePath);
    } catch (error) {
        return makeFailedConnectorResult({
            connectorId: 'gates',
            kind: 'gates',
            path: normalized.sourcePath,
            suite: normalized.suite,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Outcome check reports gates as not measured.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    const embeddedRevision = docFacts.revision;
    const facts: GatesFacts =
        !docFacts.revision && normalized.revision ? { ...docFacts, revision: normalized.revision } : docFacts;
    const revision = compareRevisions({
        expectedRevision: context?.headRevision,
        declaredRevision: normalized.revision,
        embeddedRevision,
        expectedSide: context?.revisionSide,
    });
    const checks: ConnectorChecks = {
        revision,
        content: notAvailableContentCheck(),
        presence: 'present',
        schema: 'accepted',
        inputs: [
            {
                kind: 'gates',
                ...(normalized.sourcePath ? { path: normalized.sourcePath } : {}),
                ...(normalized.suite ? { suite: normalized.suite } : {}),
                presence: 'present',
                schema: 'accepted',
                bytes,
            },
        ],
        missingInputs: [],
    };
    return buildConnectorResult('gates', facts, checks);
}

export const gatesConnector = {
    id: 'gates',
    version: 1 as const,
    kinds: ['gates'] as const,
    parse: parseGates,
};
