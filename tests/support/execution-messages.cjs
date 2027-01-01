function registerMessageRoutingTests({ test, assert, make, node, directPorts, names }) {
    test('execution: direct transferred port traffic does not route through coordinator', () => {
        const e = make(directPorts, node).execution.head,
            ns = names(e);
        assert.ok(
            e.messages.some(
                (m) => ns.get(m.sourceContext) === 'producer.ts' && ns.get(m.targetContext) === 'consumer.ts',
            ),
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
            e.messages.filter(
                (m) => ns.get(m.sourceContext) === 'producer.ts' && ns.get(m.targetContext) === 'consumer.ts',
            ).length,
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
}

function registerWorkerEntryTests({ test, assert, make, main, node }) {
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
            make({ ...f, 'index.html': '<script type="module" src="main.ts"></script>' }).execution.head.contexts
                .length,
            2,
        );
    });
    test('execution: Node cwd-relative string is not guessed relative to source module', () => {
        const d = make(
            { 'main.ts': `import {Worker} from 'node:worker_threads';new Worker('./w.js');`, 'w.ts': '' },
            node,
        );
        assert.equal(d.execution.head.contexts.length, 1);
        assert.ok(d.execution.head.gaps.length);
    });
}

function registerWorkerFactoryTests({ test, assert, make, main, directPorts, node, names }) {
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
            e.messages.filter(
                (m) => ns.get(m.sourceContext) === 'producer.ts' && ns.get(m.targetContext) === 'consumer.ts',
            ).length,
            0,
        );
    });
}

function registerReturnedWorkerHandleTest({ test, assert, make, main }) {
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
}

function registerGuardedWorkerTest({ test, assert, make, main }) {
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
}

function registerWorkerPayloadTests({ test, assert, make, main }) {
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
}

function registerWorkerDataTests({ test, assert, make, node, names, main, memberships }) {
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
}

function registerWorkerContextTests({ test, assert, make, main }) {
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
}

function registerTransferredPortListenerTest({ test, assert, make, main, memberships }) {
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
}

module.exports = {
    registerMessageRoutingTests,
    registerWorkerEntryTests,
    registerWorkerFactoryTests,
    registerReturnedWorkerHandleTest,
    registerGuardedWorkerTest,
    registerWorkerPayloadTests,
    registerWorkerDataTests,
    registerWorkerContextTests,
    registerTransferredPortListenerTest,
};
