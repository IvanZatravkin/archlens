// @feature local-source-review

import {
    asObject,
    assertAllowedKeys,
    assertNonEmptyString,
    assertNonNegativeInt,
    assertOneOf,
    assertOptionalString,
    assertOptionalStringArray,
    assertOptionalStringRecord,
    assertStringArray,
} from '../core/validate';
import type {
    ConnectorChecks,
    ConnectorResult,
    ContentCheck,
    ContentCheckKind,
    ContentCheckStatus,
    InputCheckEntry,
    InputPresenceStatus,
    InputsManifest,
    InputsManifestEntry,
    InputSchemaStatus,
    MissingInputReason,
    MissingInputReport,
    RevisionCheck,
    RevisionCheckStatus,
    RuntimeBundleEntry,
    RuntimeManifest,
} from './model';

const REVISION_STATUSES: readonly RevisionCheckStatus[] = ['matched', 'mismatch', 'unchecked', 'missing'];
const CONTENT_STATUSES: readonly ContentCheckStatus[] = ['matched', 'mismatch', 'not-available'];
const CONTENT_KINDS: readonly ContentCheckKind[] = ['embedded-source', 'path-and-line-bounds', 'not-available'];
const PRESENCE_STATUSES: readonly InputPresenceStatus[] = ['present', 'missing', 'unreadable'];
const SCHEMA_STATUSES: readonly InputSchemaStatus[] = ['accepted', 'too-large', 'unknown-format'];
const MISSING_REASONS: readonly MissingInputReason[] = ['missing', 'unreadable', 'too-large', 'unknown-format'];

function revisionsAgree(a: string, b: string): boolean {
    const la = a.trim().toLowerCase();
    const lb = b.trim().toLowerCase();
    return la.startsWith(lb) || lb.startsWith(la);
}

function validateRevisionCheck(value: unknown, where: string): RevisionCheck {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['status', 'expectedRevision', 'actualRevision', 'expectedSide', 'detail'], where);
    const status = assertOneOf(obj.status, REVISION_STATUSES, `${where}.status`);
    const expectedRevision = assertOptionalString(obj.expectedRevision, `${where}.expectedRevision`);
    const actualRevision = assertOptionalString(obj.actualRevision, `${where}.actualRevision`);
    if (obj.expectedSide !== undefined) {
        assertOneOf(obj.expectedSide, ['head', 'base'] as const, `${where}.expectedSide`);
    }
    assertOptionalString(obj.detail, `${where}.detail`);

    if (status === 'missing' && actualRevision !== undefined) {
        throw new Error(`${where}.actualRevision must be omitted when status is 'missing'`);
    }
    if (status === 'matched' && expectedRevision !== undefined && actualRevision !== undefined) {
        if (!revisionsAgree(expectedRevision, actualRevision)) {
            throw new Error(`${where}: status 'matched' contradicts ${actualRevision} != ${expectedRevision}`);
        }
    }
    if (status === 'mismatch' && expectedRevision !== undefined && actualRevision !== undefined) {
        if (revisionsAgree(expectedRevision, actualRevision)) {
            throw new Error(`${where}: status 'mismatch' contradicts matching revisions ${actualRevision}`);
        }
    }
    return obj as unknown as RevisionCheck;
}

function validateContentCheck(value: unknown, where: string): ContentCheck {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        ['status', 'kind', 'matchedFiles', 'mappedFiles', 'mismatchedFiles', 'missingFromCapture', 'detail'],
        where,
    );
    const status = assertOneOf(obj.status, CONTENT_STATUSES, `${where}.status`);
    const kind = assertOneOf(obj.kind, CONTENT_KINDS, `${where}.kind`);
    const matchedFiles = assertNonNegativeInt(obj.matchedFiles, `${where}.matchedFiles`);
    const mappedFiles = assertNonNegativeInt(obj.mappedFiles, `${where}.mappedFiles`);
    assertOptionalStringArray(obj.mismatchedFiles, `${where}.mismatchedFiles`);
    assertOptionalStringArray(obj.missingFromCapture, `${where}.missingFromCapture`);
    assertOptionalString(obj.detail, `${where}.detail`);

    if (matchedFiles > mappedFiles) {
        throw new Error(`${where}.matchedFiles (${matchedFiles}) cannot exceed mappedFiles (${mappedFiles})`);
    }
    if (status === 'not-available' && (kind !== 'not-available' || mappedFiles !== 0)) {
        throw new Error(`${where}: 'not-available' requires kind 'not-available' and mappedFiles === 0`);
    }
    if (status !== 'not-available' && kind === 'not-available') {
        throw new Error(`${where}: kind 'not-available' requires status 'not-available'`);
    }
    if (status === 'matched' && matchedFiles !== mappedFiles) {
        throw new Error(`${where}: status 'matched' requires matchedFiles === mappedFiles`);
    }
    if (status === 'mismatch' && mappedFiles > 0 && matchedFiles === mappedFiles) {
        throw new Error(`${where}: status 'mismatch' contradicts matchedFiles === mappedFiles`);
    }
    return obj as unknown as ContentCheck;
}

