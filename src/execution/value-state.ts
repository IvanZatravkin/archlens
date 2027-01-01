// @feature decision-and-execution-analysis

import type { NativeCompilerNode as CompilerNode, QuerySession } from '../core/engine-contract';

export type ExecutionCompiler = QuerySession['ast'];
export type PredicateTarget<P> = P extends ((node: any) => node is infer T) ? T : never;
export type BindingNameNode = PredicateTarget<ExecutionCompiler['isBindingName']>;
export type ExpressionNode = PredicateTarget<ExecutionCompiler['isExpression']>;

// @topic points-to-execution
export type ValueKind =
    | 'object'
    | 'function'
    | 'instance'
    | 'worker'
    | 'port'
    | 'channel'
    | 'buffer'
    | 'shared-buffer'
    | 'offscreen'
    | 'promise';

// @topic points-to-execution
export interface Value {
    id: string;
    originId?: string;
    kind: ValueKind;
    fields: Map<string, Set<string>>;
    procedure?: string;
    endpoint?: string;
    child?: string;
}

// @topic points-to-execution
export interface Invocation {
    context: string;
    procedure: string;
}

// @topic points-to-execution
export const emptyValues = (): Set<string> => new Set();
// @topic points-to-execution
export const mergeValues = (...sets: Set<string>[]): Set<string> => new Set(sets.flatMap((set) => [...set]));

// @topic points-to-execution
/** Owns the monotone points-to, field, environment, and return sets for one execution analysis. */
export class ValueState {
    readonly values = new Map<string, Value>();
    readonly environment = new Map<string, Set<string>>();
    readonly returns = new Map<string, Set<string>>();

    constructor(private readonly onGrowth: () => void) {}

    addSet(map: Map<string, Set<string>>, id: string, incoming: Iterable<string>): Set<string> {
        let value = map.get(id);
        if (!value) map.set(id, (value = new Set()));
        for (const item of incoming) {
            if (value.has(item)) continue;
            value.add(item);
            this.onGrowth();
        }
        return value;
    }

    field(value: Value, name: string, incoming: Iterable<string>): Set<string> {
        return this.addSet(value.fields, name, incoming);
    }

    value(id: string, kind: ValueKind, extra: Partial<Value> = {}): Value {
        let value = this.values.get(id);
        if (!value) {
            value = { id, kind, fields: new Map(), ...extra };
            this.values.set(id, value);
            this.onGrowth();
        }
        return value;
    }

    one(value: Value): Set<string> {
        return new Set([value.id]);
    }

    property(values: Set<string>, name: string): Set<string> {
        return mergeValues(...[...values].map((id) => this.values.get(id)?.fields.get(name) ?? emptyValues()));
    }

    thisValues(invocation: Invocation): Set<string> {
        return this.environment.get(`${invocation.context}|this:${invocation.procedure}`) ?? emptyValues();
    }
}

// @topic points-to-execution
/** Binds identifiers and destructuring patterns against monotone property sets. */
export function bindPattern(
    name: BindingNameNode,
    incoming: Set<string>,
    invocation: Invocation,
    state: ValueState,
    keyFor: (node: CompilerNode, context: string) => string,
    compiler: ExecutionCompiler,
): void {
    if (compiler.isIdentifier(name)) {
        state.addSet(state.environment, keyFor(name, invocation.context), incoming);
        return;
    }
    name.elements.forEach((element, index) => {
        if (!compiler.isBindingElement(element) || !element.name) return;
        const property =
            element.propertyName &&
            (compiler.isIdentifier(element.propertyName) ||
                compiler.isStringLiteralLikeNode(element.propertyName) ||
                compiler.isNumericLiteral(element.propertyName))
                ? element.propertyName.text
                : compiler.isObjectBindingPattern(name) && compiler.isIdentifier(element.name)
                  ? element.name.text
                  : String(index);
        bindPattern(element.name, state.property(incoming, property), invocation, state, keyFor, compiler);
    });
}
