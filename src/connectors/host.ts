// @feature local-source-review

import fs from 'node:fs';
import path from 'node:path';
import type { LinksSource } from '../diagram/model';
import { slash } from '../core/util';
import { parseAuthoredDiagram, type AuthoredDiagramInputFacts } from './authored-diagrams';
import { FLOWS_MAX_INPUT_BYTES, parseAuthoredFlows } from './flows';
import type { AuthoredFlowsDocument } from '../review/model';
import {
    buildConnectorStatusLines,
    compareRevisions,
    DEFAULT_MAX_INPUT_BYTES,
    enforceRevisionMatch,
    formatRevisionStatusLine,
    makeFailedConnectorResult,
    sha256Hex,
    type CaptureContext,
} from './checks';
import { parseGates } from './gates';
import { parseGitHistory } from './git-history';
import { parseGpuFrame } from './gpu-frame';
import { parseIstanbulCoverage } from './istanbul-coverage';
import type {
    ConnectorResult,
    CoverageInput,
    GatesFacts,
    GpuFrameFacts,
    IstanbulFileCoverage,
    MissingInputReason,
    RevisionCheck,
    RuntimeManifest,
    TestResultsFacts,
    TraceSpansFacts,
} from './model';
import { findConnectorForKind, parseManifest } from './registry';
import {
    parseRuntimeInputs,
    type RuntimeBundleRawInput,
    type RuntimeInputFacts,
    type V8ScriptCoverage,
} from './runtime';
import { parseTestResults, type TestResultsRawInput } from './test-results';
import { parseTraceSpans } from './trace-spans';
import { validateRuntimeManifest } from './validate';
import type { HistoryData } from '../workspace/model';

type SafeReadResult =
    | { ok: true; buffer: Buffer; bytes: number; sha256: string }
    | { ok: false; reason: MissingInputReason; detail: string; bytes?: number };

// @topic [external-input-connectors, sha256-hashing]
export function readFileCapped(filePath: string, maxBytes: number, expectedSha256?: string): SafeReadResult {
    let stat: fs.Stats;
    try {
        stat = fs.statSync(filePath);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return {
            ok: false,
            reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable',
            detail: error instanceof Error ? error.message : String(error),
        };
    }

    if (!stat.isFile()) {
        return {
            ok: false,
            reason: 'unreadable',
            detail: `${filePath} is not a regular file`,
        };
    }

    if (stat.size > maxBytes) {
        return {
            ok: false,
            reason: 'too-large',
            bytes: stat.size,
            detail: `${filePath} (${stat.size} bytes) exceeds ${maxBytes} byte cap`,
        };
    }

    let buffer: Buffer;
    try {
        buffer = fs.readFileSync(filePath);
    } catch (error) {
        return {
            ok: false,
            reason: 'unreadable',
            bytes: stat.size,
            detail: error instanceof Error ? error.message : String(error),
        };
    }

    const digest = sha256Hex(buffer);
    if (expectedSha256 && digest.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
        return {
            ok: false,
            reason: 'unknown-format',
            bytes: buffer.byteLength,
            detail: `SHA-256 mismatch for ${filePath}: expected ${expectedSha256}, got ${digest}`,
        };
    }

    return { ok: true, buffer, bytes: buffer.byteLength, sha256: digest };
}

function presenceFromReason(reason: MissingInputReason): 'missing' | 'unreadable' | 'present' {
    if (reason === 'missing') return 'missing';
    if (reason === 'unreadable') return 'unreadable';
    return 'present';
}

function schemaFromReason(reason: MissingInputReason): 'accepted' | 'too-large' | 'unknown-format' {
    if (reason === 'too-large') return 'too-large';
    if (reason === 'unknown-format') return 'unknown-format';
    return 'accepted';
}

interface CompanionCheck {
    kind: string;
    path: string;
    bytes?: number;
    revision: RevisionCheck;
}

function mergeToolVersions(
    fallback?: Record<string, string>,
    preferred?: Record<string, string>,
): Record<string, string> | undefined {
    if (!fallback && !preferred) return undefined;
    return { ...fallback, ...preferred };
}

