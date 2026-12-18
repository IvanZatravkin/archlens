import type { DeclRef, QueryContext, TypeScriptCollection } from 'arch-engine/querying';
import type { Location } from '../core/model';
import type { CallbackRule, ExecutionBinding, ExecutionContext, RuntimeEvent } from './model';
import type { ProcedureRuntime } from './propagation';
import { emptyValues, mergeValues, type Invocation, type Value, type ValueState } from './value-state';

export type ExecutionCompiler = NonNullable<TypeScriptCollection['compiler']>;
type TypeScriptProject = NonNullable<QueryContext['project']>;
export type ExecutionChecker = ReturnType<TypeScriptProject['getTypeChecker']>['compilerObject'];
export type CompilerNode = Parameters<TypeScriptCollection['positionOf']>[0];
export type IdOf = (ref: DeclRef) => string;

type GuardTarget<F> = F extends ((node: any) => node is infer T) ? T : CompilerNode;
export type CallExpressionNode = GuardTarget<ExecutionCompiler['isCallExpression']>;
export type NewExpressionNode = GuardTarget<ExecutionCompiler['isNewExpression']>;
export type SourceFileNode = GuardTarget<ExecutionCompiler['isSourceFile']>;
export type NativeSymbol = NonNullable<ReturnType<ExecutionChecker['getSymbolAtLocation']>>;
export type DeclarationNode = NonNullable<NativeSymbol['valueDeclaration']>;

export interface ExecutionEvaluatorRuntime {
    readonly compiler: ExecutionCompiler;
    readonly checker: ExecutionChecker;
    readonly idOf: IdOf;
    readonly declarationAt?: TypeScriptCollection['declarationAt'];
    readonly relative?: TypeScriptCollection['relative'];
    readonly values: ValueState;
    readonly contexts: ReadonlyMap<string, ExecutionContext>;
    readonly procedures: ReadonlyMap<string, ProcedureRuntime>;
    readonly procedureAt: ReadonlyMap<CompilerNode, string>;
    readonly classInit: ReadonlyMap<CompilerNode, string>;
    readonly callbacks?: readonly CallbackRule[];
    readonly reactPresetEnabled?: boolean;
    readonly key: (...parts: (string | number)[]) => string;
    readonly file: (node: CompilerNode) => string;
    readonly location: (node: CompilerNode) => Location;
    readonly text?: (node: CompilerNode) => string;
    readonly astKey?: (node: CompilerNode) => string;
    readonly envKey?: (node: CompilerNode, context: string) => string;
    readonly symKey?: (symbol: NativeSymbol) => string;
    readonly addGap: (code: string, detail: string, node?: CompilerNode, invocation?: Invocation) => void;
    readonly addContext: (context: ExecutionContext) => boolean;
    readonly reach: (
        context: string,
        procedure: string,
        via: 'entry' | 'module-load' | 'call' | 'constructor' | 'callback' | 'initializer',
        location: Location,
        from?: string,
        trigger?: string,
        policy?: boolean,
    ) => void;
    readonly invoke: (
        target: string,
        args: Set<string>[],
        invocation: Invocation,
        node: CompilerNode,
        via?: 'entry' | 'module-load' | 'call' | 'constructor' | 'callback' | 'initializer',
        thisArg?: Set<string>,
        trigger?: string,
        policy?: boolean,
    ) => void;
    readonly event: (
        invocation: Invocation,
        node: CompilerNode,
        kind: RuntimeEvent['kind'],
        extra?: Partial<RuntimeEvent>,
    ) => RuntimeEvent;
    readonly recordBinding: (binding: ExecutionBinding) => void;
    readonly localWorkerPort: (invocation: Invocation) => Set<string>;
    readonly registerListener: (
        invocation: Invocation,
        node: CompilerNode,
        ports: Set<string>,
        callbacks: Set<string>,
        raw?: boolean,
    ) => void;
    readonly registerConnect: (invocation: Invocation, node: CompilerNode, callbacks: Set<string>) => void;
    readonly send: (
        invocation: Invocation,
        node: CallExpressionNode,
        ports: Set<string>,
        payload: Set<string>,
        transfer: Set<string>,
        transferText: string[],
    ) => void;
    readonly pair: (id: string) => readonly [Value, Value];
    readonly clonePayload: (input: Set<string>, namespace: string, transferred: Set<string>) => Set<string>;
    readonly workerPath: (expression: CompilerNode | undefined, from: string, isNode: boolean) => string | undefined;
    readonly moduleTarget: (specifier: CompilerNode) => SourceFileNode | undefined;
}

