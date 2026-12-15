import type {
    ExecutionData,
    ExecutionSnapshot,
    ExecutionContext,
    Reachability,
    RuntimeEvent,
    MessageLink,
} from './model';
import type { Status } from '../core/model';

export interface ContextMembership {
    context: ExecutionContext;
    before: boolean;
    after: boolean;
    status: Status;
}
export function procedureIds(s: ExecutionSnapshot, symbolId: string): Set<string> {
    return new Set(s.procedures.filter((p) => p.id === symbolId || p.symbolId === symbolId).map((p) => p.id));
}
export function memberships(data: ExecutionData, symbolId: string): ContextMembership[] {
    const seen = (s: ExecutionSnapshot) => {
        const ps = procedureIds(s, symbolId);
        return new Set(s.reachable.filter((r) => ps.has(r.procedureId)).map((r) => r.contextId));
    };
    const a = seen(data.base),
        b = seen(data.head),
        cs = new Map([...data.base.contexts, ...data.head.contexts].map((c) => [c.id, c]));
    return [...new Set([...a, ...b])]
        .map(
            (id) =>
                ({
                    context: cs.get(id)!,
                    before: a.has(id),
                    after: b.has(id),
                    status: !a.has(id) ? 'added' : !b.has(id) ? 'removed' : 'unchanged',
                }) as ContextMembership,
        )
        .filter((x) => !!x.context)
        .sort((x, y) => x.context.kind.localeCompare(y.context.kind) || x.context.label.localeCompare(y.context.label));
}
/** Shortest captured source path inside one revision/context, never a mixed-revision path. */
export function evidencePath(s: ExecutionSnapshot, contextId: string, symbolId: string): Reachability[] {
    const ps = procedureIds(s, symbolId);
    if (!ps.size && s.procedures.some((p) => p.id === symbolId)) ps.add(symbolId);
    const rs = s.reachable.filter((r) => r.contextId === contextId),
        roots = rs.filter((r) => !r.fromProcedure);
    const q: Array<{ id: string; path: Reachability[] }> = roots.map((r) => ({ id: r.procedureId, path: [r] }));
    const seen = new Set<string>();
    for (let i = 0; i < q.length; i++) {
        const item = q[i]!;
        if (ps.has(item.id)) return item.path;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        for (const next of rs.filter((r) => r.fromProcedure === item.id))
            if (!seen.has(next.procedureId)) q.push({ id: next.procedureId, path: [...item.path, next] });
    }
    return [];
}
export interface RuntimeDelta {
    id: string;
    kind: 'spawn' | 'message' | 'await' | 'terminate' | 'close' | 'schedule';
    status: Status;
    before?: RuntimeEvent;
    after?: RuntimeEvent;
    beforeLink?: MessageLink;
    afterLink?: MessageLink;
    changes?: { topology: 'added' | 'removed' | 'retained'; send: boolean; handler: boolean; movement: boolean };
}
/** Source-site families align routes independently of receiver body text. Changing a
 * handler changes evidence attached to the route; it does not remove that channel. */
export function runtimeDeltas(data: ExecutionData): RuntimeDelta[] {
    interface Row {
        k: string;
        kind: RuntimeDelta['kind'];
        event: RuntimeEvent;
        link?: MessageLink;
        receiver?: RuntimeEvent;
    }
    const rows = (s: ExecutionSnapshot) => {
        const ev = new Map(s.events.map((e) => [e.id, e]));
        const result: Row[] = [];
        for (const e of s.events) {
            if (['spawn', 'await', 'terminate', 'close', 'schedule'].includes(e.kind)) {
                result.push({
                    k: [e.kind, e.contextId, e.procedureId, e.targetContextId ?? '', e.text].join('|'),
                    kind: e.kind as RuntimeDelta['kind'],
                    event: e,
                });
            }
        }
        for (const l of s.messages) {
            const e = ev.get(l.sendId),
                r = ev.get(l.receiveId);
            if (e && r)
                result.push({
                    k: [
                        'message',
                        l.sourceContext,
                        l.targetContext,
                        e.procedureId,
                        r.callbackId ?? r.procedureId,
                        l.channelId,
                    ].join('|'),
                    kind: 'message',
                    event: e,
                    receiver: r,
                    link: l,
                });
        }
        const groups = new Map<string, Row[]>();
        for (const row of result) {
            const group = groups.get(row.k) ?? [];
            group.push(row);
            groups.set(row.k, group);
        }
        for (const group of groups.values())
            group.sort(
                (a, b) =>
                    a.event.location.file.localeCompare(b.event.location.file) ||
                    a.event.location.line - b.event.location.line ||
                    a.event.location.column - b.event.location.column,
            );
        return groups;
    };
    const a = rows(data.base),
        b = rows(data.head);
    const pairs: Array<{ id: string; before?: Row; after?: Row }> = [];
    for (const k of [...new Set([...a.keys(), ...b.keys()])].sort()) {
        const old = a.get(k) ?? [],
            next = b.get(k) ?? [],
            matched = new Map<number, number>(),
            used = new Set<number>();
        // Multiset alignment: an inserted send must not turn retained sends into edits
        // merely because a content hash or source offset sorts in a different order.
        for (const exactHandler of [true, false]) {
            old.forEach((r, i) => {
                if (matched.has(i)) return;
                const j = next.findIndex(
                    (n, j) =>
                        !used.has(j) &&
                        n.event.text === r.event.text &&
                        (!exactHandler || n.receiver?.text === r.receiver?.text),
                );
                if (j >= 0) {
                    matched.set(i, j);
                    used.add(j);
                }
            });
        }
        old.forEach((r, i) => {
            if (matched.has(i)) return;
            const j = next.findIndex((_, j) => !used.has(j));
            if (j >= 0) {
                matched.set(i, j);
                used.add(j);
            }
        });
        old.forEach((r, i) =>
            pairs.push({ id: k + '|' + i, before: r, after: matched.has(i) ? next[matched.get(i)!] : undefined }),
        );
        let ordinal = old.length;
        next.forEach((r, i) => {
            if (!used.has(i)) pairs.push({ id: k + '|' + ordinal++, after: r });
        });
    }
    return pairs.map(({ id, before, after }) => {
        const kind = (after ?? before)!.kind;
        const retained = !!before && !!after;
        const changes: NonNullable<RuntimeDelta['changes']> = {
            topology: !before ? 'added' : !after ? 'removed' : 'retained',
            send: retained && before.event.text !== after.event.text,
            handler: retained && before.receiver?.text !== after.receiver?.text,
            movement: retained && before.link?.movement !== after.link?.movement,
        };
        const modified = kind === 'message' && (changes.send || changes.handler || changes.movement);
        return {
            id,
            kind,
            status: !before ? 'added' : !after ? 'removed' : modified ? 'modified' : 'unchanged',
            before: before?.event,
            after: after?.event,
            beforeLink: before?.link,
            afterLink: after?.link,
            changes: kind === 'message' ? changes : undefined,
        };
    });
}
export function changedPlacements(data: ExecutionData): Array<{ symbolId: string; memberships: ContextMembership[] }> {
    const ids = new Set(
        [...data.base.procedures, ...data.head.procedures]
            .filter((p) => p.symbolId && p.kind !== 'module')
            .map((p) => p.symbolId!),
    );
    return [...ids]
        .map((symbolId) => ({ symbolId, memberships: memberships(data, symbolId) }))
        .filter((r) => r.memberships.some((m) => m.status !== 'unchanged'));
}
