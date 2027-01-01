// @feature workspace-review-viewer

/** Pure grid indexing, summary columns, and busy-module detection. */
import { WorkspaceIndex } from './index';
import { buildGridCells } from './grid-metrics';
import { FOLD_ROW_PREFIX, foldGridRows } from './grid-fold';
import type { BundleMetrics, ProjectedNode, RelationFilter, RelationshipBundle, WorkspaceProjection } from './model';
import type { EdgeDelta, Status } from '../core/model';

export { FOLD_ROW_PREFIX } from './grid-fold';
export {
    cellKey,
    cellStatus,
    deltaText,
    gridCellHoverDetail,
    gridColumnHoverDetail,
    gridRowHoverDetail,
    metricValue,
} from './grid-metrics';

export const LEFT_SUMMARY_ID = '@grid/outside-callers';
export const RIGHT_SUMMARY_ID = '@grid/outside-targets';

export interface GridOptions {
    scopeId?: string;
    expandLeft?: boolean;
    expandRight?: boolean;
    unfoldedGroups?: ReadonlySet<string>;
}
export interface GridRow {
    id: string;
    label: string;
    sublabel?: string;
    status: Status | 'unknown';
    unitIds: string[];
    foldedCount: number;
    foldKey?: string;
    primaryNode: ProjectedNode;
    expandable: boolean;
}
export interface GridColumn {
    id: string;
    label: string;
    fullLabel: string;
    status: Status | 'unknown';
    group: 'left' | 'middle' | 'right';
    direction: 'used-by' | 'uses';
    nodeIds: string[];
    collapsedCount: number;
    primaryNode?: ProjectedNode;
}
export interface GridCell {
    id: string;
    rowId: string;
    colId: string;
    direction: 'used-by' | 'uses';
    edgeIds: string[];
    metrics: BundleMetrics;
    status: Status;
    bundle: RelationshipBundle;
}
export interface GridSummary {
    scopeId?: string;
    scopeLabel?: string;
    unitCount: number;
    rowCount: number;
    foldedGroupCount: number;
    foldedUnitCount: number;
    leftCallerCount: number;
    leftExpanded: boolean;
    rightTargetCount: number;
    rightExpanded: boolean;
    hiddenMembers: number;
    filteredRelations: number;
}
export interface GridModel {
    rows: GridRow[];
    columns: GridColumn[];
    cells: Map<string, GridCell>;
    summary: GridSummary;
}
export interface GridHoverDetail {
    title: string;
    subtitle: string;
    countLabel: string;
    deltaLabel: string;
    sites: string[];
    totalSites: number;
}

export function moduleGraphCounts(
    index: WorkspaceIndex,
    boxId: string,
    filter: RelationFilter,
): { boxes: number; links: number } {
    const box = index.nodes.get(boxId);
    if (!box || box.children.length < 2) return { boxes: box?.children.length ?? 0, links: 0 };
    const childOf = new Map<string, string>();
    for (const childId of box.children) {
        const stack = [childId];
        while (stack.length) {
            const id = stack.pop()!;
            childOf.set(id, childId);
            for (const sub of index.nodes.get(id)?.children ?? []) stack.push(sub);
        }
    }
    const pairs = new Set<string>();
    for (const nodeId of childOf.keys()) {
        const sRep = childOf.get(nodeId)!;
        for (const e of index.outgoing.get(nodeId) ?? []) {
            if (!index.accepts(e, filter)) continue;
            const tRep = childOf.get(e.target);
            if (tRep && tRep !== sRep) pairs.add(`${sRep}\0${tRep}`);
        }
    }
    return { boxes: box.children.length, links: pairs.size };
}

/** A box defaults to grid when its internal graph would need more connecting lines than boxes. */
export function isBusyModule(index: WorkspaceIndex, boxId: string, filter: RelationFilter): boolean {
    const { boxes, links } = moduleGraphCounts(index, boxId, filter);
    return links > boxes;
}

