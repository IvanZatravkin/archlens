const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');
const { qualityFiles } = require('../scripts/quality.cjs');
const { gate: architecture } = require('../scripts/architecture-gate.cjs');

const project = path.resolve(__dirname, '..');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-quality-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const dir of ['src', 'scripts', 'tests', '.github']) fs.mkdirSync(path.join(root, dir));
    return root;
}

function write(root, name, text) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

function installTools(root) {
    for (const file of [
        'package.json',
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'scripts/quality.cjs',
        '.oxlintrc.json',
        '.oxfmtrc.json',
        'eslint.compat.config.cjs',
        '.oxlintrc.colour.json',
        'scripts/oxlint-eslint-core.cjs',
        'stylelint.config.cjs',
        '.dependency-cruiser.cjs',
        'scripts/architecture-gate.cjs',
        'tsconfig.json',
    ]) {
        fs.copyFileSync(path.join(project, file), path.join(root, file));
    }
    // The colour lint route rejects an empty population, so every fixture carries one clean file in it.
    write(root, 'src/pictures/view.ts', 'export const view = 1;\n');
    fs.symlinkSync(path.join(project, 'node_modules'), path.join(root, 'node_modules'), 'junction');
    fs.cpSync(path.join(project, 'patches'), path.join(root, 'patches'), { recursive: true });
}

function runGateScript(root) {
    const result = spawnSync(process.execPath, ['scripts/architecture-gate.cjs'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 60_000,
    });
    assert.ifError(result.error);
    return { status: result.status, output: stripVTControlCharacters(result.stdout + result.stderr) };
}

