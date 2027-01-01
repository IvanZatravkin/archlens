// @feature decision-and-execution-analysis

/**
 * Bounded, monotone source analysis. Does not execute, import or fetch target code.
 * Procedures, module initialization and callbacks are deliberately separate.
 * Points-to sets are context-qualified; effects are possible source paths, not traces.
 */
import { requireQuerySession } from 'arch-engine/querying';
import type { NativeCompilerNode as CompilerNode, QueryContext } from '../core/engine-contract';
import type { Location, Snapshot } from '../core/model';
import { hash } from '../core/util';
import {
    createCompilerIndex,
    defaultIdOf,
    executionKey,
    type ExecutionCompiler,
    type ExecutionIdOf,
} from './compiler-index';
import { createExecutionEvaluators, unwrapExpression, type BoundEvaluatorRuntime } from './evaluate-expression';
import { htmlModuleScripts } from './html';
import { clonePayload, deliverMessages, type DeliveryState } from './message-delivery';
import { MessageState } from './message-state';
import { expandCallbackPresets, hasReactPreset } from './presets';
import type {
    ExecutionBinding,
    ExecutionConfig,
    ExecutionContext,
    ExecutionEntry,
    ExecutionGap,
    ExecutionSnapshot,
    Reachability,
    RuntimeEvent,
} from './model';
import { addContext, bind, invoke, reach, type PropagationState } from './propagation';
import { emptyValues, ValueState, type Invocation, type Value } from './value-state';
import { walkStatement, type StatementWalker } from './walk-statements';

export type { ExecutionIdOf } from './compiler-index';

