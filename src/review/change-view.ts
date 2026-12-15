import { diffLines } from '../atlas/source-diff';
import type { EdgeDelta, EdgeKind, NodeDelta, SourceNode, Unknown } from '../core/model';
import { gateDeltas, inputDeltas, operationDeltas } from '../decision/compare';
import { folderOf } from '../workspace/folders';
import { emptyChangeFlows, isConfigPath } from './change-flows';
import { capturedText, jsonChanges } from './metadata';
import type { Artifact, ReviewViewsData } from './model';
import { preferredSite, usages } from './queries';

const SIDES = ['base', 'head'] as const;
type Side = (typeof SIDES)[number];
const revision = (side: Side) => (side === 'base' ? 'before' : 'after');
const routeKinds = new Set<EdgeKind>(['call', 'construct', 'import', 'reexport']);
const gapKinds = new Set<Unknown['kind']>([
    'dynamic-boundary',
    'unresolved-call',
    'dynamic-import',
    'unresolved-import',
]);
const changeArea = (file: string, data: ReviewViewsData) => folderOf(file, data, 4);
const prod = (n: SourceNode | undefined): n is SourceNode =>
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

function route(data: ReviewViewsData, nodes: Map<string, NodeDelta>, boundaries: ReturnType<typeof boundaryCues>) {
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
    const entry = ranked[0]?.id;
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
    return { entry, lanes };
}

const span = (site: SourceNode['location']) => site.endLine - site.line;

function contains(location: SourceNode['location'], site: Pick<Unknown, 'file' | 'line'>) {
    return location.file === site.file && location.line <= site.line && site.line <= location.endLine;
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

function configCue(data: ReviewViewsData, artifact: Artifact) {
    const { before, after, missing } = capturedText(data, artifact);
    const diff = missing ? undefined : diffLines(before?.split('\n') ?? [], after?.split('\n') ?? []);
    return {
        path: artifact.path,
        status: artifact.status,
        missing,
        diff,
        json: !missing && artifact.category === 'json' ? jsonChanges(before, after) : undefined,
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
