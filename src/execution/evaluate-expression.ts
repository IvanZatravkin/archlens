// @feature decision-and-execution-analysis

import type { NativeTypeScriptCollection as TypeScriptCollection } from '../core/engine-contract';
import {
    defaultAstKey,
    evaluateCall,
    functionValuesOf,
    isGlobalSymbol,
    isNodeWorkerApi,
    isWorkerApi,
    localDeclarationOf,
    memberName,
    moduleOrigin,
    primaryDeclarationOf,
    procForDeclaration,
    propertyNameText,
    recordBindings,
    resolveSymbolKey,
    resolvedValues,
    createPromiseValue,
    targetsOfCall,
    unwrapExpression,
    aliasedSymbol,
    type CallExpressionNode,
    type CompilerNode,
    type DeclarationNode,
    type ExecutionCompiler,
    type ExecutionEvaluatorRuntime,
    type ExecutionSession,
    type IdOf,
    type NativeSymbol,
    type NewExpressionNode,
} from './evaluate-call';
import { evaluateConstruction } from './evaluate-construction';
import { evaluateJsx } from './evaluate-jsx';
import { emptyValues, mergeValues, type Invocation, type ValueState } from './value-state';

export type {
    CallExpressionNode,
    CompilerNode,
    DeclarationNode,
    ExecutionCompiler,
    ExecutionEvaluatorRuntime,
    ExecutionSession,
    IdOf,
    NativeSymbol,
    NewExpressionNode,
};
export {
    aliasedSymbol,
    createPromiseValue,
    evaluateCall,
    evaluateConstruction,
    functionValuesOf,
    isGlobalSymbol,
    isNodeWorkerApi,
    isWorkerApi,
    localDeclarationOf,
    memberName,
    moduleOrigin,
    primaryDeclarationOf,
    procForDeclaration,
    propertyNameText,
    recordBindings,
    resolvedValues,
    targetsOfCall,
    unwrapExpression,
};

export type BoundEvaluatorRuntime = Omit<ExecutionEvaluatorRuntime, 'compiler' | 'session' | 'idOf'>;

function resolveEnvKey(
    node: CompilerNode,
    context: string,
    deps: ExecutionEvaluatorRuntime,
    symKey: (symbol: NativeSymbol) => string,
    astKey: (node: CompilerNode) => string,
): string {
    if (deps.envKey) return deps.envKey(node, context);
    const symbol = deps.session.symbols([node])[0];
    return symbol ? deps.key(context, symKey(symbol)) : deps.key(context, 'syntax', astKey(node));
}

// @topic points-to-execution
export function applyAssignments(
    leftRaw: CompilerNode,
    right: Set<string>,
    invocation: Invocation,
    statementNode: CompilerNode,
    deps: ExecutionEvaluatorRuntime,
    depth = 0,
): void {
    const { compiler, session, values, key, relative } = deps;
    const astKey = deps.astKey ?? ((n: CompilerNode) => defaultAstKey(n, deps.file));
    const symKey = deps.symKey ?? ((s: NativeSymbol) => resolveSymbolKey(session, s, deps.file, key));
    const isGlobal = (e: CompilerNode, name: string) => isGlobalSymbol(compiler, session, e, name, relative);
    const left = unwrapExpression(compiler, leftRaw);

    if (compiler.isIdentifier(left)) {
        if (isGlobal(left, 'onmessage'))
            deps.registerListener(invocation, statementNode, deps.localWorkerPort(invocation), right);
        if (isGlobal(left, 'onconnect')) deps.registerConnect(invocation, statementNode, right);
        values.addSet(values.environment, resolveEnvKey(left, invocation.context, deps, symKey, astKey), right);
        return;
    }

    if (compiler.isPropertyAccessExpression(left) || compiler.isElementAccessExpression(left)) {
        const base = evaluateExpression(left.expression, invocation, deps, depth + 1);
        const name = memberName(compiler, left);
        if (name === 'onmessage') deps.registerListener(invocation, statementNode, base, right);
        if (name === 'onconnect' && ['self', 'globalThis'].some((globalName) => isGlobal(left.expression, globalName)))
            deps.registerConnect(invocation, statementNode, right);
        if (name !== undefined) {
            for (const id of base) {
                const target = values.values.get(id);
                if (target) values.field(target, name, right);
            }
        }
    }
}