function validateInputCheckEntry(value: unknown, where: string): InputCheckEntry {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['kind', 'path', 'suite', 'presence', 'schema', 'bytes', 'detail'], where);
    assertNonEmptyString(obj.kind, `${where}.kind`);
    assertOptionalString(obj.path, `${where}.path`);
    if (obj.suite !== undefined) assertSuiteField(obj.suite, obj.kind as string, where);
    assertOneOf(obj.presence, PRESENCE_STATUSES, `${where}.presence`);
    if (obj.schema !== undefined) assertOneOf(obj.schema, SCHEMA_STATUSES, `${where}.schema`);
    if (obj.bytes !== undefined) assertNonNegativeInt(obj.bytes, `${where}.bytes`);
    assertOptionalString(obj.detail, `${where}.detail`);
    return obj as unknown as InputCheckEntry;
}

function validateMissingInput(value: unknown, where: string): MissingInputReport {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['kind', 'path', 'reason', 'impact'], where);
    assertNonEmptyString(obj.kind, `${where}.kind`);
    assertOptionalString(obj.path, `${where}.path`);
    assertOneOf(obj.reason, MISSING_REASONS, `${where}.reason`);
    assertNonEmptyString(obj.impact, `${where}.impact`);
    return obj as unknown as MissingInputReport;
}

// @topic schema-validation
export function validateConnectorChecks(value: unknown, where = 'checks'): ConnectorChecks {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['revision', 'content', 'presence', 'schema', 'inputs', 'missingInputs'], where);
    validateRevisionCheck(obj.revision, `${where}.revision`);
    validateContentCheck(obj.content, `${where}.content`);
    assertOneOf(obj.presence, PRESENCE_STATUSES, `${where}.presence`);
    assertOneOf(obj.schema, SCHEMA_STATUSES, `${where}.schema`);
    if (!Array.isArray(obj.inputs)) throw new Error(`${where}.inputs must be an array`);
    for (const [i, entry] of obj.inputs.entries()) validateInputCheckEntry(entry, `${where}.inputs[${i}]`);
    if (!Array.isArray(obj.missingInputs)) throw new Error(`${where}.missingInputs must be an array`);
    for (const [i, missing] of obj.missingInputs.entries()) {
        validateMissingInput(missing, `${where}.missingInputs[${i}]`);
    }
    return obj as unknown as ConnectorChecks;
}

// @topic schema-validation
export function validateConnectorResult<F = unknown>(
    value: unknown,
    validateFacts?: (facts: unknown) => F,
): ConnectorResult<F> {
    const obj = asObject(value, 'connectorResult');
    assertAllowedKeys(obj, ['schemaVersion', 'connectorId', 'facts', 'checks', 'statusLines'], 'connectorResult');
    if (obj.schemaVersion !== 1) throw new Error('connectorResult.schemaVersion must be 1');
    assertNonEmptyString(obj.connectorId, 'connectorResult.connectorId');
    if (obj.facts === undefined) throw new Error('connectorResult.facts must be present or null');
    if (obj.facts !== null && validateFacts) validateFacts(obj.facts);
    validateConnectorChecks(obj.checks, 'connectorResult.checks');
    assertStringArray(obj.statusLines, 'connectorResult.statusLines');
    return obj as unknown as ConnectorResult<F>;
}

function validateRuntimeBundle(value: unknown, where: string): RuntimeBundleEntry {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['bundlePath', 'sourceMapPath', 'sha256', 'sourceMapSha256'], where);
    assertNonEmptyString(obj.bundlePath, `${where}.bundlePath`);
    assertOptionalString(obj.sourceMapPath, `${where}.sourceMapPath`);
    assertOptionalString(obj.sha256, `${where}.sha256`);
    assertOptionalString(obj.sourceMapSha256, `${where}.sourceMapSha256`);
    return obj as unknown as RuntimeBundleEntry;
}