function applyCompanionRevisionChecks<F>(
    result: ConnectorResult<F>,
    companions: readonly CompanionCheck[],
    appendInputEntries: boolean,
): void {
    if (!companions.length) return;
    let revisionChanged = false;
    for (const c of companions) {
        const revDetail =
            c.revision.status === 'mismatch'
                ? `companion ${c.kind} (${c.path}): ${formatRevisionStatusLine(c.revision)}`
                : undefined;
        if (appendInputEntries) {
            result.checks.inputs.push({
                kind: c.kind,
                path: c.path,
                presence: 'present',
                schema: 'accepted',
                ...(c.bytes !== undefined ? { bytes: c.bytes } : {}),
                ...(revDetail ? { detail: revDetail } : {}),
            });
        } else if (revDetail) {
            const match = result.checks.inputs.find((entry) => entry.kind === c.kind && entry.path === c.path);
            if (match) {
                match.detail = match.detail ? `${match.detail}; ${revDetail}` : revDetail;
            } else {
                result.checks.inputs.push({
                    kind: c.kind,
                    path: c.path,
                    presence: 'present',
                    schema: 'accepted',
                    detail: revDetail,
                });
            }
        }
        if (c.revision.status !== 'mismatch') continue;
        revisionChanged = true;
        const note = c.revision.expectedRevision
            ? `companion ${c.kind} (${c.path}) revision ${c.revision.actualRevision ?? 'unknown'} does not match capture ${c.revision.expectedSide ?? 'head'} ${c.revision.expectedRevision}${c.revision.detail ? ` (${c.revision.detail})` : ''}`
            : `companion ${c.kind} (${c.path}) ${c.revision.detail ?? 'revision mismatch'}`;
        if (result.checks.revision.status !== 'mismatch') {
            result.checks.revision = {
                status: 'mismatch',
                ...(c.revision.expectedRevision ? { expectedRevision: c.revision.expectedRevision } : {}),
                ...(c.revision.actualRevision ? { actualRevision: c.revision.actualRevision } : {}),
                ...(c.revision.expectedSide ? { expectedSide: c.revision.expectedSide } : {}),
                detail: note,
            };
        } else {
            result.checks.revision = {
                ...result.checks.revision,
                detail: result.checks.revision.detail ? `${result.checks.revision.detail}; ${note}` : note,
            };
        }
    }
    if (revisionChanged) {
        result.statusLines = buildConnectorStatusLines(result.checks);
    }
}

// @topic external-input-connectors
export interface ManifestDependencyHash {
    kind: string;
    path: string;
    resolvedPath: string;
    sha256: string;
    bytes: number;
}

// @topic external-input-connectors
export type ManifestDependencyHashesResult =
    | {
          ok: true;
          manifestPath: string;
          manifestKind: 'runtime' | 'inputs';
          manifestSha256: string;
          dependencies: ManifestDependencyHash[];
      }
    | {
          ok: false;
          manifestPath: string;
          reason: MissingInputReason;
          failedPath: string;
          detail: string;
      };

interface RuntimeDependencySpec {
    kind: 'cpuprofile' | 'v8-coverage' | 'bundle' | 'source-map';
    path: string;
    sha256?: string;
}

function runtimeManifestDependencies(manifest: RuntimeManifest): RuntimeDependencySpec[] {
    const deps: RuntimeDependencySpec[] = [
        { kind: 'cpuprofile', path: manifest.cpuProfilePath, sha256: manifest.cpuProfileSha256 },
    ];
    if (manifest.coveragePath) {
        deps.push({ kind: 'v8-coverage', path: manifest.coveragePath, sha256: manifest.coverageSha256 });
    }
    for (const b of manifest.bundles) {
        deps.push({ kind: 'bundle', path: b.bundlePath, sha256: b.sha256 });
        if (b.sourceMapPath) {
            deps.push({ kind: 'source-map', path: b.sourceMapPath, sha256: b.sourceMapSha256 });
        }
    }
    return deps;
}

// @topic [external-input-connectors, sha256-hashing]
/**
 * Reads and hashes only the inputs declared by a validated manifest, using `readFileCapped`
 * and dispatching nested runtime manifests by `kind` rather than file extension.
 */
