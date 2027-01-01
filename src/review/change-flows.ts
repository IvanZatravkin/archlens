// @feature local-source-review

import type { NodeDelta } from '../core/model';
import type {
    AuthoredAnchorSpec,
    AuthoredBoxSpec,
    AuthoredFlowLaneSpec,
    AuthoredFlowsDocument,
    ChangeFlowsModel,
    FlowAnchor,
    FlowBoxMark,
    FlowCertainty,
    FlowLaneModel,
    FlowModel,
    FlowOrigin,
    FlowSide,
    ReviewViewsData,
} from './model';
import { parseAnchorString, resolveAnchorTarget } from './anchors';
import { resolveArrow } from './flow-arrows';
import { isConfigPath, projectObservations, sideEntryRequired } from './flow-observations';

export { isConfigPath, projectObservations };

function resolveAnchor(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    input: string | AuthoredAnchorSpec,
): FlowAnchor {
    const spec =
        typeof input === 'string' ? parseAnchorString(input, (p) => data.review.sources[side][p] !== undefined) : input;
    const targetText = spec.symbol ?? (spec.file ? `${spec.file}${spec.line ? `:${spec.line}` : ''}` : 'anchor');
    const label = spec.label ?? targetText;
    const t = resolveAnchorTarget(data, nodesById, side, { ...spec, label });
    return {
        label,
        target: targetText,
        side,
        resolved: !t.unresolvedReason,
        ...(t.loc && !t.unresolvedReason ? { location: t.loc } : {}),
        ...(t.node && !t.unresolvedReason ? { nodeId: t.node.id } : {}),
        ...(t.unresolvedReason ? { unresolvedReason: t.unresolvedReason } : {}),
        ...(t.inspect ? { inspect: t.inspect } : {}),
    };
}

function resolveBox(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredBoxSpec,
): FlowBoxMark {
    const t = resolveAnchorTarget(data, nodesById, side, { ...spec, label: spec.title });
    const execSnap = data.execution?.[side];
    const hasExec =
        !!execSnap?.contexts.length &&
        !!t.node &&
        execSnap.procedures.some((p) => p.symbolId === t.node!.id || p.id === t.node!.id);
    const origin: FlowOrigin = t.isSymbol
        ? hasExec && (!spec.origin || spec.origin === 'execution-ir')
            ? 'execution-ir'
            : data.decisions?.[side] && (data.decisions[side]!.functions[t.node!.id] || t.node!.kind !== 'file')
              ? 'decision-ir'
              : 'source-text'
        : 'source-text';
    const certainty: FlowCertainty = t.isSymbol && origin !== 'source-text' ? 'resolved' : 'inferred';
    return {
        kind: 'box',
        id: spec.id,
        title: spec.title,
        ...(spec.subtitle ? { subtitle: spec.subtitle } : {}),
        ...(spec.variant ? { variant: spec.variant } : {}),
        ...(t.isSymbol && t.node && t.sNode
            ? {
                  nodeId: t.node.id,
                  symbol: {
                      name: t.sNode.qualifiedName,
                      kind: t.node.kind,
                      ...(t.sNode.signature ? { signature: t.sNode.signature } : {}),
                  },
              }
            : {}),
        ...(t.sourceLine ? { sourceLine: t.sourceLine } : {}),
        ...(t.loc && !t.unresolvedReason ? { location: t.loc } : {}),
        ...(t.unresolvedReason ? { unresolvedReason: t.unresolvedReason } : {}),
        origin,
        certainty,
        ...(t.inspect ? { inspect: t.inspect } : {}),
    };
}