export interface CallEvaluatorDeps extends ExecutionEvaluatorRuntime {
    readonly evaluate: (expression: CompilerNode | undefined, invocation: Invocation, depth?: number) => Set<string>;
}

const NODE_WORKER_MODULES = new Set(['node:worker_threads', 'worker_threads']);
const BUILTIN_TIMERS = ['setTimeout', 'setInterval', 'requestAnimationFrame', 'queueMicrotask'] as const;
const GLOBAL_RECEIVERS = ['window', 'document', 'self', 'globalThis'] as const;

export function defaultText(node: CompilerNode): string {
    return node.getText().replace(/\s+/g, ' ').slice(0, 1200);
}

export function defaultAstKey(node: CompilerNode, file: (node: CompilerNode) => string): string {
    return `${file(node)}:${node.getStart()}`;
}

export function isFunctionLikeNode(compiler: ExecutionCompiler, node: CompilerNode): boolean {
    return (
        compiler.isFunctionDeclaration(node) ||
        compiler.isMethodDeclaration(node) ||
        compiler.isConstructorDeclaration(node) ||
        compiler.isArrowFunction(node) ||
        compiler.isFunctionExpression(node) ||
        compiler.isGetAccessorDeclaration(node) ||
        compiler.isSetAccessorDeclaration(node)
    );
}

export function isClassLikeNode(compiler: ExecutionCompiler, node: CompilerNode): boolean {
    return compiler.isClassDeclaration(node) || compiler.isClassExpression(node);
}

export function unwrapExpression(compiler: ExecutionCompiler, raw: CompilerNode): CompilerNode {
    let node = raw;
    while (
        compiler.isParenthesizedExpression(node) ||
        compiler.isAsExpression(node) ||
        compiler.isTypeAssertionExpression(node) ||
        compiler.isNonNullExpression(node) ||
        compiler.isSatisfiesExpression(node)
    )
        node = node.expression;
    return node;
}

export function propertyNameText(compiler: ExecutionCompiler, name: CompilerNode): string | undefined {
    if (compiler.isIdentifier(name) || compiler.isStringLiteralLike(name) || compiler.isNumericLiteral(name))
        return name.text;
    return undefined;
}

export function memberName(compiler: ExecutionCompiler, node: CompilerNode): string | undefined {
    if (compiler.isPropertyAccessExpression(node)) return node.name.text;
    if (compiler.isElementAccessExpression(node) && node.argumentExpression) {
        if (compiler.isStringLiteralLike(node.argumentExpression) || compiler.isNumericLiteral(node.argumentExpression))
            return node.argumentExpression.text;
    }
    return undefined;
}

export function aliasedSymbol(
    compiler: ExecutionCompiler,
    checker: ExecutionChecker,
    symbol: NativeSymbol | undefined,
): NativeSymbol | undefined {
    if (symbol && symbol.flags & compiler.SymbolFlags.Alias) {
        try {
            return checker.getAliasedSymbol(symbol);
        } catch {
            return undefined;
        }
    }
    return symbol;
}

export function localDeclarationOf(
    compiler: ExecutionCompiler,
    checker: ExecutionChecker,
    node: CompilerNode,
): DeclarationNode | undefined {
    const symbol = aliasedSymbol(compiler, checker, checker.getSymbolAtLocation(node));
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
}

