'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { openEngine, typescript } = require('arch-engine/engine');
const { defineFactKey } = require('arch-engine/querying');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { ValueState } = require('../dist/execution/value-state');
const { createExecutionEvaluators } = require('../dist/execution/evaluate-expression');

function wrapCompiler(ast) {
    const counts = new Map();
    const compiler = new Proxy(ast, {
        get(target, property) {
            const value = Reflect.get(target, property, target);
            if (typeof value === 'function' && String(property).startsWith('is')) {
                return (...args) => {
                    counts.set(property, (counts.get(property) ?? 0) + 1);
                    return value(...args);
                };
            }
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return { compiler, calls: (name) => counts.get(name) ?? 0 };
}

function withHarness(files, options, run) {
    if (typeof options === 'function') {
        run = options;
        options = {};
    }
    const key = defineFactKey('test-u10-execution-values');
    const sourceFiles = Object.keys(files);
    const capture = snapshotFromFiles(
        {
            ...files,
            'tsconfig.json': JSON.stringify({
                compilerOptions: { target: 'ESNext', allowJs: true },
                files: sourceFiles,
            }),
        },
        'u10-execution-values',
    );
    let ran = false;
    openEngine(capture, {
        providers: [
            typescript({
                mode: 'review',
                tsconfig: 'tsconfig.json',
                extensions: [
                    {
                        key,
                        collect(context) {
                            const collection = context.typescript;
                            const session = collection.session;
                            const { compiler, calls } = wrapCompiler(session.ast);
                            const sources = new Map();
                            for (const filePath of sourceFiles) {
                                const source = collection.sourceFor(filePath);
                                if (source) sources.set(filePath, source);
                            }
                            const idOf = (ref) => `${ref.file}#${ref.kind}:${ref.qualifiedName}`;
                            const values = new ValueState(() => {});
                            const contexts = new Map([
                                [
                                    'entry:main',
                                    {
                                        id: 'entry:main',
                                        label: 'Main',
                                        kind: 'browser-main',
                                        mode: 'app',
                                        entryFile: 'main.ts',
                                        entrySource: 'configuration',
                                        family: false,
                                    },
                                ],
                            ]);
                            const procedures = new Map();
                            const procedureAt = new Map();
                            const classInit = new Map();
                            const declarations = new Map();
                            const invocations = [];
                            const bindings = [];
                            const events = [];
                            const gaps = [];
                            const reaches = [];

                            const relative = (compilerPath) => collection.relative(compilerPath);
                            const fileOf = (node) => {
                                const sf = node.getSourceFile();
                                return collection.pathOf(sf) ?? relative(sf.fileName) ?? sf.fileName;
                            };
                            const locationOf = (node) => collection.positionOf(node);

                            const register = (id, node, kind, name, fn) => {
                                procedures.set(id, {
                                    fact: {
                                        id,
                                        symbolId: id,
                                        name,
                                        file: fileOf(node),
                                        kind,
                                        location: locationOf(node),
                                    },
                                    fn,
                                });
                                procedureAt.set(node, id);
                            };

                            for (const [filePath, sf] of sources) {
                                procedures.set(`${filePath}#file`, {
                                    fact: {
                                        id: `${filePath}#file`,
                                        name: filePath,
                                        file: filePath,
                                        kind: 'module',
                                        location: locationOf(sf),
                                    },
                                });
                                procedureAt.set(sf, `${filePath}#file`);

                                const visit = (node, className) => {
                                    if (compiler.isFunctionDeclaration(node) && node.name) {
                                        const ref = {
                                            file: filePath,
                                            start: node.getStart(sf),
                                            kind: 'function',
                                            name: node.name.text,
                                            qualifiedName: node.name.text,
                                        };
                                        declarations.set(node, ref);
                                        if (node.body) register(idOf(ref), node, 'callable', ref.qualifiedName, node);
                                    } else if (compiler.isClassDeclaration(node) && node.name) {
                                        const ref = {
                                            file: filePath,
                                            start: node.getStart(sf),
                                            kind: 'class',
                                            name: node.name.text,
                                            qualifiedName: node.name.text,
                                        };
                                        declarations.set(node, ref);
                                        const initId = `${idOf(ref)}::initializer`;
                                        procedures.set(initId, {
                                            fact: {
                                                id: initId,
                                                name: `${node.name.text} fields`,
                                                file: filePath,
                                                kind: 'initializer',
                                                location: locationOf(node),
                                            },
                                        });
                                        classInit.set(node, initId);
                                    } else if (compiler.isConstructorDeclaration(node) && className) {
                                        const ref = {
                                            file: filePath,
                                            start: node.getStart(sf),
                                            kind: 'constructor',
                                            name: 'constructor',
                                            qualifiedName: `${className}.constructor`,
                                        };
                                        declarations.set(node, ref);
                                        if (node.body) register(idOf(ref), node, 'callable', ref.qualifiedName, node);
                                    } else if (compiler.isGetAccessorDeclaration(node) && className) {
                                        const name = node.name.getText(sf);
                                        const ref = {
                                            file: filePath,
                                            start: node.getStart(sf),
                                            kind: 'property',
                                            name,
                                            qualifiedName: `${className}.${name}`,
                                        };
                                        declarations.set(node, ref);
                                        if (node.body) register(idOf(ref), node, 'callable', ref.qualifiedName, node);
                                    } else if (compiler.isMethodDeclaration(node) && className) {
                                        const name = node.name.getText(sf);
                                        const ref = {
                                            file: filePath,
                                            start: node.getStart(sf),
                                            kind: 'method',
                                            name,
                                            qualifiedName: `${className}.${name}`,
                                        };
                                        declarations.set(node, ref);
                                        if (node.body) register(idOf(ref), node, 'callable', ref.qualifiedName, node);
                                    } else if (
                                        (compiler.isArrowFunction(node) || compiler.isFunctionExpression(node)) &&
                                        node.body
                                    ) {
                                        const cbId = `${filePath}#file::callback${procedureAt.size}`;
                                        register(cbId, node, 'callback', 'Callback', node);
                                    }
                                    const nextClass =
                                        compiler.isClassDeclaration(node) && node.name ? node.name.text : className;
                                    node.forEachChild((child) => visit(child, nextClass));
                                };
                                sf.forEachChild((child) => visit(child, undefined));
                            }

                            const keyFn = (...parts) => parts.join('|');
                            const endpoints = new Map();
                            const runtime = {
                                declarationAt: (node) => declarations.get(node),
                                relative,
                                values,
                                contexts,
                                procedures,
                                procedureAt,
                                classInit,
                                callbacks: options.callbacks,
                                key: keyFn,
                                file: fileOf,
                                location: locationOf,
                                addGap: (code, detail, node, inv) => gaps.push({ code, detail, node, inv }),
                                addContext: (ctx) => {
                                    contexts.set(ctx.id, ctx);
                                    return true;
                                },
                                reach: (ctx, procedure, via, location, from, trigger, policy) =>
                                    reaches.push({ context: ctx, procedure, via, location, from, trigger, policy }),
                                invoke: (
                                    target,
                                    args,
                                    invocation,
                                    node,
                                    via = 'call',
                                    thisArg = new Set(),
                                    trigger = 'local call',
                                    policy = false,
                                ) => {
                                    invocations.push({ target, args, invocation, via, thisArg, trigger, policy });
                                    values.addSet(
                                        values.environment,
                                        keyFn(invocation.context, 'this:' + target),
                                        thisArg,
                                    );
                                },
                                event: (invocation, node, kind, extra = {}) => {
                                    const ev = {
                                        id: `${kind}:${events.length}`,
                                        contextId: invocation.context,
                                        procedureId: invocation.procedure,
                                        kind,
                                        location: locationOf(node),
                                        text: node.getText(node.getSourceFile()),
                                        ...extra,
                                    };
                                    events.push(ev);
                                    return ev;
                                },
                                recordBinding: (binding) => bindings.push(binding),
                                localWorkerPort: () =>
                                    new Set([values.value('local:port', 'port', { endpoint: 'local:port' }).id]),
                                registerListener: () => {},
                                registerConnect: () => {},
                                send: () => {},
                                pair: (id) => {
                                    endpoints.set(id + ':1', { id: id + ':1', peer: id + ':2', channel: id });
                                    endpoints.set(id + ':2', { id: id + ':2', peer: id + ':1', channel: id });
                                    return [
                                        values.value(id + ':1', 'port', { endpoint: id + ':1' }),
                                        values.value(id + ':2', 'port', { endpoint: id + ':2' }),
                                    ];
                                },
                                clonePayload: (input) => new Set(input),
                                workerPath: (expr) =>
                                    expr && expr.getText(expr.getSourceFile()).includes('./w.ts') ? 'w.ts' : undefined,
                                moduleTarget: () => undefined,
                            };

                            const evaluators = createExecutionEvaluators(compiler, session, idOf, runtime);
                            run({
                                sources,
                                values,
                                contexts,
                                procedures,
                                invocations,
                                bindings,
                                events,
                                gaps,
                                reaches,
                                calls,
                                key: keyFn,
                                evaluators,
                                invocation: { context: 'entry:main', procedure: 'main.ts#file' },
                            });
                            ran = true;
                            return [];
                        },
                    },
                ],
            }),
        ],
        cache: false,
    });
    assert.equal(ran, true);
}

test('distinguishes captured shadowing from builtins for Worker, Promise, and undefined', () => {
    withHarness(
        {
            'main.ts': [
                'declare const self: unknown;',
                'class Worker { constructor(url: unknown) {} }',
                'new Worker(new URL("./w.ts", import.meta.url));',
                'function useShadow(Promise: { resolve: (x: number) => number }, undefined: number) {',
                '  Promise.resolve(undefined);',
                '}',
                'const u = undefined;',
                'self;',
            ].join('\n'),
            'other.ts': 'new Worker(new URL("./w.ts", import.meta.url));',
            'w.ts': '',
        },
        (h) => {
            const mainStmts = h.sources.get('main.ts').statements;
            const shadowedNew = mainStmts[2].expression;
            const shadowFn = mainStmts[3];
            const shadowPromiseCall = shadowFn.body.statements[0].expression;
            const shadowUndefinedArg = shadowPromiseCall.arguments[0];
            const builtinUndefinedExpr = mainStmts[4].declarationList.declarations[0].initializer;
            const selfExpr = mainStmts[5].expression;
            const realNew = h.sources.get('other.ts').statements[0].expression;

            const shadowedInstance = h.evaluators.evaluateExpression(shadowedNew, h.invocation);
            assert.equal(h.contexts.size, 1);
            assert.equal(h.values.values.get([...shadowedInstance][0]).kind, 'instance');
            assert.ok(
                h.invocations.some(
                    (item) => item.target === 'main.ts#constructor:Worker.constructor' && item.via === 'constructor',
                ),
            );

            const promiseResult = h.evaluators.evaluateExpression(shadowPromiseCall, {
                context: 'entry:main',
                procedure: 'main.ts#function:useShadow',
            });
            assert.equal(
                [...promiseResult].some((id) => h.values.values.get(id)?.kind === 'promise'),
                false,
            );
            assert.equal(h.evaluators.isUndefined(shadowUndefinedArg), false);
            assert.equal(h.evaluators.isUndefined(builtinUndefinedExpr), true);
            assert.equal(h.evaluators.isGlobal(selfExpr, 'self'), true);

            const realWorker = h.evaluators.evaluateExpression(realNew, {
                context: 'entry:main',
                procedure: 'other.ts#file',
            });
            assert.equal(h.contexts.size, 2);
            assert.equal(h.values.values.get([...realWorker][0]).kind, 'worker');
            assert.ok(h.events.some((ev) => ev.kind === 'spawn'));
            assert.ok(h.calls('isNewExpression') > 0);
        },
    );
});

test('handles callbacks, defaults, configured callback contracts, and promise unwrapping', () => {
    withHarness(
        {
            'main.ts': [
                'import { reaction as react } from "mobx";',
                'function work(n = 42) { return n; }',
                'function reaction(a: unknown, cb: () => void) {}',
                'work();',
                'setTimeout(() => work(), 10);',
                'react(() => 1, () => work());',
                'reaction(() => 1, () => work());',
                'async function load() { return new ArrayBuffer(8); }',
                'async function run() { const p = Promise.resolve(load()); return await p; }',
            ].join('\n'),
        },
        { callbacks: [{ module: 'mobx', export: 'reaction', argument: 1, trigger: 'mobx reaction' }] },
        (h) => {
            const mainSource = h.sources.get('main.ts');
            const stmts = mainSource.statements;
            h.evaluators.evaluateExpression(stmts[3].expression, h.invocation);
            assert.equal(h.bindings.length, 1);
            assert.equal(h.bindings[0].targetId, 'main.ts#function:work');
            assert.equal(h.bindings[0].callerId, 'main.ts#file');
            assert.equal(h.bindings[0].argument, 'omitted → default 42');

            h.evaluators.evaluateExpression(stmts[4].expression, h.invocation);
            h.evaluators.evaluateExpression(stmts[5].expression, h.invocation);
            h.evaluators.evaluateExpression(stmts[6].expression, h.invocation);

            const scheduled = h.events.filter((ev) => ev.kind === 'schedule');
            assert.equal(scheduled.length, 2);
            assert.equal(scheduled[0].trigger, 'setTimeout');
            assert.equal(scheduled[1].trigger, 'Configured callback contract: mobx reaction');
            assert.equal(h.invocations.filter((item) => item.policy).length, 1);

            const loadFn = stmts[7];
            const bufId = h.evaluators.evaluateExpression(loadFn.body.statements[0].expression, {
                context: 'entry:main',
                procedure: 'main.ts#function:load',
            });
            h.values.addSet(h.values.returns, 'entry:main|main.ts#function:load', bufId);

            const runBody = stmts[8].body;
            const pDecl = runBody.statements[0].declarationList.declarations[0];
            const pVal = h.evaluators.evaluateExpression(pDecl.initializer, {
                context: 'entry:main',
                procedure: 'main.ts#function:run',
            });
            const resolved = h.evaluators.resolvedValues(h.values, pVal);
            assert.deepEqual(
                [...resolved].map((id) => h.values.values.get(id).kind),
                ['buffer'],
            );

            const awaitExpr = runBody.statements[1].expression;
            h.values.addSet(
                h.values.environment,
                h.key('entry:main', 'main.ts', pDecl.getStart(mainSource), 'p'),
                pVal,
            );
            const awaited = h.evaluators.evaluateExpression(awaitExpr, {
                context: 'entry:main',
                procedure: 'main.ts#function:run',
            });
            assert.ok(h.events.some((ev) => ev.kind === 'await'));
            assert.deepEqual(
                [...awaited].map((id) => h.values.values.get(id).kind),
                ['buffer'],
            );
        },
    );
});

test('preserves member lookup, getter invocation, arrow lexical this, overloads, and dynamic gaps', () => {
    withHarness(
        {
            'main.ts': [
                'export function overloaded(x: number): number;',
                'export function overloaded(x: string): string;',
                'export function overloaded(x: number | string) { return x; }',
                'class Owner {',
                '  get worker() { return new ArrayBuffer(8); }',
                '  makeArrow() { return () => this; }',
                '}',
                'const owner = new Owner();',
                'owner.worker;',
                'const obj = { ...{ a: new ArrayBuffer(4) }, owner };',
                'const key = "a" as string;',
                'obj[key];',
                'overloaded(1);',
                'new UnknownWorker();',
            ].join('\n'),
        },
        (h) => {
            const mainSource = h.sources.get('main.ts');
            const stmts = mainSource.statements;
            const ownerVar = stmts[4].declarationList.declarations[0];
            const ownerVal = h.evaluators.evaluateExpression(ownerVar.initializer, h.invocation);
            h.values.addSet(
                h.values.environment,
                h.key('entry:main', 'main.ts', ownerVar.getStart(mainSource), 'owner'),
                ownerVal,
            );

            const buf = h.values.one(h.values.value('buf:getter', 'buffer'));
            h.values.addSet(h.values.returns, 'entry:main|main.ts#property:Owner.worker', buf);
            const getterResult = h.evaluators.evaluateExpression(stmts[5].expression, h.invocation);
            assert.deepEqual([...getterResult], ['buf:getter']);
            assert.ok(
                h.invocations.some(
                    (item) =>
                        item.target === 'main.ts#property:Owner.worker' &&
                        item.trigger === 'getter access' &&
                        item.thisArg.has([...ownerVal][0]),
                ),
            );

            const arrowFn = stmts[3].members[1].body.statements[0].expression;
            const arrowValues = h.evaluators.evaluateExpression(arrowFn, {
                context: 'entry:main',
                procedure: 'main.ts#method:Owner.makeArrow',
            });
            const arrowProc = h.values.values.get([...arrowValues][0]).procedure;
            assert.ok(h.values.environment.has(`entry:main|lexical-this:${arrowProc}`));

            const objVar = stmts[6].declarationList.declarations[0];
            const objVal = h.evaluators.evaluateExpression(objVar.initializer, h.invocation);
            h.values.addSet(
                h.values.environment,
                h.key('entry:main', 'main.ts', objVar.getStart(mainSource), 'obj'),
                objVal,
            );
            assert.equal(h.values.property(objVal, 'a').size, 1);
            assert.deepEqual([...h.values.property(objVal, 'owner')], [...ownerVal]);

            h.evaluators.evaluateExpression(stmts[8].expression, h.invocation);
            assert.ok(h.gaps.some((gap) => gap.code === 'dynamic-property'));

            const overloadTargets = h.evaluators.targetsOfCall(stmts[9].expression);
            assert.deepEqual(overloadTargets, ['main.ts#function:overloaded']);

            h.evaluators.evaluateExpression(stmts[10].expression, h.invocation);
            assert.ok(h.gaps.some((gap) => gap.code === 'worker-wrapper-unresolved'));
        },
    );
});
