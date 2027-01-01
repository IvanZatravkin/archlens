// @feature local-source-review

import type { EdgeDelta, EdgeKind, NodeDelta, SourceNode, Unknown } from '../core/model';
import { folderOf } from '../workspace/folders';
import type { ReviewViewsData } from './model';
import { preferredSite } from './queries';

const SIDES = ['base', 'head'] as const;
export type Side = (typeof SIDES)[number];
export const revision = (side: Side) => (side === 'base' ? 'before' : 'after');
const routeKinds = new Set<EdgeKind>(['call', 'construct', 'import', 'reexport']);
const gapKinds = new Set<Unknown['kind']>([
    'dynamic-boundary',
    'unresolved-call',
    'unresolved-reference',
    'dynamic-import',
    'unresolved-import',
]);
const changeArea = (file: string, data: ReviewViewsData) => folderOf(file, data, 4);
export const prod = (n: SourceNode | undefined): n is SourceNode =>
    !!n && !n.test && !n.generated && n.kind !== 'package' && n.kind !== 'unresolved';

function anchor(edge: EdgeDelta, side: Side) {
    const preferred = preferredSite(edge);
    const evidence = edge[revision(side)]!;
    const site = preferred.side === side && evidence.evidence[preferred.index] ? preferred.index : 0;
    return {
        id: edge.id,
        kind: edge.kind,
        side,
        site,
        location: evidence.occurrences?.[site]?.location ?? evidence.evidence[site],
    };
}

type Step = { edge: EdgeDelta; target: string };
type RouteGraph = Map<string, Step[]>;

function routeGraph(edges: EdgeDelta[], nodes: Map<string, NodeDelta>, side: Side): RouteGraph {
    const key = revision(side);
    const constructors = new Map<string, string>();
    for (const node of nodes.values()) {
        const source = node[key];
        if (source?.kind === 'constructor' && source.ownerId) constructors.set(source.ownerId, source.id);
    }
    const outgoing: RouteGraph = new Map();
    for (const edge of edges) {
        const source = nodes.get(edge.source)?.[key];
        const target = nodes.get(edge.target)?.[key];
        if (!edge[key]?.evidence.length || !prod(source) || !prod(target)) continue;
        const destination = edge.kind === 'construct' ? (constructors.get(target.id) ?? target.id) : target.id;
        const list = outgoing.get(edge.source) ?? [];
        list.push({ edge, target: destination });
        outgoing.set(edge.source, list);
    }
    for (const steps of outgoing.values())
        steps.sort((a, b) => a.target.localeCompare(b.target) || a.edge.id.localeCompare(b.edge.id));
    return outgoing;
}

function walk(graph: RouteGraph, entry: string) {
    const previous = new Map<string, Step | undefined>([[entry, undefined]]);
    const queue = [entry];
    for (const id of queue) {
        for (const step of graph.get(id) ?? []) {
            if (previous.has(step.target)) continue;
            previous.set(step.target, step);
            queue.push(step.target);
        }
    }
    return previous;
}