export function moduleOrigin(
    compiler: ExecutionCompiler,
    checker: ExecutionChecker,
    raw: CompilerNode,
): { module: string; name: string } | undefined {
    const expr = unwrapExpression(compiler, raw);
    let symbol: NativeSymbol | undefined;
    let member: string | undefined;
    if (compiler.isPropertyAccessExpression(expr)) {
        member = expr.name.text;
        symbol = checker.getSymbolAtLocation(expr.expression);
    } else {
        symbol = checker.getSymbolAtLocation(expr);
    }
    for (const declaration of symbol?.declarations ?? []) {
        if (compiler.isImportSpecifier(declaration)) {
            if (member !== undefined) return undefined;
            const importDecl = declaration.parent.parent.parent;
            if (compiler.isImportDeclaration(importDecl) && compiler.isStringLiteralLike(importDecl.moduleSpecifier))
                return {
                    module: importDecl.moduleSpecifier.text,
                    name: declaration.propertyName?.text ?? declaration.name.text,
                };
        }
        if (compiler.isNamespaceImport(declaration) || compiler.isImportClause(declaration)) {
            let current: CompilerNode | undefined = declaration;
            while (current && !compiler.isImportDeclaration(current)) current = current.parent;
            if (
                current &&
                compiler.isImportDeclaration(current) &&
                compiler.isStringLiteralLike(current.moduleSpecifier)
            )
                return { module: current.moduleSpecifier.text, name: member ?? 'default' };
        }
    }
    return undefined;
}

export function isCapturedDeclaration(
    compiler: ExecutionCompiler,
    declaration: DeclarationNode,
    relative?: TypeScriptCollection['relative'],
): boolean {
    const fileName = declaration.getSourceFile().fileName;
    const captured = relative
        ? relative(fileName) !== undefined
        : !/\/node_modules\/|\/lib\.[^/]*\.d\.ts$/.test(fileName);
    if (!captured) return false;
    if (compiler.isInterfaceDeclaration(declaration) || compiler.isTypeAliasDeclaration(declaration)) return false;
    // `declare const self` supplies a type, not a runtime shadowing binding.
    if (
        compiler.isVariableDeclaration(declaration) &&
        !declaration.initializer &&
        compiler.isVariableDeclarationList(declaration.parent) &&
        compiler.isVariableStatement(declaration.parent.parent) &&
        declaration.parent.parent.modifiers?.some((modifier) => modifier.kind === compiler.SyntaxKind.DeclareKeyword)
    )
        return false;
    return true;
}

export function isGlobalSymbol(
    compiler: ExecutionCompiler,
    checker: ExecutionChecker,
    raw: CompilerNode,
    name: string,
    relative?: TypeScriptCollection['relative'],
): boolean {
    const expr = unwrapExpression(compiler, raw);
    if (!compiler.isIdentifier(expr) || expr.text !== name) return false;
    const symbol = checker.getSymbolAtLocation(expr);
    return !(symbol?.declarations ?? []).some((declaration) => isCapturedDeclaration(compiler, declaration, relative));
}

export function isNodeWorkerApi(
    compiler: ExecutionCompiler,
    checker: ExecutionChecker,
    expr: CompilerNode,
    name: string,
): boolean {
    const origin = moduleOrigin(compiler, checker, expr);
    return !!origin && NODE_WORKER_MODULES.has(origin.module) && origin.name === name;
}

export function isWorkerApi(
    compiler: ExecutionCompiler,
    checker: ExecutionChecker,
    expr: CompilerNode,
    name: string,
    relative?: TypeScriptCollection['relative'],
): boolean {
    return isGlobalSymbol(compiler, checker, expr, name, relative) || isNodeWorkerApi(compiler, checker, expr, name);
}

export function resolveSymbolKey(
    symbol: NativeSymbol,
    file: (node: CompilerNode) => string,
    key: (...parts: (string | number)[]) => string,
): string {
    const decl = symbol.valueDeclaration ?? symbol.declarations?.[0];
    return decl ? key(file(decl), decl.getStart(), symbol.name) : 'unbound:' + symbol.name;
}

