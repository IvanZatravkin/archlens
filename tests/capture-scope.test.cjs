'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readGit, readDirectory } = require('../dist/core/snapshots');
const { toEngineSnapshot } = require('../dist/core/engine-snapshot');
const { readReviewGit, readReviewDirectory } = require('../dist/review/snapshot');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { lineLimit, renderFactsText, reportFacts } = require('../dist/report/facts');

function gitFixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-capture-scope-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) =>
        execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'ArchLens Test');
    git('config', 'user.email', 'test@localhost');
    const write = (file, text) => {
        const absolute = path.join(root, file);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, text);
    };
    return { root, git, write };
}

test('include selects source files without pruning directories and keeps bypassed config files', (t) => {
    const { root, git, write } = gitFixture(t);
    const source = 'export const value = 1;\n';
    for (const [file, text] of Object.entries({
        'src/a.ts': source,
        'outside.ts': 'export const outside = true;\n',
        'notes/readme.md': 'Notes\n',
        'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
        'package.json': '{"name":"fixture"}\n',
        'tsconfig.json': '{"compilerOptions":{}}\n',
    }))
        write(file, text);
    git('add', '.');
    git('commit', '-m', 'capture fixture');

    const config = { include: ['src/**'] };
    const expectedCoreFiles = ['package.json', 'src/a.ts', 'tsconfig.json'];
    for (const snapshot of [readGit(root, 'HEAD', config), readDirectory(root, 'directory', config)]) {
        assert.deepEqual(Object.keys(snapshot.files).sort(), expectedCoreFiles);
        assert(snapshot.inventory.includes('outside.ts'));
    }

    const reviewSnapshots = [readReviewGit(root, 'HEAD', config), readReviewDirectory(root, 'directory', config)];
    for (const snapshot of reviewSnapshots) {
        for (const file of ['src/a.ts', 'Cargo.toml', 'package.json', 'tsconfig.json']) {
            assert.equal(snapshot.entries.find((entry) => entry.path === file)?.availability, 'embedded', file);
            assert.equal(snapshot.files[file] !== undefined, true, file);
        }
        for (const file of ['outside.ts', 'notes/readme.md'])
            assert.equal(snapshot.entries.find((entry) => entry.path === file)?.availability, 'excluded', file);
    }

    const excludedPackage = { ...config, exclude: ['package.json'] };
    for (const snapshot of [readGit(root, 'HEAD', excludedPackage), readDirectory(root, 'directory', excludedPackage)])
        assert.equal(snapshot.files['package.json'], undefined);
    for (const snapshot of [
        readReviewGit(root, 'HEAD', excludedPackage),
        readReviewDirectory(root, 'directory', excludedPackage),
    ]) {
        assert.equal(snapshot.entries.find((entry) => entry.path === 'package.json')?.availability, 'excluded');
        assert.equal(snapshot.files['package.json'], undefined);
    }

    const engineInput = {
        label: 'engine',
        scope: 'fixture',
        files: {
            'src/a.ts': source,
            'outside.ts': 'export const outside = true;\n',
            'Cargo.toml': '[package]\n',
            'package.json': '{"name":"fixture"}\n',
            'tsconfig.json': '{"compilerOptions":{}}\n',
        },
    };
    const engine = toEngineSnapshot(engineInput, config);
    assert.deepEqual(Object.keys(engine.files).sort(), ['Cargo.toml', 'package.json', 'src/a.ts', 'tsconfig.json']);
    assert(engine.uncaptured.some((entry) => entry.path === 'outside.ts'));
    assert.equal(toEngineSnapshot(engineInput, excludedPackage).files['package.json'], undefined);
});

test('a bare directory name in exclude prunes the directory from a directory snapshot', (t) => {
    const { root, write } = gitFixture(t);
    write('private/x.ts', 'export const secret = 1;\n');
    write('src/a.ts', 'export const value = 1;\n');

    const snapshot = readDirectory(root, 'directory', { include: ['src/**'], exclude: ['private'] });
    assert.deepEqual(Object.keys(snapshot.files), ['src/a.ts']);
    assert(!snapshot.inventory.includes('private/x.ts'));
});

test('excluded changed files disclose config exclusion while binary files retain the uncaptured message', () => {
    const base = snapshotFromText(
        {
            'src/excluded.ts': 'export const value = 1;\n',
            'assets/sound.ogg': 'old audio bytes',
        },
        'Base',
    );
    for (const [file, availability] of [
        ['src/excluded.ts', 'excluded'],
        ['assets/sound.ogg', 'binary'],
    ]) {
        base.entries.find((entry) => entry.path === file).availability = availability;
        delete base.files[file];
    }
    const head = snapshotFromText(
        {
            'src/excluded.ts': 'export const value = 2;\n',
            'assets/sound.ogg': 'new audio bytes',
        },
        'Head',
    );
    const facts = reportFacts(buildViews(base, head));
    const excluded = facts.changed.find((file) => file.file === 'src/excluded.ts');
    assert.equal(excluded.excluded, true);
    assert.equal(excluded.uncaptured, true);
    assert.equal(excluded.stat, 'changed, excluded by config');
    assert.equal(lineLimit(excluded), 'changed lines not computable for src/excluded.ts (excluded by config)');

    const binary = facts.changed.find((file) => file.file === 'assets/sound.ogg');
    assert.equal(binary.excluded, undefined);
    assert.equal(binary.uncaptured, true);
    assert.equal(binary.stat, 'changed, lines not computable');
    assert.equal(
        lineLimit(binary),
        'changed lines not computable for assets/sound.ogg (text not captured on one side)',
    );
});

test('changed Rust files display in rust group and preserve the TypeScript-absent gap', () => {
    const data = buildViews(
        snapshotFromText({ 'src/lib.rs': 'pub fn value() -> u32 { 1 }\n' }, 'Base'),
        snapshotFromText({ 'src/lib.rs': 'pub fn value() -> u32 { 2 }\n' }, 'Head'),
    );
    assert.equal(data.artifacts.find((artifact) => artifact.path === 'src/lib.rs').category, 'text');

    const text = renderFactsText(reportFacts(data));
    assert.match(text, /\n {2}rust \(1\)\n/);
    assert.doesNotMatch(text, /\n {2}text \(\d+\)\n/);
    assert.match(text, /no TypeScript or JavaScript at head: lanes are authored lanes/);
    assert.match(text, /\n {2}head: 0\n/);
    assert.doesNotMatch(text, /entry-required/);

    const mjsOnly = buildViews(
        snapshotFromText(
            { 'src/lib.rs': 'pub fn v() -> u32 { 1 }\n', 'scripts/check.mjs': 'console.log(1);\n' },
            'Base',
        ),
        snapshotFromText(
            { 'src/lib.rs': 'pub fn v() -> u32 { 2 }\n', 'scripts/check.mjs': 'console.log(2);\n' },
            'Head',
        ),
    );
    const mjsText = renderFactsText(reportFacts(mjsOnly));
    assert.match(mjsText, /only standalone \.mjs\/\.cjs scripts at head \(no app TS\/JS entry\)/);
});
