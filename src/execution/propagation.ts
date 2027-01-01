// @feature decision-and-execution-analysis

import type { NativeCompilerNode as CompilerNode } from '../core/engine-contract';
import type { Location } from '../core/model';
import type { ExecutionContext, ExecutionProcedure, Reachability } from './model';
import {
    bindPattern,
    emptyValues,
    type BindingNameNode,
    type ExecutionCompiler,
    type ExpressionNode,
    type Invocation,
    type PredicateTarget,
    type ValueState,
} from './value-state';

export type FunctionLikeDeclarationNode =
    | PredicateTarget<ExecutionCompiler['isFunctionDeclaration']>
    | PredicateTarget<ExecutionCompiler['isMethodDeclaration']>
    | PredicateTarget<ExecutionCompiler['isConstructorDeclaration']>
    | PredicateTarget<ExecutionCompiler['isArrowFunction']>
    | PredicateTarget<ExecutionCompiler['isFunctionExpression']>
    | PredicateTarget<ExecutionCompiler['isGetAccessorDeclaration']>
    | PredicateTarget<ExecutionCompiler['isSetAccessorDeclaration']>;

// @topic points-to-execution
export interface ProcedureRuntime {
    fact: ExecutionProcedure;
    fn?: FunctionLikeDeclarationNode;
}

// @topic points-to-execution
export interface PropagationState {
    contexts: Map<string, ExecutionContext>;
    procedures: Map<string, ProcedureRuntime>;
    invokes: Map<string, Invocation>;
    reaches: Map<string, Reachability>;
    values: ValueState;
    defaults: Set<string>;
    maxContexts: number;
    compiler: ExecutionCompiler;
    key(...parts: (string | number)[]): string;
    location(node: CompilerNode): Location;
    addGap(code: string, detail: string): void;
    onGrowth(): void;
}

// @topic points-to-execution
/** Registers a context if below maxContexts; records a context-limit gap on overflow. */
export function addContext(state: PropagationState, context: ExecutionContext): boolean {
    if (state.contexts.has(context.id)) return true;
    if (state.contexts.size >= state.maxContexts) {
        state.addGap('context-limit', `Stopped at ${state.maxContexts} execution contexts. More contexts may exist.`);
        return false;
    }
    state.contexts.set(context.id, context);
    state.onGrowth();
    return true;
}

// @topic points-to-execution
/** Records a reachable procedure edge and ensures its context-procedure pair is scheduled. */
export function reach(
    state: PropagationState,
    context: string,
    procedure: string,
    via: Reachability['via'],
    location: Location,
    from?: string,
    trigger = '',
    policy = false,
): void {
    if (!state.procedures.has(procedure)) return;
    const invocationKey = state.key(context, procedure);
    if (!state.invokes.has(invocationKey)) {
        state.invokes.set(invocationKey, { context, procedure });
        state.onGrowth();
    }
    const id = state.key(context, procedure, from ?? '', via, location.file, location.line, location.column);
    if (state.reaches.has(id)) return;
    state.reaches.set(id, {
        id,
        contextId: context,
        procedureId: procedure,
        fromProcedure: from,
        via,
        trigger,
        location,
        policy: policy || undefined,
    });
    state.onGrowth();
}

// @topic points-to-execution
/** Binds a parameter or declaration pattern into the propagation value state. */
export function bind(
    state: PropagationState,
    name: BindingNameNode,
    incoming: Set<string>,
    invocation: Invocation,
    keyFor: (node: CompilerNode, context: string) => string,
): void {
    bindPattern(name, incoming, invocation, state.values, keyFor, state.compiler);
}

// @topic points-to-execution
/** Propagates reachability, receiver binding, parameter bindings, and parameter properties for a call or construction. */
export function invoke(
    state: PropagationState,
    target: string,
    args: Set<string>[],
    invocation: Invocation,
    node: CompilerNode,
    keyFor: (node: CompilerNode, context: string) => string,
    isUndefined: (expression: ExpressionNode) => boolean,
    via: Reachability['via'] = 'call',
    thisArg = emptyValues(),
    trigger = 'local call',
    policy = false,
): void {
    const procedure = state.procedures.get(target);
    if (!procedure) return;
    const { compiler } = state;
    reach(state, invocation.context, target, via, state.location(node), invocation.procedure, trigger, policy);
    const receiver =
        procedure.fn && compiler.isArrowFunction(procedure.fn)
            ? (state.values.environment.get(state.key(invocation.context, 'lexical-this:' + target)) ?? emptyValues())
            : thisArg;
    state.values.addSet(state.values.environment, state.key(invocation.context, 'this:' + target), receiver);
    procedure.fn?.parameters.forEach((parameter, index) => {
        const callArgs = compiler.isCallExpression(node) || compiler.isNewExpression(node) ? node.arguments : undefined;
        const callArg = callArgs?.[index];
        if (!callArgs || index >= callArgs.length || (callArg && isUndefined(callArg))) {
            state.defaults.add(state.key(invocation.context, target, index));
        }
        bind(
            state,
            parameter.name,
            args[index] ?? emptyValues(),
            { context: invocation.context, procedure: target },
            keyFor,
        );
        if (
            parameter.modifiers?.some((modifier) =>
                [
                    compiler.SyntaxKind.PublicKeyword,
                    compiler.SyntaxKind.PrivateKeyword,
                    compiler.SyntaxKind.ProtectedKeyword,
                    compiler.SyntaxKind.ReadonlyKeyword,
                ].includes(modifier.kind),
            ) &&
            compiler.isIdentifier(parameter.name)
        ) {
            for (const id of thisArg) {
                const targetValue = state.values.values.get(id);
                if (targetValue) state.values.field(targetValue, parameter.name.text, args[index] ?? emptyValues());
            }
        }
    });
}
