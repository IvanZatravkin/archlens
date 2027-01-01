// @feature local-source-review

import type { ReviewViewsData } from './model';
import type { NodeDelta, EdgeDelta, Status } from '../core/model';
import { modules, boundaries, moduleOf, changedDeclarations, reviewable } from './queries';

export type RelationshipFamily = 'type' | 'call' | 'import' | 'value';
export function relationFamily(kind: string): RelationshipFamily {
    return ['type-reference', 'type-import'].includes(kind)
        ? 'type'
        : ['call', 'construct'].includes(kind)
          ? 'call'
          : ['import', 'reexport'].includes(kind)
            ? 'import'
            : 'value';
}
export const deltaMark = (s: string) => (s === 'added' ? '+' : s === 'removed' ? '−' : s === 'modified' ? '±' : '·');
export function moduleStatus(data: ReviewViewsData, id: string): Status {
    const fs = modules(data).find((m) => m.id === id)?.files ?? [];
    return fs.length && fs.every((f) => f.status === 'added')
        ? 'added'
        : fs.length && fs.every((f) => f.status === 'removed')
          ? 'removed'
          : fs.some((f) => f.status !== 'unchanged')
            ? 'modified'
            : 'unchanged';
}
export function projectSelection(data: ReviewViewsData, query = '', kind = 'all', includeUnchanged = false) {
    const q = query.toLowerCase();
    const match = (n: NodeDelta) =>
        reviewable(n) &&
        (includeUnchanged || n.status !== 'unchanged') &&
        (kind === 'all' ||
            (kind === 'types' && ['type', 'interface', 'enum'].includes(n.kind)) ||
            (kind === 'classes' && n.kind === 'class') ||
            (kind === 'functions' && !!n.callable)) &&
        (!q || `${n.qualifiedName} ${n.file}`.toLowerCase().includes(q));
    const entities = data.review.nodes.filter(match);
    const groups = modules(data).filter(
        (m) =>
            entities.some((n) => moduleOf(n.file, data) === m.id) ||
            (kind === 'all' &&
                m.files.some(
                    (f) => (includeUnchanged || f.status !== 'unchanged') && (!q || f.path.toLowerCase().includes(q)),
                )),
    );
    const bs = boundaries(data);
    // Include unchanged endpoints as context, not as fabricated changed modules.
    const ids = new Set(groups.map((g) => g.id));
    if (!q && kind === 'all')
        for (const b of bs)
            if (b.changed && (ids.has(b.from) || ids.has(b.to))) {
                ids.add(b.from);
                ids.add(b.to);
            }
    return {
        groups: modules(data).filter((m) => ids.has(m.id)),
        entities,
        boundaries: bs.filter((b) => ids.has(b.from) && ids.has(b.to)),
        totalEntities: changedDeclarations(data).length,
    };
}
export function relatedEntities(data: ReviewViewsData, id: string, direction: 'in' | 'out' = 'in') {
    const nodes = new Map(data.review.nodes.map((n) => [n.id, n]));
    const edges = data.review.edges.filter((e) => (direction === 'in' ? e.target === id : e.source === id));
    return edges
        .map((edge) => ({ edge, node: nodes.get(direction === 'in' ? edge.source : edge.target)! }))
        .filter((r) => r.node);
}
/** Enclosing declaration is a container, not a replacement for member evidence. */
export function ownerDeclaration(data: ReviewViewsData, id: string): NodeDelta | undefined {
    const map = new Map(data.review.nodes.map((n) => [n.id, n]));
    let n = map.get(id);
    const seen = new Set<string>();
    while (n?.ownerId && !seen.has(n.id)) {
        seen.add(n.id);
        const p = map.get(n.ownerId);
        if (!p || p.kind === 'file') break;
        if (['type', 'interface', 'class', 'function', 'method', 'constructor'].includes(p.kind)) return p;
        n = p;
    }
    return n;
}
export function boundaryStatus(edges: EdgeDelta[]): Status {
    return edges.every((e) => e.status === 'added')
        ? 'added'
        : edges.every((e) => e.status === 'removed')
          ? 'removed'
          : edges.some((e) => e.status !== 'unchanged')
            ? 'modified'
            : 'unchanged';
}
