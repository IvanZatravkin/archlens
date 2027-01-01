// @feature decision-and-execution-analysis

import type { Delta, FlowFunction, Gate, Input, Operation } from './model';
import type { Status } from '../core/model';
import { gateDeltas, inputDeltas, gateScore, operationDeltas } from './compare';
// @topic decision-gate-extraction
/** Contract alignment is for presentation only. Evaluation still binds by argument position. */
export function contractDeltas(a?: FlowFunction, b?: FlowFunction): Delta<Input>[] {
    const old = (a?.inputs ?? []).filter((i) => i.origin !== 'observed-property');
    const next = (b?.inputs ?? []).filter((i) => i.origin !== 'observed-property');
    const used = new Set<Input>();
    const identity = (i: Input) => `${i.origin}:${i.name}`;
    const exact = (x: Input, y: Input) =>
        x.name === y.name &&
        x.position === y.position &&
        x.type.trim() === y.type.trim() &&
        x.optional === y.optional &&
        x.rest === y.rest &&
        x.defaultValue?.text.trim() === y.defaultValue?.text.trim();
    const result: Delta<Input>[] = next.map((after) => {
        const matches = old.filter((i) => !used.has(i) && identity(i) === identity(after));
        const before = matches.length === 1 ? matches[0] : undefined;
        if (before) used.add(before);
        return {
            id: after.key,
            before,
            after,
            status: !before ? 'added' : exact(before, after) ? 'unchanged' : 'modified',
        };
    });
    for (const before of old.filter((i) => !used.has(i)))
        result.push({ id: `before:${before.key}`, before, status: 'removed' });
    return result;
}
// @topic decision-gate-extraction
export interface FlowItem {
    kind: 'operation' | 'branch';
    operation?: Operation;
    gate?: Gate;
    status: Status;
    before?: Operation | Gate;
    after?: Operation | Gate;
    yes?: FlowItem[];
    no?: FlowItem[];
}
// @topic decision-gate-extraction
export interface FlowLane {
    side: 'base' | 'head';
    fn?: FlowFunction;
    gate?: Gate;
    items: FlowItem[];
    absentLabel?: string;
    after: string;
}
// @topic decision-gate-extraction
export interface FlowComparison {
    delta: Delta<Gate>;
    base: FlowLane;
    head: FlowLane;
    sharedContext: number;
    limits: string[];
}
const position = (g: Gate | Operation) =>
    ('condition' in g ? (g.statement ?? g.location) : g.location).start ?? g.location.line * 100000;
const stop = (g: Gate | Operation) =>
    ('condition' in g ? (g.statement ?? g.location) : g.location).end ?? g.location.endLine * 100000;
