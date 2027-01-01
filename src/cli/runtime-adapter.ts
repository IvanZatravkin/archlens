// @feature runtime-profile-attribution

import path from 'node:path';
import { revisionsAgree, type CaptureContext } from '../connectors/checks';
import { loadInputsFromManifest } from '../connectors/host';
import type { ConnectorResult } from '../connectors/model';
import { buildRuntimeDelta } from '../runtime/delta';
import { buildRuntimeGraphContext } from '../runtime/facts';
import { inferAncestryFromReport, runtimeFactsFromConnectorResult } from '../runtime/join';
import type {
    RuntimeAncestryStatus,
    RuntimeCapturedGraph,
    RuntimeDeltaFacts,
    RuntimeDeltaThreshold,
    RuntimeFacts,
} from '../runtime/model';
import type { ReviewViewsData } from '../review/model';
import { folderOf } from '../workspace/folders';

// @topic [external-input-connectors, source-map-runtime]
export interface ReadRuntimeAdapterOptions {
    sourceRoot?: string;
    allowRevisionMismatch?: boolean;
    folderDepth?: number;
    maxFileBytes?: number;
    side?: 'head' | 'base';
}

function captureContextForGraph(
    graph: RuntimeCapturedGraph,
    allowRevisionMismatch: boolean,
    maxFileBytes?: number,
    revisionSide: 'head' | 'base' = 'head',
): CaptureContext {
    const headSources = graph.sourcesHead;
    const hasCapturedFiles = Boolean(headSources && Object.keys(headSources).length > 0);
    const hasCapturedHashes = Boolean(graph.fileHashes && Object.keys(graph.fileHashes).length > 0);
    return {
        ...(graph.headRevision ? { headRevision: graph.headRevision } : {}),
        ...(revisionSide === 'base' ? { revisionSide: 'base' as const } : {}),
        ...(hasCapturedFiles ? { capturedFiles: headSources } : {}),
        ...(hasCapturedHashes ? { capturedHashes: graph.fileHashes } : {}),
        capturedPaths: [...graph.capturedFiles],
        allowRevisionMismatch,
        ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
    };
}

// @topic [external-input-connectors, source-map-runtime]
/**
 * Host adapter reading a `runtime.json` or `archlens-inputs.json` manifest through `src/connectors/`
 * and producing `ConnectorResult<RuntimeFacts>`.
 */
export function readRuntimeConnectorResult(
    manifestPath: string,
    report: ReviewViewsData,
    options: ReadRuntimeAdapterOptions = {},
): ConnectorResult<RuntimeFacts> {
    const folderDepth = options.folderDepth ?? 2;
    const side = options.side ?? 'head';
    const allowMismatch = Boolean(options.allowRevisionMismatch);
    const graph = buildRuntimeGraphContext(
        report,
        folderDepth,
        (file) => folderOf(file, report, folderDepth),
        side,
        (file) => folderOf(file, report, folderDepth + 1),
    );
    const loaded = loadInputsFromManifest(
        manifestPath,
        captureContextForGraph(graph, allowMismatch, options.maxFileBytes, side),
    );
    if (!loaded.runtime) {
        throw new Error(`Manifest ${manifestPath} has no runtime input.`);
    }
    let runtimeConn = loaded.runtime;

    // When a base profile explicitly targets the head revision (e.g. same-revision noise runs on a
    // two-revision capture with --allow-revision-mismatch), resolve frames against the matching head
    // graph while keeping the original base-revision mismatch line honest.
    let mapSide: 'head' | 'base' = side;
    if (
        side === 'base' &&
        allowMismatch &&
        runtimeConn.checks.revision.status === 'mismatch' &&
        runtimeConn.facts?.manifest.revision &&
        report.review.head.revision &&
        revisionsAgree(runtimeConn.facts.manifest.revision, report.review.head.revision)
    ) {
        const revCheck = runtimeConn.checks.revision;
        const headGraph = buildRuntimeGraphContext(
            report,
            folderDepth,
            (file) => folderOf(file, report, folderDepth),
            'head',
            (file) => folderOf(file, report, folderDepth + 1),
        );
        const headLoaded = loadInputsFromManifest(
            manifestPath,
            captureContextForGraph(headGraph, true, options.maxFileBytes),
        );
        if (headLoaded.runtime?.facts) {
            const origStatus = runtimeConn.statusLines[0];
            headLoaded.runtime.checks.revision = revCheck;
            if (origStatus && headLoaded.runtime.statusLines[0]?.startsWith('Revision:')) {
                headLoaded.runtime.statusLines[0] = origStatus;
            }
            runtimeConn = headLoaded.runtime;
            mapSide = 'head';
        }
    }

    return runtimeFactsFromConnectorResult(runtimeConn, report, { ...options, side: mapSide });
}

// @topic [external-input-connectors, source-map-runtime]
/** Host adapter reading head (and optional base) manifests into `RuntimeDeltaFacts`. */
export function readRuntimeDeltaFromManifests(
    headManifestPath: string,
    baseManifestPath: string | undefined,
    report: ReviewViewsData,
    options: Omit<ReadRuntimeAdapterOptions, 'side'> & {
        ancestry?: RuntimeAncestryStatus;
        threshold?: Partial<RuntimeDeltaThreshold>;
    } = {},
): RuntimeDeltaFacts {
    const headRes = readRuntimeConnectorResult(headManifestPath, report, { ...options, side: 'head' });
    if (!headRes.facts) {
        throw new Error(headRes.statusLines.join(' ') || `Manifest ${headManifestPath} produced no runtime facts.`);
    }
    if (!baseManifestPath) {
        return buildRuntimeDelta({
            head: headRes.facts,
            ...(options.threshold ? { threshold: options.threshold } : {}),
        });
    }
    const baseRes = readRuntimeConnectorResult(baseManifestPath, report, { ...options, side: 'base' });
    if (!baseRes.facts) {
        throw new Error(baseRes.statusLines.join(' ') || `Manifest ${baseManifestPath} produced no runtime facts.`);
    }
    const baseRev = baseRes.facts.profileRevision;
    const headRev = headRes.facts.profileRevision;
    const ancestry = options.ancestry ?? inferAncestryFromReport(report, baseRev, headRev);
    return buildRuntimeDelta({
        head: headRes.facts,
        base: baseRes.facts,
        ancestry,
        baseStripPaths: [path.dirname(path.resolve(baseManifestPath))],
        headStripPaths: [path.dirname(path.resolve(headManifestPath))],
        ...(options.threshold ? { threshold: options.threshold } : {}),
    });
}
