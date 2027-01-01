// @feature local-source-review

import { diffLines } from '../atlas/source-diff';
import type { NodeDelta } from '../core/model';
import { gateDeltas, inputDeltas, operationDeltas } from '../decision/compare';
import { emptyChangeFlows, isConfigPath } from './change-flows';
import { boundaryCues, prod, revision, route, type Side } from './change-routing';
import { ENV_FILE, capturedText, jsonChanges } from './metadata';
import type { Artifact, ReviewViewsData } from './model';
import { usages } from './queries';

function configCue(data: ReviewViewsData, artifact: Artifact) {
    const { before, after, missing } = capturedText(data, artifact);
    const hideContent =
        ENV_FILE.test(artifact.path) || Boolean(artifact.previousPath && ENV_FILE.test(artifact.previousPath));
    const diff = missing || hideContent ? undefined : diffLines(before?.split('\n') ?? [], after?.split('\n') ?? []);
    return {
        path: artifact.path,
        status: artifact.status,
        missing,
        diff,
        json: !missing && !hideContent && artifact.category === 'json' ? jsonChanges(before, after) : undefined,
    };
}

export function changeNodeDetail(data: ReviewViewsData, node: NodeDelta) {
    const a = data.decisions?.base.functions[node.id],
        b = data.decisions?.head.functions[node.id];
    const missingSyntax = (node.before && !a) || (node.after && !b);
    // An absent declaration is a real addition/deletion. A missing index is an unknown.
    const syntax = missingSyntax
        ? undefined
        : {
              gates: gateDeltas(a, b).filter((d) => d.status !== 'unchanged'),
              operations: operationDeltas(a, b).filter((d) => d.status !== 'unchanged'),
              inputs: inputDeltas(a, b).filter((d) => d.status !== 'unchanged'),
          };
    const observed = usages(data, node.id, 'all');
    const counts = (side: Side) => {
        const kinds = { call: 0, construct: 0, reference: 0, jsx: 0 };
        for (const { edge } of observed) {
            const kind = edge.kind;
            if (kind === 'call' || kind === 'construct' || kind === 'reference' || kind === 'jsx')
                kinds[kind] += edge[revision(side)]?.evidence.length ?? 0;
        }
        return kinds;
    };
    const rename = data.review.files.find(
        (f) => f.previousPath && (f.path === node.file || f.previousPath === node.file),
    );
    return {
        status: node.status,
        apiChanged: node.apiChanged,
        syntax,
        base: counts('base'),
        head: counts('head'),
        rename: rename ? { before: rename.previousPath!, after: rename.path } : undefined,
    };
}

function changeNodesMap(data: ReviewViewsData): Map<string, NodeDelta> {
    const code = new Set(data.artifacts.filter((a) => a.category === 'code').flatMap((a) => [a.path, a.previousPath]));
    return new Map(
        data.review.nodes
            .filter((n) => prod(n) && (code.has(n.file) || (!data.artifacts.length && n.file)))
            .map((n) => [n.id, n]),
    );
}

export function routeNodeIds(data: ReviewViewsData): Set<string> {
    const nodes = changeNodesMap(data);
    const boundaries = boundaryCues(data, nodes);
    const selected = route(data, nodes, boundaries);
    return new Set([
        ...selected.lanes.flatMap((lane) => lane.nodes.map((n) => n.id)),
        ...selected.lanes.flatMap((lane) => (lane.continuation ? [lane.continuation.entry.id] : [])),
    ]);
}

export function buildChangeView(data: ReviewViewsData) {
    const nodes = changeNodesMap(data);
    const boundaries = boundaryCues(data, nodes);
    const selected = route(data, nodes, boundaries);
    const routeIds = new Set([
        ...selected.lanes.flatMap((lane) => lane.nodes.map((n) => n.id)),
        ...selected.lanes.flatMap((lane) => (lane.continuation ? [lane.continuation.entry.id] : [])),
    ]);
    const details = Object.fromEntries(
        [...new Set(selected.lanes.flatMap((lane) => lane.nodes.map((n) => n.id)))].map((id) => [
            id,
            changeNodeDetail(data, nodes.get(id)!),
        ]),
    );
    return {
        route: selected,
        boundaries,
        configs: data.artifacts
            .filter(
                (a) =>
                    a.status !== 'unchanged' &&
                    (isConfigPath(a.path) || (a.previousPath && isConfigPath(a.previousPath))),
            )
            .map((a) => configCue(data, a))
            .sort((a, b) => a.path.localeCompare(b.path)),
        details,
        // Prefer the pre-slim projection computed once before slimReport; fall back on older reports without changeFlows.
        flows: data.changeFlows ?? emptyChangeFlows(data, routeIds),
    };
}

export type ChangeViewModel = ReturnType<typeof buildChangeView>;
