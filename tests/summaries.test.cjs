const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { analyze } = require('../dist/core/analyze');
const { readGit } = require('../dist/core/snapshots');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { encodeSummaries, approxTokens } = require('../dist/summaries/encode');
const { buildSummariesFacts, fromAnalysis, fromReview } = require('../dist/summaries/facts');
const { uncoveredLines } = require('../dist/summaries/uncovered');
const { SUGGESTED_ROOT_CLAUDE_LINE, TREE_IGNORE_FILENAME, TREE_IGNORE_LINE } = require('../dist/summaries/model');
const { readReviewReport, writeReviewReport } = require('../dist/review/stored');

const SUMMARIES_CLI = path.resolve(__dirname, '../dist/cli/summaries.js');
const REVIEW_CLI = path.resolve(__dirname, '../dist/cli/review.js');

function makeGitFixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-summaries-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) =>
        execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'ArchLens Test');
    git('config', 'user.email', 'test@localhost');
    const write = (rel, content) => {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
    };
    const commit = (msg) => {
        git('add', '.');
        git('commit', '-qm', msg);
        return git('rev-parse', 'HEAD');
    };
    return { root, git, write, commit };
}

function runCli(cli, args) {
    const res = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(res.error);
    return res;
}

function readOutDir(outDir) {
    const entries = {};
    for (const name of fs.readdirSync(outDir).sort()) {
        entries[name] = fs.readFileSync(path.join(outDir, name), 'utf8');
    }
    return entries;
}

test('summaries group depth-3 folders, preserve workspace physicalDir, omit .d.ts-only dirs, and emit root', () => {
    const files = {
        'package.json': JSON.stringify({
            name: 'mono',
            private: true,
            workspaces: ['packages/*'],
            dependencies: { zod: '^3.0.0' },
            scripts: { cli: 'node dist/cli.js' },
        }),
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
        'index.ts': 'export const rootFlag = true;\n',
        'src/a/b/c/d/deep.ts': 'export function deepFn(x: number): number { return x + 1; }\n',
        'src/types/ambient.d.ts': 'export interface OnlyAmbient { id: string }\n',
        'packages/alpha/package.json': '{"name":"@mono/alpha"}',
        'packages/alpha/src/utils/a.ts': 'export function alphaUtil(): number { return 1; }\n',
        'packages/beta/package.json': '{"name":"@mono/beta"}',
        'packages/beta/src/utils/b.ts': 'export function betaUtil(): number { return 2; }\n',
    };
    const snap = snapshotFromText(files, 'grouping');
    const analysis = analyze(snap);
    const bundle = encodeSummaries(
        buildSummariesFacts(
            fromAnalysis(analysis, files, {
                repoName: 'mono',
                configFilesCount: 4,
            }),
        ),
    );

    const byDir = new Map(bundle.manifest.sections.map((s) => [s.physicalDir, s]));
    assert.ok(byDir.has('.'));
    assert.equal(byDir.get('.').sectionFile, '_root.md');
    assert.ok(byDir.has('src/a/b/c'), 'depth-4 file should group into depth-3 src/a/b/c');
    assert.ok(!byDir.has('src/a/b/c/d'));
    assert.ok(!byDir.has('src/types'), '.d.ts-only directory should be omitted');
    assert.ok(byDir.has('packages/alpha/src/utils'));
    assert.ok(byDir.has('packages/beta/src/utils'));
    assert.notEqual(
        byDir.get('packages/alpha/src/utils').module,
        byDir.get('packages/beta/src/utils').module,
        'folderOf collision disambiguation should give unique display labels',
    );
    assert.notEqual(
        byDir.get('packages/alpha/src/utils').sectionFile,
        byDir.get('packages/beta/src/utils').sectionFile,
    );
});

test('summaries enforce budget via preset ladder and record overBudget without silent truncation', () => {
    const manyExports = Array.from(
        { length: 40 },
        (_, i) => `export function veryLongExportedHelperName_${i}(inputParam: string): string { return inputParam; }`,
    ).join('\n');
    const files = {
        'package.json': '{"name":"budget-test","dependencies":{"zod":"^3.0.0"}}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/big/mod.ts': manyExports,
    };
    const snap = snapshotFromText(files, 'budget');
    const analysis = analyze(snap);

    const defaultBundle = encodeSummaries(
        buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'budget-test' })),
    );
    const bigSec = defaultBundle.sections.find((s) => s.physicalDir === 'src/big');
    assert.ok(bigSec);
    assert.ok(bigSec.bytes <= 1225, `expected <= 1225 bytes, got ${bigSec.bytes}`);
    assert.equal(bigSec.approxTokens, approxTokens(bigSec.text));
    assert.ok(bigSec.approxTokens <= 350, `expected <= 350 tokens, got ${bigSec.approxTokens}`);
    assert.equal(bigSec.overBudget, false);
    assert.equal(defaultBundle.manifest.overBudgetCount, 0);

    const tinyBundle = encodeSummaries(
        buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'budget-test', maxTokens: 40 })),
    );
    const tinyBig = tinyBundle.sections.find((s) => s.physicalDir === 'src/big');
    assert.ok(tinyBig);
    assert.equal(tinyBig.overBudget, true);
    assert.ok(tinyBundle.manifest.overBudgetCount >= 1);
    assert.match(tinyBig.text, /^<!-- archlens:start -->/);
    assert.match(tinyBig.text, /^## ArchLens \(generated from code at unpinned; facts, not rules\)$/m);
    assert.match(tinyBig.text, /<!-- archlens:end -->\n$/);
    assert.match(tinyBig.text, /- \*\*Tests\*\*:/);
});

test('summaries exclude __mocks__, fixture(s), __tests__, test(s), and dot-prefixed folders', () => {
    const files = {
        'package.json': '{"name":"exclude-test"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/core/main.ts': 'export function runCore(): number { return 1; }\n',
        '__mocks__/emptyStub.ts': 'export const stub = {};\n',
        '__mocks__/@pixi/sound.ts': 'export const sound = {};\n',
        'src/fixture/one.ts': 'export const fixOne = 1;\n',
        'src/fixtures/two.ts': 'export const fixTwo = 2;\n',
        'packages/app/__tests__/support.ts': 'export const testHelper = 1;\n',
        'packages/app/test/unitHelper.ts': 'export const unitHelper = 1;\n',
        'packages/app/tests/intHelper.ts': 'export const intHelper = 1;\n',
        '.storybook/main.ts': 'export const story = {};\n',
        '.agent-home/utils/tool.ts': 'export const tool = 1;\n',
        'src/.hidden/secret.ts': 'export const hidden = 1;\n',
    };
    const snap = snapshotFromText(files, 'exclusions');
    const analysis = analyze(snap);
    const bundle = encodeSummaries(buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'exclude-test' })));

    const dirs = new Set(bundle.manifest.sections.map((s) => s.physicalDir));
    assert.deepEqual([...dirs].sort(), ['.', 'src/core']);
    const rootSec = bundle.sections.find((s) => s.physicalDir === '.');
    assert.ok(rootSec);
    assert.doesNotMatch(rootSec.text, /__mocks__|\.storybook|\.agent-home/);
});