export function gridEndpointLabel(id: string): string | undefined {
    if (id === LEFT_SUMMARY_ID) return 'Outside callers';
    if (id === RIGHT_SUMMARY_ID) return 'Outside targets';
    if (id.startsWith(FOLD_ROW_PREFIX)) return 'Folded unchanged units';
    return undefined;
}

function combinedStatus(statuses: Array<Status | 'unknown'>): Status | 'unknown' {
    if (statuses.some((s) => s === 'modified')) return 'modified';
    const hasAdd = statuses.some((s) => s === 'added');
    const hasRem = statuses.some((s) => s === 'removed');
    if (hasAdd && hasRem) return 'modified';
    if (hasAdd) return 'added';
    if (hasRem) return 'removed';
    if (statuses.some((s) => s === 'unknown')) return 'unknown';
    return 'unchanged';
}

function inProjectionScope(
    node: ProjectedNode | undefined,
    scopeId: string,
    byId: Map<string, ProjectedNode>,
): boolean {
    let cur = node;
    while (cur) {
        if (cur.id === scopeId || cur.revealParent === scopeId) return true;
        cur = cur.parent ? byId.get(cur.parent) : undefined;
    }
    return false;
}

function buildGridColumns(
    projection: WorkspaceProjection,
    byId: Map<string, ProjectedNode>,
    unitIds: string[],
    unitSet: Set<string>,
    scoped: boolean,
    options: GridOptions,
): {
    columns: GridColumn[];
    leftCallerIds: string[];
    rightTargetIds: string[];
    leftExpanded: boolean;
    rightExpanded: boolean;
} {
    const sortNodeIds = (ids: Iterable<string>) =>
        [...new Set(ids)].sort((a, b) => {
            const na = byId.get(a);
            const nb = byId.get(b);
            return (na?.path || na?.label || a).localeCompare(nb?.path || nb?.label || b) || a.localeCompare(b);
        });

    const leftCallerIds = scoped
        ? sortNodeIds(
              projection.bundles.filter((b) => !unitSet.has(b.source) && unitSet.has(b.target)).map((b) => b.source),
          )
        : [];
    const rightTargetIds = scoped
        ? sortNodeIds(
              projection.bundles.filter((b) => unitSet.has(b.source) && !unitSet.has(b.target)).map((b) => b.target),
          )
        : [];

    const columns: GridColumn[] = [];
    const leftExpanded = Boolean(options.expandLeft);
    const rightExpanded = Boolean(options.expandRight);
    const gridColumnId = (group: GridColumn['group'], nodeId: string): string =>
        group === 'middle' ? nodeId : `@grid/${group}/${nodeId}`;
    const makeIndividualColumn = (
        nodeId: string,
        group: GridColumn['group'],
        direction: GridColumn['direction'],
    ): GridColumn => {
        const n = byId.get(nodeId)!;
        return {
            id: gridColumnId(group, nodeId),
            label: n.label,
            fullLabel: n.path || n.label,
            status: n.status,
            group,
            direction,
            nodeIds: [nodeId],
            collapsedCount: 0,
            primaryNode: n,
        };
    };

    if (leftCallerIds.length) {
        if (leftExpanded) {
            for (const id of leftCallerIds) columns.push(makeIndividualColumn(id, 'left', 'used-by'));
        } else {
            const names = leftCallerIds.map((id) => byId.get(id)?.label ?? id);
            columns.push({
                id: LEFT_SUMMARY_ID,
                label: `Callers (${leftCallerIds.length}) · used by`,
                fullLabel: `Outside callers (${leftCallerIds.length}): ${names.join(', ')}`,
                status: combinedStatus(leftCallerIds.map((id) => byId.get(id)?.status ?? 'unknown')),
                group: 'left',
                direction: 'used-by',
                nodeIds: leftCallerIds,
                collapsedCount: leftCallerIds.length,
            });
        }
    }
    for (const id of unitIds) columns.push(makeIndividualColumn(id, 'middle', 'uses'));
    if (rightTargetIds.length) {
        if (rightExpanded) {
            for (const id of rightTargetIds) columns.push(makeIndividualColumn(id, 'right', 'uses'));
        } else {
            const names = rightTargetIds.map((id) => byId.get(id)?.label ?? id);
            columns.push({
                id: RIGHT_SUMMARY_ID,
                label: `Targets (${rightTargetIds.length}) · uses`,
                fullLabel: `Outside targets (${rightTargetIds.length}): ${names.join(', ')}`,
                status: combinedStatus(rightTargetIds.map((id) => byId.get(id)?.status ?? 'unknown')),
                group: 'right',
                direction: 'uses',
                nodeIds: rightTargetIds,
                collapsedCount: rightTargetIds.length,
            });
        }
    }
    return { columns, leftCallerIds, rightTargetIds, leftExpanded, rightExpanded };
}

