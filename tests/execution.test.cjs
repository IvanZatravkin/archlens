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
test('execution: direct transferred port traffic does not route through coordinator', () => {
    const e = make(directPorts, node).execution.head,
        ns = names(e);
    assert.ok(
        e.messages.some((m) => ns.get(m.sourceContext) === 'producer.ts' && ns.get(m.targetContext) === 'consumer.ts'),
    );
    assert.equal(e.messages.length, 3);
    assert.equal(e.events.filter((e) => e.kind === 'spawn').length, 2);
    assert.ok(e.messages.filter((m) => m.movement === 'transfer-request').length === 2);
});
test('execution: same message labels on unrelated channels do not link', () => {
    const f = {
        ...directPorts,
        'main.ts': directPorts['main.ts']
            .replace(
                'const ch=new MessageChannel();',
                'const ch=new MessageChannel(); const other=new MessageChannel();',
            )
            .replace('{port:ch.port2},[ch.port2]', '{port:other.port2},[other.port2]'),
    };
    const e = make(f, node).execution.head,
        ns = names(e);
    assert.equal(
        e.messages.filter((m) => ns.get(m.sourceContext) === 'producer.ts' && ns.get(m.targetContext) === 'consumer.ts')
            .length,
        0,
    );
    assert.ok(e.gaps.some((g) => g.code === 'receiver-unresolved'));
});
test('execution: Node API aliases and namespace imports are supported', () => {
    const d = make(
        {
            'main.ts': `import * as wt from 'node:worker_threads';const t=new wt.Worker(new URL('./w.ts',import.meta.url)); t.postMessage({value:1});`,
            'w.ts': `import {parentPort as p} from 'node:worker_threads';p.on('message',(data)=>handle(data));function handle(data:any){return data;}`,
        },
        node,
    );
    assert.equal(d.execution.head.contexts.filter((c) => c.kind === 'node-worker').length, 1);
    assert.equal(d.execution.head.messages.length, 1);
});
test('execution: browser Worker shadowed by project class does not create a lane', () => {
    const d = make(
        {
            'main.ts': `class Worker {constructor(url:any){}} new Worker(new URL('./w.ts',import.meta.url));`,
            'w.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 1);
});
test('execution: dynamic entry produces gap, not fabricated worker file', () => {
    const d = make({ 'main.ts': `declare const url:string;new Worker(url);` }, main);
    assert.equal(d.execution.head.contexts.length, 1);
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'worker-entry-unresolved'));
});
test('execution: bare browser worker URL only resolved with actual document base', () => {
    const f = { 'main.ts': `new Worker('./w.ts');`, 'w.ts': '' };
    assert.equal(make(f, main).execution.head.contexts.length, 1);
    assert.equal(
        make({ ...f, 'index.html': '<script type="module" src="main.ts"></script>' }).execution.head.contexts.length,
        2,
    );
});
test('execution: Node cwd-relative string is not guessed relative to source module', () => {
    const d = make({ 'main.ts': `import {Worker} from 'node:worker_threads';new Worker('./w.js');`, 'w.ts': '' }, node);
    assert.equal(d.execution.head.contexts.length, 1);
    assert.ok(d.execution.head.gaps.length);
});
test('execution: multiple HTML scripts in same page share one Main context', () => {
    const d = make({
        'index.html': '<script type="module" src="a.ts"></script><script type="module" src="b.ts"></script>',
        'a.ts': 'console.log(1);',
        'b.ts': 'console.log(2);',
    });
    assert.equal(d.execution.head.contexts.length, 1);
});
test('execution: constructor helper factories propagate worker handles', () => {
    const d = make(
        {
            'main.ts': `function factory(){return new Worker(new URL('./w.ts',import.meta.url));} const worker=factory(); worker.postMessage({x:1});`,
            'w.ts': `onmessage=e=>handle(e.data);function handle(v:any){return v;}`,
        },
        main,
    );
    assert.equal(d.execution.head.messages.length, 1);
    assert.ok(!d.execution.head.gaps.some((g) => g.code === 'message-endpoint-unresolved'));
});
test('execution: injected factory object remains source-driven and reaches nested worker', () => {
    const d = make(
        {
            'main.ts': `import {start} from './start';start({create:()=>new Worker(new URL('./w.ts',import.meta.url))});`,
            'start.ts': `export function start(opts:any){const w=opts.create();w.postMessage({x:1});}`,
            'w.ts': `self.onmessage=e=>{};`,
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 2);
    assert.equal(d.execution.head.messages.length, 1);
});
test('execution: SharedWorker connect event exposes port without inventing synchronous call', () => {
    const d = make(
        {
            'main.ts': `const w=new SharedWorker(new URL('./shared.worker.ts',import.meta.url));w.port.postMessage({key:'load'});`,
            'shared.worker.ts': `onconnect=(event)=>{const port=event.ports[0];port.onmessage=(e)=>{apply(e.data);};port.start();}; function apply(v:any){return v;}`,
        },
        main,
    );
    assert.equal(d.execution.head.messages.length, 1);
    assert.ok(d.execution.head.reachable.some((r) => r.trigger === 'shared-worker connect event'));
});
test('execution: transfer, clone and shared buffer requests remain distinct', () => {
    const f = {
        'main.ts': `const w=new Worker(new URL('./w.ts',import.meta.url));const a=new ArrayBuffer(8),s=new SharedArrayBuffer(8);w.postMessage({a});w.postMessage({a},[a]);w.postMessage({s});`,
        'w.ts': `self.onmessage=(e)=>{};`,
    };
    const e = make(f, main).execution.head;
    assert.deepEqual(
        e.events
            .filter((e) => e.kind === 'send')
            .map((e) => e.movement)
            .sort(),
        ['shared-memory-reference', 'structured-clone-request', 'transfer-request'],
    );
});
test('execution: missing transfer list does not alias port into receiving context', () => {
    const f = {
        ...directPorts,
        'main.ts': directPorts['main.ts'].replace(
            'a.postMessage({port:ch.port1},[ch.port1])',
            'a.postMessage({port:ch.port1})',
        ),
    };
    const e = make(f, node).execution.head,
        ns = names(e);
    assert.equal(
        e.messages.filter((m) => ns.get(m.sourceContext) === 'producer.ts' && ns.get(m.targetContext) === 'consumer.ts')
            .length,
        0,
    );
});
test('execution: same function gaining worker reachability has delta with unchanged source', () => {
    const base = { ...browser, 'task.worker.ts': 'self.onmessage=(e)=>{self.postMessage(1);};' },
        head = { ...browser };
    const d = buildViews(snapshotFromText(base, 'base'), snapshotFromText(head, 'head'), { execution: main });
    assert.equal(d.review.nodes.find((n) => n.id === 'shared.ts#function:work').status, 'unchanged');
    const m = memberships(d.execution, 'shared.ts#function:work');
    assert.ok(m.some((m) => m.status === 'added' && m.context.kind === 'dedicated-worker'));
    assert.ok(changedPlacements(d.execution).some((r) => r.symbolId === 'shared.ts#function:work'));
});
test('execution: moving call from Main to worker preserves two snapshot-specific evidence paths', () => {
    const base = { ...browser, 'task.worker.ts': 'self.onmessage=e=>{};' },
        head = { ...browser, 'main.ts': browser['main.ts'].replace('work(1);', '').replace('work(event.data);', '') };
    const d = buildViews(snapshotFromText(base, 'base'), snapshotFromText(head, 'head'), { execution: main }),
        ms = memberships(d.execution, 'shared.ts#function:work');
    assert.ok(ms.some((m) => m.status === 'removed' && m.context.kind === 'browser-main'));
    assert.ok(ms.some((m) => m.status === 'added' && m.context.kind === 'dedicated-worker'));
    const added = ms.find((m) => m.status === 'added');
    assert.equal(evidencePath(d.execution.base, added.context.id, 'shared.ts#function:work').length, 0);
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
test('execution: returned worker handles retain endpoint identity across modules', () => {
    const d = make(
        {
            'main.ts': `import {create} from './factory';const w=create();w.postMessage(1);`,
            'factory.ts': `export function create(){return new Worker(new URL('./w.ts',import.meta.url));}`,
            'w.ts': `self.onmessage=e=>{};`,
        },
        main,
    );
    assert.equal(d.execution.head.messages.length, 1);
});
test('execution: removed wait and teardown are discoverable deltas', () => {
    const b = {
            'main.ts': `async function init(){const w=new Worker(new URL('./w.ts',import.meta.url));await Promise.resolve();w.terminate();}init();`,
            'w.ts': '',
        },
        h = { ...b, 'main.ts': b['main.ts'].replace('await Promise.resolve();', '').replace('w.terminate();', '') };
    const d = buildViews(snapshotFromText(b, 'b'), snapshotFromText(h, 'h'), { execution: main });
    assert.ok(runtimeDeltas(d.execution).some((x) => x.kind === 'await' && x.status === 'removed'));
    assert.ok(runtimeDeltas(d.execution).some((x) => x.kind === 'terminate' && x.status === 'removed'));
});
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
test('execution: a guarded lazy singleton Worker with an options object is a worker context with both messages', () => {
    const e = make(
        {
            'main.ts': `let shared: Worker | null = null;
function solveOffThread(n: number) {
    if (typeof Worker === 'undefined') return Promise.resolve(n);
    if (!shared) {
        shared = new Worker(new URL('./solver.worker.ts', import.meta.url), { type: 'module', name: 'solver' });
        shared.onmessage = (event) => done(event.data);
    }
    shared?.postMessage({ n });
}
function done(result: unknown) { return result; }
export async function bake(n: number) { await solveOffThread(n); }
bake(1);`,
            'solver.worker.ts': `self.onmessage = (e) => { const out = new ArrayBuffer(8); self.postMessage({ out }, { transfer: [out] }); };`,
        },
        main,
    ).execution.head;
    const worker = e.contexts.find((c) => c.kind === 'dedicated-worker');
    assert.deepEqual([worker.label, worker.entryFile, worker.location.line], ['solver', 'solver.worker.ts', 5]);
    assert.deepEqual(e.messages.map((m) => m.movement).sort(), ['structured-clone-request', 'transfer-request']);
});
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
test('execution: const URL aliases resolve without evaluating target code', () => {
    const d = make(
        {
            'main.ts': `const url=new URL('./w.ts',import.meta.url);const w=new Worker(url);w.postMessage(1);`,
            'w.ts': 'self.onmessage=e=>{};',
        },
        main,
    );
    assert.equal(d.execution.head.messages.length, 1);
});
test('execution: payload object fields are not shared back to sender by cloning', () => {
    const d = make(
        {
            'main.ts': `const w=new Worker(new URL('./w.ts',import.meta.url));const data={};w.postMessage(data);(data as any).port.postMessage(1);`,
            'w.ts': `self.onmessage=e=>{const c=new MessageChannel();e.data.port=c.port1;};`,
        },
        main,
    );
    assert.equal(d.execution.head.events.filter((e) => e.kind === 'send').length, 1);
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'message-endpoint-unresolved'));
});
test('execution: function payload and SharedArrayBuffer transfer are surfaced as invalid evidence', () => {
    const d = make(
        {
            'main.ts': `const w=new Worker(new URL('./w.ts',import.meta.url));const shared=new SharedArrayBuffer(8);w.postMessage({fn:()=>1});w.postMessage({shared},[shared]);`,
            'w.ts': `self.onmessage=e=>e.data.fn();`,
        },
        main,
    );
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'noncloneable-payload'));
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'invalid-transfer'));
});
test('execution: local synchronous callback passed through parameter retains call, not worker boundary', () => {
    const d = make({ 'main.ts': `function apply(cb:()=>void){cb();}function task(){return 1;}apply(task);` }, main);
    assert.equal(d.execution.head.contexts.length, 1);
    assert.ok(d.execution.head.reachable.some((r) => r.procedureId === 'main.ts#function:task' && r.via === 'call'));
});
test('execution: Node workerData initializes transferred port provenance without a guessed parent message', () => {
    const d = make(
        {
            'main.ts': `import {Worker,MessageChannel} from 'node:worker_threads';const ch=new MessageChannel();const a=new Worker(new URL('./a.ts',import.meta.url),{workerData:{port:ch.port1},transferList:[ch.port1]});const b=new Worker(new URL('./b.ts',import.meta.url),{workerData:{port:ch.port2},transferList:[ch.port2]});`,
            'a.ts': `import {workerData} from 'node:worker_threads';workerData.port.postMessage({x:1});`,
            'b.ts': `import {workerData} from 'node:worker_threads';workerData.port.on('message',m=>{});`,
        },
        node,
    );
    assert.equal(d.execution.head.messages.length, 1);
    const e = d.execution.head,
        ns = names(e);
    assert.ok(e.messages.some((m) => ns.get(m.sourceContext) === 'a.ts' && ns.get(m.targetContext) === 'b.ts'));
});
test('execution: workerData nested beyond the clone depth records an analysis-limit gap', () => {
    const data = '{a:'.repeat(36) + '1' + '}'.repeat(36);
    const d = make(
        {
            'main.ts': `import {Worker} from 'node:worker_threads';new Worker(new URL('./w.ts',import.meta.url),{workerData:${data}});`,
            'w.ts': '',
        },
        node,
    );
    assert.ok(d.execution.head.gaps.some((g) => g.code === 'analysis-limit' && /startup data/.test(g.detail)));
});
test('execution: distinct Worker instances from same script retain distinct context families', () => {
    const d = make(
        {
            'main.ts': `const a=new Worker(new URL('./w.ts',import.meta.url));const b=new Worker(new URL('./w.ts',import.meta.url));a.postMessage(1);b.postMessage(2);`,
            'w.ts': 'self.onmessage=e=>task();function task(){return 1;}',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 3);
    assert.equal(memberships(d.execution, 'w.ts#function:task').length, 2);
    assert.equal(new Set(d.execution.head.contexts.map((c) => c.label)).size, 3);
});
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
test('execution: class static initialization is module work, ordinary methods are not', () => {
    const d = make(
        {
            'main.ts': `class X{static w=new Worker(new URL('./w.ts',import.meta.url));method(){new Worker(new URL('./never.ts',import.meta.url));}}`,
            'w.ts': '',
            'never.ts': '',
        },
        main,
    );
    assert.equal(d.execution.head.contexts.length, 2);
    assert.ok(!d.execution.head.contexts.some((c) => c.entryFile === 'never.ts'));
});
test('execution: captured getter returns endpoint through local source access', () => {
    const d = make(
        {
            'main.ts': `class Owner{get worker(){return new Worker(new URL('./w.ts',import.meta.url));}}const owner=new Owner();owner.worker.postMessage(1);`,
            'w.ts': 'self.onmessage=e=>{};',
        },
        main,
    );
    assert.equal(d.execution.head.messages.length, 1);
    assert.ok(d.execution.head.reachable.some((r) => r.trigger === 'getter access'));
});
test('execution: Git-renamed callable keeps review identity and revision-local source evidence', () => {
    const b = { 'main.ts': `import {work} from './old';work();`, 'old.ts': `export function work(){return 1;}` };
    const h = { 'main.ts': `import {work} from './new';work();`, 'new.ts': b['old.ts'] };
    const d = buildViews(
        snapshotFromText(b, 'base'),
        snapshotFromText(h, 'head'),
        { execution: main },
        { 'new.ts': 'old.ts' },
    );
    const ms = memberships(d.execution, 'old.ts#function:work');
    assert.equal(ms.length, 1);
    assert.equal(ms[0].status, 'unchanged');
    const p = evidencePath(d.execution.head, ms[0].context.id, 'old.ts#function:work');
    assert.ok(p.length > 0);
    assert.equal(d.execution.head.procedures.find((p) => p.id === 'old.ts#function:work').location.file, 'new.ts');
});
test('execution: route delta keeps topology when only receiving handler body changes', () => {
    const b = { ...browser },
        h = { ...browser, 'task.worker.ts': browser['task.worker.ts'].replace('work(e.data)', 'work(e.data + 1)') };
    // Guarantee a real body change independently of the fixture's event variable spelling.
    h['task.worker.ts'] = b['task.worker.ts'].replace('work(', 'work(1 + ');
    const d = buildViews(snapshotFromText(b, 'base'), snapshotFromText(h, 'head'), { execution: main });
    const rows = runtimeDeltas(d.execution).filter((x) => x.kind === 'message');
    assert.ok(rows.length > 0);
    assert.ok(rows.some((r) => r.status === 'modified'));
    assert.ok(
        rows.every((r) => r.beforeLink && r.afterLink),
        'Retained routes must not be duplicated as added/removed',
    );
    assert.ok(
        rows
            .filter((r) => r.status === 'modified')
            .every((r) => r.changes.topology === 'retained' && r.changes.handler),
    );
});
test('execution: channel whitespace does not invent transport changes', () => {
    const d = buildViews(
        snapshotFromText(directPorts, 'base'),
        snapshotFromText({ ...directPorts, 'main.ts': '\n\n' + directPorts['main.ts'] }, 'head'),
        { execution: node },
    );
    assert.ok(
        runtimeDeltas(d.execution)
            .filter((d) => d.kind === 'message')
            .every((d) => d.status === 'unchanged'),
    );
});
test('execution: repeated sends match retained occurrences before added payloads', () => {
    const b = {
        'main.ts': `const w=new Worker(new URL('./w.ts',import.meta.url));w.postMessage(1);w.postMessage(2);`,
        'w.ts': 'self.onmessage=e=>{};',
    };
    const h = { ...b, 'main.ts': b['main.ts'].replace('w.postMessage(1);', 'w.postMessage(9);w.postMessage(1);') };
    const d = buildViews(snapshotFromText(b, 'base'), snapshotFromText(h, 'head'), { execution: main });
    const rows = runtimeDeltas(d.execution).filter((r) => r.kind === 'message');
    assert.equal(rows.filter((r) => r.status === 'unchanged').length, 2);
    assert.equal(rows.filter((r) => r.status === 'added').length, 1);
    assert.equal(rows.filter((r) => r.status === 'modified').length, 0);
});
test('execution: transferring MessagePort does not clone its listener properties', () => {
    const d = make(
        {
            'main.ts': `const w=new Worker(new URL('./w.ts',import.meta.url));const ch=new MessageChannel();function localOnly(){return 1;}ch.port1.onmessage=localOnly;w.postMessage({port:ch.port1},[ch.port1]);`,
            'w.ts': `self.onmessage=e=>{e.data.port.onmessage();};`,
        },
        main,
    );
    assert.ok(!d.execution.head.gaps.some((g) => g.code === 'noncloneable-payload'));
    const contexts = memberships(d.execution, 'main.ts#function:localOnly');
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].context.kind, 'browser-main');
});

