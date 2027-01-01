'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const engineContract = require('../dist/core/engine-contract');
const { cacheContentIdentity, computeCacheContentIdentity } = require('../dist/core/cache-identity');
const { readCachedBundle, readCachedFacts, resolveCacheLayout } = require('../dist/cli/cache');
const { snapshotFromText } = require('../dist/review/build');
const { analysisCache } = require('../dist/workspace/cache');

test('cache hits across label/revision changes and misses across files, scope, inventory, and config', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-u10-cache-hit-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const snap = snapshotFromText({ 'a.ts': 'export function a() { return 1; }' }, 'one');
    const cache = analysisCache(dir);
    const first = cache.analyze(snap);
    const hit = cache.analyze({ ...snap, label: 'two', revision: 'rev-2' });
    assert.deepEqual(cache.stats, { hits: 1, misses: 1, invalid: 0 });
    assert.equal(hit.label, 'two');
    assert.equal(hit.revision, 'rev-2');
    assert.deepEqual(hit.nodes, first.nodes);
    assert.deepEqual(hit.edges, first.edges);

    cache.analyze({ ...snap, scope: 'subset', scopeNote: 'partial' });
    assert.equal(cache.stats.misses, 2);
    cache.analyze({ ...snap, files: { ...snap.files, 'b.ts': 'export const b = 2;' } });
    assert.equal(cache.stats.misses, 3);
    cache.analyze({ ...snap, inventory: [...snap.inventory, 'uncaptured.ts'] });
    assert.equal(cache.stats.misses, 4);

    const other = analysisCache(dir, { tests: ['**/*.spec.ts'] });
    other.analyze(snap);
    assert.equal(other.stats.misses, 1);

    const entries = fs.readdirSync(dir).filter((name) => name.endsWith('.json.gz'));
    assert.ok(entries.length > 0);
    const stored = JSON.parse(gunzipSync(fs.readFileSync(path.join(dir, entries[0]))).toString());
    assert.ok(Array.isArray(stored.analysis.nodes));
    assert.ok(Array.isArray(stored.analysis.edges));
    assert.equal(stored.analysis.program, undefined);
    assert.equal(stored.analysis.checker, undefined);
});