test('summaries keep sections for testing, test_utils, and test-utils folders', () => {
    const files = {
        'package.json': '{"name":"test-support-test"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/core/main.ts': 'export function runCore(): number { return 1; }\n',
        'src/testing/harness.ts': 'export function makeHarness(): number { return 1; }\n',
        'src/test_utils/helpers.ts': 'export function makeHelper(): number { return 2; }\n',
        'src/test-utils/shared.ts': 'export function makeShared(): number { return 3; }\n',
    };
    const snap = snapshotFromText(files, 'test-support');
    const analysis = analyze(snap);
    const bundle = encodeSummaries(
        buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'test-support-test' })),
    );

    const dirs = new Set(bundle.manifest.sections.map((s) => s.physicalDir));
    assert.ok(dirs.has('src/testing'));
    assert.ok(dirs.has('src/test_utils'));
    assert.ok(dirs.has('src/test-utils'));
});

test('reusable helpers allow only direct deps, exclude transitive/upward/cycle/TEST_PATH, and omit class signatures', () => {
    const files = {
        'package.json': JSON.stringify({
            name: 'helpers-test',
            dependencies: { zod: '^3.0.0' },
            scripts: { test: 'node --test' },
        }),
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
        'src/transitive/deep.ts': [
            "import { z } from 'zod';",
            'export function transImported(x: string): string { return z.string().parse(x); }',
            'export function transUnusedHelper(x: string): string { return z.string().parse(x); }',
        ].join('\n'),
        'src/direct/lib.ts': [
            "import { z } from 'zod';",
            "import { transImported } from '../transitive/deep';",
            'export function directCalled(x: string): string { return transImported(z.string().parse(x)); }',
            'export function directUnusedHelper(x: string): string { return z.string().parse(x); }',
            'export class DirectZodClass { parse(v: string): string { return z.string().parse(v); } }',
        ].join('\n'),
        'src/test_utils/setup.ts': [
            "import { z } from 'zod';",
            'export function setupEnv(): string { return "ok"; }',
            'export function testUtilsZodHelper(x: string): string { return z.string().parse(x); }',
        ].join('\n'),
        'src/testing/mock.ts': [
            "import { z } from 'zod';",
            'export function initMock(): string { return "ok"; }',
            'export function testingZodHelper(x: string): string { return z.string().parse(x); }',
        ].join('\n'),
        'src/consumer/use.ts': [
            "import { z } from 'zod';",
            "import { directCalled } from '../direct/lib';",
            "import { setupEnv } from '../test_utils/setup';",
            "import { initMock } from '../testing/mock';",
            'export function runConsumer(v: string): string {',
            '    return setupEnv() + initMock() + directCalled(z.string().parse(v));',
            '}',
        ].join('\n'),
        'src/upward/top.ts': [
            "import { z } from 'zod';",
            "import { runConsumer } from '../consumer/use';",
            'export function topEntry(v: string): string { return runConsumer(v); }',
            'export function upwardUnusedHelper(v: string): string { return z.string().parse(v); }',
        ].join('\n'),
        'src/unrelated/other.ts': [
            "import { z } from 'zod';",
            'export function unrelatedZodHelper(v: string): string { return z.string().parse(v); }',
        ].join('\n'),
        'src/consumer/use.test.ts': [
            "import { runConsumer } from './use';",
            'export function testOwn(): string { return runConsumer("a"); }',
        ].join('\n'),
        'src/other/cross.test.ts': [
            "import { runConsumer } from '../consumer/use';",
            'export function testCross(): string { return runConsumer("b"); }',
        ].join('\n'),
    };

    const snap = snapshotFromText(files, 'helpers');
    const analysis = analyze(snap);
    const bundle = encodeSummaries(buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'helpers-test' })));
    const consumerSec = bundle.sections.find((s) => s.physicalDir === 'src/consumer');
    assert.ok(consumerSec);

    const helpersLine = consumerSec.text.split('\n').find((l) => l.startsWith('- **Reusable helpers**:'));
    assert.ok(helpersLine, `expected Reusable helpers line in:\n${consumerSec.text}`);

    assert.match(helpersLine, /`directUnusedHelper`/);
    assert.match(helpersLine, /`directUnusedHelper` `[^`]+`/);
    assert.match(helpersLine, /`DirectZodClass` \(`src\/direct\/lib\.ts:\d+`\)/);
    assert.doesNotMatch(helpersLine, /`DirectZodClass` `/, 'class helpers must omit signatures');

    assert.doesNotMatch(helpersLine, /directCalled/, 'already-imported symbols are excluded');
    assert.doesNotMatch(helpersLine, /transUnusedHelper/, 'transitive dependencies must be excluded');
    assert.doesNotMatch(helpersLine, /upwardUnusedHelper/, 'upward/cycle candidates must be excluded');
    assert.doesNotMatch(helpersLine, /unrelatedZodHelper/, 'non-dependency modules must be excluded');
    assert.doesNotMatch(helpersLine, /testUtilsZodHelper/, 'test_utils TEST_PATH must be excluded');
    assert.doesNotMatch(helpersLine, /testingZodHelper/, 'testing TEST_PATH must be excluded');

    const testsLine = consumerSec.text.split('\n').find((l) => l.startsWith('- **Tests'));
    assert.ok(testsLine);
    assert.equal(testsLine, '- **Tests** (`node --test`): `src/consumer/use.test.ts`, `src/other/cross.test.ts`');
});

test('saved summaries use package roots from the captured head', () => {
    const base = snapshotFromText(
        {
            'package.json': '{"name":"mono"}',
            'packages/former/package.json': '{"name":"@mono/former"}',
            'packages/former/src/app/one.ts': 'export const one = 1;\n',
        },
        'base',
    );
    const headFiles = {
        'package.json': '{"name":"mono"}',
        'packages/former/src/app/one.ts': 'export const one = 1;\n',
    };
    const head = snapshotFromText(headFiles, 'head');
    const report = fromReview(buildViews(base, head), { repoName: 'mono' });
    const repo = fromAnalysis(analyze(head), headFiles, { repoName: 'mono' });
    const reportDirs = buildSummariesFacts(report).modules.map((m) => m.physicalDir);
    const repoDirs = buildSummariesFacts(repo).modules.map((m) => m.physicalDir);

    assert.deepEqual(reportDirs, repoDirs);
    assert.ok(reportDirs.includes('packages/former/src'));
    assert.ok(!reportDirs.includes('packages/former/src/app'));
});

test('summary exports show public aliases from every file in the folder', () => {
    const files = {
        'package.json': '{"name":"exports-test"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/api/index.ts': [
            'function implementationName(): number { return 1; }',
            'export { implementationName as publicAlias };',
        ].join('\n'),
        'src/api/sub/reexports.ts': "export { publicAlias as visibleAlias } from '../index';\n",
    };
    const facts = buildSummariesFacts(
        fromAnalysis(analyze(snapshotFromText(files, 'exports')), files, { repoName: 'exports-test', depth: 1 }),
    );
    const bundle = encodeSummaries(facts);
    const section = bundle.sections.find((s) => s.physicalDir === 'src/api');
    assert.ok(section);
    const exportsLine = section.text.split('\n').find((line) => line.startsWith('- **Exports**'));
    assert.ok(exportsLine);
    assert.match(exportsLine, /`publicAlias`/);
    assert.match(exportsLine, /`visibleAlias`/);
    assert.doesNotMatch(exportsLine, /implementationName/);
});

