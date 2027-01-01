const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');
const { qualityFiles } = require('../scripts/quality.cjs');
const { gate: architecture } = require('../scripts/architecture-gate.cjs');
const registerQualityConfigTests = require('./support/quality-config.cjs');
const registerQualityFailureTests = require('./support/quality-failures.cjs');

const project = path.resolve(__dirname, '..');

// Fixtures link to this checkout's node_modules, so pnpm must not reinstall into it before a script.
process.env.pnpm_config_verify_deps_before_run = 'false';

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
        'scripts/check-python-names.py',
        'scripts/check-fast.cjs',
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

registerQualityConfigTests(test, {
    assert,
    fs,
    path,
    qualityFiles,
    fixture,
    write,
    installTools,
    run,
});

function contextFixture(t) {
    const root = fixture(t);
    const goal = 'Agents use ArchLens to write explanations; diffs are one input.';
    const check = () => {
        const result = spawnSync(process.execPath, [path.join(project, 'scripts/check-context.cjs'), root], {
            encoding: 'utf8',
            timeout: 30_000,
        });
        assert.ifError(result.error);
        return { status: result.status, lines: result.stdout.trim().split('\n'), warnings: result.stderr.trim() };
    };
    assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: root }).status, 0);
    write(root, 'package.json', JSON.stringify({ description: goal }));
    write(root, 'README.md', `# A\n\n**${goal}** Other prose.\n`);
    write(root, 'docs/project-map/local-source-review.yaml', `description: 'Goal: ${goal} Other prose.'\n`);
    write(root, 'src/CLAUDE.md', '# src\n');
    write(root, 'src/area/CLAUDE.md', 'x'.repeat(2000));
    return { root, check, goal };
}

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

registerQualityFailureTests(test, {
    assert,
    fs,
    path,
    spawnSync,
    stripVTControlCharacters,
    project,
    architecture,
    fixture,
    write,
    installTools,
    run,
    runGateScript,
    contextFixture,
    architectureGraph,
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
            .filter((dependency) => /^(?:typescript7?|ts-morph)(?:\/|$)/.test(dependency.module))
            .map((dependency) => `${module.source} -> ${dependency.module}`),
    );
    assert.deepEqual(runtimeCompilerImports, []);
    const manifest = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'));
    assert.equal(manifest.dependencies.typescript, undefined);
    assert.equal(manifest.dependencies.typescript7, undefined);
    assert.equal(manifest.dependencies['ts-morph'], undefined);
    assert.ok(manifest.devDependencies.typescript);
    assert.ok(graph.modules.some((m) => m.dependencies.some((d) => d.dependencyTypes.includes('type-only'))));
});
