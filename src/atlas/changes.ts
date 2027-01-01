// @feature standalone-code-atlas

/** Full-index review navigation. Independent of visible nodes, camera and edge filters. */
import type { AtlasIndex } from './index';
import type { Entity } from './model';
import type { Status } from '../core/model';

export interface ChangeQuery {
    kind?: 'functions' | 'all';
    status?: Exclude<Status, 'unchanged'> | 'all';
    text?: string;
    includeTests?: boolean;
    includeGenerated?: boolean;
    offset?: number;
    limit?: number;
}
export function isCallable(entity: Entity): boolean {
    return ['function', 'method', 'constructor'].includes(entity.kind) || !!entity.node?.callable;
}
export function changedDeclarations(index: AtlasIndex, query: ChangeQuery = {}) {
    const text = (query.text ?? '').trim().toLowerCase();
    const items = index.sortedEntities.filter((e) => {
        if (!e.node || ['file', 'package'].includes(e.kind) || e.status === 'unchanged') return false;
        if (query.kind === 'functions' && !isCallable(e)) return false;
        if (query.status && query.status !== 'all' && e.status !== query.status) return false;
        if (query.includeTests === false && e.node.test) return false;
        if (query.includeGenerated === false && e.node.generated) return false;
        return !text || `${e.node.qualifiedName} ${e.path}`.toLowerCase().includes(text);
    });
    const rank: Record<Status, number> = { modified: 0, added: 1, removed: 2, unchanged: 3 };
    items.sort(
        (a, b) =>
            rank[a.status] - rank[b.status] ||
            a.path.localeCompare(b.path) ||
            a.node!.location.line - b.node!.location.line ||
            a.id.localeCompare(b.id),
    );
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const limit = Math.max(1, Math.min(500, Math.floor(query.limit ?? 50)));
    return {
        items: items.slice(offset, offset + limit),
        total: items.length,
        next: offset + limit < items.length ? offset + limit : undefined,
    };
}
