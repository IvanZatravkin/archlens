const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { buildBrowser } = require('../scripts/browser-build.cjs');
const { tokenCss } = require('../dist/visual-language/tokens');

test('browser builder executes local source modules and preserves complete prior output on invalid inputs', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-browser-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const dir of ['src/shared', 'src/test-viewer', 'src/extra-viewer']) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.writeFileSync(
        path.join(root, 'src/test-viewer/app.ts'),
        "import value from '../shared'; const answer: number = value.answer; globalThis.answer = answer; globalThis.lazy = import('../shared/index.js').then(m => m.default.answer); globalThis.text = '</script><!--';",
    );
    fs.writeFileSync(path.join(root, 'src/shared/index.js'), 'exports.answer = 42;');
    fs.writeFileSync(path.join(root, 'src/test-viewer/shell.html'), '<main>offline</main>');
    fs.writeFileSync(path.join(root, 'src/test-viewer/style.css'), 'a { color: red; }');
    fs.writeFileSync(path.join(root, 'src/extra-viewer/style.css'), 'a { color: blue; }');
    await buildBrowser(root, 'test-viewer', ['extra-viewer']);
    const context = {};
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dist/test-viewer/bundle.js'), 'utf8'), context);
    assert.equal(context.answer, 42);
    assert.equal(await context.lazy, 42);
    assert.equal(context.text, '</script><!--');
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'dist/test-viewer/bundle.js'), 'utf8'), /<\/script/i);
    assert.equal(fs.readFileSync(path.join(root, 'dist/test-viewer/shell.html'), 'utf8'), '<main>offline</main>');
    assert.equal(
        fs.readFileSync(path.join(root, 'dist/test-viewer/style.css'), 'utf8'),
        `${tokenCss()}\na { color: red; }\na { color: blue; }`,
    );

    const outputs = ['bundle.js', 'shell.html', 'style.css'];
    const readOutputs = () => outputs.map((name) => fs.readFileSync(path.join(root, 'dist/test-viewer', name), 'utf8'));
    const good = readOutputs();
    fs.writeFileSync(path.join(root, 'outside.js'), 'exports.answer = 99;');
    fs.symlinkSync(path.join(root, 'outside.js'), path.join(root, 'src/link.js'));
    for (const [source, message] of [
        ["require('node:fs')", /External browser import forbidden/],
        ["require('../../outside')", /Bundle escaped src/],
        ["require('../link')", /Bundle escaped src/],
        ["require('./missing')", /Could not resolve/],
        ['const name = globalThis.moduleName; require(name)', /Nonliteral browser module load/],
        ['const name = globalThis.moduleName; import(name)', /Nonliteral browser module load/],
        ['const load = require; load(globalThis.moduleName)', /Indirect browser require/],
        ['const = ;', /Expected|Unexpected|Parse error/],
    ]) {
        fs.writeFileSync(path.join(root, 'src/test-viewer/app.ts'), source);
        await assert.rejects(buildBrowser(root, 'test-viewer'), message);
        assert.deepEqual(readOutputs(), good);
    }
    fs.writeFileSync(path.join(root, 'src/test-viewer/app.ts'), 'globalThis.answer = 99;');
    for (const file of ['shell.html', 'style.css']) {
        const input = path.join(root, 'src/test-viewer', file);
        const bytes = fs.readFileSync(input);
        fs.unlinkSync(input);
        await assert.rejects(buildBrowser(root, 'test-viewer'), /ENOENT/);
        assert.deepEqual(readOutputs(), good);
        fs.writeFileSync(input, bytes);
    }
    fs.mkdirSync(path.join(root, 'node_modules/diff'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules/diff/package.json'), '{"main":"index.js"}');
    fs.writeFileSync(path.join(root, 'node_modules/diff/index.js'), 'exports.answer = 7;');
    fs.writeFileSync(path.join(root, 'src/test-viewer/app.ts'), "globalThis.answer = require('diff').answer;");
    await buildBrowser(root, 'test-viewer');
    const bundled = {};
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dist/test-viewer/bundle.js'), 'utf8'), bundled);
    assert.equal(bundled.answer, 7);
    fs.writeFileSync(
        path.join(root, 'node_modules/diff/index.js'),
        'const load = require; exports.answer = load("x");',
    );
    await assert.rejects(buildBrowser(root, 'test-viewer'), /Indirect browser require/);
});
