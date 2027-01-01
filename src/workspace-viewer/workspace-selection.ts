// @feature workspace-review-viewer

import { isBusyModule } from '../workspace/grid';
import { ROOT, type WorkspaceIndex } from '../workspace/index';
import { projectWorkspace, revealEntity } from '../workspace/projection';
import type { EdgeDelta } from '../core/model';
import type { ProjectedNode, RelationshipBundle, WorkspaceProjection, WorkspaceState } from '../workspace/model';

const ALL = { family: 'all' as const, tests: true, generated: true, changesOnly: false };

// @topic viewer-dom-inspection
export function workspaceLayoutProjection(index: WorkspaceIndex, state: WorkspaceState): WorkspaceProjection {
    return projectWorkspace(index, { ...state, filter: ALL }, undefined, state.filter.family);
}

// @topic viewer-dom-inspection
export function selectedEdges(
    index: WorkspaceIndex,
    projection: WorkspaceProjection,
    state: WorkspaceState,
): EdgeDelta[] {
    if (!state.selected) return [];
    if (state.selected.kind === 'bundle') {
        const selection = state.selected;
        const ids =
            selection.edgeIds ??
            [...projection.bundles, ...projection.internal].find(
                (bundle) => bundle.source === selection.source && bundle.target === selection.target,
            )?.edgeIds ??
            [];
        return ids
            .map((id) => index.edges.get(id))
            .filter((edge): edge is EdgeDelta => !!edge)
            .filter((edge) => index.accepts(edge, state.filter));
    }
    const id = state.selected.id,
        node = index.nodes.get(id);
    if (node) return index.relationships(id, 'both', state.filter);
    return [...index.edges.values()].filter(
        (edge) =>
            index.accepts(edge, state.filter) &&
            (projection.representatives.get(edge.source) === id || projection.representatives.get(edge.target) === id),
    );
}

// @topic viewer-dom-inspection
export function nodeSelection(state: WorkspaceState, node: ProjectedNode): WorkspaceState {
    const id = node.entityId ?? node.id;
    return { ...state, guideCursor: undefined, selected: { kind: 'node', id }, detail: 'interactions' };
}

// @topic viewer-dom-inspection
export function entitySelection(index: WorkspaceIndex, state: WorkspaceState, id: string): WorkspaceState {
    return revealEntity(
        index,
        {
            ...state,
            view: state.view === 'change' ? 'map' : state.view,
            guideCursor: undefined,
            detail: 'interactions',
        },
        id,
    );
}

// @topic viewer-dom-inspection
export function bundleSelection(
    index: WorkspaceIndex,
    state: WorkspaceState,
    bundle: Pick<RelationshipBundle, 'source' | 'target' | 'edgeIds'>,
): WorkspaceState {
    const endpoints = [bundle.source, bundle.target].filter((id) => index.nodes.has(id));
    return {
        ...state,
        pins: [...new Set([...state.pins, ...endpoints])],
        expanded: [...new Set([...state.expanded, ...endpoints.flatMap((id) => index.ancestors.get(id) ?? [])])],
        selected: {
            kind: 'bundle' as const,
            source: bundle.source,
            target: bundle.target,
            edgeIds: [...bundle.edgeIds],
        },
        detail: 'interactions' as const,
    };
}

// @topic viewer-dom-inspection
export function toggleExpandedScope(index: WorkspaceIndex, next: WorkspaceState, id: string): void {
    if (next.expanded.includes(id)) {
        // Collapse descendants too. They remain in the index and can be restored with Back.
        next.expanded = next.expanded.filter((x) => !index.within(x, id));
        if (next.selected?.kind === 'node' && index.within(next.selected.id, id)) next.selected = { kind: 'node', id };
        if (next.matrixScope && index.within(next.matrixScope, id)) next.matrixScope = undefined;
        return;
    }
    next.expanded.push(id);
    if (isBusyModule(index, id, next.filter)) {
        const childCount = index.nodes.get(id)?.children.length ?? 0;
        next.limits[id] = Math.max(next.limits[id] ?? 7, Math.min(80, childCount));
        next.view = 'matrix';
        next.matrixScope = id;
        next.matrixCamera = undefined;
    }
}

// @topic viewer-dom-inspection
export function revealRemainder(state: WorkspaceState, id: string): WorkspaceState {
    const next = structuredClone(state);
    next.limits[id] = (next.limits[id] ?? (id === ROOT ? 10 : 7)) + 12;
    return next;
}

// @topic viewer-dom-inspection
export function expandSelection(index: WorkspaceIndex, state: WorkspaceState, node: ProjectedNode): WorkspaceState {
    const next =
        node.kind === 'remainder' && node.revealParent
            ? revealRemainder(state, node.revealParent)
            : structuredClone(state);
    if (!(node.kind === 'remainder' && node.revealParent)) toggleExpandedScope(index, next, node.entityId ?? node.id);
    return next;
}

// @topic viewer-dom-inspection
export function createWorkspaceSelectionActions(
    index: WorkspaceIndex,
    getState: () => WorkspaceState,
    getAllProjection: () => WorkspaceProjection,
    commit: (next: WorkspaceState, structure?: boolean, anchor?: string, revealId?: string) => void,
    focusPair: (source: string, target: string) => void,
) {
    return {
        selectNode: (node: ProjectedNode) => commit(nodeSelection(getState(), node)),
        selectEntity: (id: string) => {
            const next = entitySelection(index, getState(), id);
            const projected = workspaceLayoutProjection(index, next);
            commit(next, projected.key !== getAllProjection().key, undefined, id);
        },
        selectBundle: (bundle: Pick<RelationshipBundle, 'source' | 'target' | 'edgeIds'>) => {
            const next = bundleSelection(index, getState(), bundle);
            commit(next, workspaceLayoutProjection(index, next).key !== getAllProjection().key);
            focusPair(bundle.source, bundle.target);
        },
        expand: (node: ProjectedNode) => commit(expandSelection(index, getState(), node), true, node.id),
    };
}
