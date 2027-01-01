// @feature runtime-profile-attribution

import {
    assertLoadedConnectorsAccepted,
    revisionsAgree,
    SOFT_FAIL_MEASURED_CONNECTORS,
    type CaptureContext,
} from '../connectors/checks';
import type { ConnectorResult } from '../connectors/model';
import { resolveSourceMapLocation, type RuntimeInputFacts } from '../connectors/runtime';
import { validateConnectorResult } from '../connectors/validate';
import type { ReviewViewsData } from '../review/model';
import { folderOf } from '../workspace/folders';
import { buildRuntimeDelta, type CompareRuntimeInput } from './delta';
import { analyzeRuntimeProfile, buildRuntimeGraphContext, matchScriptUrl } from './facts';
import type {
    RuntimeAncestryStatus,
    RuntimeBundleSpec,
    RuntimeDeltaFacts,
    RuntimeDeltaThreshold,
    RuntimeFacts,
    SourceMapLookup,
} from './model';
import { validateRuntimeFacts } from './validate';

// @topic source-map-runtime
export interface RuntimeJoinOptions {
    sourceRoot?: string;
    folderDepth?: number;
    side?: 'head' | 'base';
}

// @topic source-map-runtime
/** Builds a `CaptureContext` for either `'head'` or `'base'` directly from a `ReviewViewsData` report. */
export function buildReportCaptureContext(
    data: ReviewViewsData,
    allowRevisionMismatch: boolean,
    side: 'head' | 'base' = 'head',
    maxFileBytes?: number,
): CaptureContext {
    const isBase = side === 'base';
    const headRevision = isBase ? data.review.base.revision : (data.review.head.revision ?? data.history?.head);
    const capturedPaths = data.artifacts
        .filter((a) => (isBase ? a.before !== undefined : a.after !== undefined))
        .map((a) => (isBase ? (a.previousPath ?? a.path) : a.path));
    const capturedLineCounts: Record<string, number> = {};
    for (const node of data.review.nodes) {
        const sideNode = isBase ? node.before : node.after;
        if (node.kind === 'file' && sideNode?.location.endLine) {
            capturedLineCounts[sideNode.file] = sideNode.location.endLine;
        }
    }
    const sources = isBase ? data.review.sources?.base : data.review.sources?.head;
    const hasCapturedFiles = Boolean(sources && Object.keys(sources).length > 0);
    const capturedHashes: Record<string, string> = {};
    for (const f of data.review.files) {
        const info = isBase ? f.before : f.after;
        if (info?.hash) capturedHashes[info.path] = info.hash;
    }
    const hasCapturedHashes = Object.keys(capturedHashes).length > 0;
    return {
        ...(headRevision ? { headRevision } : {}),
        ...(isBase ? { revisionSide: 'base' as const } : {}),
        ...(hasCapturedFiles ? { capturedFiles: sources } : {}),
        ...(hasCapturedHashes ? { capturedHashes } : {}),
        capturedPaths,
        capturedLineCounts,
        allowRevisionMismatch,
        ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
    };
}

// @topic source-map-runtime
/** Connector results the host read from one input manifest under a given capture context. */
export interface LoadedRuntimeInputs {
    results: readonly ConnectorResult[];
    runtime?: ConnectorResult<RuntimeInputFacts>;
}

// @topic source-map-runtime
/** A base-side runtime manifest the host reads on request, once per capture context the join needs. */
export interface BaseRuntimeSource {
    manifestPath: string;
    /** Absolute directory of the manifest; its prefix is stripped from base frame paths. */
    manifestDir: string;
    read: (context: CaptureContext) => LoadedRuntimeInputs;
}

/**
 * Reads the base manifest against the report's base side. A base profile that explicitly targets the
 * head revision (allowed mismatch) is re-read against the head side, keeping the original base-revision
 * mismatch check and status line.
 */
function loadBaseRuntime(
    source: BaseRuntimeSource,
    report: ReviewViewsData,
    allowRevisionMismatch: boolean,
    maxFileBytes?: number,
): ConnectorResult<RuntimeInputFacts> {
    const loaded = source.read(buildReportCaptureContext(report, allowRevisionMismatch, 'base', maxFileBytes));
    assertLoadedConnectorsAccepted(loaded.results, SOFT_FAIL_MEASURED_CONNECTORS);
    const runtime = loaded.runtime;
    if (!runtime?.facts) {
        throw new Error(`Base manifest ${source.manifestPath} has no runtime input.`);
    }
    if (
        allowRevisionMismatch &&
        runtime.checks.revision.status === 'mismatch' &&
        runtime.facts.manifest.revision &&
        report.review.head.revision &&
        revisionsAgree(runtime.facts.manifest.revision, report.review.head.revision)
    ) {
        const origStatus = runtime.statusLines[0];
        const headRuntime = source.read(buildReportCaptureContext(report, true, 'head', maxFileBytes)).runtime;
        if (headRuntime?.facts) {
            headRuntime.checks.revision = runtime.checks.revision;
            if (origStatus && headRuntime.statusLines[0]?.startsWith('Revision:')) {
                headRuntime.statusLines[0] = origStatus;
            }
            return headRuntime;
        }
    }
    return runtime;
}

