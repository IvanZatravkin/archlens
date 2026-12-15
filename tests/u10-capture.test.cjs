'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { snapshotLimits, VIRTUAL_ROOT } = require('arch-engine/snapshot');
const { resolveSnapshotTsconfig, storedReviewSnapshot, toEngineSnapshot } = require('../dist/core/engine-snapshot');

test('converts captured text and omitted bytes into an Engine snapshot with accurate limits', () => {
    const snapshot = {
        label: 'head',
        revision: 'a'.repeat(40),
        scope: 'repository',
        files: {
            'tsconfig.json': '{}',
            'src/app.ts': 'export const value = 1;\n',
        },
        entries: [
            { path: 'tsconfig.json', size: 2, availability: 'embedded' },
            { path: 'src/app.ts', size: 24, availability: 'embedded' },
            { path: 'src/big.ts', size: 5_000_000, availability: 'oversize' },
            { path: 'assets/logo.png', size: 2048, availability: 'binary' },
            { path: 'src/link.ts', size: 14, availability: 'symlink' },
            { path: 'vendor/sub', size: 0, availability: 'submodule' },
            { path: 'src/omitted.ts', size: 80, availability: 'excluded' },
            { path: 'node_modules/pkg/index.js', size: 120, availability: 'excluded' },
            { path: 'src/missing.ts', availability: 'unavailable' },
            { path: 'src/dropped.ts', size: 19, availability: 'embedded' },
        ],
        inventory: ['tsconfig.json', 'src/app.ts', 'src/extra.ts', '.git/HEAD'],
    };

    const result = toEngineSnapshot(snapshot);
    assert.deepEqual(result.files, {
        'src/app.ts': 'export const value = 1;\n',
        'tsconfig.json': '{}',
    });
    assert.deepEqual(result.directories, ['src']);
    assert.deepEqual(result.uncaptured, [
        { path: '.git/HEAD', kind: 'directory', reason: 'dependency-or-vcs-directory' },
        { path: 'assets/logo.png', kind: 'file', reason: 'not-selected', size: 2048 },
        { path: 'node_modules/pkg/index.js', kind: 'directory', reason: 'dependency-or-vcs-directory', size: 120 },
        { path: 'src/big.ts', kind: 'file', reason: 'too-large', size: 5_000_000 },
        { path: 'src/dropped.ts', kind: 'file', reason: 'not-selected', size: 19 },
        { path: 'src/extra.ts', kind: 'file', reason: 'not-selected' },
        { path: 'src/link.ts', kind: 'symlink', reason: 'symlink-not-followed', size: 14 },
        { path: 'src/missing.ts', kind: 'file', reason: 'not-selected' },
        { path: 'src/omitted.ts', kind: 'file', reason: 'not-selected', size: 80 },
        { path: 'vendor/sub', kind: 'directory', reason: 'nested-repository', size: 0 },
    ]);

    const limits = snapshotLimits(result).map((entry) => entry.path);
    assert.deepEqual(limits, [
        'src/big.ts',
        'src/dropped.ts',
        'src/extra.ts',
        'src/link.ts',
        'src/missing.ts',
        'src/omitted.ts',
        'vendor/sub',
    ]);
});

test('filters declared excludes from captured files and retains omitted byte counts in inventory', () => {
    const secretText = 'export const secret = "private";\n';
    const workspaceText = 'packages:\n  - "packages/*"\n';
    const result = toEngineSnapshot(
        {
            label: 'excluded',
            scope: 'fixture',
            files: {
                'src/keep.ts': 'export const ok = true;\n',
                'src/secret.ts': secretText,
                'dist/bundle.js': 'console.log(1);\n',
                'pnpm-workspace.yaml': workspaceText,
            },
        },
        { exclude: ['src/secret.ts', 'pnpm-workspace.yaml'] },
    );

    assert.deepEqual(result.files, { 'src/keep.ts': 'export const ok = true;\n' });
    assert.deepEqual(result.uncaptured, [
        {
            path: 'dist/bundle.js',
            kind: 'file',
            reason: 'not-selected',
            size: Buffer.byteLength('console.log(1);\n', 'utf8'),
        },
        {
            path: 'pnpm-workspace.yaml',
            kind: 'file',
            reason: 'not-selected',
            size: Buffer.byteLength(workspaceText, 'utf8'),
        },
        {
            path: 'src/secret.ts',
            kind: 'file',
            reason: 'not-selected',
            size: Buffer.byteLength(secretText, 'utf8'),
        },
    ]);
});

