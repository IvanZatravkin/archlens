/** Pure grid projection, row folding, summary columns, hover evidence, and busy-module detection. */
import { edgeBundleId, WorkspaceIndex } from './index';
import type {
    BundleMetrics,
    Measure,
    ProjectedNode,
    RelationFilter,
    RelationshipBundle,
    WorkspaceProjection,
} from './model';
import type { EdgeDelta, Location, Status } from '../core/model';

export const LEFT_SUMMARY_ID = '@grid/outside-callers';
export const RIGHT_SUMMARY_ID = '@grid/outside-targets';
export const FOLD_ROW_PREFIX = '@grid/fold/';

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

export function metricValue(m: BundleMetrics, metric: Measure): number {
    // All-kind sites are deliberately not summed: imports/calls/references can describe the same use.
    if (metric === 'sites')
        return Math.max(0, ...Object.values(m.families).map((f) => Math.max(f!.before.sites, f!.after.sites)));
    const key = metric === 'consumers' ? 'sources' : metric === 'surface' ? 'targets' : 'files';
    return Math.max(m.before[key], m.after[key]);
}

export function deltaText(m: BundleMetrics): string {
    return (
        [m.added ? `+${m.added}` : '', m.removed ? `−${m.removed}` : '', m.modified ? `~${m.modified}` : '']
            .filter(Boolean)
            .join(' ') || `${m.retained} retained`
    );
}