test('execution: extractExecution fails closed when TypeScript provider context is absent', () => {
    assert.throws(() => extractExecution({}, { files: {} }), /TypeScript provider context/);
});

test('execution: extractExecution threads TypeScriptCollection.compiler, custom idOf, and compiler-index reset lifecycle', () => {
    const key = defineFactKey('test-execution-u10');
    const capture = snapshotFromFiles(
        {
            ...browser,
            'tsconfig.json': JSON.stringify({
                compilerOptions: { strict: true, target: 'ESNext' },
                files: ['main.ts', 'task.worker.ts', 'shared.ts'],
            }),
        },
        'execution-u10',
    );
    let snapshotResult;
    let compilerCalls = 0;
    let indexAfterReset = 0;
    let indexAfterRegister = 0;
    const customIdOf = (ref) => `custom:${ref.file}#${ref.kind}:${ref.qualifiedName}`;

    openEngine(capture, {
        providers: [
            typescript({
                mode: 'review',
                tsconfig: 'tsconfig.json',
                extensions: [
                    {
                        key,
                        collect(context) {
                            const baseCompiler = context.typescript.compiler;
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
                            const proxiedContext = {
                                ...context,
                                typescript: { ...context.typescript, compiler: proxiedCompiler },
                            };
                            snapshotResult = extractExecution(proxiedContext, capture, customIdOf, main);

                            const index = createCompilerIndex(
                                proxiedContext.typescript,
                                context.project.getTypeChecker().compilerObject,
                                customIdOf,
                            );
                            const initialIds = [...index.procedureEntries.keys()].sort();
                            index.reset();
                            indexAfterReset = index.procedureEntries.size;
                            index.register();
                            indexAfterRegister = index.procedureEntries.size;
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
    assert.equal(snapshotResult.converged, true);
    assert.equal(snapshotResult.contexts.length, 2);
    assert.equal(snapshotResult.messages.length, 2);
    assert.ok(snapshotResult.procedures.some((p) => p.id === 'custom:shared.ts#function:work'));
});
