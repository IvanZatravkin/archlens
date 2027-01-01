const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defineFactKey } = require('arch-engine/querying');
const { openEngine, typescript } = require('arch-engine/engine');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { memberships, evidencePath, changedPlacements, runtimeDeltas } = require('../dist/execution/queries');
const { extractExecution } = require('../dist/execution/extract');
const { createCompilerIndex } = require('../dist/execution/compiler-index');
const { validateConfig } = require('../dist/core/config');
const {
    registerMessageRoutingTests,
    registerWorkerEntryTests,
    registerWorkerFactoryTests,
    registerReturnedWorkerHandleTest,
    registerGuardedWorkerTest,
    registerWorkerPayloadTests,
    registerWorkerDataTests,
    registerWorkerContextTests,
    registerTransferredPortListenerTest,
} = require('./support/execution-messages.cjs');
const {
    registerPlacementQueryTests,
    registerTeardownDeltaTest,
    registerTransportDeltaTests,
    registerRevisionIdentityQueryTest,
} = require('./support/execution-queries.cjs');
const make = (files, config = {}) => {
    const s = snapshotFromText(files, 'fixture');
    return buildViews(s, s, { execution: config });
};
const main = { entries: [{ file: 'main.ts', kind: 'browser-main', label: 'Main', mode: 'app' }] };
const node = { entries: [{ file: 'main.ts', kind: 'node-main', mode: 'batch' }] };
const browser = {
    'main.ts': `import {work,unused} from './shared'; const w=new Worker(new URL('./task.worker.ts',import.meta.url)); work(1); w.postMessage({kind:'run',n:1}); w.onmessage=(event)=>{work(event.data);};`,
    'task.worker.ts': `import {work} from './shared'; self.onmessage=(e)=>{ const result=work(e.data.n); self.postMessage(result); };`,
    'shared.ts': `export function work(n:number){return n+1;} export function unused(){return 5;}`,
};
const directPorts = {
    'main.ts': `import {Worker,MessageChannel} from 'node:worker_threads'; const a=new Worker(new URL('./producer.ts',import.meta.url)); const b=new Worker(new URL('./consumer.ts',import.meta.url)); const ch=new MessageChannel(); a.postMessage({port:ch.port1},[ch.port1]); b.postMessage({port:ch.port2},[ch.port2]);`,
    'producer.ts': `import {parentPort} from 'node:worker_threads'; parentPort.on('message',(m)=>{const port=m.port;port.postMessage({kind:'batch',n:2});});`,
    'consumer.ts': `import {parentPort} from 'node:worker_threads'; import {apply} from './apply';parentPort.on('message',(m)=>{const port=m.port;port.on('message',(payload)=>apply(payload));});`,
    'apply.ts': `export function apply(data:unknown){return data;}`,
};
const names = (e) => new Map(e.contexts.map((c) => [c.id, c.entryFile]));