test('summary export ranking keeps called functions inside the output budget', () => {
    const typeExports = Array.from(
        { length: 24 },
        (_, i) => `export type AlphaConfig${String(i).padStart(2, '0')} = { value: string };`,
    );
    const files = {
        'package.json': '{"name":"ranked-exports"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/api/index.ts': [
            ...typeExports,
            'export function aUncalledLocal(input: string): string { return input; }',
            "export { zRead as zRunWorkflow } from './read';",
        ].join('\n'),
        'src/api/read.ts': 'export function zRead(input: string): string { return input; }',
        'src/consumer/use.ts': [
            "import { zRunWorkflow } from '../api/index';",
            'export const run = () => zRunWorkflow("ok");',
        ].join('\n'),
    };
    const facts = buildSummariesFacts(
        fromAnalysis(analyze(snapshotFromText(files, 'ranked-exports')), files, {
            repoName: 'ranked-exports',
            depth: 1,
            maxTokens: 240,
        }),
    );
    const section = encodeSummaries(facts).sections.find((s) => s.physicalDir === 'src/api');
    assert.ok(section);
    assert.equal(section.overBudget, false);
    const exportsLine = section.text.split('\n').find((line) => line.startsWith('- **Exports**'));
    assert.ok(exportsLine);
    assert.ok(exportsLine.indexOf('`zRunWorkflow`') < exportsLine.indexOf('`aUncalledLocal`'));
    assert.ok(exportsLine.indexOf('`aUncalledLocal`') < exportsLine.indexOf('`AlphaConfig00`'));
    assert.match(exportsLine, /`zRunWorkflow` \(`read\.ts`\) `\(input: string\) => string`/);
    assert.match(exportsLine, /, \+\d+$/);
    assert.doesNotMatch(exportsLine, /`AlphaConfig23`/);
});

test('summary exports retain captured signatures across re-export name collisions', () => {
    const files = {
        'package.json': '{"name":"export-signatures"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/api/index.ts': [
            'function publicName(x: number): number { return x; }',
            'export { publicName as localAlias };',
            "export { remote as publicName } from '../other/remote';",
        ].join('\n'),
        'src/other/remote.ts': 'export function remote(x: string): string { return x; }',
    };
    const facts = buildSummariesFacts(
        fromAnalysis(analyze(snapshotFromText(files, 'export-signatures')), files, {
            repoName: 'export-signatures',
            depth: 1,
        }),
    );
    const summaryExports = facts.modules.find((m) => m.physicalDir === 'src/api').exports;
    const byName = new Map(summaryExports.map((ex) => [ex.name, ex]));
    assert.deepEqual(byName.get('localAlias'), {
        name: 'localAlias',
        file: 'src/api/index.ts',
        sig: '(x: number) => number',
    });
    assert.deepEqual(byName.get('publicName'), {
        name: 'publicName',
        file: 'src/other/remote.ts',
        sig: '(x: string) => string',
    });
    const section = encodeSummaries(facts).sections.find((s) => s.physicalDir === 'src/api');
    const exportsLine = section.text.split('\n').find((line) => line.startsWith('- **Exports**'));
    assert.match(exportsLine, /`publicName` \(`src\/other\/remote\.ts`\) `\(x: string\) => string`/);
});

test('summary exports bind re-exports by canonical declaration even when equal signatures collide', () => {
    const files = {
        'package.json': '{"name":"equal-export-signatures"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/api/index.ts': [
            'function publicName(x: string): string { return x; }',
            'export { publicName as localAlias };',
            "export { remote as publicName } from '../other/remote';",
        ].join('\n'),
        'src/other/remote.ts': 'export function remote(x: string): string { return x; }',
    };
    const facts = buildSummariesFacts(
        fromAnalysis(analyze(snapshotFromText(files, 'equal-export-signatures')), files, {
            repoName: 'equal-export-signatures',
            depth: 1,
        }),
    );
    const byName = new Map(facts.modules.find((m) => m.physicalDir === 'src/api').exports.map((ex) => [ex.name, ex]));
    assert.deepEqual(byName.get('localAlias'), {
        name: 'localAlias',
        file: 'src/api/index.ts',
        sig: '(x: string) => string',
    });
    assert.deepEqual(byName.get('publicName'), {
        name: 'publicName',
        file: 'src/other/remote.ts',
        sig: '(x: string) => string',
    });
    const section = encodeSummaries(facts).sections.find((s) => s.physicalDir === 'src/api');
    const exportsLine = section.text.split('\n').find((line) => line.startsWith('- **Exports**'));
    assert.match(exportsLine, /`localAlias` \(`index\.ts`\) `\(x: string\) => string`/);
    assert.match(exportsLine, /`publicName` \(`src\/other\/remote\.ts`\) `\(x: string\) => string`/);
});

test('summary exports keep signatures and omit file when declaration binding is ambiguous', () => {
    const files = {
        'package.json': '{"name":"ambiguous-export-signatures"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/api/index.ts': [
            'function implA(x: string): string { return x; }',
            'function implB(x: string): string { return x; }',
            'export { implA as pubA, implB as pubB };',
        ].join('\n'),
    };
    const facts = buildSummariesFacts(
        fromAnalysis(analyze(snapshotFromText(files, 'ambiguous-export-signatures')), files, {
            repoName: 'ambiguous-export-signatures',
            depth: 1,
        }),
    );
    const byName = new Map(facts.modules.find((m) => m.physicalDir === 'src/api').exports.map((ex) => [ex.name, ex]));
    assert.deepEqual(byName.get('pubA'), { name: 'pubA', sig: '(x: string) => string' });
    assert.deepEqual(byName.get('pubB'), { name: 'pubB', sig: '(x: string) => string' });
    const section = encodeSummaries(facts).sections.find((s) => s.physicalDir === 'src/api');
    const exportsLine = section.text.split('\n').find((line) => line.startsWith('- **Exports**'));
    assert.match(exportsLine, /`pubA` `\(x: string\) => string`/);
    assert.match(exportsLine, /`pubB` `\(x: string\) => string`/);
});

test('summary exports preserve names with unavailable signatures without inventing a fallback', () => {
    const files = {
        'package.json': '{"name":"null-export-signature"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/api/index.ts': 'export function maybeUnavailable(value: string): string { return value; }',
    };
    const analysis = analyze(snapshotFromText(files, 'null-export-signature'));
    const apiFile = analysis.files.find((file) => file.path === 'src/api/index.ts');
    apiFile.exports.maybeUnavailable = null;
    const facts = buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'null-export-signature', depth: 1 }));
    const summaryExport = facts.modules.find((module) => module.physicalDir === 'src/api').exports[0];
    assert.deepEqual(summaryExport, { name: 'maybeUnavailable' });
    const section = encodeSummaries(facts).sections.find((item) => item.physicalDir === 'src/api');
    assert.match(section.text, /`maybeUnavailable`/);
    assert.doesNotMatch(section.text, /Signature unavailable|compiler fallback/i);
});

test('summary export signatures resolve against each source file before name deduplication', () => {
    const files = {
        'package.json': '{"name":"per-file-exports"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/api/a.ts': 'function impl(x: number): number { return x; }\nexport { impl as firstAlias };',
        'src/api/b.ts': 'function impl(x: string): string { return x; }\nexport { impl as secondAlias };',
    };
    const facts = buildSummariesFacts(
        fromAnalysis(analyze(snapshotFromText(files, 'per-file-exports')), files, {
            repoName: 'per-file-exports',
            depth: 1,
        }),
    );
    const summaryExports = facts.modules.find((m) => m.physicalDir === 'src/api').exports;
    const byName = new Map(summaryExports.map((ex) => [ex.name, ex]));
    assert.deepEqual(byName.get('firstAlias'), {
        name: 'firstAlias',
        file: 'src/api/a.ts',
        sig: '(x: number) => number',
    });
    assert.deepEqual(byName.get('secondAlias'), {
        name: 'secondAlias',
        file: 'src/api/b.ts',
        sig: '(x: string) => string',
    });
});

