const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
function operations(body) {
    const text = `export function f(flag:boolean,frame:unknown,args:unknown[]){if(flag){${body}}}`;
    const s = snapshotFromText({ 'x.ts': text }, 'fixture');
    const d = buildViews(s, s);
    return d.decisions.head.functions['x.ts#function:f'].operations;
}
test('diagram source retains constructor arguments and declaration kind', () => {
    const ops = operations('const motion = new Motion(frame, undefined, {delay: 0});');
    assert.ok(ops.some((o) => o.displayText === 'const motion = new Motion(frame, undefined, {delay: 0})'));
});
test('diagram source uses actual assignment and complete short callback arguments', () => {
    const ops = operations('this.motion = motion; this.cleanup.push(() => motion.destroy());');
    assert.ok(ops.some((o) => o.displayText === 'this.motion = motion;'));
    assert.ok(ops.some((o) => o.displayText === 'this.cleanup.push(() => motion.destroy());' && o.callbacks.length));
    assert.ok(!ops.some((o) => o.displayText === 'motion.destroy()'));
});
test('source labels preserve generic calls, spread, optional calls and string whitespace', () => {
    const body = 'let result = make<Frame>("a  b", ...args); client?.send?.(frame, 0, false);';
    const ops = operations(body);
    assert.ok(ops.some((o) => o.displayText === 'let result = make<Frame>("a  b", ...args)'));
    assert.ok(ops.some((o) => o.displayText === 'client?.send?.(frame, 0, false);'));
});
test('full expression remains available rather than silently truncating large arguments', () => {
    const payload = 'x'.repeat(2000),
        ops = operations(`const result = new Thing("${payload}");`);
    assert.ok(ops.some((o) => o.displayText?.includes(payload)));
});

test('using declarations are not mislabeled as var or const', () => {
    for (const prefix of ['using', 'await using']) {
        const ops = operations(`${prefix} resource = acquire(frame);`);
        assert.ok(ops.some((o) => o.displayText === `${prefix} resource = acquire(frame)`));
    }
});