// @topic schema-validation
export function validateRuntimeManifest(value: unknown): RuntimeManifest {
    const obj = asObject(value, 'runtimeManifest');
    assertAllowedKeys(
        obj,
        [
            'schemaVersion',
            'revision',
            'cpuProfilePath',
            'cpuProfileSha256',
            'coveragePath',
            'coverageSha256',
            'bundles',
            'sourceRoot',
            'command',
            'toolVersions',
            'createdAt',
        ],
        'runtimeManifest',
    );
    if (obj.schemaVersion !== 1) throw new Error('runtimeManifest.schemaVersion must be 1');
    assertOptionalString(obj.revision, 'runtimeManifest.revision');
    assertNonEmptyString(obj.cpuProfilePath, 'runtimeManifest.cpuProfilePath');
    assertOptionalString(obj.cpuProfileSha256, 'runtimeManifest.cpuProfileSha256');
    assertOptionalString(obj.coveragePath, 'runtimeManifest.coveragePath');
    assertOptionalString(obj.coverageSha256, 'runtimeManifest.coverageSha256');
    if (!Array.isArray(obj.bundles)) throw new Error('runtimeManifest.bundles must be an array');
    for (const [i, bundle] of obj.bundles.entries()) validateRuntimeBundle(bundle, `runtimeManifest.bundles[${i}]`);
    assertOptionalString(obj.sourceRoot, 'runtimeManifest.sourceRoot');
    assertOptionalString(obj.command, 'runtimeManifest.command');
    assertOptionalStringRecord(obj.toolVersions, 'runtimeManifest.toolVersions');
    assertOptionalString(obj.createdAt, 'runtimeManifest.createdAt');
    return obj as unknown as RuntimeManifest;
}

const SUITE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Outcome bucket of a suite-bearing input kind; jest-json and playwright-json load as test results. */
function suiteBucketOf(kind: string): 'gates' | 'test-results' | undefined {
    if (kind === 'gates') return 'gates';
    if (kind === 'test-results' || kind === 'jest-json' || kind === 'playwright-json') return 'test-results';
    return undefined;
}

function assertSuiteField(suite: unknown, kind: string, where: string): void {
    if (suiteBucketOf(kind) === undefined) {
        throw new Error(`${where}.suite is only supported for gates and test-results inputs, not ${kind}`);
    }
    if (typeof suite !== 'string' || !SUITE_ID_PATTERN.test(suite)) {
        throw new Error(
            `${where}.suite must match ${SUITE_ID_PATTERN} (letters, digits, "-", "_", "."): ${JSON.stringify(suite)}`,
        );
    }
}

function validateInputsManifestEntry(value: unknown, where: string): InputsManifestEntry {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        ['kind', 'path', 'sha256', 'suite', 'revision', 'command', 'toolVersions', 'createdAt'],
        where,
    );
    assertNonEmptyString(obj.kind, `${where}.kind`);
    assertNonEmptyString(obj.path, `${where}.path`);
    assertNonEmptyString(obj.sha256, `${where}.sha256`);
    if (obj.suite !== undefined) assertSuiteField(obj.suite, obj.kind as string, where);
    assertOptionalString(obj.revision, `${where}.revision`);
    assertOptionalString(obj.command, `${where}.command`);
    assertOptionalStringRecord(obj.toolVersions, `${where}.toolVersions`);
    assertOptionalString(obj.createdAt, `${where}.createdAt`);
    return obj as unknown as InputsManifestEntry;
}

/** Suite ids are unique per outcome bucket within one manifest, and a bucket either sets them on every entry or on none. */
function assertSuiteIdsPerBucket(entries: InputsManifestEntry[]): void {
    const byBucket = new Map<string, { total: number; withSuite: number; paths: Map<string, string> }>();
    for (const entry of entries) {
        const bucket = suiteBucketOf(entry.kind);
        if (bucket === undefined) continue;
        const group = byBucket.get(bucket) ?? { total: 0, withSuite: 0, paths: new Map<string, string>() };
        group.total += 1;
        byBucket.set(bucket, group);
        if (entry.suite === undefined) continue;
        group.withSuite += 1;
        const firstPath = group.paths.get(entry.suite);
        if (firstPath !== undefined) {
            throw new Error(
                `duplicate ${bucket} suite "${entry.suite}" in one manifest: ${firstPath} and ${entry.path}`,
            );
        }
        group.paths.set(entry.suite, entry.path);
    }
    for (const [bucket, group] of byBucket) {
        if (group.withSuite > 0 && group.withSuite < group.total) {
            throw new Error(
                `${bucket} inputs must all set "suite" or none in one manifest: ${group.total - group.withSuite} of ${group.total} lack it`,
            );
        }
    }
}

function normalizeManifestPath(value: string): string {
    const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
    return normalized.replace(/\/+/g, '/');
}