export function readManifestDependencyHashes(
    manifestPath: string,
    maxBytes: number = DEFAULT_MAX_INPUT_BYTES,
): ManifestDependencyHashesResult {
    const absManifest = path.resolve(manifestPath);
    const manifestRead = readFileCapped(absManifest, maxBytes);
    if (!manifestRead.ok) {
        return {
            ok: false,
            manifestPath: absManifest,
            reason: manifestRead.reason,
            failedPath: absManifest,
            detail: manifestRead.detail,
        };
    }

    let parsedJson: unknown;
    let normalized: ReturnType<typeof parseManifest>;
    try {
        parsedJson = JSON.parse(manifestRead.buffer.toString('utf8')) as unknown;
        normalized = parseManifest(parsedJson);
    } catch (error) {
        return {
            ok: false,
            manifestPath: absManifest,
            reason: 'unknown-format',
            failedPath: absManifest,
            detail: error instanceof Error ? error.message : String(error),
        };
    }

    const dependencies: ManifestDependencyHash[] = [];
    const readRuntimeDeps = (
        rtManifest: RuntimeManifest,
        rtBaseDir: string,
    ): { ok: true } | Extract<ManifestDependencyHashesResult, { ok: false }> => {
        for (const dep of runtimeManifestDependencies(rtManifest)) {
            const depAbs = path.resolve(rtBaseDir, dep.path);
            const depRead = readFileCapped(depAbs, maxBytes, dep.sha256);
            if (!depRead.ok) {
                return {
                    ok: false,
                    manifestPath: absManifest,
                    reason: depRead.reason,
                    failedPath: depAbs,
                    detail: depRead.detail,
                };
            }
            dependencies.push({
                kind: dep.kind,
                path: dep.path,
                resolvedPath: depAbs,
                sha256: depRead.sha256,
                bytes: depRead.bytes,
            });
        }
        return { ok: true };
    };

    const baseDir = path.dirname(absManifest);
    if (normalized.kind === 'runtime') {
        const res = readRuntimeDeps(normalized.manifest, baseDir);
        if (!res.ok) return res;
        return {
            ok: true,
            manifestPath: absManifest,
            manifestKind: 'runtime',
            manifestSha256: manifestRead.sha256,
            dependencies,
        };
    }

    for (const entry of normalized.manifest.inputs) {
        const entryAbs = path.resolve(baseDir, entry.path);
        const entryRead = readFileCapped(entryAbs, maxBytes, entry.sha256);
        if (!entryRead.ok) {
            return {
                ok: false,
                manifestPath: absManifest,
                reason: entryRead.reason,
                failedPath: entryAbs,
                detail: entryRead.detail,
            };
        }
        dependencies.push({
            kind: entry.kind,
            path: entry.path,
            resolvedPath: entryAbs,
            sha256: entryRead.sha256,
            bytes: entryRead.bytes,
        });
        if (entry.kind === 'runtime' || entry.kind === 'runtime-manifest') {
            let rtManifest: RuntimeManifest;
            try {
                rtManifest = validateRuntimeManifest(JSON.parse(entryRead.buffer.toString('utf8')));
            } catch (error) {
                return {
                    ok: false,
                    manifestPath: absManifest,
                    reason: 'unknown-format',
                    failedPath: entryAbs,
                    detail: error instanceof Error ? error.message : String(error),
                };
            }
            const res = readRuntimeDeps(rtManifest, path.dirname(entryAbs));
            if (!res.ok) return res;
        }
    }

    return {
        ok: true,
        manifestPath: absManifest,
        manifestKind: 'inputs',
        manifestSha256: manifestRead.sha256,
        dependencies,
    };
}

