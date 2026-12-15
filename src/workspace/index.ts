/** Canonical hierarchy and adjacency. No UI, filesystem or target execution. */
import type { EdgeDelta } from '../core/model';
import type { ReviewViewsData } from '../review/model';
import { chainRenames } from './history';
import { rustWorkspaceEdges, type RustEdgeMeta } from './rust';
import {
    FAMILIES,
    familyOf,
    type BundleMetrics,
    type HierarchyNode,
    type HistoryData,
    type RelationFilter,
    type SideMetrics,
    type WorkspaceState,
} from './model';
export const ROOT = '@ws/root';
export const EXTERNAL = '@ws/external';
export const UNRESOLVED = '@ws/unresolved';
export const MISSING_LOCAL = '@ws/missing-local';
export const directoryId = (path: string) => '@ws/directory/' + path;
export const remainderId = (id: string) => '@ws/remainder/' + id;
export const scopeId = (id: string) => '@ws/scope/' + id;
const dir = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const edgeBundleId = (s: string, t: string) => JSON.stringify([s, t]);
export class WorkspaceIndex {
    readonly nodes = new Map<string, HierarchyNode>();
    readonly edges = new Map<string, EdgeDelta>();
    readonly ancestors = new Map<string, string[]>();
    readonly byPath = new Map<string, string>();
    readonly incoming = new Map<string, EdgeDelta[]>();
    readonly outgoing = new Map<string, EdgeDelta[]>();
    readonly violations = new Set<string>();
    readonly searchRows: HierarchyNode[];
    /** Captured history with every file named by its path at the newest commit. */
    readonly history: HistoryData | undefined;
    /** Crate-dependency details by relationship id. */
    readonly rust = new Map<string, RustEdgeMeta>();
    /** Crate dependencies whose manifest has no file box; never drawn, never invented. */
    readonly unplacedRust: string[] = [];
    constructor(readonly data: ReviewViewsData) {
        this.history = data.history && chainRenames(data.history);
        const container = (
            id: string,
            path: string,
            name: string,
            kind: HierarchyNode['kind'],
            parent?: string,
        ): HierarchyNode => ({
            id,
            name,
            path,
            kind,
            parent,
            children: [],
            status: 'unchanged',
            before: false,
            after: false,
            packageRoot: data.moduleRoots?.includes(path) ?? false,
            descendants: 0,
            files: 0,
            changedFiles: 0,
            changedDeclarations: 0,
        });
        this.nodes.set(ROOT, container(ROOT, '', 'Project', 'root'));
        const ensureDir = (p: string): string => {
            if (!p) return ROOT;
            const id = directoryId(p);
            if (!this.nodes.has(id)) this.nodes.set(id, container(id, p, basename(p), 'directory', ensureDir(dir(p))));
            return id;
        };
        // File nodes have canonical diff identity even when their visible path was renamed.
        for (const n of data.review.nodes.filter((n) => n.kind === 'file')) {
            const path = n.after?.file ?? n.before?.file ?? n.file;
            this.nodes.set(n.id, {
                ...container(n.id, path, basename(path), 'file', ensureDir(dir(path))),
                node: n,
                status: n.status,
                before: !!n.before,
                after: !!n.after,
            });
            this.byPath.set(path, n.id);
            if (n.before?.file) this.byPath.set(n.before.file, n.id);
        }
        for (const a of data.artifacts) {
            const id =
                this.byPath.get(a.path) ??
                (a.previousPath ? this.byPath.get(a.previousPath) : undefined) ??
                '@ws/file/' + a.path;
            const n = this.nodes.get(id) ?? container(id, a.path, basename(a.path), 'file', ensureDir(dir(a.path)));
            n.artifact = a;
            n.status = a.status;
            n.before = !!a.before;
            n.after = !!a.after;
            this.nodes.set(id, n);
            this.byPath.set(a.path, id);
            if (a.previousPath) this.byPath.set(a.previousPath, id);
        }
        // An interval can include files absent from both endpoint trees.
        for (const event of this.history?.events ?? [])
            for (const f of event.files) {
                if (!this.byPath.has(f.path)) {
                    const id = '@ws/history/' + f.path;
                    this.nodes.set(id, {
                        ...container(id, f.path, basename(f.path), 'file', ensureDir(dir(f.path))),
                        historyOnly: true,
                    });
                    this.byPath.set(f.path, id);
                }
            }
        for (const n of data.review.nodes.filter((n) => n.kind !== 'file')) {
            const path = n.after?.file ?? n.before?.file ?? n.file;
            let parent = n.ownerId ?? this.byPath.get(path) ?? ROOT;
            if (n.kind === 'package') {
                if (!this.nodes.has(EXTERNAL))
                    this.nodes.set(EXTERNAL, container(EXTERNAL, '', 'External packages', 'external-group', ROOT));
                parent = EXTERNAL;
            }
            if (n.kind === 'unresolved') {
                const local = n.importResolution === 'local-missing',
                    group = local ? MISSING_LOCAL : UNRESOLVED;
                if (!this.nodes.has(group))
                    this.nodes.set(
                        group,
                        container(
                            group,
                            '',
                            local ? 'Missing project inputs' : 'Unclassified imports',
                            'unresolved-group',
                            ROOT,
                        ),
                    );
                parent = group;
            }
            this.nodes.set(n.id, {
                ...container(n.id, path, n.name, n.kind, parent),
                node: n,
                status: n.status,
                before: !!n.before,
                after: !!n.after,
            });
        }
        for (const n of this.nodes.values()) {
            if (n.parent && (!this.nodes.has(n.parent) || n.parent === n.id))
                n.parent = this.byPath.get(n.path) ?? ROOT;
            if (n.parent === n.id) n.parent = ROOT;
            if (n.parent) this.nodes.get(n.parent)!.children.push(n.id);
        }
        const rank = (n: HierarchyNode) =>
            n.kind === 'directory' || n.kind === 'external-group' || n.kind === 'unresolved-group'
                ? 0
                : n.kind === 'file'
                  ? 1
                  : 2;
        for (const n of this.nodes.values())
            n.children.sort(
                (a, b) =>
                    rank(this.nodes.get(a)!) - rank(this.nodes.get(b)!) ||
                    this.nodes.get(a)!.name.localeCompare(this.nodes.get(b)!.name) ||
                    a.localeCompare(b),
            );
        const seen = new Set<string>();
        const visit = (id: string, chain: string[]) => {
            if (seen.has(id)) throw new Error('Repeated/cyclic hierarchy node: ' + id);
            seen.add(id);
            const n = this.nodes.get(id)!;
            this.ancestors.set(id, chain);
            n.files = Number(n.kind === 'file');
            n.changedFiles = Number(n.kind === 'file' && n.status !== 'unchanged');
            n.changedDeclarations = Number(
                !!n.node &&
                    n.kind !== 'file' &&
                    n.kind !== 'package' &&
                    n.kind !== 'unresolved' &&
                    n.status !== 'unchanged',
            );
            for (const child of n.children) {
                visit(child, [...chain, id]);
                const c = this.nodes.get(child)!;
                n.descendants += c.descendants + 1;
                n.files += c.files;
                n.changedFiles += c.changedFiles;
                n.changedDeclarations += c.changedDeclarations;
            }
            if (!n.node && !n.artifact && n.children.length) {
                n.before = n.children.some((c) => this.nodes.get(c)!.before);
                n.after = n.children.some((c) => this.nodes.get(c)!.after);
                n.status =
                    !n.before && !n.after
                        ? 'unchanged'
                        : !n.before
                          ? 'added'
                          : !n.after
                            ? 'removed'
                            : n.children.some((c) => this.nodes.get(c)!.status !== 'unchanged')
                              ? 'modified'
                              : 'unchanged';
            }
        };
        visit(ROOT, []);
        if (seen.size !== this.nodes.size)
            throw new Error('Unreachable hierarchy ownership; cannot produce a complete projection');
        const crates = data.rust && rustWorkspaceEdges(data.rust, (p) => this.byPath.get(p));
        if (crates) {
            for (const [id, meta] of crates.meta) this.rust.set(id, meta);
            this.unplacedRust.push(...crates.unplaced);
        }
        for (const e of [...data.review.edges, ...(crates?.edges ?? [])]) {
            if (this.edges.has(e.id)) throw new Error('Duplicate canonical relationship: ' + e.id);
            this.edges.set(e.id, e);
            for (const [map, id] of [
                [this.incoming, e.target],
                [this.outgoing, e.source],
            ] as const) {
                if (!map.has(id)) map.set(id, []);
                map.get(id)!.push(e);
            }
        }
        for (const f of data.review.findings.filter((f) => f.kind === 'boundary'))
            for (const id of f.edgeIds) this.violations.add(id);
        this.searchRows = [...this.nodes.values()]
            .filter((n) => n.id !== ROOT)
            .sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
    }
    within(id: string, parent: string): boolean {
        return id === parent || !!this.ancestors.get(id)?.includes(parent);
    }
    file(id: string): string {
        return this.nodes.get(id)?.path ?? '';
    }
    accepts(edge: EdgeDelta, f: RelationFilter): boolean {
        if (f.family !== 'all' && familyOf(edge.kind) !== f.family) return false;
        const a = this.nodes.get(edge.source)?.node,
            b = this.nodes.get(edge.target)?.node;
        if (!f.tests && (a?.test || b?.test)) return false;
        if (!f.generated && (a?.generated || b?.generated)) return false;
        if (f.changesOnly && edge.status === 'unchanged') return false;
        return true;
    }
    relationships(id: string, direction: 'incoming' | 'outgoing' | 'both', f: RelationFilter): EdgeDelta[] {
        return [...this.edges.values()].filter(
            (e) =>
                this.accepts(e, f) &&
                ((direction !== 'outgoing' && this.within(e.target, id)) ||
                    (direction !== 'incoming' && this.within(e.source, id))),
        );
    }
    search(q: string, offset = 0, limit = 40): { rows: HierarchyNode[]; total: number } {
        const query = q.trim().toLowerCase();
        if (!query) return { rows: [], total: 0 };
        const matches = this.searchRows.filter((n) =>
            `${n.name} ${n.node?.qualifiedName ?? ''} ${n.path}`.toLowerCase().includes(query),
        );
        const exact = (n: HierarchyNode) =>
            n.name.toLowerCase() === query ||
            n.node?.qualifiedName.toLowerCase() === query ||
            (n.kind === 'file' && n.path.toLowerCase() === query);
        const named = (n: HierarchyNode) =>
            ['class', 'function', 'interface', 'type', 'enum'].includes(n.kind) ? 0 : n.kind === 'variable' ? 2 : 1;
        matches.sort(
            (a, b) =>
                Number(!exact(a)) - Number(!exact(b)) ||
                named(a) - named(b) ||
                Number(!a.name.toLowerCase().startsWith(query)) - Number(!b.name.toLowerCase().startsWith(query)) ||
                Number(a.status === 'unchanged') - Number(b.status === 'unchanged') ||
                a.path.localeCompare(b.path) ||
                a.name.localeCompare(b.name),
        );
        return { rows: matches.slice(offset, offset + limit), total: matches.length };
    }
    metrics(edges: EdgeDelta[]): BundleMetrics {
        const side = (items: EdgeDelta[], which: 'before' | 'after'): SideMetrics => {
            const active = items.map((e) => e[which]).filter((e): e is NonNullable<typeof e> => !!e);
            const tags = active.map((e) => this.nodes.get(e.source)?.node?.[which]?.test);
            return {
                relations: active.length,
                sites: active.reduce((n, e) => n + (e.occurrences?.length ?? e.evidence.length), 0),
                sources: new Set(active.map((e) => e.source)).size,
                files: new Set(active.map((e) => this.file(e.source))).size,
                targets: new Set(active.map((e) => e.target)).size,
                testTagged: tags.filter((t) => t === true).length,
                untagged: tags.filter((t) => t === false).length,
                tagUnknown: tags.filter((t) => t === undefined).length,
            };
        };
        const families: BundleMetrics['families'] = {};
        for (const f of FAMILIES) {
            const es = edges.filter((e) => familyOf(e.kind) === f);
            if (es.length) families[f] = { before: side(es, 'before'), after: side(es, 'after') };
        }
        const direct = new Set<string>();
        for (const e of edges)
            if (e.status === 'added' || e.changes?.route) {
                const old = new Set(e.before?.occurrences?.map((o) => JSON.stringify(o.route)) ?? []);
                for (const o of e.after?.occurrences ?? [])
                    if (o.route?.via === 'direct' && !old.has(JSON.stringify(o.route)))
                        direct.add(`${this.file(e.source)}\0${o.route.entryFile}\0${o.route.specifier}`);
            }
        return {
            before: side(edges, 'before'),
            after: side(edges, 'after'),
            families,
            devOnly: edges.length > 0 && edges.every((e) => this.rust.get(e.id)?.dependencyKind === 'dev'),
            added: edges.filter((e) => !e.before && e.after).length,
            removed: edges.filter((e) => e.before && !e.after).length,
            retained: edges.filter((e) => e.before && e.after).length,
            modified: edges.filter((e) => e.before && e.after && e.status !== 'unchanged').length,
            newDirectRoutes: direct.size,
            configuredViolations: edges.filter((e) => this.violations.has(e.id)).length,
        };
    }
}
export function initialWorkspaceState(index: WorkspaceIndex): WorkspaceState {
    const expanded = [ROOT];
    // One wrapper level is enough. Expanding package roots automatically creates a wall of metadata.
    for (const id of index.nodes.get(ROOT)!.children)
        if (
            ['src', 'packages', 'apps', 'services', 'libs', 'modules'].includes(index.nodes.get(id)!.name) &&
            index.nodes.get(id)!.kind === 'directory'
        )
            expanded.push(id);
    return {
        expanded,
        limits: {},
        view: 'change',
        layout: 'cluster',
        measure: 'consumers',
        filter: { family: 'all', tests: true, generated: true, changesOnly: false },
        query: '',
        activity: 'changesets',
        historyFrom: 0,
        historyTo: Math.max(0, (index.data.history?.events.length ?? 1) - 1),
        includeBroad: true,
        detail: 'interactions',
        camera: { x: 0, y: 0, scale: 1 },
        pins: [],
    };
}
