// @feature decision-and-execution-analysis

import { posix } from 'node:path';
import type { ExecutionContext, RuntimeKind } from './model';
import {
    createPromiseValue,
    defaultAstKey,
    isClassLikeNode,
    isFunctionLikeNode,
    isGlobalSymbol,
    isNodeWorkerApi,
    isWorkerApi,
    localDeclarationOf,
    propertyNameText,
    recordBindings,
    targetsOfCall,
    type CompilerNode,
    type ExecutionEvaluatorRuntime,
    type NewExpressionNode,
} from './evaluate-call';
import { emptyValues, mergeValues, type Invocation } from './value-state';

// @topic points-to-execution
export interface ConstructionEvaluatorDeps extends ExecutionEvaluatorRuntime {
    readonly evaluate: (expression: CompilerNode | undefined, invocation: Invocation, depth?: number) => Set<string>;
}

function countPrecedingConstructions(
    compiler: ExecutionEvaluatorRuntime['compiler'],
    procedures: ExecutionEvaluatorRuntime['procedures'],
    procedureId: string,
    node: NewExpressionNode,
    matches: (candidate: NewExpressionNode) => boolean,
): number {
    const owner = procedures.get(procedureId);
    if (!owner) return 0;
    const ownerBody =
        (owner as { body?: CompilerNode }).body ??
        owner.fn ??
        (owner.fact.kind === 'module' ? node.getSourceFile() : undefined);
    if (!ownerBody) return 0;
    let ordinal = 0;
    const count = (current: CompilerNode) => {
        if (current === node) return;
        if (current !== ownerBody && isFunctionLikeNode(compiler, current)) return;
        if (
            compiler.isNewExpression(current) &&
            current.getStart(current.getSourceFile()) < node.getStart(node.getSourceFile()) &&
            matches(current)
        )
            ordinal++;
        current.forEachChild(count);
    };
    count(ownerBody);
    return ordinal;
}

