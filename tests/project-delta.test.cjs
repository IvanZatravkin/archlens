const { test } = require('node:test'),
    assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { moduleOf, changedDeclarations } = require('../dist/review/queries');
const { projectSelection, relationFamily, relatedEntities } = require('../dist/review/project');
const { deltaFlow, compatibleRevisions } = require('../dist/decision/delta-flow');
const { memberships } = require('../dist/execution/queries');
function data(a, b = a, c = {}) {
    return buildViews(snapshotFromText(a, 'base'), snapshotFromText(b, 'head'), c);
}
function flow(a, b) {
    const d = data({ 'x.ts': a }, { 'x.ts': b });
    const id = Object.keys(d.decisions.head.functions).find((k) => d.decisions.head.functions[k].name === 'f');
    return deltaFlow(d.decisions.base.functions[id], d.decisions.head.functions[id]);
}
const main = { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } };
test('project: monorepo and custom manifest roots do not collapse packages', () => {
    const d = data({
        'services/a/src/a.ts': 'export const a=1;',
        'services/a/package.json': '{}',
        'services/b/package.json': '{}',
        'services/b/src/b.ts': 'export const b=1;',
        'custom/deep/thing/package.json': '{}',
        'custom/deep/thing/src/a.ts': 'export const a=1;',
    });
    assert.equal(moduleOf('services/a/src/a.ts', d), 'services/a');
    assert.equal(moduleOf('services/b/src/b.ts', d), 'services/b');
    assert.equal(moduleOf('custom/deep/thing/src/a.ts', d), 'custom/deep/thing');
    assert.notEqual(moduleOf('packages/a/src/x.ts'), moduleOf('packages/b/src/x.ts'));
});
test('project: new interface and its properties retain consumer evidence', () => {
    const d = data(
        {
            'src/model.ts': 'export interface Options {n:number;}',
            'src/view.ts': `import type {Options} from './model';export function draw(o:Options){return o.n;}`,
        },
        {
            'src/model.ts': 'export interface Options {n:number;enabled?:boolean;}',
            'src/view.ts': `import type {Options} from './model';export function draw(o:Options){return o.enabled ? o.n : 0;}`,
        },
    );
    const t = changedDeclarations(d).find((n) => n.kind === 'interface');
    assert.ok(t);
    const field = d.review.nodes.find((n) => n.name === 'enabled');
    assert.equal(field.ownerId, t.id);
    assert.ok(relatedEntities(d, field.id).some((x) => x.node.name === 'draw'));
    assert.ok(projectSelection(d, '', 'types').entities.some((n) => n.id === t.id));
    assert.equal(relationFamily('type-reference'), 'type');
    assert.equal(relationFamily('call'), 'call');
});
test('project: all changed files retained with no code declaration, including markdown and json', () => {
    const d = data(
        { 'docs/README.md': 'old', 'src/settings.json': '{"x":1}' },
        { 'docs/README.md': 'new', 'src/settings.json': '{"x":2}' },
    );
    const p = projectSelection(d);
    assert.equal(p.groups.flatMap((g) => g.files).length, 2);
    assert.equal(p.entities.length, 0);
});
test('delta graph: added branch retains grey surrounding statements and red old bypass', () => {
    const g = flow(
        'export function f(flag:boolean){begin();end();}',
        'export function f(flag:boolean){begin();if(flag)run();end();}',
    );
    assert.ok(g.nodes.some((n) => n.label === 'begin();' && n.status === 'unchanged'));
    assert.ok(g.nodes.some((n) => n.label === 'end();' && n.status === 'unchanged'));
    assert.ok(g.nodes.some((n) => n.kind === 'condition' && n.status === 'added'));
    assert.ok(g.edges.some((e) => e.status === 'removed'));
    assert.ok(g.edges.some((e) => e.status === 'added'));
    assert.ok(g.edges.some((e) => e.status === 'unchanged'));
    const red = g.edges.find((e) => e.status === 'removed'),
        green = g.edges.find((e) => e.status === 'added');
    assert.equal(compatibleRevisions(g, [red.id, green.id]), undefined);
    assert.equal(compatibleRevisions(g, [red.id]), 'base');
});
test('delta graph: changed predicate is one block with literal removed/replacement expressions', () => {
    const g = flow('export function f(x:boolean){if(x)go();}', 'export function f(x:boolean){if(!x)go();}');
    const gates = g.nodes.filter((n) => n.kind === 'condition');
    assert.equal(gates.length, 1);
    assert.equal(gates[0].beforeLabel, 'x');
    assert.equal(gates[0].afterLabel, '!x');
    assert.equal(gates[0].status, 'modified');
    assert.equal(gates[0].revisions, 'both');
});
test('delta graph: removed operations stay visible and terminal operations never rejoin', () => {
    const g = flow(
        'export function f(x:boolean){if(x){oldCall();return;}end();}',
        'export function f(x:boolean){if(x){newCall();return;}end();}',
    );
    assert.ok(g.nodes.some((n) => n.label === 'oldCall();' && n.status === 'removed'));
    for (const n of g.nodes.filter((n) => n.terminal)) assert.ok(!g.edges.some((e) => e.source === n.id));
});
test('delta graph: focused flow keeps exception regions visible without normal cross-region edges', () => {
    const g = flow(
        'export function f(flag:boolean){if(flag){try{visit();}catch{recover();}finally{finish();}after();}}',
        'export function f(flag:boolean){if(flag){try{visit();}catch{recover();}finally{finish();}after();}}',
    );
    for (const label of ['visit();', 'recover();', 'finish();', 'after();'])
        assert.ok(g.nodes.some((n) => n.label === label));
    for (const [source, target] of [
        ['visit();', 'recover();'],
        ['recover();', 'finish();'],
        ['finish();', 'after();'],
    ]) {
        const from = g.nodes.find((n) => n.label === source),
            to = g.nodes.find((n) => n.label === target);
        assert.ok(!g.edges.some((e) => e.source === from.id && e.target === to.id));
    }
});
test('delta graph: straight-line fallback keeps exception evidence without joining lexical regions', () => {
    const g = flow(
        'export function f(){try{visit();}catch{recover();}finally{finish();}after();}',
        'export function f(){try{visit();}catch{recover();}finally{finish();}after();}',
    );
    for (const label of ['visit();', 'recover();', 'finish();', 'after();'])
        assert.ok(g.nodes.some((n) => n.label === label));
    for (const [source, target] of [
        ['visit();', 'recover();'],
        ['recover();', 'finish();'],
        ['finish();', 'after();'],
    ]) {
        const from = g.nodes.find((n) => n.label === source),
            to = g.nodes.find((n) => n.label === target);
        assert.ok(!g.edges.some((e) => e.source === from.id && e.target === to.id));
    }
});
test('delta graph: sibling try, catch, and finally blocks never connect across distinct lexical regions', () => {
    for (const code of [
        'export function f(flag:boolean){if(flag){try{first();second();}catch{recoverA();recoverA2();}try{third();}catch{recoverB();}finally{finishA();}try{}finally{finishB();}}}',
        'export function f(){try{first();second();}catch{recoverA();recoverA2();}try{third();}catch{recoverB();}finally{finishA();}try{}finally{finishB();}}',
    ]) {
        const g = flow(code, code);
        const node = (label) => g.nodes.find((n) => n.label === label);
        for (const label of [
            'first();',
            'second();',
            'recoverA();',
            'recoverA2();',
            'third();',
            'recoverB();',
            'finishA();',
            'finishB();',
        ])
            assert.ok(node(label), `Missing node ${label}`);
        assert.ok(
            g.edges.some(
                (e) => e.source === node('first();').id && e.target === node('second();').id && e.revisions === 'both',
            ),
        );
        assert.ok(
            g.edges.some(
                (e) =>
                    e.source === node('recoverA();').id &&
                    e.target === node('recoverA2();').id &&
                    e.revisions === 'both',
            ),
        );
        for (const [source, target] of [
            ['second();', 'recoverA();'],
            ['second();', 'third();'],
            ['recoverA2();', 'third();'],
            ['recoverA();', 'recoverB();'],
            ['recoverA2();', 'recoverB();'],
            ['third();', 'recoverB();'],
            ['recoverB();', 'finishA();'],
            ['finishA();', 'finishB();'],
        ])
            assert.ok(!g.edges.some((e) => e.source === node(source).id && e.target === node(target).id));
    }
});
test('delta graph: catch and finally nodes stay visible and inspectable after terminal throw in try', () => {
    for (const code of [
        'export function f(flag:boolean){if(flag){try{throw problem;}catch{recover();}finally{finish();}}}',
        'export function f(){try{throw problem;}catch{recover();}finally{finish();}}',
    ]) {
        const g = flow(code, code);
        const thrown = g.nodes.find((n) => n.label.includes('throw problem'));
        const recover = g.nodes.find((n) => n.label === 'recover();');
        const finish = g.nodes.find((n) => n.label === 'finish();');
        assert.ok(thrown && thrown.terminal);
        assert.ok(!g.edges.some((e) => e.source === thrown.id));
        for (const regionNode of [recover, finish]) {
            assert.ok(regionNode && regionNode.kind === 'operation');
            assert.equal(regionNode.before?.file, 'x.ts');
            assert.equal(regionNode.after?.file, 'x.ts');
            assert.ok(regionNode.after.start < regionNode.after.end);
        }
        assert.ok(!g.edges.some((e) => e.source === recover.id && e.target === finish.id));
    }
});
test('delta graph: all edges are supported by node revision membership', () => {
    const g = flow(
        'export function f(x:boolean){begin();if(x){a();b();}end();}',
        'export function f(x:boolean){begin();if(!x){b();c();}end();}',
    );
    const mask = (r) => (r === 'both' ? 3 : r === 'base' ? 1 : 2);
    for (const e of g.edges) {
        const s = g.nodes.find((n) => n.id === e.source),
            t = g.nodes.find((n) => n.id === e.target);
        assert.ok(s && t);
        assert.equal(mask(s.revisions) & mask(e.revisions), mask(e.revisions));
        assert.equal(mask(t.revisions) & mask(e.revisions), mask(e.revisions));
    }
});
test('delta graph: body-only functions also show removed and added operations', () => {
    const g = flow('export function f(){oldCall();}', 'export function f(){newCall();}');
    assert.ok(g.nodes.some((n) => n.label === 'oldCall();' && n.revisions === 'base'));
    assert.ok(g.nodes.some((n) => n.label === 'newCall();' && n.revisions === 'head'));
});
test('execution: literal dynamic imports through Promise.all reach the called constructor only', () => {
    const d = data(
        {
            'main.ts': `async function mount(){const [{View}]=await Promise.all([import('./View')]);new View({});}void mount();`,
            'View.ts': 'export class View {constructor(state:object){} unused(){return 1;} }',
        },
        undefined,
        main,
    );
    const id = d.review.nodes.find((n) => n.kind === 'constructor').id;
    assert.equal(memberships(d.execution, id).length, 1);
    assert.ok(!d.execution.head.reachable.some((r) => r.procedureId.includes('unused')));
});
test('execution: native Promise reactions keep context and unknown then API does not execute callbacks', () => {
    const d = data(
        {
            'main.ts': `import {job} from './job';const ready=Promise.resolve({});ready.then(()=>job());unknownApi.then(()=>notCalled());function notCalled(){return 2;}`,
            'job.ts': 'export function job(){return 1;}',
        },
        undefined,
        main,
    );
    assert.ok(d.execution.head.reachable.some((r) => r.procedureId === 'job.ts#function:job'));
    assert.ok(!d.execution.head.reachable.some((r) => r.procedureId.includes('notCalled')));
    assert.equal(d.execution.head.contexts.length, 1);
});
test('execution: ambient self and dynamic imports work in worker event context', () => {
    const d = data(
        {
            'main.ts': `const worker=new Worker(new URL('./worker.ts',import.meta.url));worker.postMessage({});`,
            'worker.ts': `declare const self:DedicatedWorkerGlobalScope;self.onmessage=async e=>{const {job}=await import('./job');job();};`,
            'job.ts': 'export function job(){return 1;}',
        },
        undefined,
        main,
    );
    const m = memberships(d.execution, 'job.ts#function:job');
    assert.equal(m.length, 1);
    assert.equal(m[0].context.kind, 'dedicated-worker');
});
test('execution: a dynamic module import alone does not invoke its exports', () => {
    const d = data(
        { 'main.ts': `void import('./job');`, 'job.ts': 'export function job(){return 1;}' },
        undefined,
        main,
    );
    assert.ok(!d.execution.head.reachable.some((r) => r.procedureId === 'job.ts#function:job'));
});
test('execution: arrow class fields retain lexical this across event and Promise callbacks', () => {
    const d = data(
        {
            'main.ts': `const worker=new Worker(new URL('./worker.ts',import.meta.url));worker.postMessage({});`,
            'worker.ts': `declare const self:DedicatedWorkerGlobalScope;function job(){return 1;}class Bus{private queue=Promise.resolve();constructor(private port:DedicatedWorkerGlobalScope,private serve:()=>void){port.addEventListener('message',this.message);}private message=(event:MessageEvent)=>{this.queue=this.queue.then(()=>this.serve());};}new Bus(self,job);`,
        },
        undefined,
        main,
    );
    assert.ok(d.execution.head.reachable.some((r) => r.procedureId === 'worker.ts#function:job'));
    assert.equal(memberships(d.execution, 'worker.ts#function:job')[0].context.kind, 'dedicated-worker');
});
test('execution: function expression does not inherit enclosing method this as an arrow would', () => {
    const d = data(
        {
            'main.ts': `function job(){};class Holder{value=job;start(){setTimeout(function(){this.value();});}}new Holder().start();`,
        },
        undefined,
        main,
    );
    assert.ok(!d.execution.head.reachable.some((r) => r.procedureId === 'main.ts#function:job'));
});
test('project: destructuring and string-index reads refer to actual typed fields, not same-named locals', () => {
    const d = data({
        'm.ts': 'export interface Shape {width:number; anchor:{x:number}};',
        'v.ts': `import type {Shape} from './m'; export function draw(s:Shape){const {width: w,anchor:{x}}=s;const z=s['width'];return w+x+z;} export function unrelated(s:any){const {width}=s;return width;}`,
    });
    const field = d.review.nodes.find((n) => n.qualifiedName === 'Shape.width');
    const uses = relatedEntities(d, field.id);
    assert.ok(uses.some((u) => u.node.name === 'draw'));
    assert.ok(!uses.some((u) => u.node.name === 'unrelated'));
    assert.ok(uses.find((u) => u.node.name === 'draw').edge.evidence.length >= 2);
});
const { routeRectangles, intersectsInterior } = require('../dist/review/orthogonal');
test('project routing: connectors avoid unrelated module cards and reach actual endpoints', () => {
    const rs = [
        { id: 'a', x: 10, y: 10, width: 150, height: 180 },
        { id: 'b', x: 184, y: 10, width: 150, height: 140 },
        { id: 'c', x: 10, y: 214, width: 150, height: 220 },
        { id: 'd', x: 184, y: 214, width: 150, height: 150 },
    ];
    const links = [
        { id: 'ab', source: 'a', target: 'b' },
        { id: 'ad', source: 'a', target: 'd' },
        { id: 'cb', source: 'c', target: 'b' },
        { id: 'dc', source: 'd', target: 'c' },
    ];
    const routed = routeRectangles(rs, links, 344, 444);
    assert.equal(routed.length, 4);
    const on = (p, r) =>
        ((p.x === r.x || p.x === r.x + r.width) && p.y >= r.y && p.y <= r.y + r.height) ||
        ((p.y === r.y || p.y === r.y + r.height) && p.x >= r.x && p.x <= r.x + r.width);
    for (const e of routed) {
        assert.ok(
            on(
                e.points[0],
                rs.find((r) => r.id === e.source),
            ),
        );
        assert.ok(
            on(
                e.points.at(-1),
                rs.find((r) => r.id === e.target),
            ),
        );
        for (let i = 1; i < e.points.length; i++)
            for (const r of rs)
                assert.ok(!intersectsInterior(e.points[i - 1], e.points[i], r), JSON.stringify([e.id, r.id, e.points]));
    }
    assert.deepEqual(routeRectangles(rs, links, 344, 444), routed);
});
test('project routing: incomplete endpoints are never replaced by guessed routes', () => {
    assert.deepEqual(
        routeRectangles(
            [{ id: 'a', x: 10, y: 10, width: 100, height: 100 }],
            [{ id: 'ab', source: 'a', target: 'missing' }],
            140,
            140,
        ),
        [],
    );
});
test('project: interface methods are type-only contracts, not unknown runtime functions', () => {
    const d = data({ 'x.ts': 'export interface Service {run(value:string):void;}' });
    const n = d.review.nodes.find((n) => n.qualifiedName === 'Service.run');
    assert.equal(n.typeOnly, true);
    assert.equal(require('../dist/review/queries').callable(n), false);
});

test('delta ordering: both deleted and new arms appear below their guard in an acyclic union', () => {
    const g = flow(
        "export function f(x:boolean){begin();if(x){console.log('old');}end();}",
        "export function f(x:boolean){begin();if(!x){console.log('new');}end();}",
    );
    const gate = g.nodes.find((n) => n.kind === 'condition');
    assert.ok(gate);
    for (const n of g.nodes.filter((n) => n.label.startsWith('console.log'))) assert.ok(n.order > gate.order);
    for (const e of g.edges)
        assert.ok(g.nodes.find((n) => n.id === e.source).order < g.nodes.find((n) => n.id === e.target).order);
});