function loadRuntimeManifestObject(
    manifest: RuntimeManifest,
    baseDir: string,
    manifestPath: string,
    context?: CaptureContext,
    declaredRevision?: string,
    embeddedRevision: string | undefined = manifest.revision,
): ConnectorResult<RuntimeInputFacts> {
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;
    const revision = compareRevisions({
        expectedRevision: context?.headRevision,
        declaredRevision,
        embeddedRevision,
        expectedSide: context?.revisionSide,
    });
    const cpuPath = path.resolve(baseDir, manifest.cpuProfilePath);
    const cpuRead = readFileCapped(cpuPath, cap, manifest.cpuProfileSha256);
    if (!cpuRead.ok) {
        const failed = makeFailedConnectorResult<RuntimeInputFacts>({
            connectorId: 'runtime',
            kind: 'cpuprofile',
            path: manifest.cpuProfilePath,
            presence: presenceFromReason(cpuRead.reason),
            schema: schemaFromReason(cpuRead.reason),
            reason: cpuRead.reason,
            impact: 'Runtime view has no CPU profile data.',
            detail: cpuRead.detail,
            bytes: cpuRead.bytes,
            expectedRevision: context?.headRevision,
            actualRevision: embeddedRevision ?? declaredRevision,
            expectedSide: context?.revisionSide,
        });
        failed.checks.revision = revision;
        failed.statusLines = buildConnectorStatusLines(failed.checks);
        enforceRevisionMatch('runtime', failed.checks.revision, context?.allowRevisionMismatch);
        return failed;
    }

    let coverageRaw: Buffer | undefined;
    let coverageBytes: number | undefined;
    let coverageMissingReason: MissingInputReason | undefined;
    if (manifest.coveragePath) {
        const covPath = path.resolve(baseDir, manifest.coveragePath);
        const covRead = readFileCapped(covPath, cap, manifest.coverageSha256);
        if (covRead.ok) {
            coverageRaw = covRead.buffer;
            coverageBytes = covRead.bytes;
        } else {
            coverageMissingReason = covRead.reason;
            coverageBytes = covRead.bytes;
        }
    }

    const bundles: RuntimeBundleRawInput[] = manifest.bundles.map((b) => {
        const bundleAbs = path.resolve(baseDir, b.bundlePath);
        const bRead = readFileCapped(bundleAbs, cap, b.sha256);
        let sourceMapRaw: Buffer | undefined;
        let sourceMapBytes: number | undefined;
        let sourceMapMissingReason: MissingInputReason | undefined;
        if (b.sourceMapPath) {
            const smAbs = path.resolve(baseDir, b.sourceMapPath);
            const smRead = readFileCapped(smAbs, cap, b.sourceMapSha256);
            if (smRead.ok) {
                sourceMapRaw = smRead.buffer;
                sourceMapBytes = smRead.bytes;
            } else {
                sourceMapMissingReason = smRead.reason;
                sourceMapBytes = smRead.bytes;
            }
        } else {
            sourceMapMissingReason = 'missing';
        }
        return {
            bundlePath: b.bundlePath,
            ...(b.sourceMapPath ? { sourceMapPath: b.sourceMapPath } : {}),
            ...(bRead.ok
                ? { bundleRaw: bRead.buffer, bundleBytes: bRead.bytes }
                : { bundleMissingReason: bRead.reason, bundleBytes: bRead.bytes }),
            ...(sourceMapRaw !== undefined
                ? { sourceMapRaw, sourceMapBytes }
                : { sourceMapMissingReason, sourceMapBytes }),
        };
    });

    const result = parseRuntimeInputs(
        {
            manifest,
            manifestPath,
            cpuProfileRaw: cpuRead.buffer,
            cpuProfileBytes: cpuRead.bytes,
            ...(coverageRaw !== undefined ? { coverageRaw, coverageBytes } : { coverageMissingReason, coverageBytes }),
            bundles,
        },
        context,
    );
    result.checks.revision = revision;
    result.statusLines = buildConnectorStatusLines(result.checks);
    enforceRevisionMatch('runtime', result.checks.revision, context?.allowRevisionMismatch);
    return result;
}

// @topic external-input-connectors
export interface LoadedInputsBundle {
    manifestPath: string;
    /** Absolute directory of the effective runtime manifest (differs from `manifestPath` when nested). */
    runtimeManifestDir?: string;
    revision?: string;
    results: ConnectorResult[];
    runtime?: ConnectorResult<RuntimeInputFacts>;
    coverage?: ConnectorResult<CoverageInput>;
    history?: ConnectorResult<HistoryData>;
    diagrams: ConnectorResult<AuthoredDiagramInputFacts>[];
    testResults: ConnectorResult<TestResultsFacts>[];
    spans?: ConnectorResult<TraceSpansFacts>;
    gates: ConnectorResult<GatesFacts>[];
    gpuFrame: ConnectorResult<GpuFrameFacts>[];
}