// @topic points-to-execution
export function evaluateExpression(
    raw: CompilerNode | undefined,
    invocation: Invocation,
    deps: ExecutionEvaluatorRuntime,
    depth = 0,
): Set<string> {
    if (!raw || depth > 40) {
        if (depth > 40) deps.addGap('expression-limit', 'Expression nesting limit reached.', raw, invocation);
        return emptyValues();
    }

    const { compiler, session, values, key, relative } = deps;
    const astKey = deps.astKey ?? ((n: CompilerNode) => defaultAstKey(n, deps.file));
    const symKey = deps.symKey ?? ((s: NativeSymbol) => resolveSymbolKey(session, s, deps.file, key));
    const isGlobal = (e: CompilerNode, name: string) => isGlobalSymbol(compiler, session, e, name, relative);
    const evaluate = (expr: CompilerNode | undefined, inv: Invocation, nextDepth = depth + 1) =>
        evaluateExpression(expr, inv, deps, nextDepth);
    const expr = unwrapExpression(compiler, raw);

    if (compiler.isArrowFunction(expr) || compiler.isFunctionExpression(expr)) {
        const fnValues = functionValuesOf(expr, deps);
        if (compiler.isArrowFunction(expr)) {
            const lexicalThis =
                values.environment.get(key(invocation.context, 'this:' + invocation.procedure)) ?? emptyValues();
            for (const id of fnValues) {
                const procedure = values.values.get(id)?.procedure;
                if (procedure)
                    values.addSet(
                        values.environment,
                        key(invocation.context, 'lexical-this:' + procedure),
                        lexicalThis,
                    );
            }
        }
        return fnValues;
    }

    if (compiler.isIdentifier(expr)) {
        if (isNodeWorkerApi(compiler, session, expr, 'parentPort')) return deps.localWorkerPort(invocation);
        if (isNodeWorkerApi(compiler, session, expr, 'workerData'))
            return values.environment.get(key(invocation.context, 'node-worker-data')) ?? emptyValues();
        if (isGlobal(expr, 'self') || isGlobal(expr, 'globalThis')) return deps.localWorkerPort(invocation);
        let resolved =
            values.environment.get(resolveEnvKey(expr, invocation.context, deps, symKey, astKey)) ?? emptyValues();
        const aliased = aliasedSymbol(session, session.symbols([expr])[0]);
        if (aliased)
            resolved = mergeValues(
                resolved,
                values.environment.get(key(invocation.context, symKey(aliased))) ?? emptyValues(),
            );
        return mergeValues(resolved, functionValuesOf(expr, deps));
    }

    if (expr.kind === compiler.SyntaxKind.ThisKeyword)
        return values.environment.get(key(invocation.context, 'this:' + invocation.procedure)) ?? emptyValues();

    if (compiler.isPropertyAccessExpression(expr) || compiler.isElementAccessExpression(expr)) {
        if (isNodeWorkerApi(compiler, session, expr, 'parentPort')) return deps.localWorkerPort(invocation);
        if (isNodeWorkerApi(compiler, session, expr, 'workerData'))
            return values.environment.get(key(invocation.context, 'node-worker-data')) ?? emptyValues();
        const base = evaluate(expr.expression, invocation, depth + 1);
        const name = memberName(compiler, expr);
        if (name === undefined) {
            if (base.size) {
                deps.addGap(
                    'dynamic-property',
                    'Dynamic property access is not used to guess channel or handler identity.',
                    expr,
                    invocation,
                );
            }
            return emptyValues();
        }
        const declaration = localDeclarationOf(session, compiler.isPropertyAccessExpression(expr) ? expr.name : expr);
        if (declaration && compiler.isGetAccessorDeclaration(declaration)) {
            const target = procForDeclaration(declaration, deps);
            if (target) {
                deps.invoke(target, [], invocation, expr, 'call', base, 'getter access');
                return values.returns.get(key(invocation.context, target)) ?? emptyValues();
            }
        }
        return mergeValues(values.property(base, name), functionValuesOf(expr, deps));
    }

    if (compiler.isObjectLiteralExpression(expr)) {
        const objectValue = values.value(key('object', invocation.context, astKey(expr)), 'object');
        for (const property of expr.properties) {
            if (compiler.isPropertyAssignment(property)) {
                const name = propertyNameText(compiler, property.name);
                if (name !== undefined)
                    values.field(objectValue, name, evaluate(property.initializer, invocation, depth + 1));
            } else if (compiler.isShorthandPropertyAssignment(property) && compiler.isIdentifier(property.name)) {
                if (
                    isNodeWorkerApi(compiler, session, property.name, 'parentPort') ||
                    isNodeWorkerApi(compiler, session, property.name, 'workerData') ||
                    isGlobal(property.name, 'self') ||
                    isGlobal(property.name, 'globalThis')
                ) {
                    values.field(objectValue, property.name.text, evaluate(property.name, invocation, depth + 1));
                } else {
                    const rawSymbol = session.shorthands([property])[0];
                    const resolvedSym = rawSymbol ? (aliasedSymbol(session, rawSymbol) ?? rawSymbol) : undefined;
                    const incoming = rawSymbol
                        ? mergeValues(
                              values.environment.get(key(invocation.context, symKey(rawSymbol))) ?? emptyValues(),
                              resolvedSym && resolvedSym !== rawSymbol
                                  ? (values.environment.get(key(invocation.context, symKey(resolvedSym))) ??
                                        emptyValues())
                                  : emptyValues(),
                              functionValuesOf(property.name, deps),
                          )
                        : evaluate(property.name, invocation, depth + 1);
                    values.field(objectValue, property.name.text, incoming);
                }
            } else if (compiler.isMethodDeclaration(property)) {
                const id = procForDeclaration(property, deps);
                const name =
                    propertyNameText(compiler, property.name) ?? property.name.getText(property.name.getSourceFile());
                if (id) {
                    values.field(
                        objectValue,
                        name,
                        values.one(values.value('function:' + id, 'function', { procedure: id })),
                    );
                }
            } else if (compiler.isSpreadAssignment(property)) {
                const sourceValues = evaluate(property.expression, invocation, depth + 1);
                for (const id of sourceValues) {
                    for (const [fieldKey, fieldValues] of values.values.get(id)?.fields ?? [])
                        values.field(objectValue, fieldKey, fieldValues);
                }
            }
        }
        return values.one(objectValue);
    }

    if (compiler.isArrayLiteralExpression(expr)) {
        const arrayValue = values.value(key('array', invocation.context, astKey(expr)), 'object');
        expr.elements.forEach((element, index) => {
            if (compiler.isExpression(element))
                values.field(arrayValue, String(index), evaluate(element, invocation, depth + 1));
        });
        return values.one(arrayValue);
    }

    if (compiler.isNewExpression(expr)) return evaluateConstruction(expr, invocation, { ...deps, evaluate }, depth);

    if (compiler.isAwaitExpression(expr)) {
        deps.event(invocation, expr, 'await', { trigger: 'await · same execution context' });
        return resolvedValues(values, evaluate(expr.expression, invocation, depth + 1));
    }

    if (compiler.isConditionalExpression(expr)) {
        evaluate(expr.condition, invocation, depth + 1);
        return mergeValues(
            evaluate(expr.whenTrue, invocation, depth + 1),
            evaluate(expr.whenFalse, invocation, depth + 1),
        );
    }

    if (compiler.isBinaryExpression(expr)) {
        const leftValues = evaluate(expr.left, invocation, depth + 1);
        const rightValues = evaluate(expr.right, invocation, depth + 1);
        if (
            expr.operatorToken.kind >= compiler.SyntaxKind.FirstAssignment &&
            expr.operatorToken.kind <= compiler.SyntaxKind.LastAssignment
        )
            applyAssignments(expr.left, rightValues, invocation, expr, deps, depth);
        return mergeValues(leftValues, rightValues);
    }

    if (compiler.isCallExpression(expr)) return evaluateCall(expr, invocation, { ...deps, evaluate }, depth);

    if (
        compiler.isJsxElement(expr) ||
        compiler.isJsxSelfClosingElement(expr) ||
        compiler.isJsxOpeningElement(expr) ||
        compiler.isJsxFragment(expr)
    )
        return evaluateJsx(expr, invocation, deps, evaluate, depth);

    // Traverse expression children for effects, but never invoke a nested callable just because it is declared.
    const sets: Set<string>[] = [];
    expr.forEachChild((child) => {
        if (compiler.isExpression(child)) sets.push(evaluate(child, invocation, depth + 1));
    });
    return mergeValues(...sets);
}