// @topic source-map-runtime
/**
 * Converts a `runtime` connector result (`RuntimeInputFacts`) into pure `RuntimeFacts`
 * joined against the captured review graph for either `'head'` (default) or `'base'`.
 */
export function runtimeFactsFromConnectorResult(
    rtResult: ConnectorResult<RuntimeInputFacts>,
    report: ReviewViewsData,
    options: RuntimeJoinOptions = {},
): ConnectorResult<RuntimeFacts> {
    if (!rtResult.facts) {
        return validateConnectorResult(
            {
                schemaVersion: 1,
                connectorId: rtResult.connectorId,
                facts: null,
                checks: rtResult.checks,
                statusLines: rtResult.statusLines,
            },
            validateRuntimeFacts,
        );
    }

    const folderDepth = options.folderDepth ?? 2;
    const side = options.side ?? 'head';
    const graph = buildRuntimeGraphContext(
        report,
        folderDepth,
        (file) => folderOf(file, report, folderDepth),
        side,
        (file) => folderOf(file, report, folderDepth + 1),
    );
    const rtFacts = rtResult.facts;
    const sourceRoot = options.sourceRoot ?? rtFacts.manifest.sourceRoot;

    const parsedBundles = rtFacts.bundles.map((b) => ({
        url: b.bundlePath,
        hasSourceMap: Boolean(b.sourceMap),
        ...(b.bundleText !== undefined ? { text: b.bundleText } : {}),
        sourceMap: b.sourceMap,
    }));
    const bundles: RuntimeBundleSpec[] = parsedBundles.map(({ url, hasSourceMap, text }) => ({
        url,
        hasSourceMap,
        ...(text !== undefined ? { text } : {}),
    }));

    const sourceMapLookup: SourceMapLookup = (scriptUrl, line0, column0) => {
        const bundle = matchScriptUrl(scriptUrl, parsedBundles);
        if (!bundle?.sourceMap) return null;
        const loc = resolveSourceMapLocation(bundle.sourceMap, line0, column0);
        if (!loc) return null;
        return {
            originalSource: loc.source,
            originalLine: loc.line - 1,
            originalColumn: loc.column,
        };
    };

    const chromeVersion = rtFacts.manifest.toolVersions?.chrome?.trim();
    const facts = analyzeRuntimeProfile({
        cpuProfile: {
            ...rtFacts.cpuProfile,
            timeDeltas: rtFacts.cpuProfile.timeDeltas ?? [],
        },
        ...(rtFacts.v8Coverage ? { coverage: { result: rtFacts.v8Coverage } } : {}),
        bundles,
        sourceMapLookup,
        graph,
        sourceRoot,
        profileRevision: rtFacts.manifest.revision,
        ...(rtFacts.manifest.command ? { command: rtFacts.manifest.command } : {}),
        ...(chromeVersion ? { chromeVersion } : {}),
        folderDepth,
        statusLines: rtResult.statusLines,
    });

    return validateConnectorResult(
        {
            schemaVersion: 1,
            connectorId: rtResult.connectorId,
            facts,
            checks: rtResult.checks,
            statusLines: facts.statusLines,
        },
        validateRuntimeFacts,
    );
}

// @topic source-map-runtime
export function inferAncestryFromReport(
    report: ReviewViewsData,
    baseRevision?: string,
    headRevision?: string,
): RuntimeAncestryStatus {
    if (!baseRevision || !headRevision) return 'unchecked';
    if (revisionsAgree(baseRevision, headRevision)) return 'ancestor';
    const events = report.history?.events;
    if (events?.length && report.history) {
        const baseMatch = revisionsAgree(report.history.base, baseRevision);
        const headMatch = revisionsAgree(report.history.head, headRevision);
        if (baseMatch && headMatch) return 'ancestor';
        if (revisionsAgree(report.history.base, headRevision) && revisionsAgree(report.history.head, baseRevision)) {
            return 'not-ancestor';
        }
    }
    return 'unchecked';
}