function projectLane(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredFlowLaneSpec,
): FlowLaneModel {
    const boxes = spec.boxes.map((b) => resolveBox(data, nodesById, side, b));
    const boxesById = new Map(boxes.map((b) => [b.id, b]));
    return {
        side,
        ...(spec.label ? { label: spec.label } : {}),
        ...(spec.narrative ? { narrative: spec.narrative } : {}),
        narrativeOrigin: 'authored',
        witnessLinks: (spec.witnessLinks ?? []).map((a) => resolveAnchor(data, nodesById, side, a)),
        anchors: (spec.anchors ?? []).map((a) => resolveAnchor(data, nodesById, side, a)),
        boxes,
        arrows: spec.arrows.map((a) => resolveArrow(data, nodesById, side, a, boxesById)),
    };
}

export const emptyChangeFlows = (
    data: ReviewViewsData,
    routeNodeIds: ReadonlySet<string> = new Set(),
): ChangeFlowsModel => ({
    schemaVersion: 1,
    usable: false,
    executionEntryRequired: sideEntryRequired(data, 'base') && sideEntryRequired(data, 'head'),
    flows: [],
    observations: projectObservations(data, routeNodeIds),
});

export function projectChangeFlows(
    data: ReviewViewsData,
    authored?: AuthoredFlowsDocument | { error: string; path: string },
    routeNodeIds: ReadonlySet<string> = new Set(),
): ChangeFlowsModel {
    const entryReq = sideEntryRequired(data, 'base') && sideEntryRequired(data, 'head');
    const nodesById = new Map(data.review.nodes.map((n) => [n.id, n]));
    const baseRev = data.review.base.revision || 'directory';
    const headRev = data.review.head.revision || 'directory';
    const fp = data.review.fingerprint;

    if (!authored)
        return {
            schemaVersion: 1,
            usable: false,
            executionEntryRequired: entryReq,
            flows: [],
            observations: projectObservations(data, routeNodeIds),
        };
    if ('error' in authored) {
        return {
            schemaVersion: 1,
            usable: false,
            executionEntryRequired: entryReq,
            sourcePath: authored.path,
            rejected: {
                status: 'rejected-flows',
                path: authored.path,
                reason: authored.error,
                expected: { baseRevision: baseRev, headRevision: headRev, fingerprint: fp },
                actual: {},
            },
            flows: [],
            observations: projectObservations(data, routeNodeIds),
        };
    }

    const errs: string[] = [];
    if (authored.baseRevision !== baseRev)
        errs.push(`baseRevision mismatch: expected ${baseRev}, got ${authored.baseRevision}`);
    if (authored.headRevision !== headRev)
        errs.push(`headRevision mismatch: expected ${headRev}, got ${authored.headRevision}`);
    if (authored.fingerprint !== fp) errs.push(`fingerprint mismatch: expected ${fp}, got ${authored.fingerprint}`);
    if (errs.length) {
        return {
            schemaVersion: 1,
            usable: false,
            executionEntryRequired: entryReq,
            sourcePath: authored.sourcePath,
            rejected: {
                status: 'rejected-flows',
                path: authored.sourcePath ?? '--flows',
                reason: errs.join('; '),
                expected: { baseRevision: baseRev, headRevision: headRev, fingerprint: fp },
                actual: {
                    baseRevision: authored.baseRevision,
                    headRevision: authored.headRevision,
                    fingerprint: authored.fingerprint,
                },
            },
            flows: [],
            observations: projectObservations(data, routeNodeIds),
        };
    }

    const flows: FlowModel[] = authored.flows.map((spec) => ({
        id: spec.id,
        title: spec.title,
        ...(spec.question ? { question: spec.question } : {}),
        ...(spec.concern ? { concern: spec.concern } : {}),
        origin: 'authored',
        before: projectLane(data, nodesById, 'base', spec.before),
        after: projectLane(data, nodesById, 'head', spec.after),
    }));

    const observations = projectObservations(data, routeNodeIds);

    return {
        schemaVersion: 1,
        usable: flows.length > 0,
        executionEntryRequired: entryReq,
        ...(authored.sourcePath ? { sourcePath: authored.sourcePath } : {}),
        ...(authored.title ? { title: authored.title } : {}),
        ...(authored.summary ? { summary: authored.summary } : {}),
        flows,
        observations,
    };
}