// @topic points-to-execution
export function extractExecution(
    context: QueryContext,
    snapshot: Pick<Snapshot, 'files'>,
    idOf: ExecutionIdOf = defaultIdOf,
    opts: ExecutionConfig = {},
    compilerOverride?: ExecutionCompiler,
): ExecutionSnapshot {
    const collection = context.typescript;
    if (!collection || !context.session || collection.session !== context.session) {
        throw new Error('Execution collection requires the TypeScript provider context.');
    }
    const session = requireQuerySession(context);
    const compiler = compilerOverride ?? session.ast;
    const index = createCompilerIndex(collection, session, idOf, compiler);

    const contexts = new Map<string, ExecutionContext>();
    const reaches = new Map<string, Reachability>();
    const gaps = new Map<string, ExecutionGap>();
    const bindings = new Map<string, ExecutionBinding>();
    const events = new Map<string, RuntimeEvent>();
    const invokes = new Map<string, Invocation>();
    const defaults = new Set<string>();
    const gapRounds = new Map<string, number>();
    const htmlOrigins = new Map<string, string>();
    const maxContexts = opts.maxContexts ?? 96;
    const maxPasses = opts.maxPasses ?? 48;

    let changed: boolean;
    let active: Invocation | undefined;
    let round = 0;

    const markGrowth = (): void => {
        changed = true;
    };

    const valueState = new ValueState(markGrowth);
    const messageState = new MessageState(executionKey, markGrowth);

    const addGap = (code: string, detail: string, node?: CompilerNode, invocation = active): void => {
        const id = executionKey(code, invocation?.context ?? '', node ? index.astKey(node) : '', detail);
        if (!gaps.has(id)) {
            gaps.set(id, {
                id,
                code,
                detail,
                location: node ? index.location(node) : undefined,
                contextId: invocation?.context,
                procedureId: invocation?.procedure,
            });
        }
        gapRounds.set(id, invocation ? round : -1);
    };

    const propagationState: PropagationState = {
        contexts,
        procedures: index.procedures,
        invokes,
        reaches,
        values: valueState,
        defaults,
        maxContexts,
        compiler,
        key: executionKey,
        location: index.location,
        addGap: (code, detail) => addGap(code, detail),
        onGrowth: markGrowth,
    };

    const addEvent = (
        invocation: Invocation,
        node: CompilerNode,
        kind: RuntimeEvent['kind'],
        extra: Partial<RuntimeEvent> = {},
    ): RuntimeEvent => {
        const owner = index.procedureEntries.get(invocation.procedure)!;
        const source = node.getSourceFile();
        const ownerSource = owner.node.getSourceFile();
        const relative = node.getStart(source) - owner.node.getStart(ownerSource);
        const text = index.text(node);
        const id = executionKey(
            invocation.context,
            invocation.procedure,
            kind,
            hash(text).slice(0, 12),
            relative,
            extra.endpoint ?? '',
            extra.callbackId ?? '',
            extra.targetContextId ?? '',
        );
        const prev = events.get(id);
        const next: RuntimeEvent = {
            id,
            contextId: invocation.context,
            procedureId: invocation.procedure,
            kind,
            location: index.location(node),
            text,
            ...extra,
        };
        if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
            events.set(id, next);
            changed = true;
        }
        return next;
    };

    const pair = (id: string): readonly [Value, Value] => {
        const [firstId, secondId] = messageState.pair(
            id,
            (portId, endpoint) => valueState.value(portId, 'port', { endpoint }).id,
        );
        return [
            valueState.value(firstId, 'port', { endpoint: firstId }),
            valueState.value(secondId, 'port', { endpoint: secondId }),
        ];
    };

    const localWorkerPort = (invocation: Invocation): Set<string> => {
        const current = contexts.get(invocation.context);
        if (current?.parentId) {
            const [, child] = pair(`worker-channel:${current.id}`);
            return new Set([child.id]);
        }
        return emptyValues();
    };

    const hasSharedBuffer = (input: Set<string>, seen = new Set<string>()): boolean => {
        for (const id of input) {
            if (seen.has(id)) continue;
            seen.add(id);
            const value = valueState.values.get(id);
            if (!value) continue;
            if (value.kind === 'shared-buffer') return true;
            if (value.kind === 'object' || value.kind === 'instance') {
                for (const children of value.fields.values()) {
                    if (hasSharedBuffer(children, seen)) return true;
                }
            }
        }
        return false;
    };

    const isUndefined = (expression: Parameters<typeof index.isGlobal>[0]): boolean =>
        index.isGlobal(expression, 'undefined');

    const registerListener: BoundEvaluatorRuntime['registerListener'] = (
        invocation,
        node,
        ports,
        callbacks,
        raw = false,
    ) => {
        for (const portId of ports) {
            const endpoint = valueState.values.get(portId)?.endpoint;
            if (!endpoint) continue;
            const channelId = messageState.endpoints.get(endpoint)?.channel;
            for (const callbackId of callbacks) {
                const callback = valueState.values.get(callbackId)?.procedure;
                if (!callback) continue;
                const ev = addEvent(invocation, node, 'receive', {
                    endpoint,
                    channelId,
                    callbackId: callback,
                });
                messageState.listen({
                    eventId: ev.id,
                    context: invocation.context,
                    procedure: invocation.procedure,
                    callback,
                    endpoint,
                    rawPayload: raw,
                });
                invoke(
                    propagationState,
                    callback,
                    [],
                    invocation,
                    node,
                    index.envKey,
                    isUndefined,
                    'callback',
                    emptyValues(),
                    'message handler',
                );
            }
        }
    };

    const registerConnect: BoundEvaluatorRuntime['registerConnect'] = (invocation, node, callbacks) => {
        if (contexts.get(invocation.context)?.kind !== 'shared-worker') return;
        const childPorts = localWorkerPort(invocation);
        if (!childPorts.size) return;
        const connectEvent = valueState.value(executionKey('connect-event', invocation.context), 'object');
        const portsObj = valueState.value(executionKey('connect-ports', invocation.context), 'object');
        valueState.field(portsObj, '0', childPorts);
        valueState.field(connectEvent, 'ports', valueState.one(portsObj));
        for (const callbackId of callbacks) {
            const callback = valueState.values.get(callbackId)?.procedure;
            if (!callback) continue;
            invoke(
                propagationState,
                callback,
                [valueState.one(connectEvent)],
                invocation,
                node,
                index.envKey,
                isUndefined,
                'callback',
                emptyValues(),
                'shared-worker connect event',
            );
        }
    };

    const sendMessage: BoundEvaluatorRuntime['send'] = (invocation, node, ports, payload, transfer, transferText) => {
        const movement: RuntimeEvent['movement'] =
            transfer.size > 0 || transferText.length > 0
                ? 'transfer-request'
                : hasSharedBuffer(payload)
                  ? 'shared-memory-reference'
                  : 'structured-clone-request';
        const firstArg = node.arguments[0];
        for (const portId of ports) {
            const endpoint = valueState.values.get(portId)?.endpoint;
            if (!endpoint) continue;
            const channelId = messageState.endpoints.get(endpoint)?.channel;
            const ev = addEvent(invocation, node, 'send', {
                endpoint,
                channelId,
                payload: firstArg ? index.text(firstArg) : undefined,
                transfer: transferText.length ? transferText : undefined,
                movement,
            });
            messageState.send({
                eventId: ev.id,
                context: invocation.context,
                endpoint,
                payload,
                transfers: transfer,
            });
        }
    };

    const deliveryState: DeliveryState = {
        messages: messageState,
        values: valueState,
        events,
        receive(listener, incoming) {
            const target = index.procedureEntries.get(listener.callback);
            const param = target?.fn?.parameters[0];
            if (param) {
                bind(
                    propagationState,
                    param.name,
                    incoming,
                    { context: listener.context, procedure: listener.callback },
                    index.envKey,
                );
            }
        },
        key: executionKey,
        addGap: (gap) => {
            gaps.set(gap.id, gap);
            gapRounds.set(gap.id, round);
        },
    };

    const runtime: BoundEvaluatorRuntime = {
        declarationAt: (node) => index.collection.declarationAt(node),
        relative: (fileName) => index.collection.relative(fileName),
        symbolSite: index.symbolSite,
        values: valueState,
        contexts,
        procedures: index.procedures,
        procedureAt: index.procedureAt,
        classInit: index.classInit,
        callbacks: [...(opts.callbacks ?? []), ...expandCallbackPresets(opts.callbackPresets)],
        reactPresetEnabled: hasReactPreset(opts),
        key: executionKey,
        file: index.file,
        location: index.location,
        text: index.text,
        astKey: index.astKey,
        envKey: index.envKey,
        symKey: index.symbolKey,
        addGap,
        addContext: (c) => addContext(propagationState, c),
        reach: (ctxId, procedure, via, loc, from, trigger, policy) =>
            reach(propagationState, ctxId, procedure, via, loc, from, trigger, policy),
        invoke: (target, args, invocation, node, via, thisArg, trigger, policy) =>
            invoke(
                propagationState,
                target,
                args,
                invocation,
                node,
                index.envKey,
                isUndefined,
                via,
                thisArg,
                trigger,
                policy,
            ),
        event: addEvent,
        recordBinding: (binding) => {
            bindings.set(binding.id, binding);
        },
        localWorkerPort,
        registerListener,
        registerConnect,
        send: sendMessage,
        pair,
        clonePayload: (input, namespace, transferred) =>
            clonePayload(deliveryState, input, namespace, transferred, new Map(), 0, () =>
                addGap(
                    'analysis-limit',
                    'Structured-clone startup data exceeded the depth bound. Nested values beyond this bound are omitted.',
                ),
            ),
        workerPath: (expression, from, isNode) =>
            expression && compiler.isExpression(expression)
                ? index.workerPath(
                      expression,
                      from,
                      isNode,
                      active ? contexts.get(active.context)?.mode : undefined,
                      htmlOrigins,
                  )
                : undefined,
        moduleTarget: (specifier) => (compiler.isExpression(specifier) ? index.moduleTarget(specifier) : undefined),
    };

    const evaluators = createExecutionEvaluators(compiler, session, idOf, runtime);

    const statementWalker: StatementWalker = {
        values: valueState,
        compiler,
        key: executionKey,
        evaluate: (expression, invocation) => evaluators.evaluateExpression(expression, invocation),
        bind: (name, incoming, invocation) => bind(propagationState, name, incoming, invocation, index.envKey),
    };

    try {
        const entries: Array<ExecutionEntry & { source: 'configuration' | 'html-script'; location?: Location }> = (
            opts.entries ?? []
        ).map((entry) => ({ ...entry, source: 'configuration' }));

        if (opts.discoverHtml !== false) {
            const files = Object.entries(snapshot.files).sort(([a], [b]) => a.localeCompare(b));
            for (const [filePath, text] of files) {
                if (!/\.html?$/i.test(filePath)) continue;
                for (const match of htmlModuleScripts(text)) {
                    const src = match.src;
                    if (/^\w+:|^\/\//.test(src)) continue;
                    const resolved = index.knownPath(
                        src.replace(/^\//, ''),
                        src.startsWith('/') ? 'index.html' : filePath,
                    );
                    if (resolved) {
                        const mode = `HTML ${filePath}`;
                        htmlOrigins.set(mode, filePath);
                        entries.push({
                            file: resolved,
                            kind: 'browser-main',
                            label: 'Main',
                            mode,
                            source: 'html-script',
                            location: {
                                file: filePath,
                                line: text.slice(0, match.start).split('\n').length,
                                endLine: text.slice(0, match.end).split('\n').length,
                                column: 1,
                            },
                        });
                    } else {
                        addGap('missing-entry', `HTML module script ${src} in ${filePath} is not captured.`);
                    }
                }
            }
        }

        const uniqueEntries = new Set<string>();
        for (const entry of entries) {
            const identity = executionKey(entry.mode ?? entry.file, entry.kind, entry.file, entry.symbol ?? 'module');
            if (uniqueEntries.has(identity)) continue;
            uniqueEntries.add(identity);
            const source = index.sourceMap.get(entry.file);
            if (!source) {
                addGap('missing-entry', `Configured runtime entry is not captured: ${entry.file}`);
                continue;
            }
            const id = `entry:${executionKey(entry.mode ?? entry.file, entry.kind)}`;
            const ctxFact: ExecutionContext = {
                id,
                label:
                    entry.label ??
                    (entry.kind === 'browser-main' ? 'Main' : entry.kind === 'node-main' ? 'Node main' : entry.file),
                kind: entry.kind,
                mode: entry.mode ?? entry.file,
                entryFile: entry.file,
                entrySource: entry.source,
                location: entry.location ?? index.location(source),
                family: false,
            };
            if (!addContext(propagationState, ctxFact)) continue;
            reach(
                propagationState,
                id,
                `${entry.file}#file`,
                'entry',
                entry.location ?? index.location(source),
                undefined,
                'module initialization',
                entry.source === 'configuration',
            );
            if (entry.symbol) {
                const proc = [...index.procedureEntries.values()].find(
                    (candidate) =>
                        candidate.fact.file === entry.file &&
                        candidate.fact.name === entry.symbol &&
                        candidate.fact.kind !== 'module',
                );
                if (proc) {
                    reach(
                        propagationState,
                        id,
                        proc.fact.id,
                        'entry',
                        proc.fact.location,
                        undefined,
                        'configured callable entry (possible invocation)',
                        true,
                    );
                    proc.fn?.parameters.forEach((_, paramIndex) =>
                        defaults.add(executionKey(id, proc.fact.id, paramIndex)),
                    );
                } else {
                    addGap(
                        'missing-entry-symbol',
                        `Configured callable not found: ${entry.file} / ${entry.symbol}`,
                        source,
                        { context: id, procedure: `${entry.file}#file` },
                    );
                }
            }
        }

        if (!entries.length && index.sourceMap.size > 0) {
            addGap(
                'entry-required',
                'No runtime entries established. Configure execution.entries or capture HTML module-script entries; import roots are not assumed to be Main.',
            );
        }

        const primedProcedures = new Set<string>();
        const visitBindingNodes = (name: CompilerNode, out: Set<CompilerNode>): void => {
            if (compiler.isIdentifier(name)) out.add(name);
            else if (compiler.isObjectBindingPattern(name) || compiler.isArrayBindingPattern(name)) {
                for (const el of name.elements)
                    if (compiler.isBindingElement(el) && el.name) visitBindingNodes(el.name, out);
            }
        };
        const primeProcedures = (procedureIds: readonly string[]): void => {
            const symNodes = new Set<CompilerNode>();
            const shortNodes = new Set<CompilerNode>();
            const callNodes = new Set<CompilerNode>();
            const importSpecs: CompilerNode[] = [];
            const seen = new Set<CompilerNode>();
            const visitExpr = (raw: CompilerNode | undefined): void => {
                if (!raw || seen.has(raw)) return;
                seen.add(raw);
                const n = unwrapExpression(compiler, raw);
                seen.add(n);
                if (compiler.isArrowFunction(n) || compiler.isFunctionExpression(n)) {
                    if (!index.procedureAt.has(n)) symNodes.add(n);
                } else if (compiler.isIdentifier(n)) symNodes.add(n);
                else if (compiler.isPropertyAccessExpression(n)) {
                    visitExpr(n.expression);
                    symNodes.add(n.name);
                    symNodes.add(n);
                } else if (compiler.isElementAccessExpression(n)) {
                    visitExpr(n.expression);
                    visitExpr(n.argumentExpression);
                    symNodes.add(n);
                } else if (compiler.isObjectLiteralExpression(n)) {
                    for (const p of n.properties) {
                        if (compiler.isPropertyAssignment(p)) visitExpr(p.initializer);
                        else if (compiler.isShorthandPropertyAssignment(p)) {
                            shortNodes.add(p);
                            if (compiler.isIdentifier(p.name)) symNodes.add(p.name);
                        } else if (compiler.isSpreadAssignment(p)) visitExpr(p.expression);
                    }
                } else if (compiler.isCallExpression(n) || compiler.isNewExpression(n)) {
                    callNodes.add(n);
                    const spec =
                        compiler.isCallExpression(n) &&
                        unwrapExpression(compiler, n.expression).kind === compiler.SyntaxKind.ImportKeyword
                            ? n.arguments[0]
                            : undefined;
                    if (spec && compiler.isStringLiteralLikeNode(spec)) importSpecs.push(spec);
                    visitExpr(n.expression);
                    for (const arg of n.arguments ?? []) visitExpr(arg);
                } else if (compiler.isJsxOpeningElement(n) || compiler.isJsxSelfClosingElement(n)) {
                    for (const p of n.attributes.properties) {
                        if (compiler.isJsxSpreadAttribute(p)) visitExpr(p.expression);
                        else if (compiler.isJsxAttribute(p) && p.initializer) visitExpr(p.initializer);
                    }
                    if (!(compiler.isIdentifier(n.tagName) && /^[a-z]/.test(n.tagName.text))) symNodes.add(n.tagName);
                } else {
                    n.forEachChild((c) => {
                        if (
                            compiler.isExpression(c) ||
                            compiler.isJsxOpeningElement(c) ||
                            compiler.isJsxSelfClosingElement(c)
                        )
                            visitExpr(c);
                    });
                }
            };
            const visitStmt = (n: CompilerNode): void => {
                if (compiler.isFunctionLike(n)) return;
                if (compiler.isClassLikeDeclaration(n)) {
                    for (const m of n.members) {
                        if (
                            compiler.isPropertyDeclaration(m) &&
                            m.initializer &&
                            m.modifiers?.some((mod) => mod.kind === compiler.SyntaxKind.StaticKeyword)
                        )
                            visitExpr(m.initializer);
                        else if (compiler.isClassStaticBlockDeclaration(m)) visitStmt(m.body);
                    }
                } else if (compiler.isVariableDeclaration(n)) {
                    visitBindingNodes(n.name, symNodes);
                    visitExpr(n.initializer);
                } else if (compiler.isReturnStatement(n) || compiler.isThrowStatement(n)) visitExpr(n.expression);
                else if (compiler.isIfStatement(n)) {
                    visitExpr(n.expression);
                    const cond = unwrapExpression(compiler, n.expression);
                    if (cond.kind !== compiler.SyntaxKind.FalseKeyword) visitStmt(n.thenStatement);
                    if (cond.kind !== compiler.SyntaxKind.TrueKeyword && n.elseStatement) visitStmt(n.elseStatement);
                } else if (compiler.isExpression(n)) visitExpr(n);
                else n.forEachChild(visitStmt);
            };
            for (const procId of procedureIds) {
                const proc = index.procedureEntries.get(procId);
                if (!proc) continue;
                if (proc.classNode) {
                    for (const m of proc.classNode.members)
                        if (
                            compiler.isPropertyDeclaration(m) &&
                            m.initializer &&
                            !m.modifiers?.some((mod) => mod.kind === compiler.SyntaxKind.StaticKeyword)
                        )
                            visitExpr(m.initializer);
                } else {
                    for (const p of proc.fn?.parameters ?? []) {
                        visitBindingNodes(p.name, symNodes);
                        visitExpr(p.initializer);
                    }
                    if (proc.fn && compiler.isExpression(proc.body)) visitExpr(proc.body);
                    else visitStmt(proc.body);
                }
            }
            const rawSyms = symNodes.size ? session.symbols([...symNodes]) : [];
            const shortSyms = shortNodes.size ? session.shorthands([...shortNodes]) : [];
            const calleeParamNodes = new Set<CompilerNode>();
            if (callNodes.size) {
                const sigs = session.resolvedSignatures([...callNodes]).filter((s): s is NonNullable<typeof s> => !!s);
                if (sigs.length) {
                    for (const decl of session.signatureDeclarations(sigs)) {
                        const pid = decl ? index.procedureAt.get(decl) : undefined;
                        const callee = pid ? index.procedureEntries.get(pid) : undefined;
                        if (callee)
                            for (const p of callee.fn?.parameters ?? []) visitBindingNodes(p.name, calleeParamNodes);
                    }
                }
            }
            if (calleeParamNodes.size) session.symbols([...calleeParamNodes]);
            const collected = new Set<NonNullable<(typeof rawSyms)[number]>>();
            for (const s of rawSyms) if (s) collected.add(s);
            for (const s of shortSyms) if (s) collected.add(s);
            if (importSpecs.length) {
                const targets = importSpecs
                    .map((s) => (compiler.isExpression(s) ? index.moduleTarget(s) : undefined))
                    .filter((t): t is NonNullable<typeof t> => !!t);
                const mods = targets.length
                    ? session.moduleSymbols(targets).filter((m): m is NonNullable<typeof m> => !!m)
                    : [];
                if (mods.length) for (const g of session.exportsOfModules(mods)) for (const e of g) collected.add(e);
            }
            if (collected.size) {
                for (const a of session.aliases([...collected])) if (a) collected.add(a);
                const all = [...collected];
                session.symbolDeclarations(all);
                session.valueDeclarations(all);
            }
        };
        let passes = 0;
        let converged = false;
        for (; passes < maxPasses; passes++) {
            changed = false;
            round = passes;
            const unprimed = [...new Set([...invokes.values()].map((inv) => inv.procedure))].filter(
                (id) => !primedProcedures.has(id),
            );
            if (unprimed.length) {
                for (const id of unprimed) primedProcedures.add(id);
                primeProcedures(unprimed);
            }
            for (const inv of [...invokes.values()]) {
                active = inv;
                const proc = index.procedureEntries.get(inv.procedure);
                if (!proc) continue;
                if (proc.fact.kind === 'module') {
                    for (const imp of index.moduleImports.get(inv.procedure) ?? []) {
                        reach(
                            propagationState,
                            inv.context,
                            imp.target,
                            'module-load',
                            imp.location,
                            inv.procedure,
                            'module initialization',
                        );
                    }
                }
                if (proc.classNode) {
                    for (const member of proc.classNode.members) {
                        if (
                            compiler.isPropertyDeclaration(member) &&
                            member.initializer &&
                            !member.modifiers?.some((modifier) => modifier.kind === compiler.SyntaxKind.StaticKeyword)
                        ) {
                            const vs = evaluators.evaluateExpression(member.initializer, inv);
                            const propName = index.propertyNameText(member.name);
                            for (const id of valueState.thisValues(inv)) {
                                const receiver = valueState.values.get(id);
                                if (receiver) valueState.field(receiver, propName, vs);
                            }
                        }
                    }
                } else {
                    (proc.fn?.parameters ?? []).forEach((param, paramIndex) => {
                        if (param.initializer && defaults.has(executionKey(inv.context, inv.procedure, paramIndex))) {
                            bind(
                                propagationState,
                                param.name,
                                evaluators.evaluateExpression(param.initializer, inv),
                                inv,
                                index.envKey,
                            );
                        }
                    });
                    if (proc.fn && compiler.isExpression(proc.body)) {
                        valueState.addSet(
                            valueState.returns,
                            executionKey(inv.context, inv.procedure),
                            evaluators.evaluateExpression(proc.body, inv),
                        );
                    } else {
                        walkStatement(proc.body, inv, statementWalker);
                    }
                }
            }
            active = undefined;
            deliverMessages(deliveryState);
            if (!changed) {
                converged = true;
                passes++;
                break;
            }
        }

        for (const gap of messageState.gaps.values()) {
            if (!gaps.has(gap.id)) gaps.set(gap.id, gap);
        }

        if (!converged) {
            addGap(
                'analysis-limit',
                `Static propagation did not converge within ${maxPasses} passes. Reachability and endpoint sets are incomplete.`,
            );
        }

        for (const send of messageState.sends.values()) {
            if (![...messageState.messages.values()].some((message) => message.sendId === send.eventId)) {
                const ev = events.get(send.eventId)!;
                const id = `unmatched:${send.eventId}`;
                gaps.set(id, {
                    id,
                    code: 'receiver-unresolved',
                    detail: 'No captured receiving handler on this endpoint. Delivery may be handled externally or through an unsupported wrapper.',
                    location: ev.location,
                    contextId: ev.contextId,
                    procedureId: ev.procedureId,
                });
            }
        }

        const order = <T extends { id: string }>(map: Map<string, T>): T[] =>
            [...map.values()].sort((a, b) => a.id.localeCompare(b.id));

        return {
            contexts: order(contexts),
            procedures: [...index.procedureEntries.values()]
                .map((entry) => entry.fact)
                .sort((a, b) => a.id.localeCompare(b.id)),
            reachable: order(reaches),
            bindings: order(bindings),
            events: order(events),
            messages: order(messageState.messages),
            gaps: order(gaps).filter(
                (gap) => !gapRounds.has(gap.id) || gapRounds.get(gap.id) === -1 || gapRounds.get(gap.id) === round,
            ),
            complete: false,
            converged,
            passes,
        };
    } finally {
        index.reset();
    }
}