test('root reusable helpers require the workspace package in root dependencies', () => {
    const files = {
        'package.json': JSON.stringify({ name: 'root-consumer', dependencies: { zod: '^3.0.0' } }),
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'packages/shared/package.json': '{"name":"@fixture/shared"}',
        'packages/shared/src/lib/one.ts': [
            "import { z } from 'zod';",
            'export function usedHelper(value: string): string { return z.string().parse(value); }',
            'export function needsDeclaration(value: string): string { return z.string().parse(value); }',
        ].join('\n'),
        'src/consumer/use.ts': [
            "import { z } from 'zod';",
            "import { usedHelper } from '../../packages/shared/src/lib/one';",
            'export function consume(value: string): string { return usedHelper(z.string().parse(value)); }',
        ].join('\n'),
        'src/consumer/sub/use.ts': [
            "import { usedHelper } from '../../../packages/shared/src/lib/one';",
            'export const nestedUse = () => usedHelper("ok");',
        ].join('\n'),
    };
    const summarize = () => {
        const analysis = analyze(snapshotFromText(files, 'root-dependency'));
        const bundle = encodeSummaries(
            buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'root-consumer' })),
        );
        return bundle.sections.find((s) => s.physicalDir === 'src/consumer').text;
    };

    const undeclared = summarize();
    assert.doesNotMatch(undeclared, /needsDeclaration/);
    assert.match(undeclared, /^- \*\*Widely used\*\*: .*`usedHelper`/m);
    files['package.json'] = JSON.stringify({
        name: 'root-consumer',
        dependencies: { zod: '^3.0.0', '@fixture/shared': 'workspace:*' },
    });
    const declared = summarize();
    assert.match(declared, /needsDeclaration/);
    assert.match(declared, /^- \*\*Widely used\*\*: .*`usedHelper`/m);
});

test('nested widely used output keeps its package dependency boundary', () => {
    const files = {
        'package.json': '{"name":"workspace-root"}',
        'apps/consumer/package.json': '{"name":"@fixture/consumer"}',
        'packages/shared/package.json': '{"name":"@fixture/shared"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'apps/consumer/src/lib/index.ts': 'export const local = true;\n',
        'apps/consumer/src/lib/deep/use.ts': [
            "import { sharedHelper } from '../../../../../packages/shared/src/helper';",
            'export const useShared = () => sharedHelper("ok");',
        ].join('\n'),
        'packages/shared/src/helper.ts': 'export function sharedHelper(value: string): string { return value; }',
    };
    const summarize = () => {
        const facts = buildSummariesFacts(
            fromAnalysis(analyze(snapshotFromText(files, 'nested-dependency')), files, {
                repoName: 'nested-dependency',
                depth: 2,
            }),
        );
        return encodeSummaries(facts).sections.find((s) => s.physicalDir === 'apps/consumer/src/lib').text;
    };

    const undeclared = summarize();
    assert.doesNotMatch(undeclared, /^- \*\*Widely used\*\*: .*`sharedHelper`/m);
    files['apps/consumer/package.json'] = JSON.stringify({
        name: '@fixture/consumer',
        dependencies: { '@fixture/shared': 'workspace:*' },
    });
    const declared = summarize();
    assert.match(declared, /^- \*\*Widely used\*\*: .*`sharedHelper`/m);
});

test('summary root distinguishes captured literal imports from unknown loading', () => {
    const files = {
        'package.json': '{"name":"imports-test"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/lazy/go.ts': [
            "export const loadLiteral = () => import('../helpers/leaf');",
            'export const loadComputed = (name: string) => import(name);',
        ].join('\n'),
        'src/helpers/leaf.ts': 'export const leaf = 1;\n',
    };
    const facts = buildSummariesFacts(
        fromAnalysis(analyze(snapshotFromText(files, 'imports')), files, { repoName: 'imports-test' }),
    );
    const bundle = encodeSummaries(facts);
    const lazy = bundle.sections.find((s) => s.physicalDir === 'src/lazy');
    assert.ok(lazy);
    assert.match(lazy.text, /^- \*\*Depends on\*\*: `src\/helpers` \(1e\)$/m);
    assert.match(bundle.sections[0].text, /computed or unresolved import targets/);
    assert.doesNotMatch(bundle.sections[0].text, /^- \*\*Not covered\*\*:.*dynamic imports/m);
});

test('widely used summary anchor ignores unrelated sibling names', () => {
    const files = {
        'package.json': '{"name":"anchor-test"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
        'src/a/independent.ts': 'export const independent = true;\n',
        'src/b/main.ts': 'export function sharedHelper(value: string): string { return value; }\n',
        'src/b/sub/use.ts': [
            "import { sharedHelper } from '../main';",
            'export const useHelper = () => sharedHelper("ok");',
        ].join('\n'),
    };
    const summarize = () => {
        const facts = buildSummariesFacts(
            fromAnalysis(analyze(snapshotFromText(files, 'anchor')), files, { repoName: 'anchor-test' }),
        );
        return encodeSummaries(facts).sections.find((s) => s.physicalDir === 'src/b').text;
    };

    assert.match(summarize(), /^- \*\*Widely used\*\*: `sharedHelper`/m);
    files['src/z/independent.ts'] = files['src/a/independent.ts'];
    delete files['src/a/independent.ts'];
    assert.match(summarize(), /^- \*\*Widely used\*\*: `sharedHelper`/m);
});

