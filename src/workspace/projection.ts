// @feature workspace-review-viewer

/** A visible cut partitions the evidence. Expanded ancestors are frames, not extra calls. */
import { edgeBundleId, ROOT, remainderId, scopeId, WorkspaceIndex } from './index';
import type { ProjectedNode, RelationshipBundle, WorkspaceProjection, WorkspaceState } from './model';
import type { EdgeDelta } from '../core/model';
import { familyOf } from './model';

function projectChildren(
    index: WorkspaceIndex,
    state: WorkspaceState,
    budget: number,
    expanded: ReadonlySet<string>,
    required: ReadonlySet<string>,
    nodes: ProjectedNode[],
    representatives: Map<string, string>,
    leaves: string[],
): string[] {
    const assign = (id: string, rep: string) => {
        representatives.set(id, rep);
        for (const c of index.nodes.get(id)?.children ?? []) assign(c, rep);
    };
    const makeChildren = (parentId: string, visualParent?: string): string[] => {
        const parent = index.nodes.get(parentId)!;
        const limit = Math.max(1, Math.min(500, state.limits[parentId] ?? (parentId === ROOT ? 10 : 7)));
        // Ordering is lexical and stable: metrics, selection, and temporal shading never reorder the map.
        const chosen = parent.children.filter(
            (id, i) => required.has(id) || expanded.has(id) || (i < limit && nodes.length < budget),
        );
        const hidden = parent.children.filter((id) => !chosen.includes(id));
        const out: string[] = [];
        for (const id of chosen) {
            const entity = index.nodes.get(id)!;
            const open = expanded.has(id) && entity.children.length > 0;
            const n: ProjectedNode = {
                id,
                entityId: id,
                parent: visualParent,
                label: entity.name,
                path: entity.path,
                kind: entity.kind,
                status: entity.status,
                children: [],
                expanded: open,
                represented: open ? [] : [id],
                hiddenChildren: open ? 0 : entity.children.length,
                files: entity.files,
                changedFiles: entity.changedFiles,
                changedDeclarations: entity.changedDeclarations,
                internal: 0,
                internalEdgeIds: [],
                width: 185,
                height: 76,
            };
            nodes.push(n);
            out.push(id);
            if (open) {
                if (index.incoming.has(id) || index.outgoing.has(id)) {
                    const own = scopeId(id);
                    nodes.push({
                        ...n,
                        id: own,
                        entityId: id,
                        parent: id,
                        label:
                            entity.kind === 'file'
                                ? 'Imports & file body'
                                : entity.kind === 'class'
                                  ? 'Class surface'
                                  : entity.kind === 'type' || entity.kind === 'interface'
                                    ? 'Type surface'
                                    : 'Own body',
                        kind: 'scope',
                        children: [],
                        expanded: false,
                        represented: [id],
                        hiddenChildren: 0,
                        files: 0,
                        changedFiles: 0,
                        changedDeclarations: 0,
                        height: 58,
                    });
                    leaves.push(own);
                    n.children.push(own);
                    representatives.set(id, own);
                } else representatives.set(id, id);
                n.children.push(...makeChildren(id, id));
            } else {
                leaves.push(id);
                assign(id, id);
            }
        }
        if (hidden.length) {
            const id = remainderId(parentId);
            const entities = hidden.map((id) => index.nodes.get(id)!);
            const changedFiles = entities.reduce((v, e) => v + e.changedFiles, 0);
            const changedDeclarations = entities.reduce((v, e) => v + e.changedDeclarations, 0);
            nodes.push({
                id,
                parent: visualParent,
                label: `${hidden.length} more ${parent.kind === 'file' ? 'declarations' : 'members'}`,
                path: parent.path,
                kind: 'remainder',
                status: changedFiles || changedDeclarations ? 'modified' : 'unchanged',
                children: [],
                expanded: false,
                represented: hidden,
                hiddenChildren: hidden.length,
                revealParent: parentId,
                files: entities.reduce((v, e) => v + e.files, 0),
                changedFiles,
                changedDeclarations,
                internal: 0,
                internalEdgeIds: [],
                width: 185,
                height: 70,
            });
            leaves.push(id);
            out.push(id);
            for (const h of hidden) assign(h, id);
        }
        return out;
    };
    return makeChildren(ROOT);
}