// @topic points-to-execution
export function evaluateConstruction(
    node: NewExpressionNode,
    invocation: Invocation,
    deps: ConstructionEvaluatorDeps,
    depth = 0,
): Set<string> {
    const { compiler, session, values, procedures, key, relative } = deps;
    const astKey = deps.astKey ?? ((n: CompilerNode) => defaultAstKey(n, deps.file));
    const isGlobal = (e: CompilerNode, name: string) => isGlobalSymbol(compiler, session, e, name, relative);
    const args = (node.arguments ?? []).map((arg) => deps.evaluate(arg, invocation, depth + 1));

    const isNode = isNodeWorkerApi(compiler, session, node.expression, 'Worker');
    const browser = isGlobal(node.expression, 'Worker');
    const shared = isGlobal(node.expression, 'SharedWorker');
    if (isNode || browser || shared) {
        const dest = deps.workerPath(node.arguments?.[0], deps.file(node), isNode);
        if (!dest) {
            deps.addGap(
                'worker-entry-unresolved',
                'Worker entry is dynamic, missing, or a bare URL without a known document base. Use new URL(literal, import.meta.url); no guessed target.',
                node,
                invocation,
            );
            return emptyValues();
        }
        const kind: RuntimeKind = isNode ? 'node-worker' : shared ? 'shared-worker' : 'dedicated-worker';
        const owner = procedures.get(invocation.procedure);
        const ordinal = countPrecedingConstructions(
            compiler,
            procedures,
            invocation.procedure,
            node,
            (current) => deps.workerPath(current.arguments?.[0], deps.file(current), isNode) === dest,
        );
        const site = key(deps.file(node), owner?.fact.name ?? invocation.procedure, kind, dest, ordinal);
        // Site-family identity keeps recursion bounded. Repeated invocations are not individual threads.
        const root = deps.contexts.get(invocation.context);
        const mode = root?.mode ?? deps.file(node);
        const id = key('worker', mode, site);
        const optionObject = node.arguments?.[1];
        const nameOption =
            optionObject && compiler.isObjectLiteralExpression(optionObject)
                ? optionObject.properties.find(
                      (prop) => compiler.isPropertyAssignment(prop) && propertyNameText(compiler, prop.name) === 'name',
                  )
                : undefined;
        const nameLiteral =
            nameOption &&
            compiler.isPropertyAssignment(nameOption) &&
            compiler.isStringLiteralLikeNode(nameOption.initializer)
                ? nameOption.initializer.text
                : undefined;
        const binding =
            compiler.isVariableDeclaration(node.parent) && compiler.isIdentifier(node.parent.name)
                ? node.parent.name.text
                : undefined;
        const baseName = posix.basename(dest);
        const stem = baseName.replace(/(?:\.worker)?\.[cm]?[jt]sx?$/, '');
        const label = nameLiteral ?? (binding && binding !== stem ? binding + ' · ' + baseName : baseName);
        const context: ExecutionContext = {
            id,
            label,
            kind,
            mode,
            entryFile: dest,
            parentId: invocation.context,
            entrySource: 'worker-construction',
            location: deps.location(node),
            family: true,
        };
        if (!deps.addContext(context)) return emptyValues();
        const [parent] = deps.pair('worker-channel:' + id);
        const workerValue = values.value('worker-handle:' + id, 'worker', {
            endpoint: shared ? undefined : parent.endpoint,
            child: id,
        });
        if (shared) values.field(workerValue, 'port', values.one(parent));
        deps.event(invocation, node, 'spawn', { targetContextId: id });
        if (isNode && args[1]) {
            const data = values.property(args[1], 'workerData');
            const transferArrays = values.property(args[1], 'transferList');
            const transferred = mergeValues(
                ...[...transferArrays].flatMap((entryId) => [...(values.values.get(entryId)?.fields.values() ?? [])]),
            );
            values.addSet(
                values.environment,
                key(id, 'node-worker-data'),
                deps.clonePayload(data, 'startup:' + id, transferred),
            );
        }
        deps.reach(id, `${dest}#file`, 'entry', deps.location(node), undefined, 'worker module initialization');
        return values.one(workerValue);
    }

    if (isWorkerApi(compiler, session, node.expression, 'MessageChannel', relative)) {
        // A channel site is not identified by absolute byte offset: inserting a
        // comment must not produce a false transport deletion/addition.
        const ordinal = countPrecedingConstructions(compiler, procedures, invocation.procedure, node, (current) =>
            isWorkerApi(compiler, session, current.expression, 'MessageChannel', relative),
        );
        const id = key('channel', invocation.context, invocation.procedure, ordinal);
        const [port1, port2] = deps.pair(id);
        const channel = values.value(id, 'channel');
        values.field(channel, 'port1', values.one(port1));
        values.field(channel, 'port2', values.one(port2));
        return values.one(channel);
    }

    if (isGlobal(node.expression, 'Promise')) {
        for (const id of args[0] ?? []) {
            const executor = values.values.get(id);
            if (executor?.procedure) {
                deps.invoke(
                    executor.procedure,
                    [],
                    invocation,
                    node,
                    'callback',
                    emptyValues(),
                    'Promise executor · synchronous',
                );
            }
        }
        return createPromiseValue(values, emptyValues(), invocation, node, key, astKey);
    }

    if (isGlobal(node.expression, 'ArrayBuffer'))
        return values.one(values.value(key(invocation.context, astKey(node)), 'buffer'));
    if (isGlobal(node.expression, 'SharedArrayBuffer'))
        return values.one(values.value(key(invocation.context, astKey(node)), 'shared-buffer'));

    const site = deps.symbolSite?.(node, 'construct');
    const ambiguous = Boolean(site && !site.target && site.reason);
    let decl: CompilerNode | undefined = ambiguous ? undefined : localDeclarationOf(session, node.expression);
    if ((!decl || !isClassLikeNode(compiler, decl)) && !ambiguous) {
        const signature = session.resolvedSignatures([node])[0];
        const resolved = signature ? session.signatureDeclarations([signature])[0] : undefined;
        if (resolved && compiler.isConstructorDeclaration(resolved) && isClassLikeNode(compiler, resolved.parent))
            decl = resolved.parent;
    }
    const cls = decl && isClassLikeNode(compiler, decl) ? decl : undefined;
    const targets = targetsOfCall(node, deps);
    const instance = cls
        ? values.one(values.value(key('instance', invocation.context, astKey(node)), 'instance'))
        : emptyValues();
    if (cls) {
        const init =
            deps.classInit.get(cls) ??
            (deps.declarationAt
                ? (() => {
                      const ref = deps.declarationAt(cls);
                      const id = ref ? `${deps.idOf(ref)}::initializer` : undefined;
                      return id && procedures.has(id) ? id : undefined;
                  })()
                : undefined);
        if (init) deps.invoke(init, [], invocation, node, 'initializer', instance, 'instance field initialization');
    }
    for (const target of targets)
        deps.invoke(target, args, invocation, node, 'constructor', instance, 'constructor call');
    recordBindings(node, targets, args, invocation, deps);

    if (!targets.length && !cls && node.expression.getText(node.expression.getSourceFile()).includes('Worker')) {
        deps.addGap(
            'worker-wrapper-unresolved',
            'Constructor name resembles a worker but is not a supported browser or node:worker_threads binding.',
            node,
            invocation,
        );
    }
    return instance;
}
