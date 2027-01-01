// @feature standalone-code-atlas

/** Pure, shared full-index queries. No DOM, filesystem, compiler or network dependencies. */
import type { EdgeDelta, Occurrence, Review } from '../core/model';
import type { AtlasData, Entity, QueryOptions, QueryPage, Revision, UsageGroup } from './model';
export const ROOT = '@root';
export const EXTERNAL = '@external';
export const directoryId = (path: string): string => '@directory/' + path;
const dirname = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function existsIn(edge: EdgeDelta, revision: Revision): boolean {
    return revision === 'delta' || !!edge[revision === 'base' ? 'before' : 'after'];
}
export function sites(edge: EdgeDelta, revision: Revision): number {
    return revision === 'delta'
        ? Math.max(edge.before?.evidence.length ?? 0, edge.after?.evidence.length ?? 0)
        : (edge[revision === 'base' ? 'before' : 'after']?.evidence.length ?? 0);
}
export function sideEdge(edge: EdgeDelta, revision: 'base' | 'head') {
    return revision === 'base' ? edge.before : edge.after;
}
export function occurrences(edge: EdgeDelta, revision: 'base' | 'head'): Occurrence[] {
    const e = sideEdge(edge, revision);
    return (
        e?.occurrences ??
        e?.evidence.map((location) => ({ location, ownerId: e.source, text: '', fingerprint: '' })) ??
        []
    );
}
export function isChanged(edge: EdgeDelta): boolean {
    return edge.status !== 'unchanged' || !!edge.changes?.context;
}
export class AtlasIndex {
    readonly entities = new Map<string, Entity>();
    readonly edges = new Map<string, EdgeDelta>();
    readonly incoming = new Map<string, EdgeDelta[]>();
    readonly outgoing = new Map<string, EdgeDelta[]>();
    readonly ancestors = new Map<string, string[]>();
    readonly roots: string[];
    readonly sortedEntities: Entity[];
    readonly sortedEdges: EdgeDelta[];
    readonly review: Review;
    constructor(readonly data: AtlasData) {
        this.review = data.review;
        this.entities.set(ROOT, this.container(ROOT, 'Project', 'root', ''));
        const ensureDir = (path: string): string => {
            if (!path) return ROOT;
            const id = directoryId(path);
            if (!this.entities.has(id))
                this.entities.set(id, {
                    ...this.container(id, basename(path), 'directory', path),
                    parentId: ensureDir(dirname(path)),
                });
            return id;
        };
        for (const n of this.review.nodes) {
            let parentId: string;
            if (n.kind === 'package') {
                if (!this.entities.has(EXTERNAL))
                    this.entities.set(EXTERNAL, {
                        ...this.container(EXTERNAL, 'External packages', 'external-group', ''),
                        parentId: ROOT,
                    });
                parentId = EXTERNAL;
            } else if (n.kind === 'file') parentId = ensureDir(dirname(n.file));
            else parentId = n.ownerId ?? `${n.file}#file`;
            this.entities.set(n.id, {
                id: n.id,
                name: n.name,
                kind: n.kind,
                parentId,
                file: n.file,
                path: n.file,
                node: n,
                status: n.status,
                children: [],
                count: 1,
                fileCount: Number(n.kind === 'file'),
                base: !!n.before,
                head: !!n.after,
            });
        }
        // Ownership is sourced from AST. Missing owners remain explicit at the file boundary.
        for (const e of this.entities.values()) {
            if (e.parentId && !this.entities.has(e.parentId))
                e.parentId = this.entities.has(`${e.file}#file`) ? `${e.file}#file` : ROOT;
            if (e.parentId) this.entities.get(e.parentId)!.children.push(e.id);
        }
        for (const e of this.entities.values())
            e.children.sort(
                (a, b) => compareText(this.entities.get(a)!.name, this.entities.get(b)!.name) || compareText(a, b),
            );
        const visited = new Set<string>();
        const walk = (id: string, chain: string[]) => {
            if (visited.has(id)) throw new Error('Containment cycle or repeated ownership: ' + id);
            visited.add(id);
            const e = this.entities.get(id)!;
            this.ancestors.set(id, chain);
            for (const child of e.children) walk(child, [...chain, id]);
            if (e.children.length) {
                e.count = (e.node ? 1 : 0) + e.children.reduce((n, c) => n + this.entities.get(c)!.count, 0);
                e.fileCount =
                    Number(e.kind === 'file') + e.children.reduce((n, c) => n + this.entities.get(c)!.fileCount, 0);
                if (!e.node) {
                    e.base = e.children.some((c) => this.entities.get(c)!.base);
                    e.head = e.children.some((c) => this.entities.get(c)!.head);
                    e.status = !e.base
                        ? 'added'
                        : !e.head
                          ? 'removed'
                          : e.children.some((c) => this.entities.get(c)!.status !== 'unchanged')
                            ? 'modified'
                            : 'unchanged';
                }
            }
        };
        walk(ROOT, []);
        // Compress generic src/ only in the initial presentation, never in the model.
        this.roots = this.entities
            .get(ROOT)!
            .children.flatMap((id) => (id === directoryId('src') ? this.entities.get(id)!.children : [id]));
        this.sortedEntities = [...this.entities.values()]
            .filter((e) => e.id !== ROOT)
            .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id));
        this.sortedEdges = [...this.review.edges].sort(
            (a, b) =>
                compareText(this.entities.get(a.source)?.path ?? '', this.entities.get(b.source)?.path ?? '') ||
                compareText(a.source, b.source) ||
                compareText(a.target, b.target) ||
                compareText(a.kind, b.kind),
        );
        for (const e of this.sortedEdges) {
            this.edges.set(e.id, e);
            for (const [map, key] of [
                [this.incoming, e.target],
                [this.outgoing, e.source],
            ] as const) {
                const arr = map.get(key) ?? [];
                arr.push(e);
                map.set(key, arr);
            }
        }
    }
    private container(id: string, name: string, kind: Entity['kind'], path: string): Entity {
        return {
            id,
            name,
            kind,
            path,
            children: [],
            status: 'unchanged',
            count: 0,
            fileCount: 0,
            base: false,
            head: false,
        };
    }
    within(id: string, container: string): boolean {
        return id === container || (this.ancestors.get(id) ?? []).includes(container);
    }
    moduleFor(id: string): Entity {
        const chain = [...(this.ancestors.get(id) ?? []), id];
        const found = chain.find((x) => this.roots.includes(x));
        return this.entities.get(found ?? ROOT)!;
    }
    depth(id: string): number {
        const module = this.moduleFor(id);
        const chain = this.ancestors.get(id) ?? [];
        const after = chain.slice(chain.indexOf(module.id) + 1);
        return after.filter((x) => this.entities.get(x)?.kind === 'directory').length;
    }
    search(
        text: string,
        offset = 0,
        limit = 25,
    ): {
        items: Entity[];
        total: number;
        next?: number;
    } {
        const q = text.trim().toLowerCase();
        const all = this.sortedEntities.filter((e) =>
            (e.name + ' ' + (e.node?.qualifiedName ?? '') + ' ' + e.path).toLowerCase().includes(q),
        );
        all.sort(
            (a, b) =>
                Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) ||
                Number(!!b.node && b.kind !== 'file') - Number(!!a.node && a.kind !== 'file') ||
                compareText(a.name, b.name) ||
                compareText(a.id, b.id),
        );
        return {
            items: all.slice(offset, offset + limit),
            total: all.length,
            next: offset + limit < all.length ? offset + limit : undefined,
        };
    }
    accepts(edge: EdgeDelta, o: QueryOptions): boolean {
        const revEdge = o.revision === 'delta' ? (edge.after ?? edge.before) : sideEdge(edge, o.revision);
        if (!revEdge) return false;
        const sourceNode = this.entities.get(edge.source)?.node,
            targetNode = this.entities.get(edge.target)?.node;
        if (o.includeTests === false && (sourceNode?.test || targetNode?.test)) return false;
        if (o.includeGenerated === false && (sourceNode?.generated || targetNode?.generated)) return false;
        const direction =
            o.direction ??
            (o.preset === 'consumers' ? 'in' : o.preset === 'dependencies' || o.preset === 'types' ? 'out' : 'both');
        if (o.anchor && o.anchor !== ROOT) {
            const incoming = this.within(edge.target, o.anchor),
                outgoing = this.within(edge.source, o.anchor);
            if (!(direction === 'in' ? incoming : direction === 'out' ? outgoing : incoming || outgoing)) return false;
        }
        if (o.preset === 'changes' && !isChanged(edge)) return false;
        if (o.preset === 'types' && !['type-import', 'type-reference', 'heritage'].includes(edge.kind)) return false;
        if (o.preset === 'components' && edge.kind !== 'jsx' && !sourceNode?.component && !targetNode?.component)
            return false;
        if (o.preset === 'external' && targetNode?.kind !== 'package') return false;
        return true;
    }
    query(o: QueryOptions): QueryPage {
        const offset = Math.max(0, o.offset ?? 0),
            limit = Math.max(1, Math.min(500, o.limit ?? 30));
        const all = this.sortedEdges.filter((e) => this.accepts(e, o));
        const groups = new Map<string, UsageGroup>(),
            consumers = new Set<string>(),
            groupConsumers = new Map<string, Set<string>>();
        let occurrenceCount = 0;
        for (const e of all) {
            const endpoint =
                o.preset === 'dependencies' || o.direction === 'out' || o.preset === 'types' ? e.target : e.source;
            const module = this.moduleFor(endpoint),
                count = sites(e, o.revision);
            let g = groups.get(module.id);
            if (!g) {
                g = {
                    id: module.id,
                    name: module.path || module.name,
                    relations: 0,
                    occurrences: 0,
                    consumers: 0,
                    edgeIds: [],
                };
                groups.set(module.id, g);
                groupConsumers.set(module.id, new Set());
            }
            g.relations++;
            g.occurrences += count;
            g.edgeIds.push(e.id);
            groupConsumers.get(module.id)!.add(e.source);
            consumers.add(e.source);
            occurrenceCount += count;
        }
        for (const g of groups.values()) g.consumers = groupConsumers.get(g.id)!.size;
        return {
            items: all.slice(offset, offset + limit),
            total: all.length,
            occurrences: occurrenceCount,
            consumers: consumers.size,
            next: offset + limit < all.length ? offset + limit : undefined,
            groups: [...groups.values()].sort((a, b) => compareText(a.name, b.name)),
        };
    }
    /** Traversal is always ONE real snapshot. Never mix mutually exclusive before/after paths. */
    neighborhood(
        anchor: string,
        revision: 'base' | 'head',
        direction: 'in' | 'out',
        hops: number,
        budget = 500,
    ): {
        ids: string[];
        edgeIds: string[];
        truncated: boolean;
        revision: string;
    } {
        const queue = [{ id: anchor, depth: 0 }],
            seen = new Set([anchor]),
            edges = new Set<string>();
        let truncated = false;
        for (let i = 0; i < queue.length; i++) {
            const current = queue[i]!;
            if (current.depth >= hops) continue;
            for (const edge of (direction === 'in' ? this.incoming : this.outgoing).get(current.id) ?? []) {
                if (!sideEdge(edge, revision)) continue;
                const next = direction === 'in' ? edge.source : edge.target;
                if (!seen.has(next)) {
                    if (seen.size >= budget) {
                        truncated = true;
                        continue;
                    }
                    seen.add(next);
                    queue.push({ id: next, depth: current.depth + 1 });
                }
                edges.add(edge.id);
            }
        }
        return { ids: [...seen], edgeIds: [...edges], truncated, revision };
    }
}
