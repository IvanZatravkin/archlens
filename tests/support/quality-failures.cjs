'use strict';

function registerProductionImportCases(test, context) {
    const { assert, fixture, installTools, write, spawnSync, stripVTControlCharacters, architecture } = context;

    for (const [name, file, source, extra] of [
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
            "import { SymbolFlags } from 'typescript/sync'; import type { Node } from 'typescript7/ast'; import type { Project } from 'ts-morph/package.json'; export type X = [typeof SymbolFlags, Node, Project];",
            [
                'source-does-not-import-native-typescript: src/core/check.ts -> typescript\n',
                'source-does-not-import-native-typescript: src/core/check.ts -> typescript7\n',
                'source-does-not-import-native-typescript: src/core/check.ts -> ts-morph\n',
            ],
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
            for (const expected of extra ?? []) assert.ok(output.includes(expected), output);
            const rule = architecture.rules.find((entry) => entry.id === name);
            assert.ok(rule.why && rule.how, `Rule ${name} must explain the boundary and remedy`);
            assert.ok(output.includes(`  ${rule.why}\n  ${rule.how}`), output);
        });
    }
}

function registerInlineTypeCases(test, context) {
    const { assert, fixture, installTools, write, spawnSync, architectureGraph } = context;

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
                graph.summary.violations.some(
                    (v) => v.from === module.source && v.rule.name === 'source-imports-resolve',
                ),
            );
        }
    });
}

function registerInterfaceSignatureCases(test, context) {
    const { assert, fs, path, project, fixture, installTools, write, run, spawnSync, architectureGraph } = context;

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
                module.dependencies.map((d) => ({
                    module: d.module,
                    resolved: d.resolved,
                    missing: d.couldNotResolve,
                })),
                [{ module: '../test-viewer/model', resolved: 'src/test-viewer/model.ts', missing: false }],
            );
            assert.ok(module.dependencies[0].dependencyTypes.includes('type-import'));
            assert.ok(
                graph.summary.violations.some(
                    (v) => v.from === file && v.rule.name === 'analysis-does-not-import-viewers',
                ),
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
}

function registerTripleSlashCases(test, context) {
    const { assert, fs, path, project, fixture, installTools, write, run, spawnSync, architectureGraph } = context;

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
}

function registerDirectiveCases(test, context) {
    const { assert, fs, path, fixture, installTools, write, spawnSync, architectureGraph } = context;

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
        assert.match(
            gate.stdout,
            /^analysis-does-not-import-viewers: src\/core\/check.ts -> src\/test-viewer\/model.ts$/m,
        );
    });
}

function registerContextCases(test, context) {
    const { assert, fs, path, contextFixture, write } = context;

    test('check:context warns without failing on duplicate ruling IDs within and across map files', (t) => {
        const { root, check } = contextFixture(t);
        const file = 'docs/project-map/authored-module-diagrams.yaml';
        const other = 'docs/project-map/review-checkpoints.yaml';
        const id = 'authored-module-diagrams-ruling-26';
        const warnAt = (second) => {
            const { status, warnings } = check();
            assert.equal(status, 0);
            assert.equal(warnings, `warning: duplicate ruling ID ${id} in ${file}#rulings[0] and ${second}`);
        };
        write(root, file, `rulings:\n  - id: ${id}\n  - id: ${id}\n`);
        warnAt(`${file}#rulings[1]`);

        write(root, file, `rulings:\n  - id: ${id}\n  - id: authored-module-diagrams-ruling-27\n`);
        const corrected = check();
        assert.equal(corrected.status, 0);
        assert.equal(corrected.warnings, '');

        write(root, other, `rulings:\n  - id: ${id}\n`);
        warnAt(`${other}#rulings[0]`);
    });

    test('check:context reports exactly the missing, oversized and out-of-sync context files', (t) => {
        const { root, check, goal } = contextFixture(t);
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
}

function registerGraphCases(test, context) {
    const { assert, fixture, installTools, write, runGateScript } = context;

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
        write(
            root,
            'src/types/left.ts',
            "import type { Right } from './right';\nexport interface Left { right: Right }\n",
        );
        write(
            root,
            'src/types/right.ts',
            "import type { Left } from './left';\nexport interface Right { left: Left }\n",
        );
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
}

module.exports = function registerQualityFailureTests(test, context) {
    registerProductionImportCases(test, context);
    registerInlineTypeCases(test, context);
    registerInterfaceSignatureCases(test, context);
    registerTripleSlashCases(test, context);
    registerDirectiveCases(test, context);
    registerContextCases(test, context);
    registerGraphCases(test, context);
};