test('execution: HTML entry → main and worker share one source function, not all exports', () => {
    const d = make({ ...browser, 'index.html': '<script type="module" src="./main.ts"></script>' }),
        e = d.execution.head;
    assert.equal(e.contexts.length, 2);
    assert.equal(e.messages.length, 2);
    assert.equal(e.converged, true);
    assert.deepEqual(
        memberships(d.execution, 'shared.ts#function:work')
            .map((m) => m.context.kind)
            .sort(),
        ['browser-main', 'dedicated-worker'],
    );
    assert.equal(memberships(d.execution, 'shared.ts#function:unused').length, 0);
    for (const m of memberships(d.execution, 'shared.ts#function:work'))
        assert.ok(evidencePath(e, m.context.id, 'shared.ts#function:work').length >= 2);
});
test('execution: importing a callable is not executing it', () => {
    const d = make(
        {
            'main.ts': `import {task} from './lib';`,
            'lib.ts': `export function task(){new Worker(new URL('./w.ts',import.meta.url));}`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 1);
    assert.equal(memberships(d.execution, 'lib.ts#function:task').length, 0);
});
test('execution: missing roots never guesses main from folder or async keyword', () => {
    const d = make({ 'worker.ts': `export async function task(){await Promise.resolve(1);}` });
    assert.equal(d.execution.head.contexts.length, 0);
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'entry-required'));
});
test('execution: async and timers remain on caller context, callback has distinct trigger', () => {
    const d = make({ 'main.ts': `async function work(){await Promise.resolve(1);} setTimeout(()=>work(),10);` }, main),
        e = d.execution.head;
    assert.equal(e.contexts.length, 1);
    assert.ok(e.events.some((e) => e.kind === 'await'));
    assert.ok(e.reachable.some((r) => r.via === 'callback' && r.trigger === 'setTimeout'));
});
test('execution: unrecognized callback is not invoked just because passed', () => {
    const d = make(
        {
            'main.ts': `import {subscribe} from 'mystery'; function task(){new Worker(new URL('./w.ts',import.meta.url));} subscribe(task);`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 1);
    assert.equal(memberships(d.execution, 'main.ts#function:task').length, 0);
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'callback-contract-unknown'));
});
test('execution: data-only imported callback contract marked as configured policy', () => {
    const d = make(
        { 'main.ts': `import {reaction as react} from 'mobx'; function task(){return 1;} react(()=>1,task);` },
        {
            ...main,
            callbacks: [
                { module: 'mobx', export: 'reaction', argument: 1, trigger: 'reaction · scheduler unspecified' },
            ],
        },
    );
    assert.ok(d.execution.head.reachable.some((r) => r.procedureId.endsWith('function:task') && r.policy === true));
});
test('execution: a same-named local API does not inherit imported callback policy', () => {
    const d = make(
        { 'main.ts': `function reaction(x:any,y:any){} function task(){return 1;} reaction(()=>1,task);` },
        { ...main, callbacks: [{ module: 'mobx', export: 'reaction', argument: 1, trigger: 'reaction' }] },
    );
    assert.equal(memberships(d.execution, 'main.ts#function:task').length, 0);
});
registerMessageRoutingTests({ test, assert, make, node, directPorts, names });

registerWorkerEntryTests({ test, assert, make, main, node });

test('execution: multiple HTML scripts in same page share one Main context', () => {
    const d = make({
        'index.html': '<script type="module" src="a.ts"></script><script type="module" src="b.ts"></script>',
        'a.ts': 'console.log(1);',
        'b.ts': 'console.log(2);',
    });
    assert.equal(d.execution.head.contexts.length, 1);
});
registerWorkerFactoryTests({ test, assert, make, main, directPorts, node, names });

registerPlacementQueryTests({
    test,
    assert,
    buildViews,
    snapshotFromText,
    main,
    browser,
    memberships,
    changedPlacements,
    evidencePath,
});