/** Cell revision colour state: pure addition, pure removal, mixed/modified change, or unchanged retained. */
export function cellStatus(m: BundleMetrics): Status {
    if (!m.before.relations && m.after.relations) return 'added';
    if (m.before.relations && !m.after.relations) return 'removed';
    if (m.added > 0 || m.removed > 0 || m.modified > 0) return 'modified';
    return 'unchanged';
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

export function cellKey(rowId: string, colId: string): string {
    return `${rowId}\0${colId}`;
}

export function gridEndpointLabel(id: string): string | undefined {
    if (id === LEFT_SUMMARY_ID) return 'Outside callers';
    if (id === RIGHT_SUMMARY_ID) return 'Outside targets';
    if (id.startsWith(FOLD_ROW_PREFIX)) return 'Folded unchanged units';
    return undefined;
}

function parentPath(path: string): string | undefined {
    const slash = path.lastIndexOf('/');
    return slash > 0 ? path.slice(0, slash) : undefined;
}

function foldSublabel(labels: string[]): string {
    if (labels.length <= 2) return labels.join(', ');
    return `${labels.slice(0, 2).join(', ')}, +${labels.length - 2}`;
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

    const foldGroups = new Map<string, string[]>();
    const unitFoldKey = new Map<string, string>();
    for (const u of unitIds) {
        const n = byId.get(u);
        if (!n || n.status !== 'unchanged' || n.kind === 'remainder' || n.kind === 'scope' || changedUnits.has(u))
            continue;
        const inc = [...(inSources.get(u) ?? [])].sort().join('\u0001');
        const out = [...(outTargets.get(u) ?? [])].sort().join('\u0001');
        const key = `${inc}\u0002${out}`;
        unitFoldKey.set(u, key);
        if (!foldGroups.has(key)) foldGroups.set(key, []);
        foldGroups.get(key)!.push(u);
    }

    const rows: GridRow[] = [];
    const seenFoldKeys = new Set<string>();
    let foldedGroupCount = 0;
    let foldedUnitCount = 0;
    for (const u of unitIds) {
        const n = byId.get(u)!;
        const key = unitFoldKey.get(u);
        const members = key ? foldGroups.get(key)! : [];
        if (members.length >= 2 && key && !options.unfoldedGroups?.has(key)) {
            if (seenFoldKeys.has(key)) continue;
            seenFoldKeys.add(key);
            foldedGroupCount++;
            foldedUnitCount += members.length;
            const labels = members.map((id) => byId.get(id)!.label);
            rows.push({
                id: `${FOLD_ROW_PREFIX}${members[0]!}`,
                label: `${members.length} identical unchanged`,
                sublabel: foldSublabel(labels),
                status: 'unchanged',
                unitIds: members,
                foldedCount: members.length,
                foldKey: key,
                primaryNode: n,
                expandable: false,
            });
            continue;
        }
        rows.push({
            id: u,
            label: n.label,
            sublabel: parentPath(n.path),
            status: n.status,
            unitIds: [u],
            foldedCount: 0,
            foldKey: members.length >= 2 ? key : undefined,
            primaryNode: n,
            expandable: Boolean(n.hiddenChildren || n.kind === 'remainder'),
        });
    }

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

    const cells = new Map<string, GridCell>();
    for (const row of rows) {
        for (const col of columns) {
            const collected = new Map<string, EdgeDelta>();
            const sources = col.direction === 'used-by' ? col.nodeIds : row.unitIds;
            const targets = col.direction === 'used-by' ? row.unitIds : col.nodeIds;
            for (const s of sources)
                for (const t of targets) for (const e of edgesBetween.get(`${s}\0${t}`) ?? []) collected.set(e.id, e);
            if (!collected.size) continue;
            const items = [...collected.values()];
            const edgeIds = items.map((e) => e.id).sort();
            const metrics = index.metrics(items);
            const status = cellStatus(metrics);
            const bundleSource = sources.length === 1 ? sources[0]! : col.direction === 'used-by' ? col.id : row.id;
            const bundleTarget = targets.length === 1 ? targets[0]! : col.direction === 'used-by' ? row.id : col.id;
            const internal = sources.length === 1 && targets.length === 1 && sources[0] === targets[0];
            cells.set(cellKey(row.id, col.id), {
                id: edgeBundleId(bundleSource, bundleTarget),
                rowId: row.id,
                colId: col.id,
                direction: col.direction,
                edgeIds,
                metrics,
                status,
                bundle: {
                    id: edgeBundleId(bundleSource, bundleTarget),
                    source: bundleSource,
                    target: bundleTarget,
                    edgeIds,
                    metrics,
                    internal,
                },
            });
        }
    }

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

function edgeLocations(edge: EdgeDelta): Location[] {
    const after = edge.after?.evidence?.length
        ? edge.after.evidence
        : (edge.after?.occurrences?.map((o) => o.location) ?? []);
    if (after.length) return after;
    return edge.before?.evidence?.length
        ? edge.before.evidence
        : (edge.before?.occurrences?.map((o) => o.location) ?? []);
}

function collectSiteStrings(
    index: WorkspaceIndex,
    edgeIds: string[],
    maxSites = 4,
): { sites: string[]; total: number } {
    const seen = new Set<string>();
    const sites: string[] = [];
    for (const eid of edgeIds) {
        const edge = index.edges.get(eid);
        if (!edge) continue;
        for (const loc of edgeLocations(edge)) {
            const formatted = `${loc.file}:${loc.line} (${edge.kind})`;
            if (seen.has(formatted)) continue;
            seen.add(formatted);
            if (sites.length < maxSites) sites.push(formatted);
        }
    }
    return { sites, total: seen.size };
}

export function gridCellHoverDetail(
    index: WorkspaceIndex,
    cell: GridCell,
    row: GridRow,
    col: GridColumn,
    byId: Map<string, ProjectedNode>,
    measure: Measure,
): GridHoverDetail {
    const rowNames = row.unitIds.map((id) => byId.get(id)?.label ?? id);
    const rowTitle = row.foldedCount ? `${row.label} (${rowNames.join(', ')})` : row.primaryNode.path || row.label;
    const colTitle = col.fullLabel;
    const title = cell.direction === 'used-by' ? `${colTitle} → ${rowTitle}` : `${rowTitle} → ${colTitle}`;
    const subtitle =
        cell.direction === 'used-by'
            ? `used by · ${cell.edgeIds.length} relationship${cell.edgeIds.length === 1 ? '' : 's'}`
            : `uses · ${cell.edgeIds.length} relationship${cell.edgeIds.length === 1 ? '' : 's'}`;
    const countLabel = `${metricValue(cell.metrics, measure)} ${measure}`;
    const deltaLabel = `+${cell.metrics.added} −${cell.metrics.removed}${cell.metrics.modified ? ` ~${cell.metrics.modified}` : ''} (${cell.metrics.retained} retained)`;
    const { sites, total } = collectSiteStrings(index, cell.edgeIds);
    return { title, subtitle, countLabel, deltaLabel, sites, totalSites: total };
}

export function gridRowHoverDetail(
    index: WorkspaceIndex,
    model: GridModel,
    row: GridRow,
    byId: Map<string, ProjectedNode>,
    measure: Measure,
): GridHoverDetail {
    const edgeIds = new Set<string>();
    let usesCount = 0;
    let usedByCount = 0;
    for (const col of model.columns) {
        const c = model.cells.get(cellKey(row.id, col.id));
        if (!c) continue;
        for (const id of c.edgeIds) edgeIds.add(id);
        if (c.direction === 'used-by') usedByCount += c.edgeIds.length;
        else usesCount += c.edgeIds.length;
    }
    const items = [...edgeIds].map((id) => index.edges.get(id)).filter((e): e is EdgeDelta => !!e);
    const m = index.metrics(items);
    const names = row.unitIds.map((id) => byId.get(id)?.label ?? id);
    const title = row.foldedCount ? `${row.label}: ${names.join(', ')}` : row.primaryNode.path || row.label;
    const subtitle = `uses ${usesCount} · used by ${usedByCount}`;
    const countLabel = `${items.length ? metricValue(m, measure) : 0} ${measure}`;
    const deltaLabel = `+${m.added} −${m.removed}${m.modified ? ` ~${m.modified}` : ''} (${m.retained} retained)`;
    const { sites, total } = collectSiteStrings(index, [...edgeIds]);
    return { title, subtitle, countLabel, deltaLabel, sites, totalSites: total };
}

export function gridColumnHoverDetail(
    index: WorkspaceIndex,
    model: GridModel,
    col: GridColumn,
    measure: Measure,
): GridHoverDetail {
    const edgeIds = new Set<string>();
    for (const row of model.rows) {
        const c = model.cells.get(cellKey(row.id, col.id));
        if (!c) continue;
        for (const id of c.edgeIds) edgeIds.add(id);
    }
    const items = [...edgeIds].map((id) => index.edges.get(id)).filter((e): e is EdgeDelta => !!e);
    const m = index.metrics(items);
    const directionWord = col.direction === 'used-by' ? 'used by' : 'uses';
    const subtitle = `${directionWord} · ${items.length} relationship${items.length === 1 ? '' : 's'}`;
    const countLabel = `${items.length ? metricValue(m, measure) : 0} ${measure}`;
    const deltaLabel = `+${m.added} −${m.removed}${m.modified ? ` ~${m.modified}` : ''} (${m.retained} retained)`;
    const { sites, total } = collectSiteStrings(index, [...edgeIds]);
    return { title: col.fullLabel, subtitle, countLabel, deltaLabel, sites, totalSites: total };
}