interface TestMappingPayload {
    perTestFiles?: Record<string, string[]>;
    perTestIstanbul?: Record<string, Record<string, IstanbulFileCoverage>>;
    perTestV8?: Record<string, V8ScriptCoverage[]>;
}

function assignBundleResult(bundle: LoadedInputsBundle, connectorId: string, result: ConnectorResult): void {
    bundle.results.push(result);
    if (connectorId === 'runtime') {
        bundle.runtime = result as ConnectorResult<RuntimeInputFacts>;
    } else if (connectorId === 'istanbul-coverage') {
        bundle.coverage = result as ConnectorResult<CoverageInput>;
    } else if (connectorId === 'git-history') {
        bundle.history = result as ConnectorResult<HistoryData>;
    } else if (connectorId === 'authored-diagrams') {
        bundle.diagrams.push(result as ConnectorResult<AuthoredDiagramInputFacts>);
    } else if (connectorId === 'test-results') {
        bundle.testResults.push(result as ConnectorResult<TestResultsFacts>);
    } else if (connectorId === 'trace-spans') {
        bundle.spans = result as ConnectorResult<TraceSpansFacts>;
    } else if (connectorId === 'gates') {
        bundle.gates.push(result as ConnectorResult<GatesFacts>);
    } else if (connectorId === 'gpu-frame') {
        bundle.gpuFrame.push(result as ConnectorResult<GpuFrameFacts>);
    }
}

