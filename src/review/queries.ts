// @feature local-source-review

import type { EdgeDelta, NodeDelta } from '../core/model';
import type { ReviewViewsData, Artifact } from './model';
export function moduleOf(file: string, data?: ReviewViewsData): string {
    if (!file) return 'External packages';
    const parts = file.replace(/\\/g, '/').split('/');
    const roots = data?.moduleRoots ?? [];
    const root = roots
        .filter((r) => r && (file === r || file.startsWith(r + '/')))
        .sort((a, b) => b.length - a.length)[0];
    if (root) return root;
    // Fallback also works when a captured source slice omits workspace manifests.
    if (['packages', 'apps', 'services', 'libs', 'modules'].includes(parts[0]!) && parts.length > 2)
        return parts.slice(0, 2).join('/');
    if (parts[0] === 'src' && parts.length > 2) return parts.slice(0, 2).join('/');
    return parts.length === 1 ? 'Repository root' : parts[0]!;
}
export function reviewable(n: NodeDelta): boolean {
    return !['file', 'package', 'unresolved', 'property'].includes(n.kind) || !!n.callable;
}
export function changedDeclarations(data: ReviewViewsData): NodeDelta[] {
    const priority = (n: NodeDelta) =>
        ['type', 'interface'].includes(n.kind) ? 0 : n.kind === 'class' ? 1 : callable(n) ? 2 : 3;
    return data.review.nodes
        .filter((n) => reviewable(n) && n.status !== 'unchanged')
        .sort(
            (a, b) =>
                Number(a.test) - Number(b.test) ||
                Number(a.generated) - Number(b.generated) ||
                priority(a) - priority(b) ||
                a.file.localeCompare(b.file) ||
                a.location.line - b.location.line,
        );
}
export function callable(n: NodeDelta): boolean {
    return !n.typeOnly && (!!n.callable || ['function', 'method', 'constructor'].includes(n.kind));
}
export function changedCallables(data: ReviewViewsData): NodeDelta[] {
    const incoming = new Map<string, number>();
    for (const e of data.review.edges)
        if (['call', 'construct'].includes(e.kind)) incoming.set(e.target, (incoming.get(e.target) ?? 0) + 1);
    return data.review.nodes
        .filter((n) => callable(n) && n.status !== 'unchanged')
        .sort(
            (a, b) =>
                (a.test ? 1 : 0) - (b.test ? 1 : 0) ||
                (a.generated ? 1 : 0) - (b.generated ? 1 : 0) ||
                (a.status === 'modified' ? 0 : 1) - (b.status === 'modified' ? 0 : 1) ||
                (incoming.get(b.id) ?? 0) - (incoming.get(a.id) ?? 0) ||
                a.file.localeCompare(b.file) ||
                a.location.line - b.location.line,
        );
}
export interface Usage {
    edge: EdgeDelta;
    caller: NodeDelta;
    module: string;
    reason: string;
}
// @feature impact-depth-review
export function usages(data: ReviewViewsData, id: string, mode: 'calls' | 'all' = 'calls'): Usage[] {
    const nodes = new Map(data.review.nodes.map((n) => [n.id, n]));
    const selected = nodes.get(id);
    return data.review.edges
        .filter(
            (e) =>
                (e.target === id ||
                    (selected?.kind === 'constructor' && e.kind === 'construct' && e.target === selected.ownerId)) &&
                (mode === 'all' || ['call', 'construct'].includes(e.kind)),
        )
        .map((edge) => ({
            edge,
            caller: nodes.get(edge.source)!,
            module: moduleOf(nodes.get(edge.source)?.file ?? '', data),
            reason:
                edge.status === 'added'
                    ? 'New relationship'
                    : edge.status === 'removed'
                      ? 'Removed relationship'
                      : edge.changes?.usage
                        ? 'Call-site change'
                        : edge.changes?.route
                          ? 'Import route changed'
                          : edge.changes?.context
                            ? 'Caller body changed'
                            : 'Unchanged caller / observed use',
        }))
        .filter((u) => u.caller)
        .sort(
            (a, b) =>
                usageRank(a) - usageRank(b) ||
                a.module.localeCompare(b.module) ||
                a.caller.file.localeCompare(b.caller.file) ||
                a.caller.location.line - b.caller.location.line ||
                a.edge.id.localeCompare(b.edge.id),
        );
}
function usageRank(u: Usage): number {
    const e = u.edge;
    return e.status === 'added' || e.status === 'removed'
        ? 0
        : e.changes?.usage || e.changes?.route
          ? 1
          : e.changes?.context
            ? 2
            : 3;
}
/** Deterministic allocation: one best-ranked example per module, then remaining rank order. */
export function selectExamples(all: Usage[], limit = 6): Usage[] {
    const selected: Usage[] = [],
        groups = new Set<string>(),
        ids = new Set<string>();
    for (const u of all)
        if (!groups.has(u.module) && selected.length < limit) {
            selected.push(u);
            groups.add(u.module);
            ids.add(u.edge.id);
        }
    for (const u of all)
        if (!ids.has(u.edge.id) && selected.length < limit) {
            selected.push(u);
            ids.add(u.edge.id);
        }
    return selected;
}
export interface ModuleSummary {
    id: string;
    files: Artifact[];
    changed: Artifact[];
    added: number;
    removed: number;
    modified: number;
    functions: NodeDelta[];
    declarations: NodeDelta[];
}
export function modules(data: ReviewViewsData): ModuleSummary[] {
    const map = new Map<string, ModuleSummary>();
    for (const f of data.artifacts) {
        const id = moduleOf(f.path, data);
        if (!map.has(id))
            map.set(id, {
                id,
                files: [],
                changed: [],
                added: 0,
                removed: 0,
                modified: 0,
                functions: [],
                declarations: [],
            });
        const m = map.get(id)!;
        m.files.push(f);
        if (f.status !== 'unchanged') m.changed.push(f);
    }
    for (const n of data.review.nodes) {
        if (n.kind === 'file' || n.kind === 'package') continue;
        const m = map.get(moduleOf(n.file, data));
        if (!m) continue;
        if (n.status === 'added') m.added++;
        if (n.status === 'removed') m.removed++;
        if (n.status === 'modified') m.modified++;
        if (reviewable(n) && n.status !== 'unchanged') m.declarations.push(n);
        if (callable(n) && n.status !== 'unchanged') m.functions.push(n);
    }
    return [...map.values()].sort((a, b) => b.changed.length - a.changed.length || a.id.localeCompare(b.id));
}
/** Include unchanged modules when a changed boundary reaches them. */
export function reviewModules(data: ReviewViewsData, includeUnchanged = false): ModuleSummary[] {
    const touched = new Set(
        boundaries(data)
            .filter((b) => b.changed > 0)
            .flatMap((b) => [b.from, b.to]),
    );
    return modules(data).filter((m) => includeUnchanged || m.changed.length > 0 || touched.has(m.id));
}
export interface Boundary {
    id: string;
    from: string;
    to: string;
    edges: EdgeDelta[];
    before: number;
    after: number;
    changed: number;
}
export function boundaries(data: ReviewViewsData): Boundary[] {
    const nodes = new Map(data.review.nodes.map((n) => [n.id, n]));
    const map = new Map<string, Boundary>();
    for (const e of data.review.edges) {
        const s = nodes.get(e.source),
            t = nodes.get(e.target);
        if (!s || !t) continue;
        const from = moduleOf(s.file, data),
            to = moduleOf(t.file, data);
        if (from === to) continue;
        const id = from + ' → ' + to;
        if (!map.has(id))
            map.set(id, {
                id,
                from,
                to,
                edges: [],
                before: 0,
                after: 0,
                changed: 0,
            });
        const b = map.get(id)!;
        b.edges.push(e);
        if (e.before) b.before++;
        if (e.after) b.after++;
        if (e.status !== 'unchanged') b.changed++;
    }
    return [...map.values()].sort((a, b) => b.changed - a.changed || a.id.localeCompare(b.id));
}
/** Prefer an actually new/changed occurrence, using a multiset rather than line numbers. */
export function preferredSite(edge: EdgeDelta): {
    side: 'base' | 'head';
    index: number;
} {
    const b = edge.before?.occurrences ?? [],
        a = edge.after?.occurrences ?? [];
    const counts = new Map<string, number>();
    for (const o of b) counts.set(o.fingerprint, (counts.get(o.fingerprint) ?? 0) + 1);
    for (let i = 0; i < a.length; i++) {
        const key = a[i]!.fingerprint,
            n = counts.get(key) ?? 0;
        if (!n) return { side: 'head', index: i };
        counts.set(key, n - 1);
    }
    const remaining = new Map<string, number>();
    for (const o of a) remaining.set(o.fingerprint, (remaining.get(o.fingerprint) ?? 0) + 1);
    for (let i = 0; i < b.length; i++) {
        const key = b[i]!.fingerprint,
            n = remaining.get(key) ?? 0;
        if (!n) return { side: 'base', index: i };
        remaining.set(key, n - 1);
    }
    if (edge.after) return { side: 'head', index: 0 };
    return { side: 'base', index: 0 };
}
