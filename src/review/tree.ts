// @feature workspace-review-viewer

/**
 * Folder-tree storage of a review (docs/review-tree-report.md): each item goes to the folder of the file it
 * belongs to, and composing every folder's records restores the review exactly. Pure; the browser reuses it.
 */
import type { ReviewViewsData } from './model';

type Side = 'base' | 'head';
type Lookup = {
    nodes: Map<string, unknown>;
    procedures: Record<Side, Map<string, unknown>>;
    events: Record<Side, Map<string, unknown>>;
};
interface Family {
    f: string;
    /** Path from the review to the container's parent; '$' stands for the side. */
    parent: string[];
    container: string;
    keyed?: true;
    /** Repository path the item belongs to; anything else stores it at the root. */
    file(item: unknown, key: string, side: Side, lookup: Lookup): unknown;
}
// @topic review-tree-partitioning
/** One stored item. `i` is its position in the original array or key order. */
export interface StoredRecord {
    f: string;
    s?: Side;
    k?: string;
    i: number;
    v: unknown;
}
// @topic review-tree-partitioning
/** The review with every partitioned container emptied in place, and without its history sidecar. */
export type RepositoryData = Omit<ReviewViewsData, 'history'>;

function at(value: unknown, ...keys: (string | number)[]): unknown {
    for (const key of keys)
        value =
            value !== null && typeof value === 'object' ? (value as Record<string | number, unknown>)[key] : undefined;
    return value;
}
const located = (item: unknown) => at(item, 'location', 'file');
const execution = (container: string, file: Family['file']): Family => ({
    f: 'execution.' + container,
    parent: ['execution', '$'],
    container,
    file,
});
const FAMILIES: Family[] = [
    {
        f: 'node',
        parent: ['review'],
        container: 'nodes',
        file: (n) => at(n, 'after', 'file') ?? at(n, 'before', 'file') ?? at(n, 'file'),
    },
    // Cross-folder edges are stored once, with their consumer.
    { f: 'edge', parent: ['review'], container: 'edges', file: (e, _k, _s, l) => l.nodes.get(String(at(e, 'source'))) },
    { f: 'fileDelta', parent: ['review'], container: 'files', file: (d) => at(d, 'path') },
    { f: 'finding', parent: ['review'], container: 'findings', file: (x) => at(x, 'evidence', 0, 'file') },
    { f: 'unknown', parent: ['review', 'unknowns'], container: '$', file: (u) => at(u, 'file') },
    { f: 'source', parent: ['review', 'sources'], container: '$', keyed: true, file: (_v, key) => key },
    { f: 'inventory', parent: ['review', '$'], container: 'inventory', file: (p) => p },
    { f: 'diagnostic', parent: ['review', '$'], container: 'diagnostics', file: () => undefined },
    { f: 'decisionFunction', parent: ['decisions', '$'], container: 'functions', keyed: true, file: located },
    { f: 'decisionCall', parent: ['decisions', '$'], container: 'calls', file: located },
    execution('contexts', (c) => at(c, 'entryFile')),
    execution('procedures', (p) => at(p, 'file')),
    execution('reachable', (r, _k, side, l) => l.procedures[side].get(String(at(r, 'procedureId')))),
    execution('bindings', located),
    execution('events', located),
    execution('messages', (m, _k, side, l) => l.events[side].get(String(at(m, 'sendId')))),
    execution('gaps', located),
    { f: 'rust.crate', parent: ['rust', '$'], container: 'crates', file: (c) => at(c, 'manifest') },
    { f: 'rust.edge', parent: ['rust', '$'], container: 'edges', file: (e) => at(e, 'anchor', 'file') },
    { f: 'rust.module', parent: ['rust', '$'], container: 'modules', file: (m) => at(m, 'file') },
    { f: 'rust.use', parent: ['rust', '$'], container: 'uses', file: (u) => at(u, 'anchor', 'file') },
    { f: 'artifact', parent: [], container: 'artifacts', file: (a) => at(a, 'path') },
];
interface Container {
    family: Family;
    s?: Side;
    path: string[];
}
const CONTAINERS: Container[] = FAMILIES.flatMap((family) => {
    const sided = [...family.parent, family.container].includes('$');
    return (sided ? (['base', 'head'] as const) : [undefined]).map((s) => ({
        family,
        ...(s ? { s } : {}),
        path: [...family.parent, family.container].map((p) => (p === '$' ? (s ?? p) : p)),
    }));
});
const containerKey = (f: string, s: string | undefined) => (s ? `${f}/${s}` : f);
const BY_KEY = new Map(CONTAINERS.map((c) => [containerKey(c.family.f, c.s), c]));

