const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parsePatch, validatePatch } = require('../dist/review/patch');
test('patch-only evidence preserves before/after line numbers without fabricating file context', () => {
    const h = parsePatch('@@ -12,2 +12,3 @@ example\n same\n-old\n+new\n+more\n');
    assert.deepEqual(
        h[0].lines.map((l) => [l.kind, l.before, l.after]),
        [
            ['context', 12, 12],
            ['remove', 13, undefined],
            ['add', undefined, 13],
            ['add', undefined, 14],
        ],
    );
});
test('patch evidence binds to both exact revisions', () => {
    const p = { baseRevision: 'a', headRevision: 'b', source: 'fixture', text: '@@ -0,0 +1 @@\n+x\n' };
    assert.equal(validatePatch(p, 'a', 'b')[0].lines.length, 1);
    assert.throws(() => validatePatch(p, 'old', 'b'), /revisions/);
    assert.throws(() => validatePatch(p, 'a', undefined), /revisions/);
});
test('missing, excess, overlapping or malformed hunk lines fail closed', () => {
    for (const text of [
        '@@ -1,2 +1,2 @@\n x\n',
        '@@ -1 +1 @@\n x\n y\n',
        '@@ -1 +1 @@\n x\n@@ -1 +1 @@\n x\n',
        '@@ -0,0 +1 @@\nx\n',
        'Binary files differ',
    ])
        assert.throws(() => parsePatch(text));
});
test('hostile source, no-final-newline, and blank context remain inert patch text', () => {
    const h = parsePatch(
        '@@ -1 +1 @@\n-<script>old</script>\n+<img src=x onerror=alert(1)>\n\\ No newline at end of file\n',
    );
    assert.equal(h[0].lines[1].text, '<img src=x onerror=alert(1)>');
    assert.equal(h[0].lines[2].kind, 'note');
    assert.equal(parsePatch('@@ -1 +1 @@\n \n')[0].lines[0].text, '');
});

test('patch file identity is checked separately from revision identity', () => {
    const p = {
        baseRevision: 'a',
        headRevision: 'b',
        source: 'fixture',
        text: 'diff --git a/x.ts b/x.ts\n@@ -0,0 +1 @@\n+x\n',
    };
    assert.equal(validatePatch(p, 'a', 'b', 'x.ts').length, 1);
    assert.throws(() => validatePatch(p, 'a', 'b', 'y.ts'), /selected artifact/);
});
