const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defineFactKey } = require('arch-engine/querying');
const { openEngine, typescript } = require('arch-engine/engine');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { extractDecisions } = require('../dist/decision/extract');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { projectDeclarations } = require('../dist/core/project-declarations');
const { gateDeltas, inputDeltas, operationDeltas } = require('../dist/decision/compare');
const { bindCall, callCases, evaluateGate, evaluate, truth } = require('../dist/decision/evaluate');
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
test('decision extraction binds explicit constructor implementations, not class-name guesses', () => {
    const f = fn(d, 'Widget.constructor');
    assert(f);
    assert.equal(d.decisions.head.calls.filter((c) => c.targetId === f.id).length, 4);
    assert(d.decisions.head.calls.some((c) => c.ownerId.endsWith(':open') && c.text.startsWith('new Widget')));
});
test('added optional constructor parameter and added gate are structural facts', () => {
    const a = fn(d, 'Widget.constructor', 'base'),
        b = fn(d, 'Widget.constructor');
    const p = inputDeltas(a, b).find((p) => p.id === '1');
    assert.equal(p.status, 'added');
    assert.equal(p.after.optional, true);
    assert.equal(p.after.name, 'context');
    assert.equal(gateDeltas(a, b)[0].status, 'added');
});
test('literal caller input selects truthy, omitted and other mode select falsy', () => {
    assert.equal(result(d, 'Widget.constructor', 'open'), 'true');
    assert.equal(result(d, 'Widget.constructor', 'off'), 'false');
    assert.equal(result(d, 'Widget.constructor', 'edit'), 'false');
    assert.equal(result(d, 'Widget.constructor', 'dynamic'), 'unknown');
});
test('callbacks are not flattened into constructor-time operations', () => {
    const f = fn(d, 'Widget.constructor');
    assert(!f.operations.some((o) => o.label.includes('done')));
    assert.equal(f.operations.find((o) => o.label.includes('attach')).callbacks.length, 1);
});
test('constructor parameter properties are correctly bound even with distinct TS symbols', () => {
    const x = build(`class W {constructor(private flag?: boolean){if(flag) this.go();}go(){}}
function yes(){return new W(true);}`);
    assert.equal(result(x, 'W.constructor', 'yes'), 'true');
    assert.deepEqual(fn(x, 'W.constructor').gates[0].condition.refs, ['0']);
});
test('default-only changes alter the unchanged caller binding', () => {
    const x = build(
        `function f(flag=false){if(flag)return 1;return 2;} function caller(){return f();}`,
        `function f(flag=true){if(flag)return 1;return 2;} function caller(){return f();}`,
    );
    const a = fn(x, 'f', 'base'),
        b = fn(x, 'f');
    assert.equal(inputDeltas(a, b)[0].status, 'modified');
    assert.equal(evaluateGate(a.gates[0], bindCall(a, x.decisions.base.calls[0])).result, 'false');
    assert.equal(evaluateGate(b.gates[0], bindCall(b, x.decisions.head.calls[0])).result, 'true');
});
test('undefined triggers default but null and false do not', () => {
    const x = build(
        `function f(flag=true){if(flag)return 1;} function a(){f(undefined);} function b(){f(null);}function c(){f(false);}`,
    );
    assert.equal(result(x, 'f', 'a'), 'true');
    assert.equal(result(x, 'f', 'b'), 'false');
    assert.equal(result(x, 'f', 'c'), 'false');
});
test('strict false differs from truthiness and omitted flag', () => {
    const x = build(
        `function f(flag?:boolean){if(flag===false)return 1;} function a(){f();}function b(){f(false);}function c(){f(true);}`,
    );
    assert.equal(result(x, 'f', 'a'), 'false');
    assert.equal(result(x, 'f', 'b'), 'true');
    assert.equal(result(x, 'f', 'c'), 'false');
});
test('source ternary arguments yield explicit alternatives and do not gate the outer call', () => {
    const x = build(`class W{constructor(ctx?:object){if(ctx)this.run();}run(){}}
function caller(opts:{enable?:boolean}){return new W(opts.enable===false?undefined:{});}`);
    const f = fn(x, 'W.constructor'),
        call = x.decisions.head.calls.find((c) => c.targetId === f.id),
        cs = callCases(call, f.gates[0]);
    assert.equal(cs.length, 2);
    assert.equal(evaluateGate(f.gates[0], bindCall(f, call, cs[0].overrides)).result, 'false');
    assert.equal(evaluateGate(f.gates[0], bindCall(f, call, cs[1].overrides)).result, 'true');
    const source = fn(x, 'caller');
    assert.equal(source.operations.find((o) => o.kind === 'construct').guards.length, 0);
    assert.equal(source.gates[0].purpose, 'value');
});
test('new inline object property is declared contract, not just a discovered read', () => {
    const x = build(
        `function f(opts:{a:number}){return opts.a;}`,
        `function f(opts:{a:number;enabled?:boolean}){if(opts.enabled)return 1;return opts.a;}`,
    );
    const p = inputDeltas(fn(x, 'f', 'base'), fn(x, 'f')).find((p) => p.id === '0.enabled');
    assert.equal(p.status, 'added');
    assert.equal(p.after.origin, 'declared-property');
});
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
test('operations moved behind a guard are not unchanged', () => {
    const x = build(
        `declare function work():void;function f(flag:boolean){work();}`,
        `declare function work():void;function f(flag:boolean){if(flag)work();}`,
    );
    assert.equal(
        operationDeltas(fn(x, 'f', 'base'), fn(x, 'f')).find((d) => d.after?.label === 'work(…)').status,
        'modified',
    );
});
test('removed gates and before-only operations survive', () => {
    const x = build(
        `declare function work():void;function f(flag:boolean){if(flag)work();}`,
        `function f(flag:boolean){}`,
    );
    assert.equal(gateDeltas(fn(x, 'f', 'base'), fn(x, 'f'))[0].status, 'removed');
    assert(operationDeltas(fn(x, 'f', 'base'), fn(x, 'f')).some((o) => o.status === 'removed'));
});
test('same signature changed condition is a modified gate', () => {
    const x = build(
        `function f(flag?:boolean){if(flag)return 1;}`,
        `function f(flag?:boolean){if(flag!==false)return 1;}`,
    );
    assert.equal(gateDeltas(fn(x, 'f', 'base'), fn(x, 'f'))[0].status, 'modified');
});
test('parameter reassignment invalidates value propagation', () => {
    const x = build(`function f(flag:boolean){flag=false;if(flag)return 1;}function caller(){f(true);}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('property mutation and deletion invalidate caller literal values', () => {
    for (const op of ['opts.flag=false', 'delete opts.flag']) {
        const x = build(
            `function f(opts:{flag?:boolean}){${op};if(opts.flag)return 1;}function caller(){f({flag:true});}`,
        );
        assert.equal(result(x, 'f', 'caller'), 'unknown');
    }
    const dynamic = build(
        `function f(o:any,key:string){for(o[key] of [false]){}if(o.flag)return 1;}function caller(){f({flag:true},'flag');}`,
    );
    assert.equal(result(dynamic, 'f', 'caller'), 'unknown');
});
test('an unresolved object member does not alias the literal star property', () => {
    const x = build(`function f(o:any){if(o.flag)return 1;}function caller(){f({"*":true});}`);
    assert.equal(result(x, 'f', 'caller'), 'false');
    const star = build(`function f(o:any){if(o['*'])return 1;}function caller(){f({"*":true});}`);
    assert.equal(result(star, 'f', 'caller'), 'true');
});
test('unmodeled inherited object members remain unknown', () => {
    const x = build(`function f(o:any){if(o.toString)return 1;}function caller(){f({});}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('computed literal destructuring keys bind the named caller property', () => {
    const x = build(
        `function f({["on"]:off}:{on:boolean,off:boolean}){if(off)return 1;}function caller(){f({on:true,off:false});}`,
    );
    assert.equal(result(x, 'f', 'caller'), 'true');
});
test('escaped identifier property names bind their canonical caller key', () => {
    const x = build(
        `function f(o:{on:boolean,off:boolean}){if(o.on)return 1;}function caller(){f({o\\u006e:true,off:false});}`,
    );
    assert.equal(result(x, 'f', 'caller'), 'true');
});
test('shorthand caller object properties preserve parameter inputs and keep local aliases conservative', () => {
    const paramPass = build(
        `function f(o:{flag:boolean}){if(o.flag)return 1;}function caller(flag:boolean){f({flag});}`,
    );
    const call = paramPass.decisions.head.calls.find((c) => c.ownerId.endsWith(':caller'));
    assert.equal(call.args[0].fields.flag.kind, 'input');
    assert.equal(call.args[0].fields.flag.parameter, 0);

    const aliasPass = build(
        `function f(o:{flag:boolean}){if(o.flag)return 1;}function caller(){const flag=true;f({flag});}`,
    );
    assert.equal(result(aliasPass, 'f', 'caller'), 'unknown');
});
test('destructuring assignment invalidates caller input propagation', () => {
    const x = build(`function f(flag:boolean){({flag}={flag:false});if(flag)return 1;}function caller(){f(true);}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('iteration assignment invalidates caller input propagation', () => {
    const x = build(`function f(flag:boolean){for(flag of [false]){}if(flag)return 1;}function caller(){f(true);}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('destructuring iteration assignment invalidates caller input propagation', () => {
    const x = build(
        `function f(flag:boolean){for({flag} of [{flag:false}]){}if(flag)return 1;}function caller(){f(true);}`,
    );
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('var loop and body declarations invalidate parameter outcome while let and const shadows preserve it', () => {
    for (const body of [
        'for(var flag of [false]){}',
        'for(var {flag} of [{flag:false}]){}',
        'var flag=false;',
        'var {flag}={flag:false};',
    ]) {
        const x = build(`export function f(flag:boolean){${body}if(flag)return 1;}export function caller(){f(true);}`);
        const ev = evaluation(x, 'f', 'caller');
        assert.equal(ev.result, 'unknown');
        assert.match(ev.explanation, /assigned in the body/);
    }
    for (const body of ['for(const flag of [false]){}', '{let flag=false;}']) {
        const x = build(`export function f(flag:boolean){${body}if(flag)return 1;}export function caller(){f(true);}`);
        assert.equal(result(x, 'f', 'caller'), 'true');
    }
});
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
test('object property read after arbitrary call is conservative', () => {
    const x = build(
        `declare function mutate(o:any):void;function f(opts:{flag:boolean}){mutate(opts);if(opts.flag)return 1;}function caller(){f({flag:true});}`,
    );
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('shadowed local flag never becomes parameter truth', () => {
    const x = build(`function f(flag:boolean){{const flag=false;if(flag)return 1;}}function caller(){f(true);}`);
    assert.deepEqual(fn(x, 'f').gates[0].condition.refs, []);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('destructuring with binding defaults is unresolved rather than wrong false', () => {
    const x = build(`function f({flag=true}:{flag?:boolean}){if(flag)return 1;}function caller(){f({});}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
test('spread and rest arguments are unresolved', () => {
    const x = build(`function f(flag:boolean){if(flag)return 1;}function caller(args:any[]){f(...args);}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
});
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
test('primitive evaluator handles zero, empty string and nullish without source eval', () => {
    const location = { file: 'x', line: 1, endLine: 1, column: 1 };
    const e = (kind, extra = {}) => ({ kind, text: '', refs: [], location, ...extra });
    assert.equal(truth(evaluate(e('literal', { value: 0 }))), false);
    assert.equal(truth(evaluate(e('literal', { value: '' }))), false);
    assert.equal(truth(evaluate(e('object', { fields: {} }))), true);
    assert.equal(truth(evaluate(e('unknown', { reason: 'x' }))), undefined);
    const nul = e('binary', { op: '??', operands: [e('literal', { value: false }), e('literal', { value: true })] });
    assert.equal(truth(evaluate(nul)), false);
});
test('syntax errors never produce definite guard results', () => {
    const x = build(`function f(flag:boolean){if(flag)return 1; const bad = ;}function caller(){f(true);}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
    assert(fn(x, 'f').limits.some((s) => s.includes('syntactic')));
});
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
test('literal whitespace in predicates and operations is never normalized away', () => {
    const x = build(
        `declare function log(x:string):void;function f(s:string){if(s==='a b')log('one space');}`,
        `declare function log(x:string):void;function f(s:string){if(s==='a  b')log('one  space');}`,
    );
    assert.equal(gateDeltas(fn(x, 'f', 'base'), fn(x, 'f'))[0].status, 'modified');
    assert(operationDeltas(fn(x, 'f', 'base'), fn(x, 'f')).every((o) => o.status !== 'unchanged'));
});
test('non-finite numeric literals do not silently serialize to null', () => {
    const x = build(`function f(n:number){if(n)return 1;}function caller(){f(1e999);}`);
    assert.equal(result(x, 'f', 'caller'), 'unknown');
    const c = JSON.parse(JSON.stringify(x));
    assert.equal(result(c, 'f', 'caller'), 'unknown');
});
test('reordering surviving operations is visible independently of line shifts', () => {
    const x = build(
        `declare function one():void;declare function two():void;function f(flag:boolean){if(flag){one();two();}}`,
        `declare function one():void;declare function two():void;function f(flag:boolean){if(flag){two();one();}}`,
    );
    assert(
        operationDeltas(fn(x, 'f', 'base'), fn(x, 'f'))
            .filter((o) => o.before && o.after)
            .every((o) => o.status === 'modified'),
    );
});