// @topic review-tree-partitioning
/** The folder that stores an item of this repository path; '' is the root. Paths that could escape go to the root. */
export function folderOf(file: unknown): string {
    if (typeof file !== 'string') return '';
    const folder = file.slice(0, Math.max(0, file.lastIndexOf('/')));
    return folder.split('/').every((s) => s && s !== '.' && s !== '..') ? folder : '';
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object';
}

/** Replace the container at `path` with an empty one, copying each object on the way; returns its items. */
function detach(root: Record<string, unknown>, path: string[], empty: unknown, copies: Set<object>): unknown {
    let parent = root;
    for (const key of path.slice(0, -1)) {
        const child = parent[key];
        if (!isObject(child)) return undefined;
        if (copies.has(child)) parent = child;
        else {
            const copy = { ...child };
            copies.add(copy);
            parent[key] = copy;
            parent = copy;
        }
    }
    const leaf = path[path.length - 1] ?? '';
    const items = parent[leaf];
    if (items === undefined) return undefined;
    parent[leaf] = empty;
    return items;
}

// @topic review-tree-partitioning
/** Split a review into repository-level data and each folder's records, without copying any item. */
export function partitionReview(data: ReviewViewsData): {
    repository: RepositoryData;
    folders: Map<string, StoredRecord[]>;
} {
    const repository = { ...data };
    delete repository.history;
    const copies = new Set<object>([repository]);
    const nodes = new Map(data.review.nodes.map((n) => [n.id, n.after?.file ?? n.before?.file ?? n.file]));
    const procedures = (s: Side) => new Map(data.execution?.[s].procedures.map((p) => [p.id, p.file]));
    const events = (s: Side) => new Map(data.execution?.[s].events.map((e) => [e.id, e.location.file]));
    const lookup: Lookup = {
        nodes,
        procedures: { base: procedures('base'), head: procedures('head') },
        events: { base: events('base'), head: events('head') },
    };
    const folders = new Map<string, StoredRecord[]>([['', []]]);
    for (const { family, s, path } of CONTAINERS) {
        const items = detach(repository, path, family.keyed ? {} : [], copies);
        if (items === undefined) continue;
        const entries: [string | undefined, unknown][] = family.keyed
            ? Object.entries(items as Record<string, unknown>)
            : (items as unknown[]).map((v) => [undefined, v]);
        entries.forEach(([k, v], i) => {
            const folder = folderOf(family.file(v, k ?? '', s ?? 'head', lookup));
            const record: StoredRecord = { f: family.f, ...(s ? { s } : {}), ...(k === undefined ? {} : { k }), i, v };
            const list = folders.get(folder);
            if (list) list.push(record);
            else folders.set(folder, [record]);
        });
    }
    return { repository, folders };
}

// @topic review-tree-partitioning
/** Collects records in any order and restores the review they were partitioned from. */
export function reviewComposer(repository: RepositoryData): {
    add(record: StoredRecord): void;
    finish(): ReviewViewsData;
} {
    const buckets = new Map<Container, StoredRecord[]>();
    return {
        add(record) {
            const container = BY_KEY.get(containerKey(record.f, record.s));
            if (!container || !Number.isSafeInteger(record.i))
                throw new Error(`Unknown review record ${containerKey(record.f, record.s)} #${record.i}`);
            const bucket = buckets.get(container);
            if (bucket) bucket.push(record);
            else buckets.set(container, [record]);
        },
        finish() {
            for (const [{ path }, records] of buckets) {
                const target = at(repository, ...path);
                const name = path.join('.');
                if (!isObject(target)) throw new Error(`Review records for ${name}, which the report does not hold`);
                records.sort((a, b) => a.i - b.i);
                records.forEach((r, index) => {
                    if (r.i !== index) throw new Error(`Review ${name} item ${index} is missing or stored twice`);
                    if (Array.isArray(target)) target.push(r.v);
                    // Defined, not assigned, so a key such as __proto__ stays an own key, as JSON.parse leaves it.
                    else
                        Object.defineProperty(target, r.k ?? '', {
                            value: r.v,
                            enumerable: true,
                            writable: true,
                            configurable: true,
                        });
                });
            }
            buckets.clear();
            return repository;
        },
    };
}