test('CLI produces deterministic manifests, --repo vs --report parity, cache reuse, and safe --out checks', (t) => {
    const { root, write, commit } = makeGitFixture(t);
    write(
        'package.json',
        JSON.stringify({ name: 'parity-repo', dependencies: { zod: '^3.0.0' }, scripts: { test: 'node --test' } }),
    );
    write('tsconfig.json', '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}');
    write(
        'src/lib/util.ts',
        [
            "import { z } from 'zod';",
            'export function usedUtil(s: string): string { return z.string().parse(s); }',
            'export function extraUtil(s: string): string { return z.string().parse(s); }',
        ].join('\n'),
    );
    write(
        'src/app/main.ts',
        [
            "import { z } from 'zod';",
            "import { usedUtil } from '../lib/util';",
            'export function runApp(s: string): string { return usedUtil(z.string().parse(s)); }',
        ].join('\n'),
    );
    write('src/app/main.test.ts', 'import { runApp } from "./main"; runApp("x");\n');
    const sha = commit('initial');

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-summaries-out-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));

    const out1 = path.join(work, 'out1');
    const out2 = path.join(work, 'out2');
    const cacheDir = path.join(work, 'cache');

    const r1 = runCli(SUMMARIES_CLI, ['--repo', root, '--rev', 'HEAD', '--cache', cacheDir, '--out', out1, '--json']);
    assert.equal(r1.status, 0, r1.stderr);
    const r2 = runCli(SUMMARIES_CLI, ['--repo', root, '--rev', sha, '--cache', cacheDir, '--out', out2]);
    assert.equal(r2.status, 0, r2.stderr);

    const files1 = readOutDir(out1);
    const files2 = readOutDir(out2);
    assert.deepEqual(files1, files2, 'repeat runs must emit byte-identical sections and manifests');

    const manifest = JSON.parse(files1['manifest.json']);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.generatorVersion, 'v2r3');
    assert.equal(manifest.ignoreFile, undefined);
    assert.equal(fs.existsSync(path.join(out1, TREE_IGNORE_FILENAME)), false);
    assert.equal(manifest.revision, sha);
    assert.equal(manifest.sha12, sha.slice(0, 12));
    assert.equal(manifest.pinned, true);
    assert.equal(r1.stdout, files1['manifest.json']);
    const sha12 = sha.slice(0, 12);
    assert.match(files1['_root.md'], new RegExp(`<!-- archlens:rev:${sha12} -->`));
    assert.match(
        files1['_root.md'],
        new RegExp(`^## ArchLens \\(generated from code at ${sha12}; facts, not rules\\)$`, 'm'),
    );
    assert.match(
        files1['src__app.md'],
        new RegExp(`^## ArchLens \\(generated from code at ${sha12}; facts, not rules\\)$`, 'm'),
    );

    const refuse = runCli(SUMMARIES_CLI, ['--repo', root, '--out', out1]);
    assert.equal(refuse.status, 1);
    assert.match(refuse.stderr, /Output directory already exists and is not empty/);

    const force = runCli(SUMMARIES_CLI, ['--repo', root, '--out', out1, '--force']);
    assert.equal(force.status, 0, force.stderr);

    const revDir = path.join(work, 'review');
    const revRun = runCli(REVIEW_CLI, ['--repo', root, '--head', 'HEAD', '--out', revDir]);
    assert.equal(revRun.status, 0, revRun.stderr);

    const outReport = path.join(work, 'out-report');
    const repRun = runCli(SUMMARIES_CLI, ['--report', revDir, '--out', outReport]);
    assert.equal(repRun.status, 0, repRun.stderr);
    const filesReport = readOutDir(outReport);
    assert.deepEqual(filesReport, files1, '--repo and --report on the same revision must produce identical output');

    const { data: legacyReport } = readReviewReport(revDir);
    for (const n of legacyReport.review.nodes) {
        delete n.externalPackages;
        if (n.after) delete n.after.externalPackages;
        if (n.before) delete n.before.externalPackages;
    }
    const legacyPath = path.join(work, 'legacy-review');
    writeReviewReport(legacyPath, legacyReport);
    const outLegacy = path.join(work, 'out-legacy');
    const legacyRun = runCli(SUMMARIES_CLI, ['--report', legacyPath, '--out', outLegacy]);
    assert.equal(legacyRun.status, 0, legacyRun.stderr);
    assert.match(
        fs.readFileSync(path.join(outLegacy, 'src__app.md'), 'utf8'),
        /Reusable helpers.*extraUtil/,
        'file-level @package fallback should still suggest extraUtil on older reports',
    );

    const dirReport = buildViews(
        snapshotFromText(
            {
                'package.json': '{"name":"dir-snap"}',
                'tsconfig.json': '{}',
                'src/a/x.ts': 'export const x = 1;\n',
            },
            'before',
        ),
        snapshotFromText(
            {
                'package.json': '{"name":"dir-snap"}',
                'tsconfig.json': '{}',
                'src/a/x.ts': 'export const x = 2;\n',
            },
            'after',
        ),
    );
    const unpinnedBundle = encodeSummaries(buildSummariesFacts(fromReview(dirReport, { repoName: 'dir-snap' })));
    assert.equal(unpinnedBundle.manifest.revision, null);
    assert.equal(unpinnedBundle.manifest.sha12, null);
    assert.equal(unpinnedBundle.manifest.pinned, false);
    assert.match(unpinnedBundle.sections[0].text, /<!-- archlens:rev:unpinned -->/);
    assert.match(
        unpinnedBundle.sections[0].text,
        /^## ArchLens \(generated from code at unpinned; facts, not rules\)$/m,
    );

    const badCombo = runCli(SUMMARIES_CLI, ['--repo', root, '--report', revDir, '--out', out2]);
    assert.equal(badCombo.status, 1);
    assert.match(badCombo.stderr, /Specify exactly one of --repo or --report/);
});

