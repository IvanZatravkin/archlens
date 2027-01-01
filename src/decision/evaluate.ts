// @feature decision-and-execution-analysis

import type { Expression, Value, FlowFunction, CallBinding, Gate, Evaluation } from './model';
export const unknown = (reason: string): Value => ({ kind: 'unknown', reason });
export const undefinedValue: Value = { kind: 'undefined' };
// @topic decision-gate-extraction
export function truth(v: Value): boolean | undefined {
    if (v.kind === 'unknown') return undefined;
    if (v.kind === 'undefined') return false;
    if (v.kind === 'object') return true;
    return !!v.value;
}
// @topic decision-gate-extraction
export function displayValue(v: Value): string {
    if (v.kind === 'unknown') return 'runtime value / unresolved';
    if (v.kind === 'undefined') return 'undefined';
    if (v.kind === 'object') return '{…} (present object)';
    return JSON.stringify(v.value);
}
function equal(a: Value, b: Value): boolean | undefined {
    if (a.kind === 'unknown' || b.kind === 'unknown') return undefined;
    if (a.kind === 'object' || b.kind === 'object') return a.kind !== b.kind ? false : undefined;
    if (a.kind !== b.kind) return false;
    return a.kind === 'undefined' || b.kind === 'undefined' ? true : a.value === b.value;
}
// @topic decision-gate-extraction
/** Evaluate a small pure IR, never source text. Unknowns are not coerced to false. */
export function evaluate(e: Expression, inputs: Value[] = [], depth = 0): Value {
    if (depth > 32) return unknown('Evaluation depth limit.');
    const sub = (x: Expression) => evaluate(x, inputs, depth + 1);
    switch (e.kind) {
        case 'literal':
            return { kind: 'scalar', value: e.value! };
        case 'undefined':
            return undefinedValue;
        case 'input': {
            let v = inputs[e.parameter!] ?? unknown('Caller input not known.');
            for (const p of e.path ?? []) {
                if (v.kind === 'undefined' || (v.kind === 'scalar' && v.value === null))
                    return e.optionalAccess
                        ? undefinedValue
                        : unknown('Property access may throw; base value is null/undefined.');
                if (v.kind !== 'object')
                    return unknown(v.kind === 'unknown' ? v.reason : 'Property of a non-object is not modeled.');
                // Unknown object members are explicitly different from known omitted properties.
                v = Object.prototype.hasOwnProperty.call(v.fields, p)
                    ? v.fields[p]!
                    : (v.unknownFields ??
                      (Object.prototype.hasOwnProperty.call(Object.prototype, p)
                          ? unknown('Inherited properties are not modeled.')
                          : undefinedValue));
            }
            return v;
        }
        case 'object': {
            const fields: Record<string, Value> = Object.create(null);
            const unknownFields = e.fields ? undefined : unknown(e.reason ?? 'Object fields not modeled.');
            if (e.fields) for (const [k, x] of Object.entries(e.fields)) fields[k] = sub(x);
            return { kind: 'object', fields, unknownFields };
        }
        case 'array':
            return { kind: 'object', fields: Object.create(null), unknownFields: unknown('Array fields not modeled.') };
        case 'conditional': {
            const [c, a, b] = e.operands!,
                t = truth(sub(c!));
            if (t !== undefined) return sub(t ? a! : b!);
            const x = sub(a!),
                y = sub(b!);
            return equal(x, y) === true ? x : unknown('Conditional argument depends on a runtime input.');
        }
        case 'unary': {
            const v = sub(e.operands![0]!);
            if (e.op === '!') {
                const t = truth(v);
                return t === undefined ? v : { kind: 'scalar', value: !t };
            }
            if (e.op === 'nullish')
                return v.kind === 'unknown'
                    ? v
                    : { kind: 'scalar', value: v.kind === 'undefined' || (v.kind === 'scalar' && v.value === null) };
            if (v.kind === 'scalar' && typeof v.value === 'number')
                return { kind: 'scalar', value: e.op === '-' ? -v.value : v.value };
            return unknown('Unary coercion not modeled.');
        }
        case 'binary': {
            const [l, r] = e.operands!,
                a = sub(l!),
                t = truth(a);
            if (e.op === '&&') {
                if (t === false) return a;
                const b = sub(r!);
                if (t === true) return b;
                // An unknown left side plus definitely falsy right makes the condition falsy,
                // but not the actual value. Retain unknown to avoid unsound value propagation.
                return unknown('Left side of && depends on a runtime value.');
            }
            if (e.op === '||') {
                if (t === true) return a;
                return t === false ? sub(r!) : unknown('Left side of || depends on a runtime value.');
            }
            if (e.op === '??')
                return a.kind === 'unknown'
                    ? a
                    : a.kind === 'undefined' || (a.kind === 'scalar' && a.value === null)
                      ? sub(r!)
                      : a;
            const b = sub(r!);
            if (e.op === '===' || e.op === '!==') {
                const q = equal(a, b);
                return q === undefined
                    ? unknown('Equality operands not fully known.')
                    : { kind: 'scalar', value: e.op === '===' ? q : !q };
            }
            if (
                a.kind === 'scalar' &&
                b.kind === 'scalar' &&
                typeof a.value === 'number' &&
                typeof b.value === 'number'
            ) {
                const x = a.value,
                    y = b.value;
                return {
                    kind: 'scalar',
                    value: e.op === '<' ? x < y : e.op === '<=' ? x <= y : e.op === '>' ? x > y : x >= y,
                };
            }
            return unknown('Relational coercion not modeled.');
        }
        default:
            return unknown(e.reason ?? 'Unsupported expression.');
    }
}
// @topic decision-gate-extraction
/** Positional binding is real JS default semantics; rest/spread/destructure remain unknown. */
export function bindCall(fn: FlowFunction, call: CallBinding, overrides: Record<number, Expression> = {}): Value[] {
    const roots = fn.inputs.filter((i) => !i.path.length),
        result: Value[] = [];
    for (const p of roots) {
        if (p.rest || (call.spreadFrom !== undefined && p.position >= call.spreadFrom)) {
            result[p.position] = unknown('Spread/rest argument positions are unresolved.');
            continue;
        }
        const arg = overrides[p.position] ?? call.args[p.position];
        let v = arg ? evaluate(arg) : undefinedValue;
        if (v.kind === 'undefined' && p.defaultValue) v = evaluate(p.defaultValue, result);
        result[p.position] = v;
    }
    return result;
}
// @topic decision-gate-extraction
export function evaluateGate(g: Gate, inputs: Value[]): Evaluation {
    const v = evaluate(g.condition, inputs),
        t = truth(v);
    return {
        result: t === undefined ? 'unknown' : t ? 'true' : 'false',
        explanation:
            v.kind === 'unknown'
                ? v.reason
                : `Expression is ${t ? 'truthy' : 'falsy'} if reached. Prior control flow, calls and exceptions are not evaluated.`,
    };
}
// @topic decision-gate-extraction
export interface CallCase {
    id: string;
    label: string;
    condition?: Expression;
    arm?: boolean;
    argument?: number;
    overrides: Record<number, Expression>;
}
// @topic decision-gate-extraction
/** Split ONE source conditional for inspection, never manufacture combinations of dependent inputs. */
export function callCases(call: CallBinding, gate: Gate): CallCase[] {
    const indices = new Set(gate.condition.refs.map((r) => Number(r.split('.')[0])));
    for (const i of [...indices].sort((a, b) => a - b)) {
        const arg = call.args[i];
        if (arg?.kind === 'conditional' && (call.spreadFrom === undefined || i < call.spreadFrom)) {
            const [c, yes, no] = arg.operands!;
            return [true, false].map((arm) => ({
                id: `arg${i}-${arm}`,
                label: `${c!.text} → ${arm ? 'true' : 'false'}`,
                condition: c,
                arm,
                argument: i,
                overrides: { [i]: arm ? yes! : no! },
            }));
        }
    }
    return [{ id: 'actual', label: 'Recorded call expression', overrides: {} }];
}
