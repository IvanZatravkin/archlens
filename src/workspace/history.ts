// @feature workspace-review-viewer

/** History queries use explicit change units. Net endpoint equality is not inactivity. */
import type {
    HistoryData,
    WorkspaceState,
    ChangeEvent,
    ActivityFile,
    ActivitySummary,
    CoChange,
    ChangePartner,
    PartnerRelation,
    StructuralEvent,
} from './model';
import type { WorkspaceIndex } from './index';
export const CHANCE_CUTOFFS = [0.1, 0.05, 0.01, 0.001, 0.0001];
/** Calibrated on a real multi-month repository: it greys README.md and CLAUDE.md, which change with almost everything (0.03–0.08 over 3 months). A fortnight's best partner reaches only 0.015, so short windows need a looser choice. */
export const DEFAULT_CHANCE_CUTOFF = 0.01;
/** No worker-copy mapping is an input yet, so a missing edge cannot exclude a link through a generated copy. */
export const RELATION_LABELS: Record<PartnerRelation, string> = {
    direct: 'direct link',
    none: 'no captured link (worker copies not mapped)',
    'not-analysable': 'not analysable',
};
export const chanceText = (p: number): string => (p < 0.001 ? p.toExponential(1) : p.toFixed(3));
// @topic cochange-statistics
/** Names every file by its path at the newest commit. Only renames Git detected per commit are followed; a re-added path starts a new file. */
export function chainRenames(history: HistoryData): HistoryData {
    const forward = new Map<string, string>(),
        events = history.events.slice();
    for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        const files = e.files.map(({ path: recorded, added, removed, status }): ActivityFile => {
            const path = forward.get(recorded) ?? recorded;
            return path === recorded
                ? { path, added, removed, status }
                : { path, recordedPath: recorded, added, removed, status };
        });
        for (const f of e.files) if (f.status === 'added' || f.status === 'renamed') forward.delete(f.path);
        e.files.forEach((f, j) => {
            if (f.previousPath) forward.set(f.previousPath, files[j]!.path);
        });
        events[i] = { ...e, files };
    }
    return { ...history, events };
}
export function selectedEvents(
    history: HistoryData | undefined,
    s: Pick<WorkspaceState, 'historyFrom' | 'historyTo' | 'includeBroad'>,
): ChangeEvent[] {
    if (!history) return [];
    return history.events.filter((e, i) => i >= s.historyFrom && i <= s.historyTo && (s.includeBroad || !e.broad));
}
export function selectedPaths(index: WorkspaceIndex, id: string): Set<string> {
    const n = index.nodes.get(id);
    if (!n) return new Set();
    if (n.kind === 'root') return new Set(index.byPath.keys());
    if (n.kind === 'directory') return new Set([...index.byPath.keys()].filter((p) => p.startsWith(n.path + '/')));
    if (n.kind === 'external-group' || n.kind === 'package' || n.kind === 'unresolved' || n.kind === 'unresolved-group')
        return new Set();
    return new Set([n.path, ...(n.artifact?.previousPath ? [n.artifact.previousPath] : [])]);
}
export function activityForPaths(events: ChangeEvent[], paths: Set<string>): ActivitySummary {
    const matching = events
        .map((e) => ({
            e,
            files: e.files.filter((f) => paths.has(f.path)),
        }))
        .filter((x) => x.files.length);
    const structural = matching.flatMap(({ e }) =>
        (e.structural ?? []).filter((r) => paths.has(r.source.file) || paths.has(r.target.file)),
    );
    return {
        events: matching.length,
        changedFiles: new Set(matching.flatMap((x) => x.files.map((f) => f.path))).size,
        added: matching.reduce((sum, x) => sum + x.files.reduce((n, f) => n + (f.added ?? 0), 0), 0),
        removed: matching.reduce((sum, x) => sum + x.files.reduce((n, f) => n + (f.removed ?? 0), 0), 0),
        binaryEvents: matching.filter((x) => x.files.some((f) => f.added === null || f.removed === null)).length,
        relationshipsAdded: structural.filter((r) => r.change === 'added').length,
        relationshipsRemoved: structural.filter((r) => r.change === 'removed').length,
        relationshipsModified: structural.filter((r) => r.change === 'modified').length,
        eventIds: matching.map((x) => x.e.id),
    };
}
const logFactorials = [0];
function logChoose(n: number, k: number) {
    for (let i = logFactorials.length; i <= n; i++) logFactorials.push(logFactorials[i - 1]! + Math.log(i));
    return logFactorials[n]! - logFactorials[k]! - logFactorials[n - k]!;
}
// @topic cochange-statistics
/** P(X >= shared) for X ~ Hypergeometric(all, selected, other): the one-sided Fisher's exact test. */
export function hypergeometricTail(all: number, selected: number, other: number, shared: number): number {
    const from = Math.max(shared, other - (all - selected), 0),
        to = Math.min(selected, other);
    let p = 0;
    for (let x = from; x <= to; x++)
        p += Math.exp(logChoose(selected, x) + logChoose(all - selected, other - x) - logChoose(all, other));
    return Math.min(1, p);
}
// @topic cochange-statistics
/** Events must carry one identity per file (see chainRenames); recorded previous names are not partners. */
export function coChanges(events: ChangeEvent[], paths: Set<string>): CoChange[] {
    const units = events.map((e) => ({ id: e.id, paths: new Set(e.files.map((f) => f.path)) }));
    const selected = units.filter((e) => [...e.paths].some((p) => paths.has(p)));
    const joint = new Map<string, string[]>(),
        other = new Map<string, number>();
    for (const e of units) for (const p of e.paths) other.set(p, (other.get(p) ?? 0) + 1);
    for (const e of selected)
        for (const p of e.paths)
            if (!paths.has(p)) {
                if (!joint.has(p)) joint.set(p, []);
                joint.get(p)!.push(e.id);
            }
    const all = units.length,
        k = selected.length;
    return [...joint]
        .map(([path, ids]) => {
            const n = other.get(path)!,
                expected = (k * n) / all;
            return {
                path,
                joint: ids.length,
                selectedEvents: k,
                otherEvents: n,
                allEvents: all,
                expected,
                lift: ids.length / expected,
                chance: hypergeometricTail(all, k, n, ids.length),
                eventIds: ids,
            };
        })
        .sort((a, b) => a.chance - b.chance || b.joint - a.joint || a.path.localeCompare(b.path));
}
/** Files joined to the selection by any captured edge at the newest revision, in either direction. */
function linkedFiles(index: WorkspaceIndex, paths: Set<string>): Set<string> {
    const file = (id: string) => {
        const n = index.nodes.get(id);
        return n && n.kind !== 'package' && n.kind !== 'unresolved' ? n.path : undefined;
    };
    const linked = new Set<string>();
    for (const e of index.edges.values()) {
        if (!e.after) continue;
        const a = file(e.source),
            b = file(e.target);
        if (a === undefined || b === undefined) continue;
        if (paths.has(a) && !paths.has(b)) linked.add(b);
        if (paths.has(b) && !paths.has(a)) linked.add(a);
    }
    return linked;
}
// @topic cochange-statistics
/** Significant partners first, those without a captured link ahead; the rest keep chance order. */
export function changePartners(
    index: WorkspaceIndex,
    events: ChangeEvent[],
    paths: Set<string>,
    cutoff: number,
): ChangePartner[] {
    const node = (path: string) => index.nodes.get(index.byPath.get(path) ?? '');
    const code = (path: string) => {
        const n = node(path);
        return n?.artifact?.category === 'code' && !!n.node?.after;
    };
    const analysable = [...paths].some(code),
        linked = linkedFiles(index, paths),
        broad = new Set(events.filter((e) => e.broad).map((e) => e.id));
    const rank = (p: ChangePartner) => (p.significant ? (p.relation === 'none' ? 0 : 1) : 2);
    return coChanges(events, paths)
        .map((c): ChangePartner => {
            const n = node(c.path);
            return {
                ...c,
                relation: !analysable || !code(c.path) ? 'not-analysable' : linked.has(c.path) ? 'direct' : 'none',
                fold: n?.node?.generated
                    ? 'generated'
                    : n?.node?.test
                      ? 'test'
                      : c.eventIds.every((id) => broad.has(id))
                        ? 'broad'
                        : undefined,
                deleted: !n?.after,
                significant: c.chance <= cutoff,
            };
        })
        .sort((a, b) => rank(a) - rank(b));
}
export interface TransientRelationship {
    key: string;
    relation: StructuralEvent;
    addedIn: string[];
    removedIn: string[];
    events: string[];
}
/** These links were both added and removed within the selected interval. Do not call that absent at the endpoints without checking them. */
export function intervalChurn(events: ChangeEvent[]): TransientRelationship[] {
    const records = new Map<string, TransientRelationship>();
    for (const e of events)
        for (const r of e.structural ?? []) {
            if (!records.has(r.key))
                records.set(r.key, { key: r.key, relation: r, addedIn: [], removedIn: [], events: [] });
            const item = records.get(r.key)!;
            item.events.push(e.id);
            if (r.change === 'added') item.addedIn.push(e.id);
            if (r.change === 'removed') item.removedIn.push(e.id);
        }
    return [...records.values()].filter((r) => r.addedIn.length && r.removedIn.length);
}