test('cache keys follow engine-contract compilerIdentity and projection version', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-u10-cache-identity-'));
    const originalIdentity = engineContract.compilerIdentity;
    t.after(() => {
        engineContract.compilerIdentity = originalIdentity;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const identity = originalIdentity();
    const compiler = require('arch-engine/engine').compilerIdentity();
    assert.match(compiler, /^typescript\/7\.1\.2:@typescript\/typescript-\S+;/);
    assert.match(compiler, /;typescript-v4;facts\/8;/);
    assert.doesNotMatch(compiler, /(?:^|;)ts-morph\//);
    assert.doesNotMatch(compiler, /(?:^|;)typescript\/6\./);
    assert.ok(identity.includes(`;${compiler};`));
    assert.match(identity, /^arch-engine\/\S+;yaml\/\S+;minimatch\/\S+;projection\/3$/);

    const snap = snapshotFromText({ 'a.ts': 'export const a = 1;' }, 'one');
    const sha256 = (value) => createHash('sha256').update(value).digest('hex');
    const v4Version = sha256(`workspace-cache/4\0${cacheContentIdentity()}\0${JSON.stringify({})}`);
    const v4Key = sha256(
        v4Version +
            '\0' +
            JSON.stringify({
                files: Object.entries(snap.files).sort(([a], [b]) => a.localeCompare(b)),
                scope: snap.scope,
                scopeNote: snap.scopeNote,
                inventory: snap.inventory,
            }),
    );
    const staleAnalysis = { nodes: [], edges: [] };
    fs.writeFileSync(
        path.join(dir, `${v4Key}.json.gz`),
        gzipSync(
            JSON.stringify({ key: v4Key, digest: sha256(JSON.stringify(staleAnalysis)), analysis: staleAnalysis }),
        ),
    );

    const cache = analysisCache(dir);
    const first = cache.analyze(snap);
    assert.ok(first.nodes.some((node) => node.file === 'a.ts'));
    assert.deepEqual(cache.stats, { hits: 0, misses: 1, invalid: 0 });

    engineContract.compilerIdentity = () => identity.replace('projection/3', 'projection/2');
    cache.analyze(snap);
    assert.deepEqual(cache.stats, { hits: 0, misses: 2, invalid: 0 });

    engineContract.compilerIdentity = () =>
        identity
            .replace('typescript-v4;facts/8', 'ts-morph/28.0.0;typescript/6.0.2;typescript-v3;facts/7')
            .replace('projection/3', 'projection/2');
    cache.analyze(snap);
    assert.deepEqual(cache.stats, { hits: 0, misses: 3, invalid: 0 });

    engineContract.compilerIdentity = () =>
        'engine/0.0.0;ts-morph/0.0.0;typescript/0.0.0;yaml/0.0.0;minimatch/0.0.0;projection/1';
    cache.analyze(snap);
    assert.deepEqual(cache.stats, { hits: 0, misses: 4, invalid: 0 });

    engineContract.compilerIdentity = originalIdentity;
    cache.analyze({ ...snap, label: 'renamed', revision: 'new' });
    assert.deepEqual(cache.stats, { hits: 1, misses: 4, invalid: 0 });
});

test('the installed engine must match the precise scope named in the npm alias', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-engine-alias-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const manifest = path.join(dir, 'package.json');
    const root = path.join(dir, 'node_modules', 'arch-engine');
    const entry = path.join(root, 'dist', 'cjs', 'engine', 'index.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ dependencies: { 'arch-engine': 'npm:@approved/arch-engine@0.2.2' } }));
    const installed = path.join(root, 'package.json');
    fs.writeFileSync(installed, JSON.stringify({ name: '@approved/arch-engine' }));
    assert.equal(engineContract.resolvePackageRoot('arch-engine', entry, manifest), root);
    for (const name of ['@other/arch-engine', '@approved/unrelated', 'arch-engine']) {
        fs.writeFileSync(installed, JSON.stringify({ name }));
        assert.throws(() => engineContract.resolvePackageRoot('arch-engine', entry, manifest), /Cannot resolve/);
    }
});

test('missing identity bypasses warm workspace and CLI caches without publishing a replacement', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cache-bypass-'));
    const original = engineContract.compilerIdentity;
    t.after(() => {
        engineContract.compilerIdentity = original;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const snapshot = snapshotFromText({ 'a.ts': 'export const a = 1;' }, 'one');
    const cache = analysisCache(dir);
    const first = cache.analyze(snapshot);
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    const warm = cacheContentIdentity();
    assert.ok(warm);
    engineContract.compilerIdentity = () => undefined;
    assert.equal(cacheContentIdentity(), undefined);
    assert.equal(computeCacheContentIdentity(), undefined);
    const layout = resolveCacheLayout({ repo: dir, cwd: dir, warn() {} });
    assert.equal(layout.disabledReason, 'no-content-identity');
    assert.equal(layout.enabled, false);
    assert.equal(readCachedBundle(layout, '0'.repeat(64)), undefined);
    assert.equal(readCachedFacts(layout, '0'.repeat(64)), undefined);
    assert.deepEqual(cache.analyze(snapshot).nodes, first.nodes);
    assert.deepEqual(cache.stats, { hits: 0, misses: 2, invalid: 0 });
    assert.deepEqual(fs.readdirSync(dir), files);
    engineContract.compilerIdentity = original;
    assert.equal(cacheContentIdentity(), warm);
    cache.analyze(snapshot);
    assert.equal(cache.stats.hits, 1);
});

test('warmed old, corrupt, mismatched, or symlinked cache entries safely miss and rebuild', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-u10-cache-rebuild-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const snap = snapshotFromText({ 'a.ts': 'export function a() { return 1; }' }, 'one');
    const cache = analysisCache(dir);
    cache.analyze(snap);

    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json.gz'));
    assert.equal(files.length, 1);
    const cacheFile = path.join(dir, files[0]);

    fs.writeFileSync(cacheFile, 'broken-cache-bytes');
    const rebuilt = cache.analyze(snap);
    assert.equal(cache.stats.invalid, 1);
    assert.equal(cache.stats.misses, 2);
    assert.ok(rebuilt.nodes.some((node) => node.file === 'a.ts'));

    cache.analyze(snap);
    assert.equal(cache.stats.hits, 1);

    const parsed = JSON.parse(gunzipSync(fs.readFileSync(cacheFile)).toString());
    fs.writeFileSync(cacheFile, gzipSync(JSON.stringify({ ...parsed, digest: 'tampered-digest' })));
    cache.analyze(snap);
    assert.equal(cache.stats.invalid, 2);
    assert.equal(cache.stats.misses, 3);

    fs.writeFileSync(cacheFile, gzipSync(JSON.stringify({ ...parsed, key: 'legacy-key', analysis: { nodes: [] } })));
    cache.analyze(snap);
    assert.equal(cache.stats.invalid, 3);
    assert.equal(cache.stats.misses, 4);

    const target = path.join(dir, 'outside-target.txt');
    fs.writeFileSync(target, 'not-cache');
    fs.rmSync(cacheFile);
    fs.symlinkSync(target, cacheFile);
    cache.analyze(snap);
    assert.equal(cache.stats.invalid, 4);
    assert.equal(cache.stats.misses, 5);
    assert.equal(fs.lstatSync(cacheFile).isSymbolicLink(), false);
    assert.equal(fs.lstatSync(cacheFile).isFile(), true);

    cache.analyze(snap);
    assert.equal(cache.stats.hits, 2);
});

test('caller option mutations invalidate cache and publication failure cleans temp files without target execution', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-u10-cache-inject-'));
    const originalRename = fs.renameSync;
    const previousSentinel = globalThis.__archlensU10TargetExecutionSentinel;
    delete globalThis.__archlensU10TargetExecutionSentinel;
    t.after(() => {
        fs.renameSync = originalRename;
        if (previousSentinel === undefined) delete globalThis.__archlensU10TargetExecutionSentinel;
        else globalThis.__archlensU10TargetExecutionSentinel = previousSentinel;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const hostile = snapshotFromText(
        { 'a.ts': 'globalThis.__archlensU10TargetExecutionSentinel = true; export const a = 1;' },
        'hostile',
    );
    const config = { tests: ['**/*.test.ts'] };
    const cache = analysisCache(dir, config);
    assert.equal(cache.analyze(hostile).nodes.find((node) => node.id === 'a.ts#file').test, false);
    config.tests = ['a.ts'];
    assert.equal(cache.analyze(hostile).nodes.find((node) => node.id === 'a.ts#file').test, true);
    assert.deepEqual(cache.stats, { hits: 0, misses: 2, invalid: 0 });
    assert.equal(globalThis.__archlensU10TargetExecutionSentinel, undefined);

    const failDir = path.join(dir, 'fail');
    const failCache = analysisCache(failDir);
    fs.renameSync = () => {
        throw new Error('publication failed');
    };
    assert.throws(() => failCache.analyze(hostile), /publication failed/);
    assert.deepEqual(fs.readdirSync(failDir), []);
    assert.equal(globalThis.__archlensU10TargetExecutionSentinel, undefined);
});