// @topic external-input-connectors
export function loadInputsFromManifest(manifestPath: string, context?: CaptureContext): LoadedInputsBundle {
    const absPath = path.resolve(manifestPath);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;
    const read = readFileCapped(absPath, cap);
    if (!read.ok) {
        throw new Error(`Could not read manifest ${manifestPath}: ${read.detail}`);
    }

    const parsedJson = JSON.parse(read.buffer.toString('utf8')) as unknown;
    const normalized = parseManifest(parsedJson);

    if (normalized.kind === 'runtime') {
        const runtimeDir = path.dirname(absPath);
        const runtime = loadRuntimeManifestObject(normalized.manifest, runtimeDir, slash(manifestPath), context);
        return {
            manifestPath: slash(manifestPath),
            runtimeManifestDir: runtimeDir,
            revision: normalized.manifest.revision,
            results: [runtime],
            runtime,
            diagrams: [],
            testResults: [],
            gates: [],
            gpuFrame: [],
        };
    }

    const manifest = normalized.manifest;
    const baseDir = path.dirname(absPath);
    const bundle: LoadedInputsBundle = {
        manifestPath: slash(manifestPath),
        revision: manifest.revision,
        results: [],
        diagrams: [],
        testResults: [],
        gates: [],
        gpuFrame: [],
    };

    const testMapPayloads: TestMappingPayload = {};
    const testMapCompanions: CompanionCheck[] = [];
    for (const entry of manifest.inputs) {
        if (entry.kind !== 'test-file-coverage') continue;
        const entryAbs = path.resolve(baseDir, entry.path);
        const entryRead = readFileCapped(entryAbs, cap, entry.sha256);
        if (!entryRead.ok) {
            throw new Error(`Could not read ${entry.kind} (${entry.path}): ${entryRead.detail}`);
        }
        const mapJson = JSON.parse(entryRead.buffer.toString('utf8')) as Record<string, unknown>;
        const embeddedRev = typeof mapJson.revision === 'string' ? mapJson.revision : undefined;
        const companionRev = compareRevisions({
            expectedRevision: context?.headRevision,
            declaredRevision: entry.revision ?? manifest.revision,
            embeddedRevision: embeddedRev,
            expectedSide: context?.revisionSide,
        });
        enforceRevisionMatch('test-file-coverage', companionRev, context?.allowRevisionMismatch);
        testMapCompanions.push({
            kind: entry.kind,
            path: entry.path,
            bytes: entryRead.bytes,
            revision: companionRev,
        });
        if (mapJson.perTestFiles && typeof mapJson.perTestFiles === 'object') {
            testMapPayloads.perTestFiles = {
                ...testMapPayloads.perTestFiles,
                ...(mapJson.perTestFiles as Record<string, string[]>),
            };
        }
        if (mapJson.perTestIstanbul && typeof mapJson.perTestIstanbul === 'object') {
            testMapPayloads.perTestIstanbul = {
                ...testMapPayloads.perTestIstanbul,
                ...(mapJson.perTestIstanbul as Record<string, Record<string, IstanbulFileCoverage>>),
            };
        }
        if (mapJson.perTestV8 && typeof mapJson.perTestV8 === 'object') {
            testMapPayloads.perTestV8 = {
                ...testMapPayloads.perTestV8,
                ...(mapJson.perTestV8 as Record<string, V8ScriptCoverage[]>),
            };
        }
    }

    const hasRuntimeManifest = manifest.inputs.some((e) => e.kind === 'runtime' || e.kind === 'runtime-manifest');
    const synthesizedRuntimeEntry = !hasRuntimeManifest
        ? manifest.inputs.find((e) => e.kind === 'cpuprofile')
        : undefined;
    if (synthesizedRuntimeEntry) {
        const flatRuntimeCompanions: CompanionCheck[] = [];
        for (const e of manifest.inputs) {
            if (e.kind !== 'cpuprofile' && e.kind !== 'v8-coverage' && e.kind !== 'bundle' && e.kind !== 'source-map') {
                continue;
            }
            const rev = compareRevisions({
                expectedRevision: context?.headRevision,
                declaredRevision: e.revision ?? manifest.revision,
                expectedSide: context?.revisionSide,
            });
            enforceRevisionMatch('runtime', rev, context?.allowRevisionMismatch);
            if (e !== synthesizedRuntimeEntry) {
                flatRuntimeCompanions.push({ kind: e.kind, path: e.path, revision: rev });
            }
        }
        const covEntry = manifest.inputs.find((e) => e.kind === 'v8-coverage');
        const mapByBundle = new Map<string, { path: string; sha256: string }>();
        for (const e of manifest.inputs) {
            if (e.kind === 'source-map' && e.path.endsWith('.map')) {
                mapByBundle.set(e.path.slice(0, -4), { path: e.path, sha256: e.sha256 });
            }
        }
        const bundles = manifest.inputs
            .filter((e) => e.kind === 'bundle')
            .map((e) => {
                const sm = mapByBundle.get(e.path);
                return {
                    bundlePath: e.path,
                    sha256: e.sha256,
                    ...(sm ? { sourceMapPath: sm.path, sourceMapSha256: sm.sha256 } : {}),
                };
            });
        const rtRevision = synthesizedRuntimeEntry.revision ?? manifest.revision;
        const rtCommand = synthesizedRuntimeEntry.command ?? manifest.command;
        const rtToolVersions = mergeToolVersions(manifest.toolVersions, synthesizedRuntimeEntry.toolVersions);
        const rtCreatedAt = synthesizedRuntimeEntry.createdAt ?? manifest.createdAt;
        const rtManifest = validateRuntimeManifest({
            schemaVersion: 1,
            ...(rtRevision ? { revision: rtRevision } : {}),
            cpuProfilePath: synthesizedRuntimeEntry.path,
            cpuProfileSha256: synthesizedRuntimeEntry.sha256,
            ...(covEntry ? { coveragePath: covEntry.path, coverageSha256: covEntry.sha256 } : {}),
            bundles,
            ...(rtCommand !== undefined ? { command: rtCommand } : {}),
            ...(rtToolVersions !== undefined ? { toolVersions: rtToolVersions } : {}),
            ...(rtCreatedAt !== undefined ? { createdAt: rtCreatedAt } : {}),
        });
        bundle.runtimeManifestDir = baseDir;
        const rtResult = loadRuntimeManifestObject(
            rtManifest,
            baseDir,
            slash(manifestPath),
            context,
            rtRevision,
            undefined,
        );
        applyCompanionRevisionChecks(rtResult, flatRuntimeCompanions, false);
        assignBundleResult(bundle, 'runtime', rtResult);
    }

    for (const entry of manifest.inputs) {
        if (entry.kind === 'test-file-coverage') continue;
        if (
            synthesizedRuntimeEntry &&
            (entry.kind === 'cpuprofile' ||
                entry.kind === 'v8-coverage' ||
                entry.kind === 'bundle' ||
                entry.kind === 'source-map')
        ) {
            continue;
        }
        const connector = findConnectorForKind(entry.kind);
        if (!connector) {
            throw new Error(`Unknown input kind ${entry.kind} in ${manifestPath}`);
        }
        const entryRevision = entry.revision ?? manifest.revision;
        const entryAbs = path.resolve(baseDir, entry.path);
        const entryRead = readFileCapped(entryAbs, cap, entry.sha256);

        if (!entryRead.ok) {
            const failed = makeFailedConnectorResult({
                connectorId: connector.id,
                kind: entry.kind,
                path: entry.path,
                suite: entry.suite,
                presence: presenceFromReason(entryRead.reason),
                schema: schemaFromReason(entryRead.reason),
                reason: entryRead.reason,
                impact: `${connector.id} input (${entry.path}) could not be loaded: ${entryRead.detail}`,
                detail: entryRead.detail,
                bytes: entryRead.bytes,
                expectedRevision: context?.headRevision,
                actualRevision: entryRevision,
                expectedSide: context?.revisionSide,
            });
            enforceRevisionMatch(connector.id, failed.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, connector.id, failed);
            continue;
        }

        if (connector.id === 'runtime') {
            bundle.runtimeManifestDir = path.dirname(entryAbs);
            let rtJson: RuntimeManifest;
            try {
                rtJson = validateRuntimeManifest(JSON.parse(entryRead.buffer.toString('utf8')));
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                const failed = makeFailedConnectorResult<RuntimeInputFacts>({
                    connectorId: 'runtime',
                    kind: entry.kind,
                    path: entry.path,
                    presence: 'present',
                    schema: 'unknown-format',
                    reason: 'unknown-format',
                    impact: `Runtime manifest (${entry.path}) is invalid: ${detail}`,
                    detail,
                    bytes: entryRead.bytes,
                    expectedRevision: context?.headRevision,
                    actualRevision: entryRevision,
                    expectedSide: context?.revisionSide,
                });
                enforceRevisionMatch('runtime', failed.checks.revision, context?.allowRevisionMismatch);
                assignBundleResult(bundle, 'runtime', failed);
                continue;
            }
            const entryCommand = entry.command ?? manifest.command;
            const entryToolVersions = mergeToolVersions(manifest.toolVersions, entry.toolVersions);
            const entryCreatedAt = entry.createdAt ?? manifest.createdAt;
            const mergedToolVersions = mergeToolVersions(entryToolVersions, rtJson.toolVersions);
            const rtManifest: RuntimeManifest = {
                ...rtJson,
                ...(!rtJson.revision && entryRevision ? { revision: entryRevision } : {}),
                ...(rtJson.command === undefined && entryCommand !== undefined ? { command: entryCommand } : {}),
                ...(mergedToolVersions !== undefined ? { toolVersions: mergedToolVersions } : {}),
                ...(rtJson.createdAt === undefined && entryCreatedAt !== undefined
                    ? { createdAt: entryCreatedAt }
                    : {}),
            };
            const rtResult = loadRuntimeManifestObject(
                rtManifest,
                path.dirname(entryAbs),
                entry.path,
                context,
                entryRevision,
                rtJson.revision,
            );
            assignBundleResult(bundle, 'runtime', rtResult);
        } else if (connector.id === 'istanbul-coverage') {
            const covRes = parseIstanbulCoverage(
                {
                    raw: entryRead.buffer,
                    sourcePath: entry.path,
                    ...(entryRevision ? { revision: entryRevision } : {}),
                },
                context,
            );
            enforceRevisionMatch('istanbul-coverage', covRes.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, 'istanbul-coverage', covRes);
        } else if (connector.id === 'git-history') {
            const histRes = parseGitHistory(
                {
                    raw: entryRead.buffer,
                    sourcePath: entry.path,
                    ...(entryRevision ? { revision: entryRevision } : {}),
                },
                context,
            );
            enforceRevisionMatch('git-history', histRes.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, 'git-history', histRes);
        } else if (connector.id === 'authored-diagrams') {
            const diagRes = parseAuthoredDiagram(
                {
                    path: entry.path,
                    raw: entryRead.buffer,
                    origin: 'local',
                    ...(entryRevision ? { revision: entryRevision } : {}),
                },
                context,
            );
            enforceRevisionMatch('authored-diagrams', diagRes.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, 'authored-diagrams', diagRes);
        } else if (connector.id === 'test-results') {
            const rawInput: TestResultsRawInput = {
                raw: entryRead.buffer,
                sourcePath: entry.path,
                ...(entry.suite ? { suite: entry.suite } : {}),
                ...(entryRevision ? { revision: entryRevision } : {}),
                ...testMapPayloads,
            };
            const testRes = parseTestResults(rawInput, context);
            applyCompanionRevisionChecks(testRes, testMapCompanions, true);
            enforceRevisionMatch('test-results', testRes.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, 'test-results', testRes);
        } else if (connector.id === 'trace-spans') {
            const spansRes = parseTraceSpans(
                {
                    raw: entryRead.buffer,
                    sourcePath: entry.path,
                    ...(entryRevision ? { revision: entryRevision } : {}),
                },
                context,
            );
            enforceRevisionMatch('trace-spans', spansRes.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, 'trace-spans', spansRes);
        } else if (connector.id === 'gates') {
            const gatesRes = parseGates(
                {
                    raw: entryRead.buffer,
                    sourcePath: entry.path,
                    ...(entry.suite ? { suite: entry.suite } : {}),
                    ...(entryRevision ? { revision: entryRevision } : {}),
                },
                context,
            );
            enforceRevisionMatch('gates', gatesRes.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, 'gates', gatesRes);
        } else if (connector.id === 'gpu-frame') {
            const gpuFrameRes = parseGpuFrame(
                {
                    raw: entryRead.buffer,
                    sourcePath: entry.path,
                    ...(entryRevision ? { revision: entryRevision } : {}),
                },
                context,
            );
            enforceRevisionMatch('gpu-frame', gpuFrameRes.checks.revision, context?.allowRevisionMismatch);
            assignBundleResult(bundle, 'gpu-frame', gpuFrameRes);
        }
    }

    return bundle;
}