export function resolvedValues(values: ValueState, set: Set<string>, depth = 0): Set<string> {
    if (depth > 8) return emptyValues();
    return mergeValues(
        ...[...set].map((id) => {
            const value = values.values.get(id);
            return value?.kind === 'promise'
                ? resolvedValues(values, value.fields.get('value') ?? emptyValues(), depth + 1)
                : new Set([id]);
        }),
    );
}

export function createPromiseValue(
    values: ValueState,
    set: Set<string>,
    invocation: Invocation,
    node: CompilerNode,
    key: (...parts: (string | number)[]) => string,
    astKey: (node: CompilerNode) => string,
): Set<string> {
    const promiseValue = values.value(key('promise', invocation.context, astKey(node)), 'promise');
    values.field(promiseValue, 'value', resolvedValues(values, set));
    return values.one(promiseValue);
}

export function procForDeclaration(
    declaration: CompilerNode | undefined,
    deps: Pick<ExecutionEvaluatorRuntime, 'compiler' | 'procedureAt' | 'procedures' | 'declarationAt' | 'idOf'>,
): string | undefined {
    if (!declaration) return undefined;
    const direct = deps.procedureAt.get(declaration);
    if (direct) return direct;
    const { compiler } = deps;
    if (
        (compiler.isVariableDeclaration(declaration) ||
            compiler.isPropertyDeclaration(declaration) ||
            compiler.isPropertyAssignment(declaration)) &&
        declaration.initializer
    ) {
        const initializerProc = deps.procedureAt.get(unwrapExpression(compiler, declaration.initializer));
        if (initializerProc) return initializerProc;
    }
    if (deps.declarationAt) {
        const ref = deps.declarationAt(declaration);
        if (ref) {
            const id = deps.idOf(ref);
            if (deps.procedures.has(id)) return id;
        }
    }
    return undefined;
}

export function functionValuesOf(
    expr: CompilerNode,
    deps: Pick<
        ExecutionEvaluatorRuntime,
        'compiler' | 'checker' | 'values' | 'procedureAt' | 'procedures' | 'declarationAt' | 'idOf'
    >,
): Set<string> {
    const direct =
        procForDeclaration(expr, deps) ??
        procForDeclaration(localDeclarationOf(deps.compiler, deps.checker, expr), deps);
    return direct
        ? deps.values.one(deps.values.value('function:' + direct, 'function', { procedure: direct }))
        : emptyValues();
}

export function targetsOfCall(
    node: CallExpressionNode | NewExpressionNode,
    deps: Pick<
        ExecutionEvaluatorRuntime,
        'compiler' | 'checker' | 'procedureAt' | 'procedures' | 'declarationAt' | 'idOf'
    >,
): string[] {
    let decl: CompilerNode | undefined;
    try {
        decl = deps.checker.getResolvedSignature(node)?.declaration;
    } catch {
        // Fall back to the local declaration when signature resolution fails.
    }
    const id =
        procForDeclaration(decl, deps) ??
        procForDeclaration(localDeclarationOf(deps.compiler, deps.checker, node.expression), deps);
    return id ? [id] : [];
}

