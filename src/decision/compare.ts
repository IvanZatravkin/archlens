// @feature decision-and-execution-analysis

import type { Delta, FlowFunction, Gate, GuardRef, Input, Operation, FlowSnapshot, CallBinding } from './model';
// Exact syntax is conservative: never collapse whitespace inside string/template literals.
function normalize(s: string): string {
    return s.trim();
}
function publicShape(x: unknown): string {
    return JSON.stringify(x);
}
// @topic decision-gate-extraction
export function inputDeltas(a?: FlowFunction, b?: FlowFunction): Delta<Input>[] {
    const m = new Map(a?.inputs.map((i) => [i.key, i]) ?? []),
        n = new Map(b?.inputs.map((i) => [i.key, i]) ?? []);
    return [...new Set([...m.keys(), ...n.keys()])].map((key) => {
        const before = m.get(key),
            after = n.get(key),
            shape = (i: Input) => [i.name, normalize(i.type), i.optional, i.rest, i.defaultValue?.text];
        return {
            id: key,
            before,
            after,
            status: !before
                ? 'added'
                : !after
                  ? 'removed'
                  : publicShape(shape(before)) === publicShape(shape(after))
                    ? 'unchanged'
                    : 'modified',
        };
    });
}
function guardSignature(guards: Operation['guards'], fn: FlowFunction): string {
    return guards.map((r) => `${fn.gates.find((g) => g.id === r.id)?.condition.text}:${r.arm}`).join('|');
}
// @topic decision-gate-extraction
/** Exact syntax first; unique positional fallbacks are labeled changes, not semantic equivalence. */
export function gateDeltas(a?: FlowFunction, b?: FlowFunction): Delta<Gate>[] {
    const old = [...(a?.gates ?? [])],
        used = new Set<Gate>(),
        result: Delta<Gate>[] = [];
    const shape = (g: Gate, f: FlowFunction) => [
        g.kind,
        g.purpose,
        normalize(g.condition.text),
        guardSignature(g.parents, f),
        g.region,
        f.operations
            .filter((o) => o.guards.some((r) => r.id === g.id && r.origin !== 'continuation'))
            .map((o) => [normalize(o.text), o.guards.find((r) => r.id === g.id)?.arm]),
    ];
    for (const next of b?.gates ?? []) {
        let prev = old.find(
            (g) =>
                !used.has(g) && g.kind === next.kind && normalize(g.condition.text) === normalize(next.condition.text),
        );
        // Only match a changed predicate by its slot if it has no unclaimed exact counterpart later.
        if (!prev)
            prev = old.find(
                (g) =>
                    !used.has(g) &&
                    g.id === next.id &&
                    g.kind === next.kind &&
                    !(b?.gates ?? []).some((n) => normalize(n.condition.text) === normalize(g.condition.text)),
            );
        if (prev) used.add(prev);
        result.push({
            id: next.id,
            before: prev,
            after: next,
            status: !prev
                ? 'added'
                : publicShape(shape(prev, a!)) === publicShape(shape(next, b!))
                  ? 'unchanged'
                  : 'modified',
        });
    }
    for (const prev of old.filter((g) => !used.has(g)))
        result.push({ id: `before:${prev.id}`, before: prev, status: 'removed' });
    return result;
}
// @topic decision-gate-extraction
export function operationDeltas(a?: FlowFunction, b?: FlowFunction): Delta<Operation>[] {
    const used = new Set<Operation>(),
        old = a?.operations ?? [],
        result: Delta<Operation>[] = [];
    for (const next of b?.operations ?? []) {
        const prev = old.find((o) => !used.has(o) && normalize(o.text) === normalize(next.text));
        if (prev) used.add(prev);
        const same =
            prev &&
            guardSignature(prev.guards, a!) === guardSignature(next.guards, b!) &&
            publicShape(prev.region) === publicShape(next.region);
        result.push({
            id: next.id,
            before: prev,
            after: next,
            status: !prev ? 'added' : same ? 'unchanged' : 'modified',
        });
    }
    // Compare relative order of surviving operations, not line numbers shifted by inserts.
    const survivingBefore = old.filter((o) => used.has(o));
    const survivingAfter = result.filter((d) => d.before && d.after);
    survivingAfter.forEach((d, index) => {
        if (d.before !== survivingBefore[index] && d.status === 'unchanged') d.status = 'modified';
    });
    for (const prev of old.filter((o) => !used.has(o)))
        result.push({ id: `before:${prev.id}`, before: prev, status: 'removed' });
    return result;
}
// @topic decision-gate-extraction
/**
 * Gates and guarded operations compared by position, kind, guarding gate branch and region; their text is ignored.
 * Unlike gateDeltas/operationDeltas, a rewritten condition keeps the operations it guards in place.
 */
export function sameDecisionShape(a: FlowFunction, b: FlowFunction): boolean {
    const shape = (fn: FlowFunction) => {
        const slot = new Map(fn.gates.map((g, i) => [g.id, i]));
        const guards = (refs: GuardRef[]) => refs.map((r) => [slot.get(r.id), r.arm, r.origin ?? 'branch']);
        return [
            fn.gates.map((g) => [g.kind, g.purpose, guards(g.parents), g.region]),
            fn.operations.filter((o) => o.guards.length).map((o) => [o.kind, o.terminal, guards(o.guards), o.region]),
        ];
    };
    return publicShape(shape(a)) === publicShape(shape(b));
}
// @topic decision-gate-extraction
export function gateScore(delta: Delta<Gate>, inputs: Delta<Input>[]): number {
    const g = delta.after ?? delta.before!;
    return (
        (delta.status === 'unchanged' ? 0 : 10) +
        inputs.filter(
            (i) => i.status !== 'unchanged' && g.condition.refs.some((r) => r === i.id || r.startsWith(i.id + '.')),
        ).length *
            20 +
        (g.kind === 'if' ? 3 : 0)
    );
}
// @topic decision-gate-extraction
export function callers(snapshot: FlowSnapshot, id: string): CallBinding[] {
    return snapshot.calls.filter((c) => c.targetId === id);
}
// @topic decision-gate-extraction
export function selectedCallers(snapshot: FlowSnapshot, id: string, limit = 6): CallBinding[] {
    const all = callers(snapshot, id).sort(
            (a, b) =>
                Number(b.args.some((e) => e.kind === 'conditional')) -
                    Number(a.args.some((e) => e.kind === 'conditional')) ||
                a.location.file.localeCompare(b.location.file) ||
                a.location.line - b.location.line,
        ),
        chosen: CallBinding[] = [],
        groups = new Set<string>();
    for (const c of all) {
        const mod = c.location.file.split('/').slice(0, 2).join('/');
        if (!groups.has(mod)) {
            chosen.push(c);
            groups.add(mod);
            if (chosen.length >= limit) return chosen;
        }
    }
    for (const c of all) {
        if (!chosen.includes(c)) chosen.push(c);
        if (chosen.length >= limit) break;
    }
    return chosen;
}
