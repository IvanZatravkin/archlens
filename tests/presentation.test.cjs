const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { contractDeltas, flowComparison, terminates } = require('../dist/decision/presentation');
const { gateDeltas } = require('../dist/decision/compare');
function fixture(before, after, name = 'f') {
    const d = buildViews(snapshotFromText({ 'x.ts': before }, 'base'), snapshotFromText({ 'x.ts': after }, 'head'));
    const id =
        Object.keys(d.decisions.head.functions).find((k) => d.decisions.head.functions[k].name === name) ||
        Object.keys(d.decisions.base.functions).find((k) => d.decisions.base.functions[k].name === name);
    assert.ok(id, `missing ${name}`);
    return { a: d.decisions.base.functions[id], b: d.decisions.head.functions[id], d, id };
}
test('contract: new last parameter has one delta and preserves four existing parameters', () => {
    const { a, b } = fixture(
        'export function f(a:number,b:string,c:boolean,d:object){}',
        'export function f(a:number,b:string,c:boolean,d:object,presentation?:object){}',
    );
    const ds = contractDeltas(a, b);
    assert.equal(ds.filter((d) => d.status === 'added').length, 1);
    assert.equal(ds.filter((d) => d.status === 'unchanged').length, 4);
    assert.equal(ds.find((d) => d.status === 'added').after.name, 'presentation');
});
test('contract: inserting a parameter does not rename the following parameters', () => {
    const { a, b } = fixture(
        'export function f(a:number,b:string){}',
        'export function f(a:number,flag:boolean,b:string){}',
    );
    const ds = contractDeltas(a, b);
    assert.equal(ds.find((d) => d.status === 'added').after.name, 'flag');
    const moved = ds.find((d) => d.after?.name === 'b');
    assert.equal(moved.before.name, 'b');
    assert.equal(moved.before.position, 1);
    assert.equal(moved.after.position, 2);
});
test('contract: no gate required for input changes, removed optional parameters are retained', () => {
    const { a, b } = fixture('export function f(x:number,y?:boolean){}', 'export function f(x:string){}');
    const ds = contractDeltas(a, b);
    assert.equal(ds.find((d) => d.before?.name === 'y').status, 'removed');
    assert.equal(ds.find((d) => d.after?.name === 'x').status, 'modified');
    assert.equal(flowComparison(a, b), undefined);
});
test('contract: inline property addition remains distinct from an observed property read', () => {
    const { a, b } = fixture(
        'export function f(p:{n:number}){return p.n}',
        'export function f(p:{n:number,enabled?:boolean}){return p.enabled}',
    );
    assert.equal(contractDeltas(a, b).find((d) => d.after?.name === 'p.enabled').status, 'added');
    assert.ok(contractDeltas(a, b).every((d) => (d.after ?? d.before).origin !== 'observed-property'));
});
test('flow: added branch has simultaneous absent-before and true/false-after representation', () => {
    const { a, b } = fixture(
        'export function f(flag?:boolean){}',
        'export function f(flag?:boolean){if(flag){run();}}',
    );
    const c = flowComparison(a, b);
    assert.equal(c.delta.status, 'added');
    assert.equal(c.base.absentLabel, 'No matching branch');
    assert.equal(c.head.items[0].yes[0].operation.label, 'run(…)');
    assert.equal(c.head.items[0].no.length, 0);
});
test('flow: unchanged earlier guard is not modified by added normal continuation', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean,bad:boolean){if(bad)throw new Error();setup();}',
        'export function f(flag:boolean,bad:boolean){if(bad)throw new Error();setup();if(flag)run();}',
    );
    const gates = gateDeltas(a, b);
    assert.equal(gates.find((d) => d.after?.condition.text === 'bad').status, 'unchanged');
    assert.equal(gates.filter((d) => d.status !== 'unchanged').length, 1);
});
test('flow: removed branch is visible on Before and absent After', () => {
    const { a, b } = fixture('export function f(flag:boolean){if(flag)run();}', 'export function f(flag:boolean){}');
    const c = flowComparison(a, b);
    assert.equal(c.delta.status, 'removed');
    assert.equal(c.head.absentLabel, 'No matching branch');
    assert.ok(c.base.items[0].yes.length);
});
test('flow: body-only operation changes do not disappear with an unchanged condition', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){if(flag)oldCall();}',
        'export function f(flag:boolean){if(flag)newCall();}',
    );
    const c = flowComparison(a, b);
    assert.equal(c.delta.status, 'modified');
    assert.equal(c.base.items[0].yes[0].status, 'removed');
    assert.equal(c.head.items[0].yes[0].status, 'added');
});
test('flow: modified predicate shows both exact expressions', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){if(flag)run();}',
        'export function f(flag:boolean){if(!flag)run();}',
    );
    const c = flowComparison(a, b);
    assert.equal(c.base.items[0].gate.condition.text, 'flag');
    assert.equal(c.head.items[0].gate.condition.text, '!flag');
    assert.equal(c.delta.status, 'modified');
});
test('flow: default-only change keeps branch unchanged while input delta exists', () => {
    const { a, b } = fixture(
        'export function f(useCache=false){if(useCache)return cached();return fresh();}',
        'export function f(useCache=true){if(useCache)return cached();return fresh();}',
    );
    assert.equal(flowComparison(a, b).delta.status, 'unchanged');
    assert.equal(contractDeltas(a, b).filter((d) => d.status === 'modified').length, 1);
});
test('flow: previously unguarded operations are not described as absent', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){run();}',
        'export function f(flag:boolean){if(flag)run();}',
    );
    const c = flowComparison(a, b);
    assert.equal(c.base.items[0].operation.label, 'run(…)');
    assert.match(c.base.absentLabel, /prior operations/);
    assert.equal(c.head.items[0].yes[0].status, 'modified');
});
test('flow: return-call has no normal continuation; false branch can continue', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){if(flag)return oldCall();end();}',
        'export function f(flag:boolean){if(flag)return newCall();end();}',
    );
    const c = flowComparison(a, b);
    assert.equal(c.head.items[0].yes[0].operation.terminal, 'return');
    assert.ok(terminates(c.head.items[0].yes));
    assert.ok(!terminates(c.head.items[0].no));
});
test('flow: both terminal arms exit, including returns of calls', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){if(flag)return a();else throw Error();}',
        'export function f(flag:boolean){if(flag)return b();else throw Error();}',
    );
    const c = flowComparison(a, b);
    assert.ok(terminates(c.head.items));
});
test('flow: nested branch stays nested instead of making its operations unconditional', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean,other:boolean){}',
        'export function f(flag:boolean,other:boolean){if(flag){if(other)run();else skip();done();}}',
    );
    const c = flowComparison(a, b, 'g0');
    const root = c.head.items[0];
    assert.equal(root.yes[0].kind, 'branch');
    assert.equal(root.yes[0].yes[0].operation.label, 'run(…)');
    assert.equal(root.yes[0].no[0].operation.label, 'skip(…)');
    assert.equal(root.yes[1].operation.label, 'done(…)');
});
test('flow: callback bodies are not immediate operations, including synchronous callback APIs', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){}',
        'export function f(flag:boolean){if(flag)[1].map(x=>sideEffect(x));}',
    );
    const c = flowComparison(a, b);
    assert.equal(c.head.items[0].yes.length, 1);
    assert.equal(c.head.items[0].yes[0].operation.callbacks.length, 1);
    assert.match(c.head.items[0].yes[0].operation.label, /map/);
});
test('flow: opaque loops retain unmodeled notice and are not expanded into invented paths', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){}',
        'export function f(flag:boolean){if(flag){for(const x of list)run(x);}}',
    );
    const c = flowComparison(a, b);
    assert.equal(c.head.items[0].yes[0].operation.kind, 'opaque');
    assert.match(c.limits.join(' '), /not expanded/);
});
test('flow: parse errors suppress a plausible-looking graph', () => {
    const { a, b } = fixture('export function f(flag:boolean){}', 'export function f(flag:boolean){if(flag){go(;}}');
    const c = flowComparison(a, b);
    assert.match(c.head.absentLabel, /Syntax errors/);
    assert.equal(c.head.items.length, 0);
});
test('flow: short circuit returns are terminal on both alternatives', () => {
    const { a, b } = fixture(
        'export function f(flag:boolean){return flag || a();}',
        'export function f(flag:boolean){return flag || b();}',
    );
    const c = flowComparison(a, b);
    assert.ok(terminates(c.head.items[0].yes));
    assert.ok(terminates(c.head.items[0].no));
});