test('execution: harmless line insertion before Worker does not invent new context', () => {
    const d = buildViews(
        snapshotFromText(browser, 'base'),
        snapshotFromText({ ...browser, 'main.ts': '\n\nconst padding=1;\n' + browser['main.ts'] }, 'head'),
        { execution: main },
    );
    assert.deepEqual(
        d.execution.base.contexts.map((c) => c.id),
        d.execution.head.contexts.map((c) => c.id),
    );
});
test('execution: type-only imports do not load module initialization', () => {
    const d = make(
        {
            'main.ts': `import type {Shape} from './types';`,
            'types.ts': `export interface Shape{};new Worker(new URL('./w.ts',import.meta.url));`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 1);
});
test('execution: callbacks in class fields execute only via call/registration', () => {
    const d = make(
        {
            'main.ts': `class Model{task=()=>new Worker(new URL('./w.ts',import.meta.url));}const m=new Model();`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 1);
});
test('execution: callback class field explicitly invoked inherits runtime context', () => {
    const d = make(
        {
            'main.ts': `class Model{task=()=>new Worker(new URL('./w.ts',import.meta.url));}const m=new Model();m.task();`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 2);
});
registerReturnedWorkerHandleTest({ test, assert, make, main });

registerTeardownDeltaTest({ test, assert, buildViews, snapshotFromText, main, runtimeDeltas });

test('execution: bounded propagation reports limit, never complete', () => {
    const d = make(browser, { ...main, maxPasses: 1 });
    assert.equal(d.execution.head.converged, false);
    assert.equal(d.execution.head.complete, false);
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'analysis-limit'));
});
test('execution: strict config rejects scripts, unknown keys, invalid paths and unlimited work', () => {
    for (const execution of [
        { script: 'run()' },
        { entries: [{ file: '../secret', kind: 'browser-main' }] },
        { maxPasses: 0 },
        { callbacks: [{ module: 'x', export: 'fn', argument: -1, trigger: 'later' }] },
    ])
        assert.throws(() => validateConfig({ execution }));
    assert.throws(
        () => validateConfig({ execution: { entries: [{ file: 'main.ts', kind: 'gpu' }] } }),
        /Unsupported execution entry kind "gpu"; use one of browser-main, node-main, dedicated-worker, shared-worker, node-worker, unknown/,
    );
    assert.ok(validateConfig({ execution: main }));
});
registerGuardedWorkerTest({ test, assert, make, main });

test('execution: configured entry symbol seeds only that callable and module initialization', () => {
    const d = make(
        {
            'main.ts': `export function start(){return 1;}export function ignored(){new Worker(new URL('./w.ts',import.meta.url));}`,
            'w.ts': '',
        },
        { entries: [{ file: 'main.ts', symbol: 'start', kind: 'browser-main' }] },
    );
    assert.equal(d.execution.head.contexts.length, 1);
    assert.equal(memberships(d.execution, 'main.ts#function:start').length, 1);
    assert.equal(memberships(d.execution, 'main.ts#function:ignored').length, 0);
});
test('execution: captured missing entry stays explicit', () => {
    const d = make({ 'main.ts': 'const a=1;' }, { entries: [{ file: 'absent.ts', kind: 'browser-main' }] });
    assert.equal(d.execution.head.contexts.length, 0);
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'missing-entry'));
});
test('execution: bindings expose source expression, never ownership inferred from names', () => {
    const d = make(
        { 'main.ts': `class View{constructor(state:any){}}const replica={root:{}};new View(replica.root);` },
        main,
    );
    const b = d.execution.head.bindings.find((b) => b.parameter === 'state');
    assert.equal(b.argument, 'replica.root');
    assert.ok(!JSON.stringify(b).includes('authoritative'));
});
test('execution: commented/template scripts and script-looking strings do not seed browser entries', () => {
    const d = make({
        'index.html': `<!-- <script type="module" src="bad.ts"></script> --><template><script type="module" src="bad.ts"></script></template><div title='<script type="module" src="bad.ts">'></div><script>const s='<script type="module" src="bad.ts">';</script><script type="module" src="main.ts"></script>`,
        'main.ts': 'console.log(1);',
        'bad.ts': `new Worker(new URL('./w.ts',import.meta.url));`,
        'w.ts': '',
    });
    assert.equal(d.execution.head.contexts.length, 1);
    assert.ok(!d.execution.head.reachable.some((r) => r.procedureId === 'bad.ts#file'));
});
registerWorkerPayloadTests({ test, assert, make, main });

test('execution: local synchronous callback passed through parameter retains call, not worker boundary', () => {
    const d = make({ 'main.ts': `function apply(cb:()=>void){cb();}function task(){return 1;}apply(task);` }, main);
    assert.equal(d.execution.head.contexts.length, 1);
    assert.ok(d.execution.head.reachable.some((r) => r.procedureId === 'main.ts#function:task' && r.via === 'call'));
});
registerWorkerDataTests({ test, assert, make, node, names, main, memberships });