// @topic source-map-runtime
export interface BuildRuntimeDeltaOptions {
    report: ReviewViewsData;
    headRuntime: ConnectorResult<RuntimeInputFacts>;
    baseRuntime?: ConnectorResult<RuntimeInputFacts>;
    /** Absolute manifest directories; their prefixes are stripped from frame paths. */
    headManifestDir?: string;
    baseManifestDir?: string;
    ancestry?: RuntimeAncestryStatus;
    threshold?: Partial<RuntimeDeltaThreshold>;
    folderDepth?: number;
    sourceRoot?: string;
}

// @topic source-map-runtime
/** Builds validated `RuntimeDeltaFacts` from loaded head (and optional base) runtime connector results. */
export function buildRuntimeDeltaFromConnectorResults(opts: BuildRuntimeDeltaOptions): RuntimeDeltaFacts {
    const headFactsRes = runtimeFactsFromConnectorResult(opts.headRuntime, opts.report, {
        folderDepth: opts.folderDepth,
        sourceRoot: opts.sourceRoot,
        side: 'head',
    });
    if (!headFactsRes.facts) {
        throw new Error(headFactsRes.statusLines.join(' ') || 'Head runtime connector returned no facts.');
    }

    if (!opts.baseRuntime) {
        return buildRuntimeDelta({
            head: headFactsRes.facts,
            ...(opts.threshold ? { threshold: opts.threshold } : {}),
        });
    }

    const baseRev = opts.baseRuntime.facts?.manifest.revision;
    const headRev = opts.headRuntime.facts?.manifest.revision;
    const baseMatchesHeadOnly = Boolean(
        baseRev &&
        opts.report.review.head.revision &&
        revisionsAgree(baseRev, opts.report.review.head.revision) &&
        (!opts.report.review.base.revision || !revisionsAgree(baseRev, opts.report.review.base.revision)),
    );
    const baseFactsRes = runtimeFactsFromConnectorResult(opts.baseRuntime, opts.report, {
        folderDepth: opts.folderDepth,
        sourceRoot: opts.sourceRoot,
        side: baseMatchesHeadOnly ? 'head' : 'base',
    });
    if (!baseFactsRes.facts) {
        throw new Error(baseFactsRes.statusLines.join(' ') || 'Base runtime connector returned no facts.');
    }

    const ancestry = opts.ancestry ?? inferAncestryFromReport(opts.report, baseRev, headRev);
    const input: CompareRuntimeInput = {
        head: headFactsRes.facts,
        base: baseFactsRes.facts,
        ancestry,
        baseStripPaths: opts.baseManifestDir ? [opts.baseManifestDir] : [],
        headStripPaths: opts.headManifestDir ? [opts.headManifestDir] : [],
        baseSourceRoot: opts.sourceRoot ?? opts.baseRuntime.facts?.manifest.sourceRoot,
        headSourceRoot: opts.sourceRoot ?? opts.headRuntime.facts?.manifest.sourceRoot,
        ...(opts.threshold ? { threshold: opts.threshold } : {}),
    };
    return buildRuntimeDelta(input);
}

// @topic source-map-runtime
/** Head runtime input the host already read and accepted, plus optional base manifest and Git ancestry. */
export interface RuntimeAttachInputs {
    head: ConnectorResult<RuntimeInputFacts>;
    headManifestDir?: string;
    base?: BaseRuntimeSource;
    allowRevisionMismatch: boolean;
    /**
     * Host ancestry check for the base and head profile revisions (each `undefined` when its manifest
     * declares none). Without it, ancestry is inferred from the report's history.
     */
    checkAncestry?: (baseRevision?: string, headRevision?: string) => RuntimeAncestryStatus | undefined;
}

// @topic source-map-runtime
/** Joins runtime input against the report and sets `runtime` and `runtimeDelta` on it. */
export function attachRuntime(data: ReviewViewsData, inputs: RuntimeAttachInputs): void {
    const headFacts = inputs.head.facts;
    if (!headFacts) return;
    const runtime = runtimeFactsFromConnectorResult(inputs.head, data);
    if (runtime.facts) data.runtime = runtime.facts;
    const baseRuntime = inputs.base ? loadBaseRuntime(inputs.base, data, inputs.allowRevisionMismatch) : undefined;
    const ancestry = baseRuntime?.facts
        ? inputs.checkAncestry?.(baseRuntime.facts.manifest.revision, headFacts.manifest.revision)
        : undefined;
    data.runtimeDelta = buildRuntimeDeltaFromConnectorResults({
        report: data,
        headRuntime: inputs.head,
        ...(baseRuntime ? { baseRuntime } : {}),
        ...(inputs.headManifestDir ? { headManifestDir: inputs.headManifestDir } : {}),
        ...(inputs.base ? { baseManifestDir: inputs.base.manifestDir } : {}),
        ...(ancestry ? { ancestry } : {}),
    });
}