// @topic points-to-execution
export interface ExecutionEvaluators {
    readonly evaluateExpression: (
        expression: CompilerNode | undefined,
        invocation: Invocation,
        runtime?: BoundEvaluatorRuntime,
        depth?: number,
    ) => Set<string>;
    readonly evaluateCall: (
        node: CallExpressionNode,
        invocation: Invocation,
        runtime?: BoundEvaluatorRuntime,
        depth?: number,
    ) => Set<string>;
    readonly evaluateConstruction: (
        node: NewExpressionNode,
        invocation: Invocation,
        runtime?: BoundEvaluatorRuntime,
        depth?: number,
    ) => Set<string>;
    readonly applyAssignments: (
        left: CompilerNode,
        right: Set<string>,
        invocation: Invocation,
        statementNode: CompilerNode,
        runtime?: BoundEvaluatorRuntime,
        depth?: number,
    ) => void;
    readonly targetsOfCall: (node: CallExpressionNode | NewExpressionNode, runtime?: BoundEvaluatorRuntime) => string[];
    readonly recordBindings: (
        node: CallExpressionNode | NewExpressionNode,
        targets: readonly string[],
        args: readonly Set<string>[],
        invocation: Invocation,
        runtime?: BoundEvaluatorRuntime,
    ) => void;
    readonly isGlobal: (expression: CompilerNode, name: string, relative?: TypeScriptCollection['relative']) => boolean;
    readonly isUndefined: (expression: CompilerNode, relative?: TypeScriptCollection['relative']) => boolean;
    readonly nodeApi: (expression: CompilerNode, name: string) => boolean;
    readonly api: (expression: CompilerNode, name: string, relative?: TypeScriptCollection['relative']) => boolean;
    readonly origin: (expression: CompilerNode) => { module: string; name: string } | undefined;
    readonly localDeclaration: (node: CompilerNode) => DeclarationNode | undefined;
    readonly procForDeclaration: (
        declaration: CompilerNode | undefined,
        runtime?: BoundEvaluatorRuntime,
    ) => string | undefined;
    readonly resolvedValues: (values: ValueState, set: Set<string>, depth?: number) => Set<string>;
    readonly createPromiseValue: (
        values: ValueState,
        set: Set<string>,
        invocation: Invocation,
        node: CompilerNode,
        key?: (...parts: (string | number)[]) => string,
        astKey?: (node: CompilerNode) => string,
    ) => Set<string>;
}