test('execution: unconditional return and literal false branch do not spawn unreachable workers', () => {
    const d = make(
        {
            'main.ts': `function start(){return;new Worker(new URL('./w.ts',import.meta.url));}start();if(false){new Worker(new URL('./w.ts',import.meta.url));}`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 1);
});
registerWorkerContextTests({ test, assert, make, main });

registerRevisionIdentityQueryTest({ test, assert, buildViews, snapshotFromText, main, memberships, evidencePath });
registerTransportDeltaTests({
    test,
    assert,
    buildViews,
    snapshotFromText,
    main,
    browser,
    directPorts,
    node,
    runtimeDeltas,
});

registerTransferredPortListenerTest({ test, assert, make, main, memberships });

test('execution: extractExecution fails closed when TypeScript provider context is absent', () => {
    assert.throws(() => extractExecution({}, { files: {} }), /TypeScript provider context/);
});

test('execution: type-only named re-exports do not initialize a worker while mixed value re-exports do', () => {
    const typeOnly = make(
        {
            'main.ts': `export { type Shape } from './types';`,
            'types.ts': `export interface Shape {} new Worker(new URL('./w.ts', import.meta.url));`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(typeOnly.execution.head.contexts.length, 1);
    const mixed = make(
        {
            'main.ts': `export { type Shape, value } from './types';`,
            'types.ts': `export interface Shape {} export const value = 1; new Worker(new URL('./w.ts', import.meta.url));`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(mixed.execution.head.contexts.length, 2);
});
test('execution: literal dynamic import through a re-export reaches the namespace member while nonliteral stays a gap', () => {
    const d = make(
        {
            'main.ts': `import('./barrel').then((m) => m.run());`,
            'barrel.ts': `export { run } from './impl';`,
            'impl.ts': `export function run() { new Worker(new URL('./w.ts', import.meta.url)); }`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 2);
    assert.ok(memberships(d.execution, 'impl.ts#function:run').some((m) => m.context.kind === 'browser-main'));
    const dynamic = make(
        {
            'main.ts': `declare const spec: string; import(spec);`,
        },
        main,
    );
    assert.equal(dynamic.execution.head.contexts.length, 1);
    assert.ok(dynamic.execution.head.gaps.some((g) => g.code === 'dynamic-import'));
});
test('execution: extractExecution threads the native AST, custom idOf, and compiler-index reset lifecycle', () => {
    const key = defineFactKey('test-execution-u10');
    const capture = snapshotFromFiles(
        {
            ...browser,
            'callbacks.ts': `function host(){ class Reserved {} (()=>{(()=>0)();})(); (()=>1)(); (()=>2)(); }`,
            'tsconfig.json': JSON.stringify({
                compilerOptions: { strict: true, target: 'ESNext' },
                files: ['main.ts', 'task.worker.ts', 'shared.ts', 'callbacks.ts'],
            }),
        },
        'execution-u10',
    );
    let snapshotResult;
    let compilerCalls = 0;
    let indexAfterReset = 0;
    let indexAfterRegister = 0;
    let initialCallbackIds = [];
    let callbackIdsAfterRegister = [];
    const callbackParent = 'custom:callbacks.ts#function:host';
    const customIdOf = (ref) =>
        ref.file.endsWith('callbacks.ts') && ref.qualifiedName.endsWith('Reserved')
            ? `${callbackParent}::callback1`
            : `custom:${ref.file}#${ref.kind}:${ref.qualifiedName}`;

    openEngine(capture, {
        providers: [
            typescript({
                mode: 'review',
                tsconfig: 'tsconfig.json',
                extensions: [
                    {
                        key,
                        collect(context) {
                            const session = context.typescript.session;
                            const baseCompiler = session.ast;
                            const proxiedCompiler = new Proxy(baseCompiler, {
                                get(target, prop) {
                                    const value = Reflect.get(target, prop, target);
                                    if (prop === 'isFunctionDeclaration' || prop === 'isImportDeclaration') {
                                        return (...args) => {
                                            compilerCalls++;
                                            return value(...args);
                                        };
                                    }
                                    return typeof value === 'function' ? value.bind(target) : value;
                                },
                            });
                            snapshotResult = extractExecution(context, capture, customIdOf, main, proxiedCompiler);

                            const index = createCompilerIndex(context.typescript, session, customIdOf, proxiedCompiler);
                            const initialIds = [...index.procedureEntries.keys()].sort();
                            initialCallbackIds = [...index.procedureEntries.values()]
                                .filter(({ fact }) => fact.file === 'callbacks.ts' && fact.kind === 'callback')
                                .map(({ fact }) => fact.id);
                            index.reset();
                            indexAfterReset = index.procedureEntries.size;
                            index.register();
                            indexAfterRegister = index.procedureEntries.size;
                            callbackIdsAfterRegister = [...index.procedureEntries.values()]
                                .filter(({ fact }) => fact.file === 'callbacks.ts' && fact.kind === 'callback')
                                .map(({ fact }) => fact.id);
                            assert.deepEqual([...index.procedureEntries.keys()].sort(), initialIds);
                            index.reset();
                            return [snapshotResult];
                        },
                    },
                ],
            }),
        ],
        cache: false,
    });

    assert.ok(compilerCalls > 0);
    assert.equal(indexAfterReset, 0);
    assert.ok(indexAfterRegister > 0);
    assert.deepEqual(initialCallbackIds, [
        `${callbackParent}::callback2`,
        `${callbackParent}::callback2::callback1`,
        `${callbackParent}::callback4`,
        `${callbackParent}::callback5`,
    ]);
    assert.deepEqual(callbackIdsAfterRegister, initialCallbackIds);
    assert.equal(snapshotResult.converged, true);
    assert.equal(snapshotResult.contexts.length, 2);
    assert.equal(snapshotResult.messages.length, 2);
    assert.ok(snapshotResult.procedures.some((p) => p.id === 'custom:shared.ts#function:work'));
});