test('CLI --layout tree mirrors folders with ARCHLENS.md, puts rev on line 1, prints root line, and keeps CLAUDE.md untouched', (t) => {
    const { root, write, commit } = makeGitFixture(t);
    write(
        'package.json',
        JSON.stringify({
            name: 'tree-repo',
            private: true,
            workspaces: ['packages/*'],
            dependencies: { zod: '^3.0.0' },
            scripts: { test: 'node --test' },
        }),
    );
    write('tsconfig.json', '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}');
    write('CLAUDE.md', '# Root Guide\nKeep untouched.\n');
    write('src/app/AGENTS.md', '# App Agents\nKeep untouched.\n');
    write('index.ts', 'export const rootFlag = true;\n');
    write('src/lib/util.ts', 'export function utilFn(s: string): string { return s; }\n');
    write(
        'src/app/main.ts',
        "import { utilFn } from '../lib/util';\nexport function runApp(s: string): string { return utilFn(s); }\n",
    );
    write('packages/alpha/package.json', '{"name":"@tree/alpha"}');
    write('packages/alpha/src/utils/a.ts', 'export function alphaUtil(): number { return 1; }\n');
    const sha = commit('tree initial');
    const sha12 = sha.slice(0, 12);

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-summaries-tree-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));

    const treeOut = path.join(work, 'tree-out');
    const run = runCli(SUMMARIES_CLI, ['--repo', root, '--rev', 'HEAD', '--layout', 'tree', '--out', treeOut]);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes(SUGGESTED_ROOT_CLAUDE_LINE), `expected root line in stdout:\n${run.stdout}`);

    assert.equal(fs.existsSync(path.join(treeOut, '_root.md')), false, 'tree layout must not emit _root.md');
    assert.equal(
        fs.readFileSync(path.join(treeOut, TREE_IGNORE_FILENAME), 'utf8'),
        `${TREE_IGNORE_LINE}\n`,
        'tree layout must write .ignore with !ARCHLENS.md',
    );
    const expectedPaths = [
        'ARCHLENS.md',
        'src/lib/ARCHLENS.md',
        'src/app/ARCHLENS.md',
        'packages/alpha/src/utils/ARCHLENS.md',
    ];
    for (const rel of expectedPaths) {
        const abs = path.join(treeOut, rel);
        assert.equal(fs.existsSync(abs), true, `expected ${rel} at ${abs}`);
        const lines = fs.readFileSync(abs, 'utf8').split('\n');
        assert.equal(lines[0], `<!-- archlens:rev:${sha12} -->`, `first line of ${rel} must carry rev header`);
        assert.equal(lines[1], `## ArchLens (generated from code at ${sha12}; facts, not rules)`);
        assert.doesNotMatch(lines.join('\n'), /<!-- archlens:(?:start|end) -->/);
    }
    assert.match(
        fs.readFileSync(path.join(treeOut, 'ARCHLENS.md'), 'utf8'),
        new RegExp(`Repo \`${path.basename(root)}\``),
    );
    assert.match(fs.readFileSync(path.join(treeOut, 'src/app/ARCHLENS.md'), 'utf8'), /Module `app` \(`src\/app`\)/);

    const treeJsonOut = path.join(work, 'tree-json-out');
    const jsonRun = runCli(SUMMARIES_CLI, [
        '--repo',
        root,
        '--rev',
        'HEAD',
        '--layout',
        'tree',
        '--out',
        treeJsonOut,
        '--json',
    ]);
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const treeManifest = JSON.parse(jsonRun.stdout);
    assert.equal(treeManifest.layout, 'tree');
    assert.equal(treeManifest.suggestedRootLine, SUGGESTED_ROOT_CLAUDE_LINE);
    assert.equal(treeManifest.ignoreFile, TREE_IGNORE_FILENAME);
    assert.deepEqual(
        treeManifest.sections.map((s) => s.sectionFile),
        ['ARCHLENS.md', 'packages/alpha/src/utils/ARCHLENS.md', 'src/app/ARCHLENS.md', 'src/lib/ARCHLENS.md'],
    );

    const revDir = path.join(work, 'review');
    const revRun = runCli(REVIEW_CLI, ['--repo', root, '--head', 'HEAD', '--out', revDir]);
    assert.equal(revRun.status, 0, revRun.stderr);
    const reportTreeOut = path.join(work, 'report-tree-out');
    const repTreeRun = runCli(SUMMARIES_CLI, ['--report', revDir, '--layout', 'tree', '--out', reportTreeOut]);
    assert.equal(repTreeRun.status, 0, repTreeRun.stderr);
    for (const rel of [...expectedPaths, TREE_IGNORE_FILENAME, 'manifest.json', 'manifest.tsv']) {
        assert.equal(
            fs.readFileSync(path.join(reportTreeOut, rel), 'utf8'),
            fs.readFileSync(path.join(treeOut, rel), 'utf8'),
            `--repo and --report tree parity failed for ${rel}`,
        );
    }

    const scratchCopy = path.join(work, 'scratch-repo');
    fs.cpSync(root, scratchCopy, { recursive: true, filter: (src) => path.basename(src) !== '.git' });
    const scratchRun = runCli(SUMMARIES_CLI, [
        '--repo',
        root,
        '--rev',
        'HEAD',
        '--layout',
        'tree',
        '--out',
        scratchCopy,
        '--force',
    ]);
    assert.equal(scratchRun.status, 0, scratchRun.stderr);
    assert.equal(fs.readFileSync(path.join(scratchCopy, 'CLAUDE.md'), 'utf8'), '# Root Guide\nKeep untouched.\n');
    assert.equal(
        fs.readFileSync(path.join(scratchCopy, 'src/app/AGENTS.md'), 'utf8'),
        '# App Agents\nKeep untouched.\n',
    );
    assert.equal(fs.existsSync(path.join(scratchCopy, 'ARCHLENS.md')), true);
    assert.equal(fs.existsSync(path.join(scratchCopy, 'src/app/ARCHLENS.md')), true);
    assert.equal(fs.readFileSync(path.join(scratchCopy, TREE_IGNORE_FILENAME), 'utf8'), `${TREE_IGNORE_LINE}\n`);
    assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), '# Root Guide\nKeep untouched.\n');
    assert.equal(fs.existsSync(path.join(root, 'ARCHLENS.md')), false, 'analysed repo must remain untouched');
    assert.equal(fs.existsSync(path.join(root, TREE_IGNORE_FILENAME)), false);

    const unpinnedTree = encodeSummaries(
        buildSummariesFacts(
            fromReview(
                buildViews(
                    snapshotFromText(
                        { 'package.json': '{}', 'tsconfig.json': '{}', 'src/a/x.ts': 'export const x = 1;\n' },
                        'b',
                    ),
                    snapshotFromText(
                        { 'package.json': '{}', 'tsconfig.json': '{}', 'src/a/x.ts': 'export const x = 2;\n' },
                        'a',
                    ),
                ),
                { repoName: 'unpinned-tree' },
            ),
        ),
        { layout: 'tree' },
    );
    assert.equal(unpinnedTree.manifest.ignoreFile, TREE_IGNORE_FILENAME);
    assert.deepEqual(unpinnedTree.ignoreFile, { file: TREE_IGNORE_FILENAME, text: `${TREE_IGNORE_LINE}\n` });
    assert.equal(unpinnedTree.sections[0].sectionFile, 'ARCHLENS.md');
    assert.equal(unpinnedTree.sections[0].text.split('\n')[0], '<!-- archlens:rev:unpinned -->');
    assert.equal(unpinnedTree.sections[1].sectionFile, 'src/a/ARCHLENS.md');
    assert.equal(unpinnedTree.sections[1].text.split('\n')[0], '<!-- archlens:rev:unpinned -->');

    const badLayout = runCli(SUMMARIES_CLI, ['--repo', root, '--layout', 'nested', '--out', path.join(work, 'bad')]);
    assert.equal(badLayout.status, 1);
    assert.match(badLayout.stderr, /--layout must be "flat" or "tree"/);
});

test('tree .ignore makes ARCHLENS.md visible to rg while git status hides ARCHLENS.md and .ignore via info/exclude', (t) => {
    const rgProbe = spawnSync('rg', ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (rgProbe.error && rgProbe.error.code === 'ENOENT') {
        t.skip('rg (ripgrep) is not on PATH');
        return;
    }
    assert.ifError(rgProbe.error);
    assert.equal(rgProbe.status, 0, rgProbe.stderr);

    const { root, git, write, commit } = makeGitFixture(t);
    write('package.json', '{"name":"rg-visibility-test"}');
    write('tsconfig.json', '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}');
    write('index.ts', 'export const rootEntry = true;\n');
    write('src/app/main.ts', 'export function runApp(): number { return 1; }\n');
    commit('initial');

    const treeOut = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-summaries-rg-'));
    t.after(() => fs.rmSync(treeOut, { recursive: true, force: true }));
    const run = runCli(SUMMARIES_CLI, ['--repo', root, '--rev', 'HEAD', '--layout', 'tree', '--out', treeOut]);
    assert.equal(run.status, 0, run.stderr);

    const manifest = JSON.parse(fs.readFileSync(path.join(treeOut, 'manifest.json'), 'utf8'));
    assert.equal(manifest.ignoreFile, TREE_IGNORE_FILENAME);
    for (const sec of manifest.sections) {
        const dest = path.join(root, sec.sectionFile);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(treeOut, sec.sectionFile), dest);
    }

    const excludePath = path.resolve(root, git('rev-parse', '--git-path', 'info/exclude'));
    fs.appendFileSync(excludePath, '\nARCHLENS.md\n.ignore\n', 'utf8');

    const runRg = (args) => {
        const res = spawnSync('rg', args, {
            cwd: root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 5_000,
        });
        assert.ifError(res.error);
        return res;
    };

    const baselineRg = runRg(['-l', 'rootEntry']);
    assert.equal(baselineRg.status, 0, baselineRg.stderr);
    assert.deepEqual(baselineRg.stdout.trim().split('\n'), ['index.ts']);

    const hiddenRg = runRg(['-l', 'generated from code']);
    assert.equal(hiddenRg.status, 1);
    assert.equal(hiddenRg.stdout, '', 'rg skips ARCHLENS.md when info/exclude hides it without .ignore');

    fs.copyFileSync(path.join(treeOut, TREE_IGNORE_FILENAME), path.join(root, TREE_IGNORE_FILENAME));

    const visibleRg = runRg(['-l', 'generated from code']);
    assert.equal(visibleRg.status, 0, visibleRg.stderr);
    const hits = visibleRg.stdout.trim().split('\n').sort();
    assert.deepEqual(hits, ['ARCHLENS.md', 'src/app/ARCHLENS.md']);

    assert.equal(git('status', '--porcelain', '--untracked-files=all'), '');
});