// @topic mermaid-diagram-checking
export function readLocalLinksConnectors(
    filePaths: readonly string[],
    context?: CaptureContext,
): { links: LinksSource[]; results: ConnectorResult<AuthoredDiagramInputFacts>[] } {
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;
    const links: LinksSource[] = [];
    const results: ConnectorResult<AuthoredDiagramInputFacts>[] = [];
    for (const file of filePaths) {
        const read = readFileCapped(path.resolve(file), cap);
        if (!read.ok) {
            throw new Error(`Could not read links file ${file}: ${read.detail}`);
        }
        const res = parseAuthoredDiagram({ path: slash(file), raw: read.buffer, origin: 'local' }, context);
        results.push(res);
        if (!res.facts || res.checks.schema !== 'accepted') {
            const detail = res.checks.inputs[0]?.detail ?? res.statusLines.join(' ');
            throw new Error(`Invalid links file ${file}: ${detail}`);
        }
        links.push(res.facts.linksSource);
    }
    return { links, results };
}

// @topic schema-validation
export function readLocalFlowsFile(
    filePath: string,
): { ok: true; flows: AuthoredFlowsDocument } | { ok: false; path: string; error: string } {
    const sourcePath = slash(filePath);
    const read = readFileCapped(path.resolve(filePath), FLOWS_MAX_INPUT_BYTES);
    if (!read.ok) {
        return { ok: false, path: sourcePath, error: read.detail };
    }
    try {
        return { ok: true, flows: parseAuthoredFlows(read.buffer, sourcePath) };
    } catch (error) {
        return {
            ok: false,
            path: sourcePath,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
