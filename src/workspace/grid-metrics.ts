// @feature workspace-review-viewer

/** Computes grid cell metrics and the textual evidence shown for cells, rows, and columns. */
import { edgeBundleId } from './index';
import type { WorkspaceIndex } from './index';
import type { BundleMetrics, Measure, ProjectedNode } from './model';
import type { GridCell, GridColumn, GridHoverDetail, GridModel, GridRow } from './grid';
import type { EdgeDelta, Location, Status } from '../core/model';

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

export function cellKey(rowId: string, colId: string): string {
    return `${rowId}\0${colId}`;
}

export function buildGridCells(
    index: WorkspaceIndex,
    rows: GridRow[],
    columns: GridColumn[],
    edgesBetween: Map<string, EdgeDelta[]>,
): Map<string, GridCell> {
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
    return cells;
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