test('summaries modules stay pure and pass the architecture gate', () => {
    const gate = spawnSync('pnpm', ['run', 'lint:architecture'], {
        cwd: path.resolve(__dirname, '..'),
        encoding: 'utf8',
        timeout: 30_000,
    });
    assert.ifError(gate.error);
    assert.equal(gate.status, 0, gate.stdout + gate.stderr);

    const summariesDir = path.resolve(__dirname, '../src/summaries');
    for (const name of fs.readdirSync(summariesDir)) {
        const src = fs.readFileSync(path.join(summariesDir, name), 'utf8');
        assert.doesNotMatch(src, /from ['"](?:node:)?(?:fs|child_process)['"]/);
    }
    const repoSnap = readGit(path.resolve(__dirname, '..'), 'HEAD');
    assert.ok(repoSnap.revision);
});

test('summaries extract file roles from leading or sole-export comments without inventing absent roles', (t) => {
    const { root, write, commit } = makeGitFixture(t);
    write('package.json', '{"name":"roles-repo","scripts":{"test":"node --test"}}');
    write('tsconfig.json', '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}');
    write(
        'src/mod/cargo.ts',
        [
            '#!/usr/bin/env node',
            '/** Purpose: Read Cargo workspace facts from the snapshot. */',
            'export function buildCargoFacts(): number { return 1; }',
        ].join('\n'),
    );
    write(
        'src/mod/line.ts',
        [
            '// eslint-disable-next-line',
            '// Parse manifest targets and dependency links.',
            'export function parseTargets(): number { return 2; }',
        ].join('\n'),
    );
    write(
        'src/mod/sole.ts',
        [
            "import { buildCargoFacts } from './cargo';",
            '',
            '/** Aggregate workspace targets from Cargo facts. */',
            'export function aggregateTargets(): number { return buildCargoFacts(); }',
        ].join('\n'),
    );
    write(
        'src/mod/multi.ts',
        [
            "import { parseTargets } from './line';",
            '/** Only about firstFn. */',
            'export function firstFn(): number { return parseTargets(); }',
            'export function secondFn(): number { return 2; }',
        ].join('\n'),
    );
    write('src/mod/plain.ts', 'export const plainFlag = true;\n');
    commit('roles initial');

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-roles-out-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const flatOut = path.join(work, 'flat');
    const treeOut = path.join(work, 'tree');
    const revDir = path.join(work, 'review');
    const reportTreeOut = path.join(work, 'report-tree');

    assert.equal(runCli(SUMMARIES_CLI, ['--repo', root, '--rev', 'HEAD', '--out', flatOut]).status, 0);
    assert.equal(
        runCli(SUMMARIES_CLI, ['--repo', root, '--rev', 'HEAD', '--layout', 'tree', '--out', treeOut]).status,
        0,
    );
    assert.equal(runCli(REVIEW_CLI, ['--repo', root, '--head', 'HEAD', '--out', revDir]).status, 0);
    assert.equal(runCli(SUMMARIES_CLI, ['--report', revDir, '--layout', 'tree', '--out', reportTreeOut]).status, 0);

    const flatText = fs.readFileSync(path.join(flatOut, 'src__mod.md'), 'utf8');
    const treeText = fs.readFileSync(path.join(treeOut, 'src/mod/ARCHLENS.md'), 'utf8');
    const reportTreeText = fs.readFileSync(path.join(reportTreeOut, 'src/mod/ARCHLENS.md'), 'utf8');
    assert.equal(treeText, reportTreeText);

    for (const text of [flatText, treeText]) {
        assert.match(text, /`cargo\.ts`: Read Cargo workspace facts from the snapshot\./);
        assert.match(text, /`line\.ts`: Parse manifest targets and dependency links\./);
        assert.match(text, /`sole\.ts`: Aggregate workspace targets from Cargo facts\./);
        assert.match(text, /Other: `multi\.ts`, `plain\.ts`/);
        assert.doesNotMatch(text, /no doc comment/);
        assert.doesNotMatch(text, /Only about firstFn/);
        assert.match(text, /`buildCargoFacts` \(`cargo\.ts`\)/);
        assert.match(text, /`plainFlag` \(`plain\.ts`\)/);
    }
});

test('summaries keep export source paths and report omissions under tight budgets', () => {
    const files = {
        'package.json': '{"name":"tight-paths"}',
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
    };
    for (let i = 0; i < 10; i++) {
        const name = `mod${String(i).padStart(2, '0')}`;
        files[`src/big/${name}.ts`] = [
            `/** Purpose: Handle ${name} workspace analysis responsibilities and reporting. */`,
            `export function fn${i}A(x: string): string { return x; }`,
            `export function fn${i}B(x: string): string { return x; }`,
        ].join('\n');
    }
    files['src/use/main.ts'] = ["import { fn00A } from '../big/mod00';", 'export const run = () => fn00A("ok");'].join(
        '\n',
    );

    const analysis = analyze(snapshotFromText(files, 'tight-paths'));
    const bundle = encodeSummaries(
        buildSummariesFacts(fromAnalysis(analysis, files, { repoName: 'tight-paths', maxTokens: 250 })),
        { layout: 'tree' },
    );
    const sec = bundle.sections.find((s) => s.physicalDir === 'src/big');
    assert.ok(sec);
    assert.equal(sec.overBudget, false, `expected <= 875 bytes, got ${sec.bytes}:\n${sec.text}`);

    const lines = sec.text.split('\n');
    const filesHeader = lines.find((l) => l.startsWith('- **Files**'));
    assert.match(filesHeader, /top \d+ by callers\/exports\/lines, \+\d+ omitted/);
    const exportsLine = lines.find((l) => l.startsWith('- **Exports**'));
    assert.match(exportsLine, /top \d+ by callers\/kind.*?, \+\d+$/);
    const listedExports = exportsLine.slice(exportsLine.indexOf(': ') + 2).replace(/, \+\d+$/, '');
    for (const entry of listedExports.split(', ')) {
        assert.match(entry, /^`[^`]+` \(`mod\d+\.ts`\)(?: `[^`]+`)?$/, `missing file path in export entry: ${entry}`);
    }
});

test('summaries keep root check commands, all covering tests, dependency symbols, no filler rows, and budget cap', () => {
    const files = {
        'package.json': JSON.stringify({
            name: 'summary-signals',
            packageManager: 'pnpm@12.15.0',
            scripts: {
                'build:a': 'node scripts/a.js',
                'build:b': 'node scripts/b.js',
                'build:c': 'node scripts/c.js',
                'build:d': 'node scripts/d.js',
                'build:e': 'node scripts/e.js',
                'build:f': 'node scripts/f.js',
                format: 'node scripts/q.js format',
                'format:check': 'node scripts/q.js format:check',
                lint: 'node scripts/q.js lint',
                'check:fast': 'node scripts/fast.js',
                test: 'node --test tests/*.test.ts',
            },
        }),
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
        'scripts/a.js': 'export const a = 1;\n',
        'scripts/b.js': 'export const b = 1;\n',
        'scripts/c.js': 'export const c = 1;\n',
        'scripts/d.js': 'export const d = 1;\n',
        'scripts/e.js': 'export const e = 1;\n',
        'scripts/f.js': 'export const f = 1;\n',
        'scripts/q.js': 'export const q = 1;\n',
        'scripts/fast.js': 'export const fast = 1;\n',
        'src/alpha/one.ts': [
            "import { SharedToken, type SharedShape } from '../beta/types';",
            'export function useAlpha(s: SharedShape): string { return `${SharedToken}:${s.id}`; }',
        ].join('\n'),
        'src/alpha/two.ts': 'export const alphaFlag = true;\n',
        'src/beta/types.ts': [
            "import { alphaFlag } from '../alpha/two';",
            'export const SharedToken = alphaFlag ? "on" : "off";',
            'export interface SharedShape { id: string; }',
            'export function extraBetaA(): number { return 1; }',
            'export function extraBetaB(): number { return 2; }',
        ].join('\n'),
        'src/broad/hub.ts': [
            'export const b1 = 1;',
            'export const b2 = 2;',
            'export const b3 = 3;',
            'export const b4 = 4;',
            'export const b5 = 5;',
        ].join('\n'),
        'src/alpha/broad-use.ts': [
            "import { b1, b2, b3, b4, b5 } from '../broad/hub';",
            'export const sumBroad = () => b1 + b2 + b3 + b4 + b5;',
        ].join('\n'),
        'src/alpha/alpha.test.ts': "import { useAlpha } from './one'; useAlpha({ id: 'x' });\n",
        'tests/t1.test.ts': "import { useAlpha } from '../src/alpha/one'; useAlpha({ id: '1' });\n",
        'tests/t2.test.ts': "import { useAlpha } from '../src/alpha/one'; useAlpha({ id: '2' });\n",
        'tests/t3.test.ts': "import { useAlpha } from '../src/alpha/one'; useAlpha({ id: '3' });\n",
    };

    const bundle = encodeSummaries(
        buildSummariesFacts(fromAnalysis(analyze(snapshotFromText(files, 'signals')), files, { repoName: 'signals' })),
        { layout: 'tree' },
    );
    const rootSec = bundle.sections.find((s) => s.physicalDir === '.');
    const alphaSec = bundle.sections.find((s) => s.physicalDir === 'src/alpha');
    assert.ok(rootSec && alphaSec);
    assert.equal(rootSec.overBudget, false, `root exceeded budget (${rootSec.bytes}B):\n${rootSec.text}`);
    assert.equal(alphaSec.overBudget, false, `alpha exceeded budget (${alphaSec.bytes}B):\n${alphaSec.text}`);
    assert.ok(rootSec.bytes <= 1225 && rootSec.approxTokens <= 350);
    assert.ok(alphaSec.bytes <= 1225 && alphaSec.approxTokens <= 350);

    const checksLine = rootSec.text.split('\n').find((l) => l.startsWith('- **Checks**'));
    assert.ok(checksLine, `expected Checks line in root:\n${rootSec.text}`);
    for (const cmd of ['format:check', 'lint', 'check:fast', 'test']) {
        assert.ok(checksLine.includes(`\`${cmd}\``), `missing ${cmd} in ${checksLine}`);
    }
    assert.doesNotMatch(checksLine, /\+\d+\s+more/);

    for (const sec of bundle.sections) {
        assert.doesNotMatch(sec.text, /no doc comment/, `filler row found in ${sec.physicalDir}`);
    }

    const testsLine = alphaSec.text.split('\n').find((l) => l.startsWith('- **Tests**'));
    assert.ok(testsLine);
    for (const tf of ['src/alpha/alpha.test.ts', 'tests/t1.test.ts', 'tests/t2.test.ts', 'tests/t3.test.ts']) {
        assert.ok(testsLine.includes(`\`${tf}\``), `missing test ${tf} in ${testsLine}`);
    }
    assert.doesNotMatch(testsLine, /\+\d+\s+more/);

    const depsLine = alphaSec.text.split('\n').find((l) => l.startsWith('- **Depends on**'));
    assert.ok(depsLine, `expected Depends on line in:\n${alphaSec.text}`);
    assert.match(depsLine, /`src\/beta` \(\d+e: `SharedShape`, `SharedToken`\)/);
    assert.match(depsLine, /`src\/broad` \(\d+e\)/);
    assert.doesNotMatch(depsLine, /`src\/broad` \(\d+e: /);
});

test('summaries exclude non-test fixtures, compact 30+ tests within 350-token cap, and retain core module sections', () => {
    const files = {
        'package.json': JSON.stringify({
            name: 'many-tests',
            scripts: { test: 'node --test tests/*.test.ts' },
        }),
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
        'src/shared/util.ts': 'export function helperUtil(x: string): string { return x; }\n',
        'src/core/engine.ts': [
            "import { helperUtil } from '../shared/util';",
            '/** Core orchestrator entrypoint for processing inputs. */',
            'export function runCore(v: string): string { return helperUtil(v); }',
            'export function buildState(v: string): string { return v; }',
            'export const CORE_VERSION = 1;',
        ].join('\n'),
        'src/core/extra.ts': 'export function coreExtra(): number { return 42; }\n',
        'src/consumer/app.ts': [
            "import { runCore } from '../core/engine';",
            'export const runApp = () => runCore("ok");',
        ].join('\n'),
        'tests/fixtures/helper.cjs': [
            "import { runCore } from '../../src/core/engine';",
            'export const fixtureCall = () => runCore("fixture");',
        ].join('\n'),
    };
    for (let i = 0; i < 16; i++) {
        const idx = String(i).padStart(2, '0');
        files[`tests/alpha-${idx}.test.ts`] = `import { runCore } from '../src/core/engine'; runCore('a${idx}');\n`;
        files[`tests/beta-${idx}.test.ts`] =
            `import { buildState } from '../src/core/engine'; buildState('b${idx}');\n`;
    }

    const bundle = encodeSummaries(
        buildSummariesFacts(
            fromAnalysis(analyze(snapshotFromText(files, 'many-tests')), files, { repoName: 'many-tests' }),
        ),
        { layout: 'tree' },
    );
    const coreSec = bundle.sections.find((s) => s.physicalDir === 'src/core');
    assert.ok(coreSec);
    assert.equal(coreSec.overBudget, false, `src/core exceeded budget (${coreSec.bytes}B):\n${coreSec.text}`);
    assert.ok(coreSec.bytes <= 1225 && coreSec.approxTokens <= 350);
    assert.match(coreSec.text, /- \*\*Files\*\*/);
    assert.match(coreSec.text, /- \*\*Exports\*\*/);
    assert.match(coreSec.text, /- \*\*Depends on\*\*/);
    assert.match(coreSec.text, /- \*\*Depended on by\*\*/);
    assert.match(coreSec.text, /- \*\*Tests\*\*/);
    assert.match(coreSec.text, /tests\/alpha-\*\.test\.ts` \(16\)/);
    assert.match(coreSec.text, /tests\/beta-\*\.test\.ts` \(16\)/);
    assert.doesNotMatch(coreSec.text, /tests\/fixtures\/helper\.cjs/);
});

test('summaries name the folders and files they leave out', () => {
    const files = { 'src/a/a.ts': 'export const a = 1;\n' };
    const input = fromAnalysis(analyze(snapshotFromText(files, 'left-out')), files, { repoName: 'left-out' });
    const lines = uncoveredLines(
        input,
        ['src/a'],
        ['src/a/a.ts', 'src/a/helper.py', 'engine/src/lib.rs', 'shaders/blur.wgsl', 'README.md'],
        ['src/a/a.ts: parse error'],
    );
    assert.deepEqual(lines, [
        'No summary for 2 folder(s), only JavaScript and TypeScript are read: engine/src (Rust), shaders (WGSL)',
        'Not read in summarised folders: src/a/helper.py',
        'Read with errors: src/a/a.ts',
    ]);
});
