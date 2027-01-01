const { gateDeltas, inputDeltas, operationDeltas } = require('../../dist/decision/compare');
const { bindCall, callCases, evaluateGate, evaluate, truth } = require('../../dist/decision/evaluate');

function registerInitialAssertions({ test, assert, fn, result, d }) {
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
}

function registerConstructorEvaluationAssertions({ test, assert, build, fn, result }) {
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
}

function registerDeltaAndMutationAssertions({ test, assert, build, fn, evaluation, result }) {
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
            const x = build(
                `export function f(flag:boolean){${body}if(flag)return 1;}export function caller(){f(true);}`,
            );
            const ev = evaluation(x, 'f', 'caller');
            assert.equal(ev.result, 'unknown');
            assert.match(ev.explanation, /assigned in the body/);
        }
        for (const body of ['for(const flag of [false]){}', '{let flag=false;}']) {
            const x = build(
                `export function f(flag:boolean){${body}if(flag)return 1;}export function caller(){f(true);}`,
            );
            assert.equal(result(x, 'f', 'caller'), 'true');
        }
    });
}

function registerConservativeEvaluatorAssertions({ test, assert, build, fn, result }) {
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
}

function registerEvaluatorEdgeAssertions({ test, assert, build, fn, result }) {
    test('primitive evaluator handles zero, empty string and nullish without source eval', () => {
        const location = { file: 'x', line: 1, endLine: 1, column: 1 };
        const e = (kind, extra = {}) => ({ kind, text: '', refs: [], location, ...extra });
        assert.equal(truth(evaluate(e('literal', { value: 0 }))), false);
        assert.equal(truth(evaluate(e('literal', { value: '' }))), false);
        assert.equal(truth(evaluate(e('object', { fields: {} }))), true);
        assert.equal(truth(evaluate(e('unknown', { reason: 'x' }))), undefined);
        const nul = e('binary', {
            op: '??',
            operands: [e('literal', { value: false }), e('literal', { value: true })],
        });
        assert.equal(truth(evaluate(nul)), false);
    });
    test('syntax errors never produce definite guard results', () => {
        const x = build(`function f(flag:boolean){if(flag)return 1; const bad = ;}function caller(){f(true);}`);
        assert.equal(result(x, 'f', 'caller'), 'unknown');
        assert(fn(x, 'f').limits.some((s) => s.includes('syntactic')));
    });
}

function registerTrailingDeltaAssertions({ test, assert, build, fn, result }) {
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
}

module.exports = {
    registerInitialAssertions,
    registerConstructorEvaluationAssertions,
    registerDeltaAndMutationAssertions,
    registerConservativeEvaluatorAssertions,
    registerEvaluatorEdgeAssertions,
    registerTrailingDeltaAssertions,
};
