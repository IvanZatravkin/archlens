const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defineFactKey } = require('arch-engine/querying');
const { openEngine, typescript } = require('arch-engine/engine');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { extractDecisions } = require('../dist/decision/extract');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { projectDeclarations } = require('../dist/core/project-declarations');
const { bindCall, evaluateGate } = require('../dist/decision/evaluate');
const decisionDeltas = require('./support/decision-deltas.cjs');
const decisionKey = defineFactKey('test-decision-flow');
function collect(source, file = 'a.ts') {
    return collectReview(source, file, false).decisions;
}
function collectWithProjection(source, file = 'a.ts') {
    return collectReview(source, file, true);
}
function collectReview(source, file, includeProjection) {
    let decisions, graphIds;
    const capture = snapshotFromFiles(
        {
            [file]: source,
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ESNext' }, files: [file] }),
        },
        'decision fixture',
    );
    openEngine(capture, {
        providers: [
            typescript({
                mode: 'review',
                tsconfig: 'tsconfig.json',
                extensions: [
                    {
                        key: decisionKey,
                        collect(context) {
                            decisions = extractDecisions(context);
                            if (includeProjection)
                                graphIds = projectDeclarations(
                                    context.typescript.tree.typescriptEvidence,
                                    capture,
                                ).nodes.map((node) => node.id);
                            return [decisions];
                        },
                    },
                ],
            }),
        ],
        cache: false,
    });
    return { decisions, graphIds };
}
function build(a, b = a) {
    const base = collect(a),
        head = a === b ? base : collect(b);
    return { decisions: { base, head }, review: { sources: { base: { 'a.ts': a }, head: { 'a.ts': b } } } };
}
function fn(d, name, side = 'head') {
    return Object.values(d.decisions[side].functions).find((f) => f.name === name);
}
function evaluation(d, name, owner, gate = 0) {
    const f = fn(d, name);
    const call = d.decisions.head.calls.find((c) => c.targetId === f.id && c.ownerId.endsWith(':' + owner));
    return evaluateGate(f.gates[gate], bindCall(f, call));
}
function result(d, name, owner, gate = 0) {
    return evaluation(d, name, owner, gate).result;
}
function assertRetainedGateMembership(flowFn) {
    const gateIds = new Set(flowFn.gates.map((g) => g.id));
    for (const g of flowFn.gates) for (const p of g.parents) assert(gateIds.has(p.id), `Missing parent gate ${p.id}`);
    for (const o of flowFn.operations)
        for (const g of o.guards) assert(gateIds.has(g.id), `Missing operation guard ${g.id}`);
}
const d = build(
    `class Widget {constructor(mode='view') {}}
function open(){return new Widget('view');}`,
    `class Widget {constructor(mode='view', context?: object) {if(context && mode==='view'){new Helper();this.attach(()=>done());}} attach(f:()=>void){} }
class Helper {constructor(){}}
declare function done():void;
function open(){return new Widget('view', {});}
function off(){return new Widget('view');}
function edit(){return new Widget('edit', {});}
function dynamic(ctx?: object){return new Widget('view',ctx);}`,
);
const decisionContext = { test, assert, build, fn, evaluation, result, d };
test('decision extraction binds explicit constructor implementations, not class-name guesses', () => {
    const f = fn(d, 'Widget.constructor');
    assert(f);
    assert.equal(d.decisions.head.calls.filter((c) => c.targetId === f.id).length, 4);
    assert(d.decisions.head.calls.some((c) => c.ownerId.endsWith(':open') && c.text.startsWith('new Widget')));
});
decisionDeltas.registerInitialAssertions(decisionContext);
test('callbacks are not flattened into constructor-time operations', () => {
    const f = fn(d, 'Widget.constructor');
    assert(!f.operations.some((o) => o.label.includes('done')));
    assert.equal(f.operations.find((o) => o.label.includes('attach')).callbacks.length, 1);
});
decisionDeltas.registerConstructorEvaluationAssertions(decisionContext);
test('named-type new property read is not labeled as a newly declared contract', () => {
    const x = build(`interface P {enabled?:boolean};function f(p:P){if(p.enabled)return 1;}`);
    assert.equal(fn(x, 'f').inputs.find((i) => i.key === '0.enabled').origin, 'observed-property');
});
test('simple early return adds the opposite guard to normal continuation', () => {
    const x = build(`declare function work():void;function f(flag:boolean){if(!flag)return;work();}`),
        f = fn(x, 'f');
    const work = f.operations.find((o) => o.label === 'work(…)');
    assert.equal(work.guards[0].arm, 'false');
    assert.equal(work.guards[0].origin, 'continuation');
});
decisionDeltas.registerDeltaAndMutationAssertions(decisionContext);
test('expression gates stop at the per-function cap without leaving dangling guard references', () => {
    const ternaries = Array(121).fill('on ? 0 : 0').join(',');
    const expression = build(`export const f=(on:boolean)=>[${ternaries}];`),
        fnExpression = fn(expression, 'f');
    assert.equal(fnExpression.gates.length, 120);
    assert(fnExpression.limits.some((limit) => limit.includes('Gate limit reached (120)')));
    assertRetainedGateMembership(fnExpression);

    const mixed = build(`function f(on:boolean){if(on)return [${Array(120).fill('on ? 0 : 0').join(',')}];}`),
        fnMixed = fn(mixed, 'f');
    assert.equal(fnMixed.gates.length, 120);
    assert(fnMixed.limits.some((limit) => limit.includes('Gate limit reached (120)')));
    assertRetainedGateMembership(fnMixed);

    const nestedIfs = Array.from({ length: 121 }, (_, i) => `if(on)step(${i});`).join('');
    const statements = build(`declare function step(n:number):void;function f(on:boolean){${nestedIfs}}`),
        fnStatements = fn(statements, 'f');
    assert.equal(fnStatements.gates.length, 120);
    assert(fnStatements.limits.some((limit) => limit.includes('Gate limit reached (120)')));
    assertRetainedGateMembership(fnStatements);
});
decisionDeltas.registerConservativeEvaluatorAssertions(decisionContext);
test('implicit inherited constructor is not attached to a fictitious implementation', () => {
    const x = build(
        `class A{constructor(flag:boolean){if(flag)this.go();}go(){}}class B extends A{} function caller(){new B(true);}`,
    );
    // TS may resolve the genuine inherited A implementation; never fabricate B.constructor.
    assert(!Object.keys(x.decisions.head.functions).some((k) => k.includes('B.constructor')));
});
test('loops remain opaque with explicit boundary and source evidence', () => {
    const x = build(`function f(flag:boolean){while(flag){flag=false;}}`),
        f = fn(x, 'f');
    assert.equal(f.operations[0].kind, 'opaque');
    assert(f.limits.some((s) => s.includes('Loops')));
});
test('try regions and callbacks are not mislabeled as a complete CFG', () => {
    const x = build(`function f(flag:boolean){try{if(flag)return 1;}catch(e){return 2;}finally{flag=false;}}`),
        f = fn(x, 'f');
    assert(f.limits.some((s) => s.includes('Exception')));
    assert.deepEqual(f.gates[0].region, ['try']);
});
test('sibling try, catch, and finally blocks receive distinct stable lexicalRegionIds', () => {
    const x = build(
        `declare function first():void;declare function second():void;declare function recoverA():void;declare function recoverB():void;declare function finish():void;
export function f(){try{first();second();}catch{recoverA();}try{}catch{recoverB();}finally{finish();}}`,
    );
    const f = fn(x, 'f');
    const op = (label) => f.operations.find((o) => o.label === label);
    assert.equal(op('first(…)').lexicalRegionId, op('second(…)').lexicalRegionId);
    assert.notEqual(op('first(…)').lexicalRegionId, op('recoverA(…)').lexicalRegionId);
    assert.notEqual(op('recoverA(…)').lexicalRegionId, op('recoverB(…)').lexicalRegionId);
    assert.notEqual(op('recoverB(…)').lexicalRegionId, op('finish(…)').lexicalRegionId);
    assert.deepEqual(op('recoverA(…)').region, ['catch']);
    assert.deepEqual(op('recoverB(…)').region, ['catch']);
});
test('property symbol write can lead to other indexed field references', () => {
    const x = build(
            `class W{private data?:object;constructor(flag?:object){if(flag)this.data=flag;}read(){return this.data;}}`,
        ),
        f = fn(x, 'W.constructor');
    assert(f.operations.find((o) => o.writtenSymbolId?.includes('#property:W.data')));
});
test('source spans of every extracted decision operation are literal source matches', () => {
    for (const side of ['base', 'head'])
        for (const f of Object.values(d.decisions[side].functions))
            for (const o of f.operations) {
                const source = d.review.sources[side][o.location.file];
                assert.equal(source.slice(o.location.start, o.location.end), o.text);
            }
});
test('flow model serializes as plain JSON and invents no runtime executions', () => {
    const copy = JSON.parse(JSON.stringify(d.decisions));
    assert.deepEqual(copy.head.functions[fn(d, 'Widget.constructor').id].gates, fn(d, 'Widget.constructor').gates);
    assert(!JSON.stringify(copy).includes('executed":true'));
});
decisionDeltas.registerEvaluatorEdgeAssertions(decisionContext);
test('decision identities use provider paths and source spans retain the captured path', () => {
    const decisions = collect('export function f(x=false){if(x)return 1;} f();', 'new.ts');
    const f = Object.values(decisions.functions).find((entry) => entry.name === 'f');
    assert.equal(f.id, 'new.ts#function:f');
    assert.equal(f.location.file, 'new.ts');
    assert.equal(decisions.calls[0].targetId, f.id);
});
test('Git-renamed files use review identity while source evidence keeps physical paths', () => {
    const source = 'export function f(flag=false){if(flag)return 1;}export function caller(){return f(true);}';
    const view = buildViews(
        snapshotFromText({ 'old.ts': source }, 'base'),
        snapshotFromText({ 'new.ts': source }, 'head'),
        {},
        { 'new.ts': 'old.ts' },
    );
    assert.equal(view.decisions.base.functions['old.ts#function:f'].location.file, 'old.ts');
    const f = view.decisions.head.functions['old.ts#function:f'];
    assert(f);
    assert.equal(f.id, 'old.ts#function:f');
    assert.equal(f.location.file, 'new.ts');
    const caller = view.decisions.head.functions['old.ts#function:caller'];
    assert(caller);
    assert.equal(caller.location.file, 'new.ts');
    const callOp = caller.operations.find((o) => o.kind === 'call');
    assert.equal(callOp.targetId, 'old.ts#function:f');
    assert.equal(callOp.location.file, 'new.ts');
    const call = view.decisions.head.calls.find((c) => c.targetId === 'old.ts#function:f');
    assert(call);
    assert.equal(call.ownerId, 'old.ts#function:caller');
    assert.equal(call.location.file, 'new.ts');
});
test('decision function IDs match the declaration graph projection including class methods', () => {
    const { decisions, graphIds } = collectWithProjection(
        'export function f(flag:boolean){if(flag)return 1;}\nexport class Widget{render(flag:boolean){if(flag)return 1;return 0;}}',
    );
    const f = Object.values(decisions.functions).find((entry) => entry.name === 'f');
    const render = Object.values(decisions.functions).find((entry) => entry.name === 'Widget.render');
    assert(graphIds.includes(f.id));
    assert.equal(render.id, 'a.ts#method:Widget.render');
    assert(graphIds.includes(render.id));
});
decisionDeltas.registerTrailingDeltaAssertions(decisionContext);
test('inline object members distinguish optional question token from required members', () => {
    const x = build(`function f(opts:{req:boolean;opt?:boolean}){if(opts.req&&opts.opt)return 1;}`);
    const inputs = fn(x, 'f').inputs;
    assert.equal(inputs.find((i) => i.key === '0.req').optional, false);
    assert.equal(inputs.find((i) => i.key === '0.opt').optional, true);
});
test('array destructuring hole preserves the subsequent binding index', () => {
    const x = build(`function f([,flag]:[boolean,boolean]){if(flag)return 1;}function caller(){f([false,true]);}`);
    const gate = fn(x, 'f').gates[0];
    assert.deepEqual(gate.condition.refs, ['0.1']);
    assert.deepEqual(gate.condition.path, ['1']);
    // Both frozen readers record array presence only, so this caller supplies no known element value.
    const arg = x.decisions.head.calls.find((call) => call.targetId === fn(x, 'f').id).args[0];
    assert.equal(arg.kind, 'array');
    assert.equal(arg.text, '[false,true]');
    assert.equal(arg.reason, 'Only array presence is modeled, not its members.');
    assert.equal(arg.fields, undefined);
    assert.equal(arg.operands, undefined);
    assert.deepEqual(evaluation(x, 'f', 'caller'), { result: 'unknown', explanation: 'Array fields not modeled.' });
    const known = (flag) =>
        evaluateGate(gate, [
            { kind: 'object', fields: { 0: { kind: 'scalar', value: !flag }, 1: { kind: 'scalar', value: flag } } },
        ]).result;
    assert.equal(known(true), 'true');
    assert.equal(known(false), 'false');
});
test('same-line pair binds only the unique call and keeps an ambiguous computed-key call unbound', () => {
    const x = build(
        [
            `function good(flag:boolean){if(flag)return 1;}`,
            `function altA(flag:boolean){if(flag)return 1;}`,
            `function altB(flag:boolean){if(!flag)return 2;}`,
            `const table:Record<string,(flag:boolean)=>number|undefined>={a:altA,b:altB};`,
            `function caller(key:string){good(true);table[key](true);}`,
        ].join('\n'),
    );
    const caller = fn(x, 'caller');
    const goodOp = caller.operations.find((o) => o.label === 'good(…)');
    const tableOp = caller.operations.find((o) => o.label === 'table[key](…)');
    assert.equal(goodOp.targetId, fn(x, 'good').id);
    assert.equal(tableOp.targetId, undefined);
    assert.equal(x.decisions.head.calls.filter((c) => c.ownerId === caller.id && c.text === 'good(true)').length, 1);
    assert.equal(
        x.decisions.head.calls.some((c) => c.text === 'table[key](true)'),
        false,
    );
});
test('a selected signature needs an unambiguous binding to a decision body', () => {
    const x = build(`
        function first(flag:boolean):number { return flag ? 1 : 0; }
        function second(flag:boolean):number { return flag ? 3 : 2; }
        function overloaded(value:string):number;
        function overloaded(value:boolean):number;
        function overloaded(value:string|boolean){return value ? 1 : 0;}
        class Widget {constructor(flag:boolean){} run(){}}
        function caller(flag:boolean, widget:Widget){
            const choice = flag ? first : second;
            const indirect = choice;
            const borrowed: typeof first = second;
            const direct = first;
            const chained = (direct);
            const same = overloaded;
            const Make = Widget;
            choice(true); indirect(true); borrowed(true); direct(true); chained(true); same(true); new Make(true);
            widget.run();
            [true].forEach(() => direct(false));
        }`);
    const caller = fn(x, 'caller');
    for (const label of ['choice(…)', 'indirect(…)', 'borrowed(…)']) {
        const operation = caller.operations.find((op) => op.label === label);
        assert.equal(operation.targetId, undefined);
    }
    assert.deepEqual(
        x.decisions.head.calls.filter((call) => call.ownerId === caller.id).map((call) => [call.text, call.targetId]),
        [
            ['direct(true)', fn(x, 'first').id],
            ['chained(true)', fn(x, 'first').id],
            ['same(true)', fn(x, 'overloaded').id],
            ['new Make(true)', fn(x, 'Widget.constructor').id],
            ['widget.run()', fn(x, 'Widget.run').id],
            ['direct(false)', fn(x, 'first').id],
        ],
    );
    assert.equal(x.decisions.head.calls.find((call) => call.text === 'direct(false)').deferred, true);
});