function run(root, mode) {
    const result = spawnSync(process.execPath, ['scripts/quality.cjs', mode], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
}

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

for (const [name, file, source] of [
    [
        'analysis-does-not-import-viewers',
        'src/core/check.ts',
        "import type { View } from '../test-viewer/model'; export type X = View;",
    ],
    [
        'analysis-does-not-import-entrypoints',
        'src/core/check.ts',
        "import type { Entry } from '../cli/main'; export type X = Entry;",
    ],
    [
        'analysis-does-not-import-entrypoints',
        'src/diagram/check.ts',
        "import type { Entry } from '../cli/main'; export type X = Entry;",
    ],
    [
        'browser-does-not-import-node',
        'src/test-viewer/check.ts',
        "import type { Stats } from 'node:fs'; export type X = Stats;",
    ],
    [
        'source-imports-resolve',
        'src/core/check.ts',
        "import type { Missing } from './missing'; export type X = Missing;",
    ],
    [
        'source-does-not-import-native-typescript',
        'src/core/check.ts',
        "import { SymbolFlags } from 'typescript/sync'; export const flags = SymbolFlags;",
    ],
]) {
    test(`production architecture command rejects ${name} from ${file} through imports`, (t) => {
        const root = fixture(t);
        installTools(root);
        write(root, 'src/test-viewer/model.ts', 'export interface View { id: string }');
        write(root, 'src/cli/main.ts', 'export interface Entry { id: string }');
        write(root, file, source);
        const result = spawnSync('pnpm', ['run', 'lint:architecture'], {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
        });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        const output = stripVTControlCharacters(result.stdout + result.stderr);
        assert.ok(output.includes(`${name}: ${file} ->`), output);
        const rule = architecture.rules.find((entry) => entry.id === name);
        assert.ok(rule.why && rule.how, `Rule ${name} must explain the boundary and remedy`);
        assert.ok(output.includes(`  ${rule.why}\n  ${rule.how}`), output);
    });
}

test('architecture retains inline type imports throughout the type tree', (t) => {
    const root = fixture(t);
    installTools(root);
    const forms = {
        alias: 'export type X = IMPORT.X;',
        generic: 'export type X = Promise<IMPORT.X>;',
        nested: 'export type X = { value: IMPORT.X; label: "import(\'./phantom\')" };',
        tuple: 'export type X = [IMPORT.X | string, number];',
        constraint: 'export type X<T extends IMPORT.X> = T;',
        default: 'export type X<T = IMPORT.X> = T;',
        function: 'export type X = () => IMPORT.X;',
        query: 'export type X = typeof IMPORT;',
        mapped: 'export type X = { [P in keyof IMPORT.X]: string };',
        annotation: 'export const x: IMPORT.X = null!;',
    };
    for (const [name, source] of Object.entries(forms))
        write(root, `src/core/${name}.ts`, source.replaceAll('IMPORT', `import('./missing-${name}')`));
    const gate = spawnSync('pnpm', ['run', 'lint:architecture'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
    });
    assert.ifError(gate.error);
    assert.notEqual(gate.status, 0);
    const graph = architectureGraph(root);
    for (const name of Object.keys(forms)) {
        assert.ok(
            gate.stdout.includes(
                `source-imports-resolve: src/core/${name}.ts -> unresolved-import: import './missing-${name}'`,
            ),
            gate.stdout,
        );
        const module = graph.modules.find((m) => m.source === `src/core/${name}.ts`);
        assert.deepEqual(
            module.dependencies.map((d) => d.module),
            [`./missing-${name}`],
        );
        assert.equal(module.dependencies[0].couldNotResolve, true);
        assert.ok(
            graph.summary.violations.some((v) => v.from === module.source && v.rule.name === 'source-imports-resolve'),
        );
    }
});

test('interface signature generic dependencies cannot bypass the analysis boundary', (t) => {
    const root = fixture(t);
    installTools(root);
    fs.copyFileSync(path.join(project, 'tsconfig.json'), path.join(root, 'tsconfig.json'));
    write(root, 'src/test-viewer/model.ts', 'export interface View { id: string }');
    const signatures = { method: 'f', call: '', construct: 'new' };
    const forms = [];
    for (const [name, signature] of Object.entries(signatures)) {
        for (const relation of ['extends', '=']) {
            const file = `src/core/${name}-${relation === '=' ? 'default' : 'constraint'}.ts`;
            forms.push(file);
            write(
                root,
                file,
                `export interface X { ${signature}<T ${relation} import('../test-viewer/model').View>(): T; }`,
            );
        }
    }
    const lint = run(root, 'lint');
    assert.equal(lint.status, 0, lint.output);
    const typecheck = spawnSync('pnpm', ['run', 'typecheck'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(typecheck.error);
    assert.equal(typecheck.status, 0, typecheck.stdout + typecheck.stderr);
    const graph = architectureGraph(root);
    for (const file of forms) {
        const module = graph.modules.find((m) => m.source === file);
        assert.deepEqual(
            module.dependencies.map((d) => ({ module: d.module, resolved: d.resolved, missing: d.couldNotResolve })),
            [{ module: '../test-viewer/model', resolved: 'src/test-viewer/model.ts', missing: false }],
        );
        assert.ok(module.dependencies[0].dependencyTypes.includes('type-import'));
        assert.ok(
            graph.summary.violations.some((v) => v.from === file && v.rule.name === 'analysis-does-not-import-viewers'),
        );
    }
    const gate = spawnSync('pnpm', ['run', 'lint:architecture'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(gate.error);
    assert.notEqual(gate.status, 0);
    for (const file of forms) {
        assert.ok(
            gate.stdout.includes(`analysis-does-not-import-viewers: ${file} -> src/test-viewer/model.ts`),
            gate.stdout,
        );
    }
});

test('a valid triple-slash types dependency cannot bypass the analysis boundary', (t) => {
    const root = fixture(t);
    installTools(root);
    fs.copyFileSync(path.join(project, 'tsconfig.json'), path.join(root, 'tsconfig.json'));
    write(
        root,
        'src/core/check.ts',
        '/// <reference types="../test-viewer/model" />\nexport const view: View = { id: "ok" };\n',
    );
    write(root, 'src/test-viewer/model.d.ts', 'declare global { interface View { id: string; } }\nexport {};\n');
    const lint = run(root, 'lint');
    assert.equal(lint.status, 0, lint.output);
    const typecheck = spawnSync('pnpm', ['run', 'typecheck'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(typecheck.error);
    assert.equal(typecheck.status, 0, typecheck.stdout + typecheck.stderr);
    const gate = spawnSync('pnpm', ['run', 'lint:architecture'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(gate.error);
    assert.notEqual(gate.status, 0);
    assert.match(
        gate.stdout,
        /source-imports-resolve: src\/core\/check.ts -> not-collected: Triple-slash reference '..\/test-viewer\/model'/,
    );
    assert.ok(
        architectureGraph(root).summary.violations.some(
            (v) =>
                v.rule.name === 'analysis-does-not-import-viewers' &&
                v.from === 'src/core/check.ts' &&
                v.to === 'src/test-viewer/model.d.ts',
        ),
    );
});

test('architecture preserves directive families and ignores ordinary or nonleading comments', (t) => {
    const root = fixture(t);
    installTools(root);
    const source =
        '/// <ReFeReNcE preserve="true" TYPES = \'./types\' />\n' +
        '/// <reference path="./file.d.ts" />\n' +
        '/// <amd-dependency name="amd" path="./amd" />\n' +
        '/// <reference lib="es2022" path="./library-ignored" />\n' +
        '/// <reference no-default-lib="true" types="./no-lib-ignored" />\n' +
        '/// <amd-module name="./module-name-ignored" />\n' +
        '/// <reference types="./unclosed-ignored"\n' +
        '/* /// <reference types="./block-ignored" /> */\n' +
        'export const text = `/// <reference types="./literal-ignored" />`;\n' +
        '/// <reference types="./nonleading-ignored" />\n';
    write(root, 'src/core/check.ts', '\ufeff/* license */\n' + source);
    write(root, 'src/core/shebang.ts', '#!/usr/bin/env node\n/* license */\n' + source);
    for (const name of ['types', 'file', 'amd']) write(root, `src/core/${name}.d.ts`, 'export interface X {}');
    const graph = architectureGraph(root);
    assert.deepEqual(graph.summary.violations, []);
    for (const file of ['check', 'shebang']) {
        const module = graph.modules.find((m) => m.source === `src/core/${file}.ts`);
        assert.deepEqual(module.dependencies.map((d) => d.module).sort(), ['./amd', './file.d.ts', './types']);
        for (const [specifier, kind] of [
            ['./types', 'type-reference'],
            ['./file.d.ts', 'file-reference'],
            ['./amd', 'amd-dependency'],
        ]) {
            const dependency = module.dependencies.find((d) => d.module === specifier);
            assert.equal(dependency.couldNotResolve, false);
            assert.equal(dependency.moduleSystem, 'tsd');
            assert.ok(dependency.dependencyTypes.includes('triple-slash-directive'));
            assert.ok(dependency.dependencyTypes.includes(`triple-slash-${kind}`));
        }
    }
});

test('architecture checks imports declared inside ambient modules', (t) => {
    const root = fixture(t);
    installTools(root);
    write(
        root,
        'src/core/check.ts',
        'declare module "external" { import type { View } from "../test-viewer/model"; export type X = View; }',
    );
    write(root, 'src/test-viewer/model.d.ts', 'export interface View { id: string }');
    assert.ok(
        architectureGraph(root).summary.violations.some(
            (v) =>
                v.rule.name === 'analysis-does-not-import-viewers' &&
                v.from === 'src/core/check.ts' &&
                v.to === 'src/test-viewer/model.d.ts',
        ),
    );
    fs.renameSync(path.join(root, 'src/test-viewer/model.d.ts'), path.join(root, 'src/test-viewer/model.ts'));
    const gate = spawnSync('pnpm', ['run', 'lint:architecture'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(gate.error);
    assert.notEqual(gate.status, 0);
    assert.match(gate.stdout, /^analysis-does-not-import-viewers: src\/core\/check.ts -> src\/test-viewer\/model.ts$/m);
});

test('check:context reports exactly the missing, oversized and out-of-sync context files', (t) => {
    const root = fixture(t);
    const goal = 'Agents use ArchLens to write explanations; diffs are one input.';
    const check = () => {
        const result = spawnSync(process.execPath, [path.join(project, 'scripts/check-context.cjs'), root], {
            encoding: 'utf8',
            timeout: 30_000,
        });
        assert.ifError(result.error);
        return { status: result.status, lines: result.stdout.trim().split('\n') };
    };
    assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: root }).status, 0);
    write(root, 'package.json', JSON.stringify({ description: goal }));
    write(root, 'README.md', `# A\n\n**${goal}** Other prose.\n`);
    write(root, 'docs/project-map/local-source-review.yaml', `description: '${goal} Other prose.'\n`);
    write(root, 'src/CLAUDE.md', '# src\n');
    write(root, 'src/area/CLAUDE.md', 'x'.repeat(2000));
    assert.equal(check().status, 0);

    write(root, 'src/area/CLAUDE.md', 'x'.repeat(2001));
    write(root, 'src/bare/a.ts', 'export const a = 1;\n');
    write(root, 'src/folder/a.ts', 'export const a = 1;\n');
    fs.mkdirSync(path.join(root, 'src/folder/CLAUDE.md'));
    write(root, 'README.md', `# A\n\n**${goal} And more.**\n`);
    const drifted = check();
    assert.equal(drifted.status, 1);
    assert.deepEqual(drifted.lines, [
        'src/area/CLAUDE.md: 2001 bytes, cap 2000. Cut detail the code already shows.',
        'src/bare/CLAUDE.md: missing. Summarise this folder (see src/CLAUDE.md).',
        'src/folder/CLAUDE.md: missing. Summarise this folder (see src/CLAUDE.md).',
        'README.md: its goal text must be the package.json "description" sentence, exactly.',
    ]);

    write(root, 'package.json', JSON.stringify({ description: 'Agents use ArchLens to write explanations' }));
    assert.deepEqual(
        check()
            .lines.filter((line) => line.includes('goal text'))
            .map((line) => line.split(':')[0]),
        ['README.md', 'docs/project-map/local-source-review.yaml'],
    );
});

// Independent SWC oracle for the source forms and resolved paths it can enumerate.
function architectureGraph(root) {
    const result = spawnSync(
        process.execPath,
        [
            path.join(project, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs'),
            'src',
            '--config',
            '.dependency-cruiser.cjs',
            '--output-type',
            'json',
        ],
        {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
            maxBuffer: 4 * 1024 * 1024,
        },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const graph = JSON.parse(result.stdout);
    assert.equal(graph.summary.optionsUsed.parser, 'swc');
    return graph;
}

test('the engine gate follows boundaries through intermediate modules', (t) => {
    const root = fixture(t);
    installTools(root);
    write(root, 'src/test-viewer/model.ts', 'export interface View { id: string }');
    write(root, 'src/server/relay.ts', "export type { View } from '../test-viewer/model';\n");
    write(root, 'src/core/check.ts', "import type { View } from '../server/relay';\nexport type X = View;\n");
    const gate = runGateScript(root);
    assert.notEqual(gate.status, 0);
    assert.match(
        gate.output,
        /^analysis-does-not-import-viewers: src\/core\/check\.ts -> src\/server\/relay\.ts -> src\/test-viewer\/model\.ts$/m,
    );
});

test('runtime import cycles report their closed chain, and type-only or acyclic imports are not cycles', (t) => {
    const root = fixture(t);
    installTools(root);
    write(root, 'src/cycle/a.ts', "import './b';\nexport const a = 1;\n");
    write(root, 'src/cycle/b.ts', "export { value } from './c';\n");
    write(root, 'src/cycle/c.ts', "import './a';\nexport const value = 2;\n");
    write(root, 'src/cycle/self.ts', "import './self';\nexport const self = 3;\n");
    write(root, 'src/types/left.ts', "import type { Right } from './right';\nexport interface Left { right: Right }\n");
    write(root, 'src/types/right.ts', "import type { Left } from './left';\nexport interface Right { left: Left }\n");
    write(root, 'src/types/user.ts', "import './left';\nexport const user = 4;\n");
    const gate = runGateScript(root);
    assert.notEqual(gate.status, 0);
    assert.match(
        gate.output,
        /^no-runtime-import-cycles: src\/cycle\/a\.ts -> src\/cycle\/b\.ts -> src\/cycle\/c\.ts -> src\/cycle\/a\.ts$/m,
    );
    assert.match(gate.output, /^no-runtime-import-cycles: src\/cycle\/self\.ts -> src\/cycle\/self\.ts$/m);
    assert.doesNotMatch(gate.output, /^no-runtime-import-cycles: src\/types\//m);
});

test('folder blueprint reports exactly the loose, test, declaration and summary-only paths', (t) => {
    const root = fixture(t);
    installTools(root);
    write(root, 'src/loose.ts', 'export const loose = 1;\n');
    write(root, 'src/docs-only/CLAUDE.md', '# docs-only\n');
    write(root, 'src/normal/assemble.ts', 'export const assemble = 1;\n');
    write(root, 'src/normal/stray.test.ts', 'export const stray = 1;\n');
    write(root, 'src/normal/detail/read.ts', 'export const read = 1;\n');
    write(root, 'src/normal/detail/data.txt', 'data\n');
    write(root, 'src/normal/detail/ambient.d.ts', "import 'node:fs';\n");
    const gate = runGateScript(root);
    assert.notEqual(gate.status, 0);
    assert.deepEqual(gate.output.match(/^folder-blueprint: .*$/gm).sort(), [
        'folder-blueprint: src/docs-only/CLAUDE.md -> src/docs-only has no entry source file',
        'folder-blueprint: src/loose.ts -> source file directly in src/',
        'folder-blueprint: src/normal/detail/ambient.d.ts -> declaration file under src/',
        'folder-blueprint: src/normal/stray.test.ts -> test or spec module under src/',
    ]);
});

test('lint:architecture rejects unexported package subpaths, forbidden tool and file access, and empty targets', (t) => {
    const root = fixture(t);
    installTools(root);
    // Meet every rule's real population floor so the clean command must pass before each mutation.
    for (let i = 0; i < 125; i++) write(root, `src/pictures/source${i}.ts`, 'export {};');
    for (let i = 0; i < 25; i++) write(root, `src/viewer/source${i}.js`, 'export {};');
    for (const name of ['assemble', 'build', 'anchors']) write(root, `src/review/${name}.ts`, 'export {};');
    for (const name of ['capture-kit', 'agent-eval']) write(root, `tools/${name}/index.cjs`, 'module.exports = {};');
    write(root, 'src/cli/main.ts', 'export {};');
    for (const file of [
        'src/core/data.json',
        'src/viewer/model.json',
        'src/cli/model.json',
        'tools/capture-kit/package.json',
        'tools/agent-eval/package.json',
    ])
        write(root, file, '{}');
    write(root, 'src/core/control.ts', "import 'arch-engine/engine'; export const data = require('./data.json');");
    const lintArchitecture = () => {
        const result = spawnSync('pnpm', ['run', 'lint:architecture'], {
            cwd: root,
            encoding: 'utf8',
            timeout: 60_000,
        });
        assert.ifError(result.error);
        return result;
    };
    const clean = lintArchitecture();
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.deepEqual(architectureGraph(root).summary.violations, []);
    const boundaries = {
        'src/core/viewer.ts': "export const model = require('../viewer/model.json');",
        'src/core/entry.ts': "export const model = require('../cli/model.json');",
        'src/core/capture.ts': "export const model = require('../../tools/capture-kit/package.json');",
        'src/core/eval.ts': "export const model = require('../../tools/agent-eval/package.json');",
        'src/pictures/load.mjs':
            "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const fs = require('node:fs');",
        'src/pictures/load.ts':
            "import { createRequire } from 'node:module'; export function load() { const require = createRequire(__filename); return require('node:fs'); }",
        'src/core/absolute.ts': "export const missing = require('/no-such-file.js');",
    };
    for (const [file, source] of Object.entries(boundaries)) write(root, file, source);
    const violations = [
        'analysis-does-not-import-entrypoints: src/core/entry.ts -> src/cli/model.json',
        'analysis-does-not-import-viewers: src/core/viewer.ts -> src/viewer/model.json',
        'facts-do-not-read-files: src/pictures/load.mjs -> fs',
        'facts-do-not-read-files: src/pictures/load.ts -> fs',
        'source-does-not-import-agent-eval: src/core/eval.ts -> tools/agent-eval/package.json',
        'source-does-not-import-capture-kit: src/core/capture.ts -> tools/capture-kit/package.json',
        'source-imports-resolve: src/core/absolute.ts -> /no-such-file.js',
    ];
    assert.deepEqual(
        architectureGraph(root)
            .summary.violations.map((v) => `${v.rule.name}: ${v.from} -> ${v.to}`)
            .sort(),
        violations,
    );
    const blocked = lintArchitecture();
    assert.notEqual(blocked.status, 0);
    for (const violation of violations) {
        const expected = violation
            .replace(' -> fs', ' -> node:fs')
            .replace(' -> /no-such-file.js', " -> unresolved-import: import '/no-such-file.js' did not resolve");
        assert.ok(blocked.stdout.split('\n').includes(expected), blocked.stdout);
    }
    for (const file of Object.keys(boundaries)) fs.unlinkSync(path.join(root, file));
    const planted = {
        'src/core/script.js': "require('arch-engine/in-js');\n",
        'src/core/required.ts': "export const value = require('arch-engine/in-require');\n",
        'src/viewer/page.ts': "import 'arch-engine/in-viewer';\n",
        'src/core/amd.ts': '/// <amd-dependency path="arch-engine/in-amd" />\nexport {};\n',
        'src/core/ambient.ts':
            'declare module "external" { import type { X } from "arch-engine/in-ambient"; export type Y = X; }\n',
    };
    for (const [file, source] of Object.entries(planted)) write(root, file, source);
    const failed = lintArchitecture();
    assert.notEqual(failed.status, 0);
    for (const [file, source] of Object.entries(planted)) {
        const kind = file.endsWith('amd.ts') ? 'not-collected' : 'unresolved-import';
        const specifier = source.match(/arch-engine\/[\w-]+/)[0];
        assert.ok(
            failed.stdout
                .split('\n')
                .some(
                    (line) =>
                        line.startsWith(`source-imports-resolve: ${file} -> ${kind}:`) && line.includes(specifier),
                ),
            failed.stdout,
        );
    }
    assert.deepEqual(
        architectureGraph(root)
            .summary.violations.map((v) => `${v.rule.name}: ${v.from} -> ${v.to}`)
            .sort(),
        [
            'source-imports-resolve: src/core/ambient.ts -> arch-engine/in-ambient',
            'source-imports-resolve: src/core/amd.ts -> arch-engine/in-amd',
            'source-imports-resolve: src/core/required.ts -> arch-engine/in-require',
            'source-imports-resolve: src/core/script.js -> arch-engine/in-js',
            'source-imports-resolve: src/viewer/page.ts -> arch-engine/in-viewer',
        ],
    );
    for (const file of Object.keys(planted)) fs.unlinkSync(path.join(root, file));
    write(root, 'src/core/control.ts', "import '../../tools/capture-kit/index.cjs';");
    write(root, 'src/pictures/view.ts', "import type { Stats } from 'node:fs';");
    write(root, 'src/review/build.ts', "import 'node:child_process';");
    const forbidden = lintArchitecture();
    assert.notEqual(forbidden.status, 0);
    assert.match(
        forbidden.stdout,
        /^source-does-not-import-capture-kit: src\/core\/control.ts -> tools\/capture-kit\/index.cjs$/m,
    );
    assert.match(forbidden.stdout, /^facts-do-not-read-files: src\/pictures\/view.ts -> node:fs$/m);
    assert.match(forbidden.stdout, /^facts-do-not-read-files: src\/review\/build.ts -> node:child_process$/m);
    for (const file of ['src/core/control.ts', 'src/pictures/view.ts', 'src/review/build.ts'])
        write(root, file, 'export {};');
    fs.unlinkSync(path.join(root, 'tools/capture-kit/index.cjs'));
    const empty = lintArchitecture();
    assert.notEqual(empty.status, 0);
    assert.match(empty.stdout, /^FAIL source-does-not-import-capture-kit: empty-target$/m);
});

test('architecture reaches every source and resolves arch-engine exports without native TypeScript imports', () => {
    const graph = architectureGraph(project);
    assert.deepEqual(graph.summary.violations, []);
    const sources = fs
        .readdirSync(path.join(project, 'src'), { recursive: true })
        .filter((file) => /\.(ts|js)$/.test(file))
        .map((file) => `src/${file.split(path.sep).join('/')}`)
        .sort();
    assert.deepEqual(
        graph.modules
            .filter((m) => m.source.startsWith('src/'))
            .map((m) => m.source)
            .sort(),
        sources,
    );
    const contract = graph.modules.find((m) => m.source === 'src/core/engine-contract.ts');
    assert.ok(contract, 'Expected src/core/engine-contract.ts in architecture graph');
    const engineManifest = path.join(project, 'node_modules', 'arch-engine', 'package.json');
    const engineExports = JSON.parse(fs.readFileSync(engineManifest, 'utf8')).exports;
    for (const subpath of ['engine', 'querying', 'snapshot']) {
        const dependency = contract.dependencies.find((d) => d.module === `arch-engine/${subpath}`);
        assert.ok(dependency, `Missing arch-engine/${subpath} dependency in src/core/engine-contract.ts`);
        assert.equal(dependency.couldNotResolve, false);
        const exportEntry = engineExports[`./${subpath}`];
        const target = typeof exportEntry === 'string' ? exportEntry : exportEntry.types;
        assert.equal(
            fs.realpathSync(path.resolve(project, dependency.resolved)),
            fs.realpathSync(path.resolve(path.dirname(engineManifest), target)),
        );
    }
    const runtimeCompilerImports = graph.modules.flatMap((module) =>
        module.dependencies
            .filter((dependency) => /^typescript(?:\/|$)/.test(dependency.module))
            .map((dependency) => `${module.source} -> ${dependency.module}`),
    );
    assert.deepEqual(runtimeCompilerImports, []);
    const manifest = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'));
    assert.equal(manifest.dependencies.typescript, undefined);
    assert.ok(manifest.devDependencies.typescript);
    assert.ok(graph.modules.some((m) => m.dependencies.some((d) => d.dependencyTypes.includes('type-only'))));
});