// @topic points-to-execution
/** Compose compiler-bound expression, call, and construction evaluators over one shared compiler handle. */
export function createExecutionEvaluators(
    compiler: ExecutionCompiler,
    session: ExecutionSession,
    idOf: IdOf,
    boundRuntime?: BoundEvaluatorRuntime,
): ExecutionEvaluators {
    const mergeRuntime = (runtime?: BoundEvaluatorRuntime): ExecutionEvaluatorRuntime => {
        const merged = runtime ? { ...boundRuntime, ...runtime } : boundRuntime;
        if (!merged) throw new Error('Execution evaluator runtime dependencies are required.');
        return { ...(merged as BoundEvaluatorRuntime), compiler, session, idOf };
    };

    const runExpression = (
        expression: CompilerNode | undefined,
        invocation: Invocation,
        runtime?: BoundEvaluatorRuntime,
        depth = 0,
    ) => evaluateExpression(expression, invocation, mergeRuntime(runtime), depth);

    return {
        evaluateExpression: runExpression,
        evaluateCall: (node, invocation, runtime, depth = 0) => {
            const deps = mergeRuntime(runtime);
            return evaluateCall(
                node,
                invocation,
                {
                    ...deps,
                    evaluate: (expr, inv, nextDepth = depth + 1) => evaluateExpression(expr, inv, deps, nextDepth),
                },
                depth,
            );
        },
        evaluateConstruction: (node, invocation, runtime, depth = 0) => {
            const deps = mergeRuntime(runtime);
            return evaluateConstruction(
                node,
                invocation,
                {
                    ...deps,
                    evaluate: (expr, inv, nextDepth = depth + 1) => evaluateExpression(expr, inv, deps, nextDepth),
                },
                depth,
            );
        },
        applyAssignments: (left, right, invocation, statementNode, runtime, depth = 0) =>
            applyAssignments(left, right, invocation, statementNode, mergeRuntime(runtime), depth),
        targetsOfCall: (node, runtime) => targetsOfCall(node, mergeRuntime(runtime)),
        recordBindings: (node, targets, args, invocation, runtime) =>
            recordBindings(node, targets, args, invocation, mergeRuntime(runtime)),
        isGlobal: (expression, name, relative = boundRuntime?.relative) =>
            isGlobalSymbol(compiler, session, expression, name, relative),
        isUndefined: (expression, relative = boundRuntime?.relative) =>
            isGlobalSymbol(compiler, session, expression, 'undefined', relative),
        nodeApi: (expression, name) => isNodeWorkerApi(compiler, session, expression, name),
        api: (expression, name, relative = boundRuntime?.relative) =>
            isWorkerApi(compiler, session, expression, name, relative),
        origin: (expression) => moduleOrigin(compiler, session, expression),
        localDeclaration: (node) => localDeclarationOf(session, node),
        procForDeclaration: (declaration, runtime) => procForDeclaration(declaration, mergeRuntime(runtime)),
        resolvedValues,
        createPromiseValue: (
            values,
            set,
            invocation,
            node,
            key = boundRuntime?.key ?? ((...parts) => parts.join('|')),
            astKey = boundRuntime?.astKey ??
                ((n) => defaultAstKey(n, boundRuntime?.file ?? ((x) => x.getSourceFile().fileName))),
        ) => createPromiseValue(values, set, invocation, node, key, astKey),
    };
}