export function buildModuleGrid(
    index: WorkspaceIndex,
    projection: WorkspaceProjection,
    options: GridOptions = {},
): GridModel {
    const byId = new Map(projection.nodes.map((n) => [n.id, n]));
    const scopeNode = options.scopeId ? byId.get(options.scopeId) : undefined;
    const scopedUnits =
        scopeNode && scopeNode.expanded && scopeNode.children.length
            ? projection.leaves.filter((id) => inProjectionScope(byId.get(id), scopeNode.id, byId))
            : [];
    const scoped = scopedUnits.length > 0;
    const unitIds = scoped ? scopedUnits : projection.leaves;
    const unitSet = new Set(unitIds);

    const edgesBetween = new Map<string, EdgeDelta[]>();
    const outTargets = new Map<string, Set<string>>();
    const inSources = new Map<string, Set<string>>();
    const changedUnits = new Set<string>();

    const recordBundleEdges = (b: RelationshipBundle) => {
        const key = `${b.source}\0${b.target}`;
        const list = b.edgeIds.map((id) => index.edges.get(id)).filter((e): e is EdgeDelta => !!e);
        edgesBetween.set(key, list);
        const changed = list.some((e) => e.status !== 'unchanged');
        if (unitSet.has(b.source)) {
            if (b.source !== b.target) {
                if (!outTargets.has(b.source)) outTargets.set(b.source, new Set());
                outTargets.get(b.source)!.add(b.target);
            }
            if (changed) changedUnits.add(b.source);
        }
        if (unitSet.has(b.target)) {
            if (b.source !== b.target) {
                if (!inSources.has(b.target)) inSources.set(b.target, new Set());
                inSources.get(b.target)!.add(b.source);
            }
            if (changed) changedUnits.add(b.target);
        }
    };
    for (const b of projection.bundles) recordBundleEdges(b);
    for (const b of projection.internal) recordBundleEdges(b);

    const { rows, foldedGroupCount, foldedUnitCount } = foldGridRows(
        unitIds,
        byId,
        inSources,
        outTargets,
        changedUnits,
        options.unfoldedGroups,
    );
    const { columns, leftCallerIds, rightTargetIds, leftExpanded, rightExpanded } = buildGridColumns(
        projection,
        byId,
        unitIds,
        unitSet,
        scoped,
        options,
    );

    const cells = buildGridCells(index, rows, columns, edgesBetween);

    const hiddenMembers = scoped
        ? unitIds.reduce((sum, id) => {
              const n = byId.get(id);
              return sum + (n?.kind === 'remainder' ? n.hiddenChildren : 0);
          }, 0)
        : projection.hiddenEntities;

    return {
        rows,
        columns,
        cells,
        summary: {
            scopeId: scoped ? scopeNode!.id : undefined,
            scopeLabel: scoped ? scopeNode!.path || scopeNode!.label : undefined,
            unitCount: unitIds.length,
            rowCount: rows.length,
            foldedGroupCount,
            foldedUnitCount,
            leftCallerCount: leftCallerIds.length,
            leftExpanded,
            rightTargetCount: rightTargetIds.length,
            rightExpanded,
            hiddenMembers,
            filteredRelations: projection.filteredRelations,
        },
    };
}
