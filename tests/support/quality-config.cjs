'use strict';

function registerPopulationTests(test, context) {
    const { assert, fs, path, qualityFiles, fixture, write } = context;

    test('quality population includes newly authored files and excludes fixtures, outputs and private state', (t) => {
        const root = fixture(t);
        for (const file of [
            'src/deep/source.ts',
            'src/viewer/app.js',
            'scripts/new.cjs',
            'tests/new.cjs',
            'config.cjs',
            '.oxlintrc.json',
            'package.json',
            'pnpm-workspace.yaml',
            '.github/workflows/new.yml',
            'examples/fixture.ts',
            'dist/generated.js',
            '.cache/probe.cjs',
            '.agent-state/plans/task.json',
            'pnpm-lock.yaml',
            'src/style.css',
            'src/viewer/style.css',
            'src/atlas-viewer/style.css',
            'scripts/browser.py',
        ])
            write(root, file, '');
        const lint = ['config.cjs', 'scripts/new.cjs', 'src/deep/source.ts', 'src/viewer/app.js', 'tests/new.cjs'];
        assert.deepEqual(qualityFiles(root, 'lint'), lint);
        assert.deepEqual(
            qualityFiles(root, 'format'),
            [
                ...lint,
                '.oxlintrc.json',
                'package.json',
                'pnpm-workspace.yaml',
                '.github/workflows/new.yml',
                'src/style.css',
            ].sort(),
        );
        fs.rmSync(root, { recursive: true });
        for (const directory of ['', 'src', 'scripts', 'tests', '.github'])
            fs.mkdirSync(path.join(root, directory), { recursive: true });
        for (const kind of ['lint', 'format']) assert.throws(() => qualityFiles(root, kind), /Empty/);
    });
}

function registerNativeLintTests(test, context) {
    const { assert, fixture, installTools, write, run } = context;

    test('native lint applies correctness rules to TS, scripts, tests and the legacy viewer with scoped globals', (t) => {
        const root = fixture(t);
        installTools(root);
        write(root, 'src/check.ts', 'export function f() { new Array(); 1; }');
        write(root, 'scripts/check.cjs', 'unknownScript();');
        write(root, 'tests/check.cjs', 'window.alert("host");');
        write(root, 'src/viewer/app.js', 'window.alert(process.platform);');
        const bad = run(root, 'lint');
        assert.notEqual(bad.status, 0, bad.output);
        for (const rule of ['no-array-constructor', 'no-unused-expressions', 'no-undef'])
            assert.match(bad.output, new RegExp(rule));
        assert.match(bad.output, /scripts[\\/]check.cjs/);
        assert.match(bad.output, /tests[\\/]check.cjs/);
        write(root, 'src/check.ts', 'export const value: any = 1; const _unused = 2;');
        write(root, 'scripts/check.cjs', 'module.exports = process.platform;');
        write(root, 'tests/check.cjs', 'module.exports = require("node:fs");');
        const good = run(root, 'lint');
        assert.equal(good.status, 0, good.output);
        assert.match(good.output, /no-unused-vars/);
    });
}

function registerResidualLintTests(test, context) {
    const { assert, fixture, installTools, write, run } = context;

    test('the residual JS lint route rejects forms the native parser accepts', (t) => {
        const root = fixture(t);
        installTools(root);
        // Isolate the residual duplicate-argument rule from native no-redeclare.
        write(
            root,
            'tests/sloppy.cjs',
            '// oxlint-disable-next-line no-redeclare\nmodule.exports = function(a, a) { return 010; };',
        );
        const result = run(root, 'lint');
        assert.notEqual(result.status, 0, result.output);
        assert.match(result.output, /no-dupe-args/);
        assert.match(result.output, /no-octal/);
    });
}