// @topic decision-gate-extraction
/** Do not interpret post-exit continuation as an operation *inside* the preceding branch. */
export function scoped(gate: Gate, fn: FlowFunction): Operation[] {
    return fn.operations.filter((o) => o.guards.some((r) => r.id === gate.id && r.origin !== 'continuation'));
}
function sortGates(a?: FlowFunction, b?: FlowFunction): Delta<Gate>[] {
    const inputs = inputDeltas(a, b);
    return gateDeltas(a, b).sort(
        (x, y) =>
            gateScore(y, inputs) - gateScore(x, inputs) ||
            position(x.after ?? x.before!) - position(y.after ?? y.before!),
    );
}
// @topic decision-gate-extraction
export function reviewGates(a?: FlowFunction, b?: FlowFunction): Delta<Gate>[] {
    return sortGates(a, b);
}
// @topic decision-gate-extraction
export function terminates(items: FlowItem[]): boolean {
    const last = items.at(-1);
    if (!last) return false;
    if (last.kind === 'operation')
        return !!last.operation?.terminal || last.operation?.kind === 'return' || last.operation?.kind === 'throw';
    return terminates(last.yes ?? []) && terminates(last.no ?? []);
}
function branchRenderer(
    side: 'base' | 'head',
    fn: FlowFunction,
    allGates: Delta<Gate>[],
    opItem: (o: Operation) => FlowItem,
): (g: Gate, depth?: number) => FlowItem {
    function branch(g: Gate, depth = 0): FlowItem {
        const d = allGates.find((d) => (side === 'base' ? d.before : d.after) === g);
        const branchItem: FlowItem = {
            kind: 'branch',
            gate: g,
            status: d?.status ?? 'unchanged',
            before: d?.before,
            after: d?.after,
            yes: [],
            no: [],
        };
        for (const arm of ['true', 'false'] as const) {
            const candidates = fn!.gates.filter(
                (child) =>
                    child !== g &&
                    child.parents.some((r) => r.id === g.id && r.arm === arm && r.origin !== 'continuation') &&
                    !child.parents.some(
                        (r) =>
                            r.id !== g.id &&
                            r.origin !== 'continuation' &&
                            fn!.gates.find((x) => x.id === r.id)?.parents.some((p) => p.id === g.id),
                    ),
            );
            const operations = scoped(g, fn!).filter(
                (o) =>
                    o.guards.some((r) => r.id === g.id && r.arm === arm) &&
                    !candidates.some((child) => o.guards.some((r) => r.id === child.id && r.origin !== 'continuation')),
            );
            // Prevent duplicate expression nodes: value gates contained in one operation stay source-inspectable.
            const children = candidates.filter(
                (child) => !operations.some((o) => position(o) <= position(child) && stop(o) >= stop(child)),
            );
            const entries = [
                ...operations.map((o) => ({ at: position(o), item: opItem(o) })),
                ...children.map((child) => ({
                    at: position(child),
                    item:
                        depth < 10
                            ? branch(child, depth + 1)
                            : {
                                  kind: 'operation' as const,
                                  status: 'unchanged' as const,
                                  operation: {
                                      id: 'depth',
                                      kind: 'opaque' as const,
                                      label: 'Nested flow · inspect source',
                                      text: child.condition.text,
                                      location: child.statement ?? child.location,
                                      guards: [],
                                      region: [],
                                      refs: [],
                                      callbacks: [],
                                  },
                              },
                })),
            ];
            branchItem[arm === 'true' ? 'yes' : 'no'] = entries.sort((x, y) => x.at - y.at).map((e) => e.item);
        }
        return branchItem;
    }
    return branch;
}
// @topic decision-gate-extraction
/** A local normal-flow slice; not a whole-program CFG or feasibility proof. */
export function flowComparison(
    a: FlowFunction | undefined,
    b: FlowFunction | undefined,
    choice?: string,
): FlowComparison | undefined {
    const gates = sortGates(a, b),
        delta = gates.find((g) => g.id === choice) ?? gates[0];
    if (!delta) return undefined;
    const ops = operationDeltas(a, b),
        allGates = gateDeltas(a, b);
    function lane(side: 'base' | 'head'): FlowLane {
        const fn = side === 'base' ? a : b,
            gate = side === 'base' ? delta!.before : delta!.after;
        const other = side === 'base' ? b : a,
            otherGate = side === 'base' ? delta!.after : delta!.before;
        const opItem = (o: Operation): FlowItem => {
            const d = ops.find((d) => (side === 'base' ? d.before : d.after) === o);
            return {
                kind: 'operation',
                operation: o,
                status: d?.status ?? 'unchanged',
                before: d?.before,
                after: d?.after,
            };
        };
        if (!fn)
            return {
                side,
                items: [],
                absentLabel: 'Declaration absent',
                after: '',
                fn,
            };
        if (fn.limits.some((l) => /syntactic diagnostics/i.test(l)))
            return {
                side,
                fn,
                items: [],
                absentLabel: 'Syntax errors · flow unavailable',
                after: '',
            };
        const branch = branchRenderer(side, fn, allGates, opItem);
        let items: FlowItem[] = [],
            absentLabel: string | undefined;
        if (gate) items = [branch(gate)];
        else if (other && otherGate) {
            // Operations may have moved behind a new guard. Preserve their former context, not “nothing before”.
            const counterparts = scoped(otherGate, other)
                .flatMap((o) => {
                    const d = ops.find((d) => (side === 'base' ? d.after : d.before) === o);
                    const p = side === 'base' ? d?.before : d?.after;
                    return p ? [p] : [];
                })
                .sort((x, y) => position(x) - position(y));
            items = [...new Set(counterparts)].map(opItem);
            absentLabel = items.length ? 'No matching condition · prior operations' : 'No matching branch';
        }
        const boundary = gate ? stop(gate) : undefined;
        const following = boundary !== undefined && fn.operations.some((o) => position(o) >= boundary!);
        return {
            side,
            fn,
            gate,
            items,
            absentLabel,
            after: following ? 'Continue' : gate?.purpose === 'value' ? 'Selected value' : 'Continue / exit',
        };
    }
    const base = lane('base'),
        head = lane('head');
    const sharedContext = ops.filter(
        (o) =>
            o.status === 'unchanged' &&
            o.after &&
            o.before &&
            !scoped(delta.after ?? delta.before!, (delta.after ? b : a)!).some(
                (x) => x === (delta.after ? o.after : o.before),
            ),
    ).length;
    return {
        delta,
        base,
        head,
        sharedContext,
        limits: [...new Set([...(a?.limits ?? []), ...(b?.limits ?? [])])],
    };
}