test('preserves root and side identity across repository, subset and fixture scopes', () => {
    const repoSnap = toEngineSnapshot({
        label: 'base',
        revision: 'b'.repeat(40),
        scope: 'repository',
        files: { 'src/a.ts': 'export const a = 1;\n' },
    });
    assert.equal(repoSnap.label, 'base');
    assert.equal(repoSnap.revision, 'b'.repeat(40));
    assert.equal(repoSnap.source, 'git');
    assert.equal(repoSnap.root, VIRTUAL_ROOT);

    const dirSnap = toEngineSnapshot(
        {
            label: 'After',
            scope: 'subset',
            files: { 'src/a.ts': 'export const a = 1;\n' },
        },
        { root: '/workspace/app/' },
    );
    assert.equal(dirSnap.label, 'After');
    assert.equal(dirSnap.source, 'directory');
    assert.equal(dirSnap.root, '/workspace/app');

    const withOmission = toEngineSnapshot({
        label: 'head',
        scope: 'fixture',
        files: { 'src/a.ts': 'export const a = 1;\n' },
        inventory: ['src/a.ts', 'src/b.ts'],
    });
    const withoutOmission = toEngineSnapshot({
        label: 'head',
        scope: 'fixture',
        files: { 'src/a.ts': 'export const a = 1;\n' },
    });
    assert.equal(withoutOmission.source, 'memory');
    assert.notEqual(withOmission.fingerprint, withoutOmission.fingerprint);
});

test('reconstructs stored review artifacts per side with renames and omitted entries', () => {
    const stored = {
        review: {
            base: {
                label: 'base-ref',
                revision: '1'.repeat(40),
                scope: 'repository',
                inventory: ['src/old.ts', 'src/extra-base.ts'],
            },
            head: {
                label: 'head-ref',
                revision: '2'.repeat(40),
                scope: 'repository',
                inventory: ['src/new.ts', 'src/large.ts'],
            },
            sources: {
                base: { 'src/old.ts': 'export function f() { return 1; }\n' },
                head: { 'src/new.ts': 'export function f() { return 2; }\n' },
            },
        },
        artifacts: [
            {
                path: 'src/new.ts',
                previousPath: 'src/old.ts',
                before: { path: 'src/old.ts', size: 34, availability: 'embedded' },
                after: { path: 'src/new.ts', size: 34, availability: 'embedded' },
            },
            {
                path: 'src/large.ts',
                after: { path: 'src/large.ts', size: 9_000_000, availability: 'oversize' },
            },
        ],
    };

    const base = storedReviewSnapshot(stored, 'base');
    const head = storedReviewSnapshot(stored, 'head');

    assert.equal(base.label, 'base-ref');
    assert.equal(base.revision, '1'.repeat(40));
    assert.equal(base.source, 'git');
    assert.deepEqual(base.files, { 'src/old.ts': 'export function f() { return 1; }\n' });
    assert.deepEqual(base.uncaptured, [{ path: 'src/extra-base.ts', kind: 'file', reason: 'not-selected' }]);

    assert.equal(head.label, 'head-ref');
    assert.equal(head.revision, '2'.repeat(40));
    assert.deepEqual(head.files, { 'src/new.ts': 'export function f() { return 2; }\n' });
    assert.deepEqual(head.uncaptured, [{ path: 'src/large.ts', kind: 'file', reason: 'too-large', size: 9_000_000 }]);
});

test('retains alternate authored-report tsconfig bytes and distinguishes missing explicit configs', () => {
    const snap = toEngineSnapshot(
        {
            label: 'head',
            scope: 'fixture',
            files: {
                'tsconfig.json': JSON.stringify({ include: [] }),
                'configs/review.json': JSON.stringify({
                    compilerOptions: { allowJs: true },
                    include: ['../src/**/*.js'],
                }),
                'src/plain.js': 'export function f() {}\n',
            },
        },
        { tsconfig: 'configs/review.json' },
    );

    assert.ok(snap.files['configs/review.json']);
    assert.deepEqual(resolveSnapshotTsconfig(snap, { tsconfig: 'configs/review.json' }), {
        tsconfig: 'configs/review.json',
        captured: true,
    });
    assert.deepEqual(resolveSnapshotTsconfig(snap, { tsconfig: 'custom/tsconfig.missing.json' }), {
        tsconfig: 'custom/tsconfig.missing.json',
        captured: false,
    });
    assert.deepEqual(resolveSnapshotTsconfig(snap), {
        tsconfig: 'tsconfig.json',
        captured: true,
    });

    const jsOnly = toEngineSnapshot({
        label: 'js',
        scope: 'fixture',
        files: {
            'jsconfig.json': '{}',
            'src/plain.js': 'export function f() {}\n',
        },
    });
    assert.deepEqual(resolveSnapshotTsconfig(jsOnly), { tsconfig: 'jsconfig.json', captured: true });
    assert.deepEqual(resolveSnapshotTsconfig({ files: { 'src/a.ts': 'export const a = 1;' } }), {
        tsconfig: undefined,
        captured: false,
    });
});

test('rejects unsafe paths in captured files, inventory and alternate config inputs', () => {
    assert.throws(
        () => toEngineSnapshot({ label: 'bad', scope: 'fixture', files: { '../../host-secret.ts': 'x' } }),
        /Unsafe repository path/,
    );
    assert.throws(
        () =>
            toEngineSnapshot({
                label: 'bad',
                scope: 'fixture',
                files: {},
                inventory: ['/etc/passwd'],
            }),
        /Unsafe repository path/,
    );
    assert.throws(
        () =>
            toEngineSnapshot(
                { label: 'bad', scope: 'fixture', files: { 'src/a.ts': 'export const a = 1;' } },
                { tsconfig: '../outside.json' },
            ),
        /Unsafe repository path/,
    );
});