function registerColourLintTests(test, context) {
    const { assert, fs, path, fixture, installTools, write, run } = context;

    test('the colour lint route rejects colour literals and named sink colours across src/ except the legacy viewers', (t) => {
        const root = fixture(t);
        installTools(root);
        write(
            root,
            'src/pictures/planted.ts',
            "export const hex = '#e0482d';\nexport const fn = `rgb(${1}, 2, 3)`;\n" +
                'export function paint(el: { setAttribute(n: string, v: string): void }): void {\n' +
                "    el.setAttribute('fill', 'red');\n    el.setAttribute('stroke', 'currentColor');\n}\n" +
                "export const shape = { fill: 'navy', stroke: 'none' };\n",
        );
        write(root, 'src/visual-language/tokens.ts', "export const light = { ink: '#1b1f24' };\n");
        write(root, 'src/visual-language/extra.ts', "export const ink = '#123456';\n");
        write(root, 'src/core/outside.ts', "export const legacy = '#123456';\n");
        write(root, 'src/workspace-viewer/runtime-flow.ts', "export const heat = '#d6362b';\n");
        write(root, 'src/workspace-viewer/sibling.ts', "export const legacy = '#123456';\n");
        write(root, 'src/viewer/legacy.ts', "export const legacy = '#123456';\n");
        write(root, 'src/atlas-viewer/map.ts', "export const legacy = '#123456';\n");
        write(root, 'src/atlas-viewer/style.css', '.legacy { color: #123456; }\n');
        const bad = run(root, 'lint');
        assert.notEqual(bad.status, 0, bad.output);
        const lines = [...bad.output.matchAll(/planted\.ts:(\d+):\d+[\]:]/g)].map((m) => Number(m[1]));
        assert.deepEqual(lines, [1, 2, 4, 7]);
        assert.match(bad.output, /extra\.ts:1:\d+[\]:]/);
        assert.match(bad.output, /runtime-flow\.ts:1:\d+[\]:]/);
        assert.match(bad.output, /outside\.ts:1:\d+[\]:]/);
        assert.match(bad.output, /sibling\.ts:1:\d+[\]:]/);
        assert.doesNotMatch(bad.output, /tokens\.ts:|legacy\.ts:|atlas-viewer/);
        fs.rmSync(path.join(root, 'src/pictures/planted.ts'));
        fs.rmSync(path.join(root, 'src/visual-language/extra.ts'));
        fs.rmSync(path.join(root, 'src/workspace-viewer/runtime-flow.ts'));
        fs.rmSync(path.join(root, 'src/core/outside.ts'));
        fs.rmSync(path.join(root, 'src/workspace-viewer/sibling.ts'));
        write(root, 'src/pictures/planted.css', '.planted { color: #e0482d; fill: red; background: rgb(1, 2, 3); }\n');
        const css = run(root, 'lint');
        assert.notEqual(css.status, 0, css.output);
        for (const rule of ['color-no-hex', 'color-named', 'function-disallowed-list'])
            assert.match(css.output, new RegExp(rule));
        assert.doesNotMatch(css.output, /atlas-viewer/);
    });
}

function registerFormatTests(test, context) {
    const { assert, fs, path, fixture, installTools, write, run } = context;

    test('format check rejects authored drift and format writes only its population', (t) => {
        const root = fixture(t);
        installTools(root);
        write(root, 'pnpm-workspace.yaml', 'packages:\n    - .\n');
        write(root, 'src/check.ts', 'export const value={ok:true};');
        const privateFile = '.agent-state/plans/task.json';
        write(root, privateFile, '{"private":true}');
        const bad = run(root, 'format:check');
        assert.notEqual(bad.status, 0, bad.output);
        assert.match(bad.output, /src[\\/]check.ts/);
        const formatted = run(root, 'format');
        assert.equal(formatted.status, 0, formatted.output);
        assert.equal(fs.readFileSync(path.join(root, 'src/check.ts'), 'utf8'), 'export const value = { ok: true };\n');
        assert.equal(fs.readFileSync(path.join(root, privateFile), 'utf8'), '{"private":true}');
        const good = run(root, 'format:check');
        assert.equal(good.status, 0, good.output);
    });
}

function registerPythonLintTests(test, context) {
    const { assert, fixture, installTools, write, run } = context;

    test('python lint rejects undefined names in scripts including nested closures and accepts defined names', (t) => {
        const root = fixture(t);
        installTools(root);
        write(root, 'src/check.ts', 'export const ok = 1;\n');
        write(
            root,
            'scripts/check.py',
            'def outer(a):\n    def inner():\n        return a + missing_var\n    return inner\n',
        );
        const bad = run(root, 'lint');
        assert.notEqual(bad.status, 0, bad.output);
        assert.match(bad.output, /scripts\/check\.py:3:\d+: undefined name 'missing_var'/);
        write(
            root,
            'scripts/check.py',
            'def outer(a, missing_var):\n    def inner():\n        return a + missing_var\n    return inner\n',
        );
        const good = run(root, 'lint');
        assert.equal(good.status, 0, good.output);
    });
}

module.exports = function registerQualityConfigTests(test, context) {
    registerPopulationTests(test, context);
    registerNativeLintTests(test, context);
    registerResidualLintTests(test, context);
    registerColourLintTests(test, context);
    registerPythonLintTests(test, context);
    registerFormatTests(test, context);
};