export function recordBindings(
    node: CallExpressionNode | NewExpressionNode,
    targets: readonly string[],
    args: readonly Set<string>[],
    invocation: Invocation,
    deps: Pick<
        ExecutionEvaluatorRuntime,
        | 'idOf'
        | 'declarationAt'
        | 'values'
        | 'procedures'
        | 'key'
        | 'file'
        | 'location'
        | 'text'
        | 'astKey'
        | 'recordBinding'
    >,
): void {
    const txt = deps.text ?? defaultText;
    const astKey = deps.astKey ?? ((n: CompilerNode) => defaultAstKey(n, deps.file));
    for (const target of targets) {
        const procedure = deps.procedures.get(target);
        if (!procedure) continue;
        const symbolId =
            procedure.fact.symbolId ??
            (deps.declarationAt && procedure.fn
                ? (() => {
                      const ref = deps.declarationAt(procedure.fn);
                      return ref ? deps.idOf(ref) : undefined;
                  })()
                : undefined);
        if (!symbolId) continue;
        procedure.fn?.parameters.forEach((param, index) => {
            const arg = node.arguments?.[index];
            const id = deps.key(invocation.context, target, invocation.procedure, astKey(node), index);
            deps.recordBinding({
                id,
                contextId: invocation.context,
                targetId: symbolId,
                callerId: invocation.procedure,
                parameter: param.name.getText(),
                argument: arg
                    ? txt(arg)
                    : param.initializer
                      ? 'omitted → default ' + txt(param.initializer)
                      : 'omitted',
                location: arg ? deps.location(arg) : deps.location(node),
                valueKinds: [
                    ...new Set([...(args[index] ?? [])].map((v) => deps.values.values.get(v)?.kind ?? 'unknown')),
                ],
            });
        });
    }
}

