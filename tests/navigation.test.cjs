const test = require('node:test'),
    assert = require('node:assert/strict');
const { Journal } = require('../dist/review-viewer/journal');
test('navigation starts empty and rejects invalid capacity', () => {
    assert.throws(() => new Journal(1));
    assert.throws(() => new Journal(2.5));
    assert.throws(() => new Journal().current);
});
test('back and forward retain exact visit payloads', () => {
    const j = new Journal(),
        a = { scroll: 52, site: 1 };
    const first = j.push(a, 'a'),
        second = j.push({ scroll: 5 }, 'b');
    assert(j.canBack);
    assert(!j.canForward);
    assert.strictEqual(j.move(first.id).value, a);
    assert(j.canForward);
    assert.equal(j.distance(second.id), 1);
    assert.equal(j.move(second.id).value.scroll, 5);
});
test('branching drops forward visits instead of following stale investigation', () => {
    const j = new Journal(),
        a = j.push('a', 'a'),
        b = j.push('b', 'b');
    j.move(a.id);
    const c = j.push('c', 'c');
    assert(c.id > b.id);
    assert.equal(j.move(b.id), undefined);
    assert.deepEqual(
        j.entries.map((e) => e.value),
        ['a', 'c'],
    );
});
test('capacity is explicit and old locations are unavailable, never substituted', () => {
    const j = new Journal(3),
        a = j.push('a', 'a');
    for (let i = 0; i < 4; i++) j.push(i, '' + i);
    assert.equal(j.entries.length, 3);
    assert.equal(j.distance(a.id), undefined);
    assert.equal(j.move(a.id), undefined);
    assert.equal(j.current.value, 3);
});
test('duplicate labels do not collapse distinct locations', () => {
    const j = new Journal();
    const a = j.push({ line: 1 }, 'f'),
        b = j.push({ line: 200 }, 'f');
    assert.notEqual(a.id, b.id);
    assert.equal(j.move(a.id).value.line, 1);
});
test('multiple inspection visits can share a stable workspace without changing it', () => {
    const j = new Journal(),
        workspace = { id: 'applyDamage' };
    const a = j.push({ workspace }, 'root');
    j.push({ workspace, peek: 'caller' }, 'caller');
    j.push({ workspace, peek: 'file' }, 'file');
    assert.strictEqual(j.current.value.workspace, workspace);
    j.move(a.id);
    assert(!j.current.value.peek);
});
test('invalid target cannot move history cursor', () => {
    const j = new Journal();
    j.push(1, 'a');
    const before = j.index;
    assert.equal(j.move(999), undefined);
    assert.equal(j.index, before);
    assert.equal(j.current.value, 1);
});
test('distance supports a single return through nested inspection visits', () => {
    const j = new Journal(),
        a = j.push('root', 'root');
    j.push('caller', 'caller');
    j.push('file', 'file');
    assert.equal(j.distance(a.id), -2);
    j.move(a.id);
    assert.equal(j.distance(a.id), 0);
    assert(j.canForward);
});