/** `reveal` picks the family whose endpoints must all be visible; it defaults to the family being filtered. */
export function projectWorkspace(
    index: WorkspaceIndex,
    state: WorkspaceState,
    budget = 96,
    reveal: WorkspaceState['filter']['family'] = state.filter.family,
): WorkspaceProjection {
    const expanded = new Set([...state.expanded, ROOT]);
    const nodes: ProjectedNode[] = [],
        representatives = new Map<string, string>(),
        leaves: string[] = [];
    const required = new Set<string>(state.pins);
    if (state.selected?.kind === 'node') required.add(state.selected.id);
    // Crate links join manifests spread over many folders; the seven-member limit would fold most of them away.
    // The reveal depends on the family alone so filtered and unfiltered projections share one layout.
    if (reveal === 'crates')
        for (const e of index.edges.values())
            if (familyOf(e.kind) === 'crates')
                for (const manifest of [e.source, e.target]) {
                    // A root package's manifest has no crate folder to stand for it, so the file itself must stay visible.
                    required.add(manifest);
                    const crate = index.nodes.get(manifest)?.parent;
                    if (!crate) continue;
                    required.add(crate);
                    for (const a of index.ancestors.get(crate) ?? []) expanded.add(a);
                }
    // Preserve all currently expanded paths and explicitly selected/pinned endpoints.
    for (const id of [...required, ...expanded]) for (const a of index.ancestors.get(id) ?? []) required.add(a);
    const roots = projectChildren(index, state, budget, expanded, required, nodes, representatives, leaves);
    const allGroups = new Map<string, { source: string; target: string; items: EdgeDelta[] }>();
    const unknownEndpoints: string[] = [];
    let eligibleRelations = 0,
        filteredRelations = 0;
    for (const e of index.edges.values()) {
        if (!index.accepts(e, state.filter)) {
            filteredRelations++;
            continue;
        }
        eligibleRelations++;
        const s = representatives.get(e.source),
            t = representatives.get(e.target);
        if (!s || !t) {
            unknownEndpoints.push(e.id);
            continue;
        }
        const key = edgeBundleId(s, t);
        if (!allGroups.has(key)) allGroups.set(key, { source: s, target: t, items: [] });
        allGroups.get(key)!.items.push(e);
    }
    const bundles: RelationshipBundle[] = [],
        internal: RelationshipBundle[] = [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const [id, group] of [...allGroups].sort(([a], [b]) => a.localeCompare(b))) {
        const bundle: RelationshipBundle = {
            id,
            source: group.source,
            target: group.target,
            edgeIds: group.items.map((e) => e.id).sort(),
            metrics: index.metrics(group.items),
            internal: group.source === group.target,
        };
        if (bundle.internal) {
            internal.push(bundle);
            const n = byId.get(bundle.source)!;
            n.internal = bundle.edgeIds.length;
            n.internalEdgeIds = bundle.edgeIds;
        } else bundles.push(bundle);
    }
    const hiddenEntities = [...representatives].filter(
        ([id, rep]) => id !== rep && !rep.startsWith('@ws/scope/'),
    ).length;
    return {
        nodes,
        roots,
        leaves,
        bundles,
        internal,
        representatives,
        eligibleRelations,
        filteredRelations,
        unknownEndpoints,
        hiddenEntities,
        // Geometry key excludes selection/metric/view. Family filters may affect wires, not node layout.
        key: JSON.stringify(nodes.map((n) => [n.id, n.children])),
    };
}

/** Validate this invariant in tests and diagnostic builds, not by eyeballing a diagram. */
export function projectionConservation(p: WorkspaceProjection): {
    represented: number;
    unique: number;
    accounted: number;
    valid: boolean;
} {
    const ids = [...p.bundles, ...p.internal].flatMap((b) => b.edgeIds);
    const unique = new Set(ids).size;
    return {
        represented: ids.length,
        unique,
        accounted: unique + p.unknownEndpoints.length,
        valid: ids.length === unique && unique + p.unknownEndpoints.length === p.eligibleRelations,
    };
}

export function revealEntity(index: WorkspaceIndex, state: WorkspaceState, id: string): WorkspaceState {
    if (!index.nodes.has(id)) return state;
    const expanded = new Set([...state.expanded, ...(index.ancestors.get(id) ?? [])]);
    const limits = { ...state.limits };
    for (const key of [...(index.ancestors.get(id) ?? []), id]) {
        const p = index.nodes.get(key)?.parent;
        if (p) {
            const at = index.nodes.get(p)!.children.indexOf(key);
            // The selected node is required independently of this limit; avoid expanding hundreds of siblings.
            if (at < 7) limits[p] = Math.max(limits[p] ?? 7, at + 1);
        }
    }
    return { ...state, expanded: [...expanded], limits, selected: { kind: 'node', id } };
}

// @topic elk-graph-layout
/** ELK operates only on a bounded visible projection, never on every source declaration. */
export function workspaceElkInput(p: WorkspaceProjection): object {
    const byId = new Map(p.nodes.map((n) => [n.id, n]));
    const node = (id: string): object => {
        const n = byId.get(id)!;
        return {
            id,
            width: n.width,
            height: n.height,
            layoutOptions: {
                'elk.padding': '[top=46,left=18,bottom=18,right=18]',
                'elk.direction': 'DOWN',
                'elk.spacing.nodeNode': '22',
                'elk.layered.spacing.nodeNodeBetweenLayers': '40',
            },
            ...(n.children.length ? { children: n.children.map(node) } : {}),
        };
    };
    return {
        id: '@workspace-layout',
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.randomSeed': '42',
            'elk.direction': 'RIGHT',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
            'elk.spacing.nodeNode': '42',
            'elk.layered.spacing.nodeNodeBetweenLayers': '70',
            'elk.separateConnectedComponents': 'true',
            'elk.aspectRatio': '1.5',
            'elk.padding': '[top=28,left=28,bottom=28,right=28]',
        },
        children: p.roots.map(node),
        edges: p.bundles.map((b, i) => ({ id: 'ws-edge-' + i, sources: [b.source], targets: [b.target] })),
    };
}