const RUNTIME_MANIFEST_KINDS = new Set(['runtime', 'runtime-manifest']);
const FLAT_RUNTIME_KINDS = new Set(['cpuprofile', 'v8-coverage', 'bundle', 'source-map']);
const COVERAGE_SINGLETON_KINDS = new Set(['istanbul-coverage', 'coverage']);

/** Rejects competing singleton entries (including aliases and mixed flat/nested runtime packaging) before dispatch. */
function assertSingletonGroups(entries: InputsManifestEntry[]): void {
    let runtimeManifestPath: string | undefined;
    let firstFlatRuntimePath: string | undefined;
    let cpuProfilePath: string | undefined;
    let v8CoveragePath: string | undefined;
    const bundlePaths = new Set<string>();
    const sourceMapPaths = new Set<string>();
    let coveragePath: string | undefined;
    let traceSpansPath: string | undefined;

    for (const entry of entries) {
        if (RUNTIME_MANIFEST_KINDS.has(entry.kind)) {
            if (runtimeManifestPath !== undefined) {
                throw new Error(`Duplicate runtime input: ${entry.path} (already specified ${runtimeManifestPath})`);
            }
            if (firstFlatRuntimePath !== undefined) {
                throw new Error(
                    `Duplicate runtime input: ${entry.path} cannot be combined with ${firstFlatRuntimePath}`,
                );
            }
            runtimeManifestPath = entry.path;
        } else if (FLAT_RUNTIME_KINDS.has(entry.kind)) {
            if (runtimeManifestPath !== undefined) {
                throw new Error(
                    `Duplicate runtime input: ${entry.path} cannot be combined with ${runtimeManifestPath}`,
                );
            }
            firstFlatRuntimePath ??= entry.path;
            if (entry.kind === 'cpuprofile') {
                if (cpuProfilePath !== undefined) {
                    throw new Error(`Duplicate runtime input: ${entry.path} (already specified ${cpuProfilePath})`);
                }
                cpuProfilePath = entry.path;
            } else if (entry.kind === 'v8-coverage') {
                if (v8CoveragePath !== undefined) {
                    throw new Error(`Duplicate runtime input: ${entry.path} (already specified ${v8CoveragePath})`);
                }
                v8CoveragePath = entry.path;
            } else if (entry.kind === 'bundle') {
                const norm = normalizeManifestPath(entry.path);
                if (bundlePaths.has(norm)) {
                    throw new Error(`Duplicate runtime input: ${entry.path} (duplicate bundle path)`);
                }
                bundlePaths.add(norm);
            } else if (entry.kind === 'source-map') {
                const norm = normalizeManifestPath(entry.path);
                if (sourceMapPaths.has(norm)) {
                    throw new Error(`Duplicate runtime input: ${entry.path} (duplicate source-map path)`);
                }
                sourceMapPaths.add(norm);
            }
        } else if (COVERAGE_SINGLETON_KINDS.has(entry.kind)) {
            if (coveragePath !== undefined) {
                throw new Error(`Duplicate istanbul-coverage input: ${entry.path} (already specified ${coveragePath})`);
            }
            coveragePath = entry.path;
        } else if (entry.kind === 'trace-events') {
            if (traceSpansPath !== undefined) {
                throw new Error(`Duplicate trace-spans input: ${entry.path} (already specified ${traceSpansPath})`);
            }
            traceSpansPath = entry.path;
        }
    }
}

// @topic schema-validation
export function validateInputsManifest(value: unknown): InputsManifest {
    const obj = asObject(value, 'inputsManifest');
    assertAllowedKeys(
        obj,
        ['schemaVersion', 'revision', 'inputs', 'command', 'toolVersions', 'createdAt'],
        'inputsManifest',
    );
    if (obj.schemaVersion !== 1) throw new Error('inputsManifest.schemaVersion must be 1');
    assertOptionalString(obj.revision, 'inputsManifest.revision');
    if (!Array.isArray(obj.inputs)) throw new Error('inputsManifest.inputs must be an array');
    for (const [i, entry] of obj.inputs.entries()) validateInputsManifestEntry(entry, `inputsManifest.inputs[${i}]`);
    assertSingletonGroups(obj.inputs as InputsManifestEntry[]);
    assertSuiteIdsPerBucket(obj.inputs as InputsManifestEntry[]);
    assertOptionalString(obj.command, 'inputsManifest.command');
    assertOptionalStringRecord(obj.toolVersions, 'inputsManifest.toolVersions');
    assertOptionalString(obj.createdAt, 'inputsManifest.createdAt');
    return obj as unknown as InputsManifest;
}
