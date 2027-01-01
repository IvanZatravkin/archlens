// @feature standalone-code-atlas

/** Presentation budgets never truncate the underlying semantic index. */
import { AtlasIndex, ROOT } from './index';
import type { Bundle, DisplayState, LayoutResult, Projection, VisualNode } from './model';

function projectNodes(
    index: AtlasIndex,
    state: DisplayState,
    nodes: VisualNode[],
    visible: Set<string>,
    roots: string[],
): void {
    const must = new Set<string>();
    for (const id of [
        ...state.pins,
        ...state.expanded,
        ...(state.inspected ?? []),
        ...(state.selected ? [state.selected] : []),
    ])
        for (const p of [...(index.ancestors.get(id) ?? []), id]) must.add(p);
    const relevant = new Set(must);
    if (state.selected && !state.focusEdge)
        for (const e of index.sortedEdges) {
            if (index.within(e.source, state.selected) || index.within(e.target, state.selected)) {
                for (const id of [e.source, e.target])
                    for (const p of [...(index.ancestors.get(id) ?? []), id]) relevant.add(p);
            }
        }
    const budget = state.budget ?? 180;
    const addChildren = (ids: string[], parentId: string | undefined): string[] => {
        const key = parentId ?? ROOT,
            limit = state.limits.get(key) ?? (parentId ? 10 : 16);
        const candidates =
            state.selected && parentId && !state.revealAll?.has(parentId) ? ids.filter((id) => relevant.has(id)) : ids;
        const candidatesToAdd = candidates.filter((id, i) => must.has(id) || i < limit);
        const selected: string[] = [];
        const childIds: string[] = [];
        for (const id of candidatesToAdd) {
            if (!must.has(id) && visible.size >= budget) continue;
            selected.push(id);
            const entity = index.entities.get(id)!;
            const expanded = state.expanded.has(id) && entity.children.length > 0;
            const v: VisualNode = {
                id,
                parentId,
                kind: entity.kind,
                label: entity.name,
                detail:
                    entity.kind === 'directory' || entity.kind === 'external-group'
                        ? `${entity.fileCount} files · ${entity.count} entities`
                        : entity.kind === 'package'
                          ? 'external · syntax evidence'
                          : entity.node?.qualifiedName !== entity.name
                            ? (entity.node?.qualifiedName ?? '')
                            : entity.kind,
                status: entity.status,
                expanded,
                childIds: [],
                hidden: 0,
                internal: 0,
                width: 244,
                height: 66,
            };
            nodes.push(v);
            visible.add(id);
            childIds.push(id);
            if (expanded) {
                v.childIds = addChildren(entity.children, id);
                v.hidden = entity.children.length - v.childIds.filter((c) => !c.startsWith('@more/')).length;
            }
        }
        const hidden = ids.length - selected.length;
        if (hidden > 0) {
            const id = '@more/' + key;
            nodes.push({
                id,
                parentId,
                kind: 'more',
                label: `Show ${hidden} more`,
                detail: 'More members · all remain searchable',
                status: 'unchanged',
                expanded: false,
                childIds: [],
                hidden,
                internal: 0,
                width: 244,
                height: 40,
                moreFor: key,
            });
            childIds.push(id);
        }
        return childIds;
    };
    roots.push(...addChildren(index.roots, undefined));
}