export function evaluateCall(
    node: CallExpressionNode,
    invocation: Invocation,
    deps: CallEvaluatorDeps,
    depth = 0,
): Set<string> {
    const { compiler, checker, values, procedures, key, relative } = deps;
    const txt = deps.text ?? defaultText;
    const astKey = deps.astKey ?? ((n: CompilerNode) => defaultAstKey(n, deps.file));
    const symKey = deps.symKey ?? ((s: NativeSymbol) => resolveSymbolKey(s, deps.file, key));
    const expr = unwrapExpression(compiler, node.expression);
    const args = node.arguments.map((arg) => deps.evaluate(arg, invocation, depth + 1));
    const method = memberName(compiler, expr);
    const isGlobal = (e: CompilerNode, name: string) => isGlobalSymbol(compiler, checker, e, name, relative);
    const receiver =
        compiler.isPropertyAccessExpression(expr) || compiler.isElementAccessExpression(expr)
            ? deps.evaluate(expr.expression, invocation, depth + 1)
            : isGlobal(expr, 'postMessage') || isGlobal(expr, 'addEventListener')
              ? deps.localWorkerPort(invocation)
              : emptyValues();

    if (expr.kind === compiler.SyntaxKind.ImportKeyword) {
        const spec = node.arguments[0];
        const target = spec && compiler.isStringLiteralLike(spec) ? deps.moduleTarget(spec) : undefined;
        if (!target) {
            deps.addGap('dynamic-import', 'Import target is dynamic, unresolved, or not captured.', node, invocation);
            return createPromiseValue(values, emptyValues(), invocation, node, key, astKey);
        }
        const targetFile = deps.file(target);
        deps.reach(
            invocation.context,
            `${targetFile}#file`,
            'module-load',
            deps.location(node),
            invocation.procedure,
            'literal dynamic import · same context',
        );
        const ns = values.value(key('namespace', invocation.context, targetFile), 'object');
        const mod = checker.getSymbolAtLocation(target);
        for (const exp of mod ? checker.getExportsOfModule(mod) : []) {
            const sym = aliasedSymbol(compiler, checker, exp);
            const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
            const pid = procForDeclaration(decl, deps);
            if (pid)
                values.field(ns, exp.name, values.one(values.value('function:' + pid, 'function', { procedure: pid })));
            if (sym)
                values.field(
                    ns,
                    exp.name,
                    values.environment.get(key(invocation.context, symKey(sym))) ?? emptyValues(),
                );
        }
        return createPromiseValue(values, values.one(ns), invocation, node, key, astKey);
    }

    if (compiler.isPropertyAccessExpression(expr) && isGlobal(expr.expression, 'Promise')) {
        if (method === 'resolve' || method === 'reject')
            return createPromiseValue(values, args[0] ?? emptyValues(), invocation, node, key, astKey);
        if (method === 'all') {
            const result = values.value(key('promise-array', invocation.context, astKey(node)), 'object');
            for (const id of args[0] ?? []) {
                for (const [fieldKey, fieldValues] of values.values.get(id)?.fields ?? [])
                    values.field(result, fieldKey, resolvedValues(values, fieldValues));
            }
            return createPromiseValue(values, values.one(result), invocation, node, key, astKey);
        }
    }

    const knownPromises = new Set([...receiver].filter((id) => values.values.get(id)?.kind === 'promise'));
    if (knownPromises.size && (method === 'then' || method === 'catch' || method === 'finally')) {
        const results: Set<string>[] = [];
        const resolved = resolvedValues(values, knownPromises);
        for (const id of args[0] ?? emptyValues()) {
            const fnValue = values.values.get(id);
            if (fnValue?.procedure) {
                deps.invoke(
                    fnValue.procedure,
                    method === 'finally' ? [] : [resolved],
                    invocation,
                    node,
                    'callback',
                    emptyValues(),
                    'Promise reaction · same context',
                );
                results.push(values.returns.get(key(invocation.context, fnValue.procedure)) ?? emptyValues());
            }
        }
        if (method === 'then') {
            for (const id of args[1] ?? []) {
                const fnValue = values.values.get(id);
                if (fnValue?.procedure) {
                    deps.invoke(
                        fnValue.procedure,
                        [],
                        invocation,
                        node,
                        'callback',
                        emptyValues(),
                        'Promise rejection reaction · same context',
                    );
                }
            }
        }
        return createPromiseValue(
            values,
            mergeValues(...results, method === 'finally' ? resolved : emptyValues()),
            invocation,
            node,
            key,
            astKey,
        );
    }

    const ports = new Set([...receiver].filter((id) => !!values.values.get(id)?.endpoint));
    if (method === 'postMessage' || isGlobal(expr, 'postMessage')) {
        let transfers = emptyValues();
        let transferText: string[] = [];
        const secondArg = node.arguments[1];
        if (secondArg) {
            const rawTransfer = unwrapExpression(compiler, secondArg);
            let list: CompilerNode | undefined = rawTransfer;
            if (compiler.isObjectLiteralExpression(rawTransfer)) {
                const transferProp = rawTransfer.properties.find(
                    (prop) =>
                        compiler.isPropertyAssignment(prop) && propertyNameText(compiler, prop.name) === 'transfer',
                );
                list =
                    transferProp && compiler.isPropertyAssignment(transferProp) ? transferProp.initializer : undefined;
            }
            if (list && compiler.isArrayLiteralExpression(list)) {
                transferText = list.elements.map(txt);
                transfers = mergeValues(
                    ...list.elements
                        .filter((element) => compiler.isExpression(element))
                        .map((element) => deps.evaluate(element, invocation, depth + 1)),
                );
            } else {
                transferText = [list ? txt(list) : 'unknown transfer options'];
                transfers = args[1] ?? emptyValues();
                deps.addGap(
                    'transfer-list-unresolved',
                    'Non-literal transfer list; listed transfer semantics are a request, not proven ownership.',
                    node,
                    invocation,
                );
            }
        }
        if (ports.size) deps.send(invocation, node, ports, args[0] ?? emptyValues(), transfers, transferText);
        else
            deps.addGap(
                'message-endpoint-unresolved',
                'postMessage receiver is not a resolved worker/MessagePort endpoint. No remote handler is guessed.',
                node,
                invocation,
            );
        return emptyValues();
    }

    const firstArg = node.arguments[0];
    if (
        (method === 'addEventListener' || isGlobal(expr, 'addEventListener')) &&
        firstArg &&
        compiler.isStringLiteralLike(firstArg) &&
        firstArg.text === 'connect'
    ) {
        deps.registerConnect(invocation, node, args[1] ?? emptyValues());
        return emptyValues();
    }

    if (
        (method === 'addEventListener' || method === 'on' || method === 'once' || isGlobal(expr, 'addEventListener')) &&
        firstArg &&
        compiler.isStringLiteralLike(firstArg) &&
        firstArg.text === 'message' &&
        ports.size
    ) {
        deps.registerListener(invocation, node, ports, args[1] ?? emptyValues(), method === 'on' || method === 'once');
        return emptyValues();
    }

    if (method === 'terminate' && [...receiver].some((id) => values.values.get(id)?.kind === 'worker')) {
        for (const id of receiver) {
            const value = values.values.get(id);
            if (value?.kind === 'worker') deps.event(invocation, node, 'terminate', { targetContextId: value.child });
        }
        return emptyValues();
    }

    if (method === 'close' && ports.size) {
        const firstPort = [...ports][0];
        deps.event(invocation, node, 'close', {
            endpoint: firstPort !== undefined ? values.values.get(firstPort)?.endpoint : undefined,
        });
        return emptyValues();
    }

    const builtin = BUILTIN_TIMERS.find((name) => isGlobal(expr, name));
    const imported = moduleOrigin(compiler, checker, expr);
    const rule = imported && deps.callbacks?.find((r) => r.module === imported.module && r.export === imported.name);
    const domEvent =
        (isGlobal(expr, 'addEventListener') ||
            (compiler.isPropertyAccessExpression(expr) &&
                GLOBAL_RECEIVERS.some((name) => isGlobal(expr.expression, name)))) &&
        method !== 'postMessage' &&
        (method === 'addEventListener' || isGlobal(expr, 'addEventListener'));

    if (builtin || rule || domEvent) {
        const argIndex = rule?.argument ?? (domEvent ? 1 : 0);
        const trigger = rule?.trigger ?? (domEvent ? 'event ' + (firstArg ? txt(firstArg) : 'unknown') : builtin!);
        const callbacks = args[argIndex] ?? emptyValues();
        let found = false;
        for (const id of callbacks) {
            const value = values.values.get(id);
            if (value?.procedure) {
                found = true;
                deps.invoke(value.procedure, [], invocation, node, 'callback', emptyValues(), trigger, !!rule);
                deps.event(invocation, node, 'schedule', {
                    callbackId: value.procedure,
                    trigger: rule ? `Configured callback contract: ${trigger}` : trigger,
                });
            }
        }
        if (!found)
            deps.addGap(
                'callback-unresolved',
                'Callback target could not be resolved for ' + trigger,
                node,
                invocation,
            );
        return emptyValues();
    }

    const targetValues = deps.evaluate(expr, invocation, depth + 1);
    const targets = [
        ...new Set([
            ...targetsOfCall(node, deps),
            ...[...targetValues].flatMap((id) => {
                const procedure = values.values.get(id)?.procedure;
                return procedure ? [procedure] : [];
            }),
        ]),
    ];
    for (const target of targets) deps.invoke(target, args, invocation, node, 'call', receiver);
    recordBindings(node, targets, args, invocation, deps);

    if (!targets.length) {
        const callbackArgs = args.flatMap((set) => [...set].filter((id) => values.values.get(id)?.kind === 'function'));
        if (callbackArgs.length)
            deps.addGap(
                'callback-contract-unknown',
                'Function passed to an unresolved API. Its body is not assigned execution context without a source call or configured callback contract.',
                node,
                invocation,
            );
    }

    if (method === 'transferControlToOffscreen')
        return values.one(values.value(key('offscreen', invocation.context, astKey(node)), 'offscreen'));

    const result = mergeValues(
        ...targets.map((target) => values.returns.get(key(invocation.context, target)) ?? emptyValues()),
    );
    const asyncTarget = targets.some((target) =>
        procedures.get(target)?.fn?.modifiers?.some((modifier) => modifier.kind === compiler.SyntaxKind.AsyncKeyword),
    );
    return asyncTarget ? createPromiseValue(values, result, invocation, node, key, astKey) : result;
}