function capturedWorkerOperations(data: ReviewViewsData, side: Side) {
    const launches = new Map<string, NonNullable<Unknown['workerEntry']>[]>();
    const unresolved = new Set(
        data.review.unknowns[side]
            .filter((gap) => gap.kind === 'unresolved-call')
            .map(({ file, line, detail }) => JSON.stringify([file, line, detail])),
    );
    for (const fn of Object.values(data.decisions?.[side].functions ?? {})) {
        for (const op of fn.operations) {
            if (op.kind !== 'construct' || op.targetId) continue;
            const name = op.label.match(/(?:^| ← |^Return )new ((?:Shared)?Worker)$/)?.[1];
            if (!name) continue;
            // Match the constructor in the parsed operation, with only an optional simple assignment or return.
            const parts = op.text.match(
                /^(?<prefix>return\s+|(?:[\w$]+\.)*[\w$]+\s*=\s*)?(?<launch>new\s+(?:Shared)?Worker\s*\(\s*)new\s+URL\s*\(\s*(?<quote>["'])(?<path>\.{1,2}\/[^"'\\?#]+)\k<quote>\s*,\s*import\.meta\.url\s*\)/,
            )?.groups;
            if (!parts?.path || !parts.launch) continue;
            const { file } = op.location;
            const line = op.location.line + (parts.prefix?.split('\n').length ?? 1) - 1;
            const urlLine = line + parts.launch.split('\n').length - 1;
            if (
                !unresolved.has(JSON.stringify([file, line, name])) ||
                !unresolved.has(JSON.stringify([file, urlLine, 'URL']))
            )
                continue;
            const key = JSON.stringify([file, line]);
            const candidates = launches.get(key) ?? [];
            candidates.push({ owner: fn.id, specifier: parts.path });
            launches.set(key, candidates);
        }
    }
    return launches;
}

function workerEntries(data: ReviewViewsData, side: Side, touched: Set<string>) {
    const gaps = data.review.unknowns[side].filter(
        (gap) => gap.kind === 'dynamic-boundary' && /^(?:Shared)?Worker —/.test(gap.detail),
    );
    if (!gaps.length) return [];
    // Earlier reports retain parsed operation blocks but have no Worker URL on the gap itself.
    const launches = gaps.some((gap) => gap.workerEntry === undefined)
        ? capturedWorkerOperations(data, side)
        : undefined;
    return gaps.flatMap((gap) => {
        const options = launches?.get(JSON.stringify([gap.file, gap.line]));
        const singleSite =
            options?.length === 1 &&
            !gaps.some((other) => other !== gap && other.file === gap.file && other.line === gap.line);
        const candidate = gap.workerEntry === undefined && singleSite ? options[0] : gap.workerEntry;
        if (!candidate) return [];
        const root = 'https://capture.invalid/files/';
        const target = new URL(candidate.specifier, new URL(gap.file, root)).href;
        const file = target.slice(root.length);
        return target.startsWith(root) && touched.has(file)
            ? [{ gap, file, owner: candidate.owner, verifiedBinding: gap.workerEntry != null }]
            : [];
    });
}

const span = (site: SourceNode['location']) => site.endLine - site.line;

function contains(location: SourceNode['location'], site: Pick<Unknown, 'file' | 'line'>) {
    return location.file === site.file && location.line <= site.line && site.line <= location.endLine;
}

function routeState(data: ReviewViewsData, nodes: Map<string, NodeDelta>) {
    const files = new Set(
        data.review.files
            .filter((f) => f.status !== 'unchanged')
            .flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path])),
    );
    const changed = new Set(
        [...nodes.values()]
            .filter((n) => n.status !== 'unchanged' || (n.kind === 'file' && files.has(n.file)))
            .map((n) => n.id),
    );
    const edges = data.review.edges
        .filter((e) => routeKinds.has(e.kind) && nodes.has(e.source) && nodes.has(e.target))
        .sort((a, b) => a.id.localeCompare(b.id));
    const graphs = SIDES.map((side) => routeGraph(edges, nodes, side));
    const starts = SIDES.map((side, i) => {
        const key = revision(side);
        const fileIds = new Map(
            [...nodes.values()].flatMap((node) =>
                node[key]?.kind === 'file' ? [[node[key].file, node.id] as const] : [],
            ),
        );
        return new Map(
            workerEntries(data, side, files).flatMap((entry) => {
                const fileId = fileIds.get(entry.file);
                if (!nodes.get(entry.owner)?.[key] || !fileId) return [];
                const constructions = edges.filter(
                    (edge) =>
                        edge.kind === 'construct' &&
                        edge[key]?.evidence[0]?.file === entry.file &&
                        !!nodes.get(edge.target)?.[key] &&
                        nodes.get(edge.target)?.[key]?.file !== entry.file &&
                        edge.status !== 'unchanged',
                );
                const scope = [
                    ...walk(graphs[i]!, fileId).keys(),
                    ...constructions.flatMap((edge) => [edge.source, edge.target]),
                ];
                return [[entry.owner, { ...entry, fileId, constructions, scope }] as const];
            }),
        );
    });
    const callers = new Set(
        edges.filter((e) => changed.has(e.target) || e.status !== 'unchanged').map((e) => e.source),
    );
    const candidates = new Set([...changed, ...callers]);
    const incoming = new Set(
        graphs.flatMap((graph) =>
            [...graph].flatMap(([source, steps]) =>
                candidates.has(source) ? steps.filter((step) => step.target !== source).map((step) => step.target) : [],
            ),
        ),
    );
    for (const entries of starts) for (const { fileId } of entries.values()) incoming.add(fileId);
    const entries = callers.size ? [...callers] : [...changed];
    const roots = entries.filter((id) => !incoming.has(id));
    const ranked = (roots.length ? roots : entries).sort().map((id) => {
        const reachable = new Set(
            graphs.flatMap((graph, i) => {
                const local = walk(graph, id);
                const namedEntries = [...starts[i]!].filter(([owner]) => local.has(owner));
                return [...local.keys(), ...namedEntries.flatMap(([, entry]) => entry.scope)];
            }),
        );
        return { id, count: [...reachable].filter((target) => changed.has(target)).length };
    });
    ranked.sort((a, b) => b.count - a.count);
    return { files, changed, graphs, starts, entry: ranked[0]?.id };
}

function selectPaths(
    data: ReviewViewsData,
    nodes: Map<string, NodeDelta>,
    boundaries: ReturnType<typeof boundaryCues>,
    state: ReturnType<typeof routeState>,
) {
    const { files, changed, graphs, starts, entry } = state;
    const selections = SIDES.map((side, i) => {
        const start = entry === undefined ? undefined : nodes.get(entry)?.[revision(side)];
        const selected = new Set(
            boundaries.filter((pair) => pair.side === side).map(({ from, to }) => JSON.stringify([from, to])),
        );
        const graph = graphs[i]!;
        const entries = starts[i]!;
        const previous = start ? walk(graph, start.id) : new Map<string, Step | undefined>();
        let path: Step[] = [];
        let score: number[] = [];
        for (const [id, last] of previous) {
            if (!last) continue;
            if (!changed.has(id) && last.edge.status === 'unchanged' && !entries.has(id)) continue;
            const candidate = [last];
            for (let step = previous.get(last.edge.source); step; step = previous.get(step.edge.source))
                candidate.push(step);
            candidate.reverse();
            const facts = candidate.map(({ edge, target }) => {
                const from = nodes.get(edge.source)![revision(side)]!.file;
                const to = nodes.get(target)![revision(side)]!.file;
                const pair = JSON.stringify([changeArea(from, data), changeArea(to, data)]);
                const added = nodes.get(target)!.status === 'added';
                return {
                    from,
                    to,
                    pair,
                    creation: added && edge.kind === 'construct',
                    call: added && edge.kind === 'call',
                };
            });
            const touched = new Set(facts.flatMap(({ from, to }) => [from, to]).filter((file) => files.has(file)));
            const pairs = new Set(facts.map((f) => f.pair).filter((pair) => selected.has(pair)));
            const next = [
                Number(entries.has(id)),
                facts.filter((f) => f.creation).length,
                facts.filter((f) => f.call).length,
                touched.size,
                pairs.size,
                Number(candidate.some(({ edge }) => edge.status !== 'unchanged')),
                -candidate.length,
            ];
            const difference = next.findIndex((n, j) => n !== score[j]);
            if (!score.length || (difference >= 0 && next[difference]! > score[difference]!)) {
                path = candidate;
                score = next;
            }
        }
        return { start, path, entries };
    });
    const head = selections[1]!;
    const firstBranch = head.path.find(({ edge }) => edge.kind === 'construct' && !edge.before);
    const base = selections[0]!;
    if (firstBranch) {
        const prefix = head.path
            .slice(0, head.path.indexOf(firstBranch))
            .map((step) => graphs[0]!.get(step.edge.source)?.find((before) => before.edge.id === step.edge.id));
        const alternatives = graphs[0]!
            .get(firstBranch.edge.source)
            ?.filter(({ edge }) => edge.kind === firstBranch.edge.kind);
        const prior =
            alternatives?.find(({ edge }) => !edge.after) ??
            alternatives?.find(({ edge, target }) => edge.status !== 'unchanged' || changed.has(target));
        if (prefix.every((step) => step !== undefined)) {
            const comparable = prior ? [...prefix, prior] : prefix;
            if (
                comparable.length &&
                comparable.every((step, i) => step.edge.source === (comparable[i - 1]?.target ?? base.start?.id))
            )
                base.path = comparable;
        }
    }
    return selections;
}

function placePaths(data: ReviewViewsData, nodes: Map<string, NodeDelta>, selections: ReturnType<typeof selectPaths>) {
    const base = selections[0]!;
    const lanes = selections.map(({ start, path, entries }, i) => {
        const side = SIDES[i]!;
        if (!start) return { side, nodes: [], hops: [], gaps: [] };
        const member = (id: string) => {
            const node = nodes.get(id)!;
            const source = node[revision(side)]!;
            return {
                id,
                label: source.qualifiedName,
                area: changeArea(source.file, data),
                location: source.location,
                status: node.status,
            };
        };
        const hop = ({ edge, target }: Step) => ({
            ...anchor(edge, side),
            source: edge.source,
            target,
            presence: edge.before && edge.after ? 'retained' : side === 'head' ? 'added' : 'removed',
        });
        const members = [start.id, ...path.map((step) => step.target)].map(member);
        const last = members.at(-1)!;
        const follow = entries.get(last.id);
        const continuation = follow && {
            entry: member(follow.fileId),
            verifiedBinding: follow.verifiedBinding,
            constructions: follow.constructions
                .map((edge) => ({ ...hop({ edge, target: edge.target }), label: member(edge.target).label }))
                .sort((a, b) => (a.location?.line ?? 0) - (b.location?.line ?? 0) || a.id.localeCompare(b.id)),
        };
        const retained =
            side === 'head'
                ? base.path
                      .filter(({ edge }) => edge.after && !path.some((step) => step.edge.id === edge.id))
                      .map((step) => ({ ...hop(step), label: member(step.edge.target).label }))
                : [];
        const gaps = data.review.unknowns[side]
            .filter((u) => gapKinds.has(u.kind))
            .flatMap((u) => {
                const node = [...members, ...(continuation ? [continuation.entry] : [])]
                    .filter((n) => contains(n.location, u))
                    .sort((a, b) => span(a.location) - span(b.location))[0];
                return node ? [{ ...u, node: node.id }] : [];
            })
            .sort(
                (a, b) =>
                    a.file.localeCompare(b.file) ||
                    a.line - b.line ||
                    a.kind.localeCompare(b.kind) ||
                    a.detail.localeCompare(b.detail),
            );
        const inline = members.flatMap((node) => {
            const local = gaps.filter((gap) => gap.node === node.id);
            const next = path.find((step) => step.edge.source === node.id);
            const direct = local.find((gap) =>
                next?.edge[revision(side)]?.evidence.some((site) => site.file === gap.file && site.line === gap.line),
            );
            const gap =
                entries.get(node.id)?.gap ??
                direct ??
                (next ? undefined : local.find((site) => site.kind === 'dynamic-boundary'));
            return gap ? [{ ...gap, node: node.id }] : [];
        });
        return { side, nodes: members, hops: path.map(hop), gaps, inline, continuation, retained };
    });
    return lanes;
}

function route(data: ReviewViewsData, nodes: Map<string, NodeDelta>, boundaries: ReturnType<typeof boundaryCues>) {
    const state = routeState(data, nodes);
    const selections = selectPaths(data, nodes, boundaries, state);
    const lanes = placePaths(data, nodes, selections);
    return { entry: state.entry, lanes };
}

function boundaryCues(data: ReviewViewsData, nodes: Map<string, NodeDelta>) {
    const pairs = new Map<string, { from: string; to: string; base: EdgeDelta[]; head: EdgeDelta[] }>();
    const areas = new Map<string, string>();
    const area = (file: string) => {
        if (!areas.has(file)) areas.set(file, changeArea(file, data));
        return areas.get(file)!;
    };
    for (const e of data.review.edges) {
        for (const side of SIDES) {
            const key = revision(side);
            const s = nodes.get(e.source)?.[key],
                t = nodes.get(e.target)?.[key];
            if (!e[key] || !prod(s) || !prod(t)) continue;
            const from = area(s.file),
                to = area(t.file);
            if (from === to) continue;
            const id = JSON.stringify([from, to]);
            const pair = pairs.get(id) ?? { from, to, base: [], head: [] };
            pair[side].push(e);
            pairs.set(id, pair);
        }
    }
    return [...pairs.values()]
        .flatMap(({ from, to, base, head }) => {
            if (!!base.length === !!head.length) return [];
            const side = head.length ? 'head' : 'base';
            const byKind = new Map<EdgeKind, EdgeDelta[]>();
            for (const edge of (head.length ? head : base).sort((a, b) => a.id.localeCompare(b.id))) {
                const list = byKind.get(edge.kind) ?? [];
                list.push(edge);
                byKind.set(edge.kind, list);
            }
            const kinds = [...byKind]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([kind, edges]) => ({
                    kind,
                    relationships: edges.length,
                    sample: anchor(edges.find((e) => e[revision(side)]!.evidence.length) ?? edges[0]!, side),
                }));
            return [{ from, to, side, kinds }];
        })
        .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

export { boundaryCues, route };