export function project(index: AtlasIndex, state: DisplayState): Projection {
    const nodes: VisualNode[] = [],
        visible = new Set<string>(),
        roots: string[] = [];
    projectNodes(index, state, nodes, visible, roots);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const representative = (id: string): string | undefined =>
        [id, ...[...(index.ancestors.get(id) ?? [])].reverse()].find((p) => visible.has(p));
    const grouped = new Map<string, Bundle>();
    let unrepresentedRelations = 0;
    for (const edge of index.sortedEdges) {
        const source = representative(edge.source),
            target = representative(edge.target);
        if (!source || !target) {
            unrepresentedRelations++;
            continue;
        }
        if (source === target) {
            byId.get(source)!.internal++;
            continue;
        }
        const key = source + '\0' + target,
            depth = index.depth(edge.target);
        let bundle = grouped.get(key);
        if (!bundle) {
            bundle = { id: '', source, target, memberIds: [], depth: { min: depth, max: depth } };
            grouped.set(key, bundle);
        }
        bundle.memberIds.push(edge.id);
        bundle.depth.min = Math.min(bundle.depth.min, depth);
        bundle.depth.max = Math.max(bundle.depth.max, depth);
    }
    const bundles = [...grouped].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, b], i) => ({ ...b, id: 'bundle-' + i }));
    // Unrelated topology must not inflate the selected investigation's geometry.
    // Scope is revision/filter independent, so Before/After and facets never relayout.
    const scopeIds = new Set(
        index.sortedEdges
            .filter((e) =>
                state.focusEdge
                    ? e.id === state.focusEdge
                    : !state.selected ||
                      index.within(e.source, state.selected) ||
                      index.within(e.target, state.selected),
            )
            .map((e) => e.id),
    );
    const layoutBundleIds = bundles.filter((b) => b.memberIds.some((id) => scopeIds.has(id))).map((b) => b.id);
    return {
        nodes,
        roots,
        bundles,
        omittedEntities: index.entities.size - 1 - visible.size,
        unrepresentedRelations,
        layoutBundleIds,
        focusEdge: state.focusEdge,
        key: JSON.stringify([nodes.map((n) => [n.id, n.expanded, n.childIds]), layoutBundleIds]),
    };
}
// @topic elk-graph-layout
export function elkInput(p: Projection): object {
    const nodes = new Map(p.nodes.map((n) => [n.id, n]));
    const child = (id: string): object => {
        const n = nodes.get(id)!;
        return {
            id,
            width: n.width,
            height: n.height,
            layoutOptions: {
                'elk.padding': '[top=58,left=20,bottom=20,right=20]',
                'elk.direction': 'DOWN',
                'elk.spacing.nodeNode': '18',
            },
            ...(n.expanded ? { children: n.childIds.map(child) } : {}),
        };
    };
    return {
        id: 'layout-root',
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.randomSeed': '42',
            'elk.direction': p.direction ?? 'RIGHT',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
            'elk.spacing.nodeNode': '42',
            'elk.layered.spacing.nodeNodeBetweenLayers': '76',
            'elk.separateConnectedComponents': 'true',
            'elk.aspectRatio': '1.4',
            'elk.padding': '[top=25,left=25,bottom=25,right=25]',
        },
        children: p.roots.map(child),
        edges: p.bundles
            .filter((b) => p.layoutBundleIds.includes(b.id))
            .map((b) => ({ id: b.id, sources: [b.source], targets: [b.target] })),
    };
}
// @topic elk-graph-layout
/** ELK sections are relative to their declared containing graph. Some versions keep
 * these edges in the root edge array and identify that graph with `edge.container`.
 * Collect all origins first: the array location alone does not identify the origin.
 */
export function flattenLayout(graph: any): LayoutResult {
    const result: LayoutResult = { nodes: {}, edges: {}, width: graph.width ?? 1, height: graph.height ?? 1 };
    const origins = new Map<string, { x: number; y: number }>();
    const visitNodes = (g: any, x: number, y: number) => {
        origins.set(g.id, { x, y });
        for (const c of g.children ?? []) {
            const cx = x + (c.x ?? 0),
                cy = y + (c.y ?? 0);
            result.nodes[c.id] = { x: cx, y: cy, width: c.width, height: c.height };
            visitNodes(c, cx, cy);
        }
    };
    const visitEdges = (g: any) => {
        for (const e of g.edges ?? []) {
            const origin = origins.get(e.container ?? g.id);
            if (!origin) throw new Error('Unknown ELK edge container: ' + e.container);
            for (const label of e.labels ?? [])
                (result.edgeLabels ??= {})[label.id] = {
                    x: origin.x + label.x,
                    y: origin.y + label.y,
                    width: label.width,
                    height: label.height,
                };
            const section = e.sections?.[0];
            if (section)
                result.edges[e.id] = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map(
                    (q: any) => ({ x: origin.x + q.x, y: origin.y + q.y }),
                );
        }
        for (const c of g.children ?? []) visitEdges(c);
    };
    visitNodes(graph, 0, 0);
    visitEdges(graph);
    return result;
}
