'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { wgslFactsKey } = require('arch-engine/wgsl');
const { rustParserWasmPath } = require('arch-engine/rust');
const { storeCacheFileName } = require('arch-engine/snapshot');
const { cacheContentIdentity, computeCacheContentIdentity } = require('../dist/core/cache-identity');
const { validateConfig } = require('../dist/core/config');
const {
    bundleCacheKey,
    createCacheRunStats,
    createDeferredStoreCache,
    formatCacheSummary,
    openWrappedStoreCache,
    pruneCache,
    readCachedBundle,
    readCachedFacts,
    resolveCacheLayout,
    writeCachedBundle,
    writeCachedFacts,
} = require('../dist/cli/cache');
const {
    PARALLEL_ANALYSIS_MIN_FREE_BYTES,
    availableMemoryBytes,
    canAnalyzeSidesInParallel,
    startReviewAnalysisWorkers,
} = require('../dist/cli/review-workers');
const { writeFactsAndPersist } = require('../dist/cli/report');
const { getRustParserKey, getWgslParser } = require('../dist/cli/wgsl-loader');
const { openReportEngine, reportQueryAnchorSides, sideHasWgslSources } = require('../dist/report/engine-anchor');
const { renderFactsText, reportFacts } = require('../dist/report/facts');
const { parseReportFile } = require('../dist/report/file');
const { resolveReport } = require('../dist/report/resolve');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');
const { getRustParser } = require('../dist/rust/modules');

const ROOT = path.resolve(__dirname, '..');
const REV = 'a'.repeat(40);
const storeCacheSuffix = storeCacheFileName('cache-key').slice('cache-key'.length);
const isStoreCacheFile = (file) => file.endsWith(storeCacheSuffix);

function runGit(repo, args) {
    const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 20_000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout.trim();
}

test('cacheContentIdentity hashes ArchLens JS + arch-engine assets and fails closed on empty/invalid dirs', (t) => {
    const first = cacheContentIdentity();
    const second = cacheContentIdentity();
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(first, second);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cache-id-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const lensDir = path.join(tmp, 'lens-dist');
    const engineDir = path.join(tmp, 'engine-dist');
    fs.mkdirSync(path.join(lensDir, 'cli'), { recursive: true });
    fs.mkdirSync(path.join(engineDir, 'wgsl'), { recursive: true });
    fs.writeFileSync(path.join(lensDir, 'cli', 'report.js'), 'exports.a = 1;\n');
    fs.writeFileSync(path.join(engineDir, 'engine.js'), 'exports.b = 1;\n');
    fs.writeFileSync(path.join(engineDir, 'wgsl', 'naga_bridge.wasm'), Buffer.from([0, 97, 115, 109, 1]));

    const baseHash = computeCacheContentIdentity({ archLensDistDir: lensDir, engineDistDir: engineDir });
    assert.match(baseHash, /^[0-9a-f]{64}$/);

    fs.writeFileSync(path.join(lensDir, 'cli', 'report.js'), 'exports.a = 2;\n');
    const afterLensEdit = computeCacheContentIdentity({ archLensDistDir: lensDir, engineDistDir: engineDir });
    assert.notEqual(afterLensEdit, baseHash);

    fs.writeFileSync(path.join(engineDir, 'wgsl', 'naga_bridge.wasm'), Buffer.from([0, 97, 115, 109, 2]));
    const afterWasmEdit = computeCacheContentIdentity({ archLensDistDir: lensDir, engineDistDir: engineDir });
    assert.notEqual(afterWasmEdit, afterLensEdit);

    const emptyEngine = path.join(tmp, 'empty-engine');
    fs.mkdirSync(emptyEngine, { recursive: true });
    assert.equal(computeCacheContentIdentity({ archLensDistDir: lensDir, engineDistDir: emptyEngine }), undefined);

    const emptyLens = path.join(tmp, 'empty-lens');
    fs.mkdirSync(emptyLens, { recursive: true });
    assert.equal(computeCacheContentIdentity({ archLensDistDir: emptyLens, engineDistDir: engineDir }), undefined);

    assert.equal(computeCacheContentIdentity({ packageName: 'nonexistent-arch-engine-pkg' }), undefined);

    const warnings = [];
    const disabled = resolveCacheLayout({
        repo: tmp,
        contentIdentity: undefined,
        warn: (msg) => warnings.push(msg),
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.disabledReason, 'no-content-identity');
    assert.equal(warnings.length, 1);
});

test('resolveCacheLayout rejects cache directories inside repo, review, or cwd git root and falls back outside', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cache-layout-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const repoDir = path.join(tmp, 'repo');
    const reviewDir = path.join(tmp, 'review');
    const outsideDir = path.join(tmp, 'outside-cache');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(reviewDir, { recursive: true });
    runGit(repoDir, ['init', '-q']);

    const warnings1 = [];
    const inRepo = resolveCacheLayout({
        repo: repoDir,
        cacheDir: path.join(repoDir, '.cache'),
        cwd: tmp,
        contentIdentity: 'f'.repeat(64),
        warn: (msg) => warnings1.push(msg),
    });
    assert.equal(inRepo.enabled, true);
    assert.equal(inRepo.fallbackUsed, true);
    assert.equal(warnings1.length, 1);
    assert.ok(!inRepo.cacheRoot.startsWith(fs.realpathSync(repoDir)));
    assert.equal(inRepo.contentId, 'f'.repeat(24));

    const warnings2 = [];
    const inReview = resolveCacheLayout({
        review: reviewDir,
        cacheDir: path.join(reviewDir, 'nested'),
        cwd: tmp,
        contentIdentity: 'e'.repeat(64),
        warn: (msg) => warnings2.push(msg),
    });
    assert.equal(inReview.enabled, true);
    assert.equal(inReview.fallbackUsed, true);
    assert.equal(warnings2.length, 1);
    assert.ok(!inReview.cacheRoot.startsWith(fs.realpathSync(reviewDir)));

    const warnings3 = [];
    const inCwdGit = resolveCacheLayout({
        review: reviewDir,
        cacheDir: path.join(repoDir, 'cwd-cache'),
        cwd: repoDir,
        contentIdentity: 'd'.repeat(64),
        warn: (msg) => warnings3.push(msg),
    });
    assert.equal(inCwdGit.enabled, true);
    assert.equal(inCwdGit.fallbackUsed, true);
    assert.equal(warnings3.length, 1);

    const accepted = resolveCacheLayout({
        repo: repoDir,
        cacheDir: outsideDir,
        cwd: tmp,
        contentIdentity: 'c'.repeat(64),
    });
    assert.equal(accepted.enabled, true);
    assert.equal(accepted.fallbackUsed, false);
    assert.equal(accepted.cacheRoot, path.resolve(outsideDir));

    const disabled = resolveCacheLayout({ repo: repoDir, noCache: true, cwd: tmp });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.disabledReason, 'no-cache');

    const fromEnv = resolveCacheLayout({
        repo: repoDir,
        cwd: tmp,
        contentIdentity: 'a'.repeat(64),
        env: { ARCHLENS_CACHE_DIR: outsideDir },
    });
    assert.equal(fromEnv.cacheRoot, path.resolve(outsideDir));
});

test('wrapped StoreCache uses the engine codec filename and pruneCache removes stale stores', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-gzip-store-cache-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: 'a'.repeat(64),
    });
    const key = 'gzip-store-key';
    const payload = { v: 8, key, outputs: [], catalogs: [] };
    const stats = createCacheRunStats();
    const storeCache = openWrappedStoreCache(layout, layout.excludeRoots, stats);
    const storeFile = path.join(layout.engineDir, storeCacheFileName(key));

    storeCache.set(key, payload);
    assert.equal(fs.existsSync(storeFile), true);
    assert.deepEqual(storeCache.get(key), payload);
    assert.equal(stats.storeWrites, 1);
    assert.equal(stats.storeHits, 1);
    assert.equal(stats.activeStoreFiles.has(storeFile), true);

    const legacyFile = path.join(layout.engineDir, 'legacy.json');
    fs.writeFileSync(legacyFile, JSON.stringify(payload));
    const oldGzipFile = path.join(layout.engineDir, 'previous-v7.json.gz');
    fs.writeFileSync(oldGzipFile, 'previous cache payload');
    const pruned = pruneCache(layout, { maxEngineBytes: 0, stats });

    assert.equal(fs.existsSync(storeFile), true);
    assert.equal(fs.existsSync(legacyFile), false);
    assert.equal(fs.existsSync(oldGzipFile), false);
    assert.equal(pruned.engineCount, 1);
    assert.equal(pruned.prunedStores, 2);
});

test('StoreCache hits deterministically with Rust + WGSL parserKeys, touches mtime, cleans orphans, and preserves active files on prune', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-store-cache-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const rustParser = await getRustParser();
    const rustParserKey = getRustParserKey();
    assert.equal(
        rustParserKey,
        `tree-sitter-rust:${crypto.createHash('sha256').update(fs.readFileSync(rustParserWasmPath())).digest('hex')}`,
    );

    const { parser: wgslParser, parserKey: wgslParserKey } = await getWgslParser();
    assert.match(wgslParserKey, /^naga-ir-30\.0\.2:[0-9a-f]{64}$/);

    const snap = {
        ...snapshotFromText(
            {
                'tsconfig.json': '{}',
                'src/app.ts': 'export function greet(): number { return 1; }\n',
                'crates/core/src/lib.rs': 'pub fn compute(x: i32) -> i32 { x + 1 }\n',
                'shaders/pass.wgsl': '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }\n',
            },
            'Polyglot',
        ),
        revision: REV,
    };
    const data = await assembleReviewBundle(snap, snap, { config: validateConfig({}), title: 'Polyglot' });
    assert.equal(sideHasWgslSources(data, 'head'), true);

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: '1'.repeat(64),
    });
    fs.mkdirSync(layout.engineDir, { recursive: true });
    const orphanTmp = path.join(layout.engineDir, '.deadbeef.999999.0.tmp');
    fs.writeFileSync(orphanTmp, 'partial');

    const stats1 = createCacheRunStats();
    const storeCache1 = openWrappedStoreCache(layout, layout.excludeRoots, stats1);
    assert.equal(fs.existsSync(orphanTmp), false);

    const engine1 = openReportEngine(data, 'head', {
        rustParser,
        rustParserKey,
        wgslParser,
        wgslParserKey,
        cache: storeCache1,
    });
    assert.ok(engine1);
    assert.equal(stats1.storeMisses, 1);
    assert.equal(stats1.storeWrites, 1);
    assert.equal(stats1.storeHits, 0);
    assert.ok(engine1.facts(wgslFactsKey).length >= 1);

    const activeStoreFile = [...stats1.activeStoreFiles][0];
    assert.ok(activeStoreFile && fs.existsSync(activeStoreFile));
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(activeStoreFile, oldTime, oldTime);

    const stats2 = createCacheRunStats();
    const storeCache2 = openWrappedStoreCache(layout, layout.excludeRoots, stats2);
    const engine2 = openReportEngine(data, 'head', {
        rustParser,
        rustParserKey,
        wgslParser,
        wgslParserKey,
        cache: storeCache2,
    });
    assert.ok(engine2);
    assert.equal(stats2.storeHits, 1);
    assert.equal(stats2.storeMisses, 0);
    assert.equal(stats2.storeWrites, 0);
    assert.ok(fs.statSync(activeStoreFile).mtimeMs > oldTime.getTime());

    const staleDir = path.join(layout.cacheRoot, 'engine-store', '0'.repeat(24));
    fs.mkdirSync(staleDir, { recursive: true });
    const staleFile = path.join(staleDir, 'stale.json');
    fs.writeFileSync(staleFile, '{"v":5}');
    fs.utimesSync(staleFile, oldTime, oldTime);

    const pruned = pruneCache(layout, { maxEngineBytes: 1, stats: stats2 });
    assert.equal(pruned.prunedStores, 1);
    assert.equal(fs.existsSync(activeStoreFile), true);
    assert.equal(fs.existsSync(staleFile), false);
    assert.equal(fs.existsSync(staleDir), false);
    assert.match(formatCacheSummary(layout, stats2), /^Cache: .+ \(1 stores, 0 bundles, \d+\.\d+ MB, pruned 1\)$/);
});

test('bundleCacheKey invalidates on manifest references, writeCachedBundle/readCachedBundle roundtrip, and pruneCache caps bundles', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-bundle-cache-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: '2'.repeat(64),
    });
    const config = validateConfig({});
    const gateFile = path.join(tmp, 'gates.json');
    const manifestFile = path.join(tmp, 'inputs.json');
    fs.writeFileSync(gateFile, JSON.stringify({ schemaVersion: 1, gates: [{ id: 'g', passed: true }] }));
    fs.writeFileSync(
        manifestFile,
        JSON.stringify({
            schemaVersion: 1,
            revision: REV,
            inputs: [
                {
                    kind: 'gates',
                    path: 'gates.json',
                    sha256: crypto.createHash('sha256').update(fs.readFileSync(gateFile)).digest('hex'),
                },
            ],
        }),
    );

    const key1 = bundleCacheKey(layout, {
        baseRevision: REV,
        headRevision: REV,
        config,
        allowRevisionMismatch: false,
        repoTitle: 'repo',
        inputsPath: manifestFile,
    });
    fs.writeFileSync(gateFile, JSON.stringify({ schemaVersion: 1, gates: [{ id: 'g', passed: false }] }));
    const key2 = bundleCacheKey(layout, {
        baseRevision: REV,
        headRevision: REV,
        config,
        allowRevisionMismatch: false,
        repoTitle: 'repo',
        inputsPath: manifestFile,
    });
    assert.notEqual(key1, key2);

    const snap = {
        ...snapshotFromText({ 'tsconfig.json': '{}', 'a.ts': 'export const a = 1;\n' }, 'One'),
        revision: REV,
    };
    const data = await assembleReviewBundle(snap, snap, { config, title: 'repo' });

    const stats = createCacheRunStats();
    assert.equal(readCachedBundle(layout, key1, stats), undefined);
    assert.equal(stats.bundleMisses, 1);

    writeCachedBundle(layout, key1, data, stats);
    writeCachedBundle(layout, key2, data, stats);
    assert.equal(stats.bundleWrites, 2);

    const statsRead = createCacheRunStats();
    const hit = readCachedBundle(layout, key1, statsRead);
    assert.ok(hit);
    assert.equal(statsRead.bundleHits, 1);
    assert.equal(hit.review.head.revision, REV);

    const deadPid = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' }).pid;
    const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
    t.after(() => {
        try {
            sibling.kill('SIGKILL');
        } catch {
            // Child already exited.
        }
    });
    const livePid = sibling.pid;
    assert.ok(deadPid > 0 && livePid > 0);

    // Plant an older non-active bundle, dead-PID orphan staging dirs, and live-sibling staging dirs.
    const oldBundle = path.join(layout.bundleDir, 'old-bundle');
    fs.mkdirSync(path.join(oldBundle, 'report'), { recursive: true });
    fs.writeFileSync(path.join(oldBundle, 'report', 'folder.json'), '{}');
    const ancient = new Date(Date.now() - 120_000);
    fs.utimesSync(oldBundle, ancient, ancient);
    const deadStage = path.join(layout.bundleDir, `.tmp-${deadPid}-orphan`);
    const deadOldStage = path.join(layout.bundleDir, `.tmp-old-${deadPid}-orphan`);
    const liveStage = path.join(layout.bundleDir, `.tmp-${livePid}-active`);
    const liveOldStage = path.join(layout.bundleDir, `.tmp-old-${livePid}-active`);
    fs.mkdirSync(deadStage, { recursive: true });
    fs.mkdirSync(deadOldStage, { recursive: true });
    fs.mkdirSync(liveStage, { recursive: true });
    fs.mkdirSync(liveOldStage, { recursive: true });

    const pruned = pruneCache(layout, { maxBundleEntries: 1, stats: statsRead });
    assert.equal(fs.existsSync(deadStage), false);
    assert.equal(fs.existsSync(deadOldStage), false);
    assert.equal(fs.existsSync(liveStage), true);
    assert.equal(fs.existsSync(liveOldStage), true);
    assert.equal(fs.existsSync(oldBundle), false);
    assert.equal(fs.existsSync(path.join(layout.bundleDir, key1)), true);
    assert.ok(pruned.prunedBundles >= 1);

    // Corrupting a cached bundle fails closed as a miss.
    fs.writeFileSync(path.join(layout.bundleDir, key1, 'report', 'folder.json'), '{broken');
    assert.equal(readCachedBundle(layout, key1, statsRead), undefined);
    assert.equal(statsRead.bundleMisses, 1);
});

test('CLI bundles from a previous compiler miss before either revision is reused', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-bundle-producer-'));
    const contract = require('../dist/core/engine-contract');
    const current = contract.compilerIdentity;
    t.after(() => {
        contract.compilerIdentity = current;
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    const config = validateConfig({});
    const snap = { ...snapshotFromText({ 'a.ts': 'export const a = 1;' }, 'One'), revision: REV };
    const data = await assembleReviewBundle(snap, snap, { config, title: 'repo' });
    const paths = { repo: path.join(tmp, 'repo'), cacheDir: path.join(tmp, 'cache'), cwd: tmp };
    const input = { baseRevision: REV, headRevision: REV, config, allowRevisionMismatch: false, repoTitle: 'repo' };
    contract.compilerIdentity = () => 'arch-engine/0.2.1;ts-morph/28.0.0;typescript/6.0.2;projection/1';
    const old = resolveCacheLayout(paths);
    const oldKey = bundleCacheKey(old, input);
    writeCachedBundle(old, oldKey, data);
    assert.ok(readCachedBundle(old, oldKey));

    contract.compilerIdentity = current;
    const layout = resolveCacheLayout(paths);
    const key = bundleCacheKey(layout, input);
    assert.notEqual(layout.engineDir, old.engineDir);
    assert.notEqual(layout.bundleDir, old.bundleDir);
    assert.notEqual(key, oldKey);
    assert.equal(readCachedBundle(layout, key), undefined);
    writeCachedBundle(layout, key, data);
    assert.equal(readCachedBundle(layout, key).review.head.revision, REV);
});

test('storedReviewSnapshot compatibility and reportQueryAnchorSides walking types and box ports', async () => {
    const base = snapshotFromText({ 'tsconfig.json': '{}', 'src/a.ts': 'export function f() {}\n' }, 'Excluded');
    const snap = {
        ...base,
        revision: REV,
        inventory: [...base.inventory, 'src/excluded.ts'],
        entries: [...base.entries, { path: 'src/excluded.ts', availability: 'excluded' }],
    };
    const data = await assembleReviewBundle(snap, snap, { config: validateConfig({}), title: 'Compat' });
    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `revision: '${REV}'`,
            'title: Compat',
            'lanes:',
            '  - id: main',
            '    anchor: { at: head, query: [[files, "src/a.ts"], [declarations, { kind: function, name: f }]] }',
            'pictures:',
            '  - id: flow',
            '    side: head',
            '    boxes:',
            '      - id: a',
            '        lane: main',
            '        anchors: [{ at: head, file: src/a.ts, lines: "1" }]',
        ].join('\n'),
    );
    const resolved = resolveReport(doc, data);
    assert.equal(resolved.ok, true);

    const sides = reportQueryAnchorSides({
        format: 'archlens-report/1',
        types: {
            t1: { anchor: { at: 'base', query: [['files', 'a.ts']] } },
            t2: { anchors: [{ at: 'head', query: [['files', 'b.ts']] }] },
            malformed: null,
        },
        pictures: [
            {
                id: 'p',
                side: 'head',
                boxes: [
                    {
                        id: 'b',
                        inputs: [{ name: 'in1', anchor: { at: 'base', query: [['files', 'a.ts']] } }],
                        outputs: [{ name: 'out1', anchors: [{ at: 'head', query: [['files', 'b.ts']] }] }],
                    },
                    { id: 'bad', inputs: 'not-an-array', outputs: [null] },
                ],
            },
        ],
    });
    assert.deepEqual(sides, { base: true, head: true });
    assert.doesNotThrow(() => reportQueryAnchorSides({ format: 'archlens-report/1', types: 'bad', pictures: 'bad' }));
});

test('archlens-report check --render refuses output on failure, writes HTML/text on pass, and hits bundle cache on repeat', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-check-render-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    runGit(repo, ['init', '-q']);
    runGit(repo, ['config', 'user.name', 'Test']);
    runGit(repo, ['config', 'user.email', 'test@localhost']);

    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'lib.ts'), 'export function run(): number { return 1; }\n');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-qm', 'base']);
    const baseSha = runGit(repo, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(repo, 'src', 'lib.ts'), 'export function run(): number { return 2; }\n');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-qm', 'head']);
    const headSha = runGit(repo, ['rev-parse', 'HEAD']);

    const reportPath = path.join(tmp, 'change.report.yaml');
    const badReportPath = path.join(tmp, 'bad.report.yaml');
    const cacheDir = path.join(tmp, 'cache');
    const failOut = path.join(tmp, 'out-fail');
    const passOut1 = path.join(tmp, 'out-pass-1');
    const passOut2 = path.join(tmp, 'out-pass-2');

    // Compute fingerprint from a single bundle run via facts or build report after inspecting review.
    const reviewDir = path.join(tmp, 'review');
    const reviewRes = spawnSync(
        process.execPath,
        [
            path.join(ROOT, 'dist', 'cli', 'review.js'),
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--out',
            reviewDir,
        ],
        { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(reviewRes.status, 0, reviewRes.stderr);
    const topManifest = JSON.parse(fs.readFileSync(path.join(reviewDir, 'report', 'folder.json'), 'utf8'));
    const fingerprint = topManifest.repository.review.fingerprint;

    fs.writeFileSync(
        reportPath,
        [
            'format: archlens-report/1',
            `baseRevision: '${baseSha}'`,
            `headRevision: '${headSha}'`,
            `fingerprint: ${fingerprint}`,
            'title: Speed test report',
            'lanes:',
            '  - id: app',
            '    label: App',
            "    anchor: { at: head, file: src/lib.ts, lines: '1' }",
            'pictures:',
            '  - id: flow',
            '    side: head',
            '    boxes:',
            '      - id: run_fn',
            '        lane: app',
            '        title: run()',
            '        marker: modified',
            '        anchors:',
            `          - { at: head, query: [['declarations', { kind: 'function', name: 'run' }]] }`,
            '',
        ].join('\n'),
    );

    fs.writeFileSync(badReportPath, fs.readFileSync(reportPath, 'utf8').replace("name: 'run'", "name: 'missingRun'"));

    const runReport = (args) =>
        spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli', 'report.js'), ...args], {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: 60_000,
        });

    const failRun = runReport([
        'check',
        '--report',
        badReportPath,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--cache',
        cacheDir,
        '--render',
        '--out',
        failOut,
    ]);
    assert.equal(failRun.status, 1);
    assert.equal(fs.existsSync(failOut), false);
    assert.match(failRun.stderr, /The report fails its check; not rendering\./);

    const passRun1 = runReport([
        'check',
        '--report',
        reportPath,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--cache',
        cacheDir,
        '--render',
        '--out',
        passOut1,
    ]);
    assert.equal(passRun1.status, 0, passRun1.stdout + passRun1.stderr);
    assert.match(passRun1.stdout, /PASS flow\/box run_fn/);
    assert.ok(fs.existsSync(path.join(passOut1, 'report.html')));
    assert.ok(fs.existsSync(path.join(passOut1, 'diffs.html')));
    assert.ok(fs.existsSync(path.join(passOut1, 'report.txt')));
    assert.match(passRun1.stderr, /^Cache: .+ \(\d+ stores, 1 bundles, /m);

    // Repeat run hits the bundle cache (so no "Inventoried" capture line) and reuses cached assets.
    const passRun2 = runReport([
        'check',
        '--report',
        reportPath,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--cache',
        cacheDir,
        '--render',
        '--out',
        passOut2,
    ]);
    assert.equal(passRun2.status, 0, passRun2.stdout + passRun2.stderr);
    assert.doesNotMatch(passRun2.stderr, /Inventoried /);
    assert.ok(fs.existsSync(path.join(passOut2, 'report.html')));
    assert.match(passRun2.stderr, /^Cache: .+ \(\d+ stores, 1 bundles, /m);

    const noCacheRun = runReport([
        'check',
        '--report',
        reportPath,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--no-cache',
    ]);
    assert.equal(noCacheRun.status, 0, noCacheRun.stdout + noCacheRun.stderr);
    assert.match(noCacheRun.stderr, /Inventoried /);
    assert.doesNotMatch(noCacheRun.stderr, /^Cache: /m);
});

test('cache temp cleanup preserves live sibling PIDs, tolerates concurrent ENOENT, and invalidates on wgslConfig', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cache-race-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const deadPid = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' }).pid;
    const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
    t.after(() => {
        try {
            sibling.kill('SIGKILL');
        } catch {
            // Child already exited.
        }
    });
    const livePid = sibling.pid;
    assert.ok(deadPid > 0 && livePid > 0);

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: '3'.repeat(64),
    });
    fs.mkdirSync(layout.engineDir, { recursive: true });
    fs.mkdirSync(layout.bundleDir, { recursive: true });

    const deadStoreTmp = path.join(layout.engineDir, `.store.${deadPid}.0.tmp`);
    const liveStoreTmp = path.join(layout.engineDir, `.store.${livePid}.0.tmp`);
    fs.writeFileSync(deadStoreTmp, 'dead');
    fs.writeFileSync(liveStoreTmp, 'live');

    openWrappedStoreCache(layout, layout.excludeRoots, createCacheRunStats());
    assert.equal(fs.existsSync(deadStoreTmp), false);
    assert.equal(fs.existsSync(liveStoreTmp), true);

    const liveBundleTmp = path.join(layout.bundleDir, `.tmp-${livePid}-stage`);
    const liveBundleOldTmp = path.join(layout.bundleDir, `.tmp-old-${livePid}-stage`);
    const deadBundleTmp = path.join(layout.bundleDir, `.tmp-${deadPid}-stage`);
    fs.mkdirSync(liveBundleTmp, { recursive: true });
    fs.mkdirSync(liveBundleOldTmp, { recursive: true });
    fs.mkdirSync(deadBundleTmp, { recursive: true });

    // Simulate concurrent ENOENT between readdirSync and statSync / unlinkSync during pruneCache.
    const vanishingStore = path.join(layout.engineDir, storeCacheFileName('vanishing'));
    const evictedStore = path.join(layout.engineDir, storeCacheFileName('evicted'));
    fs.writeFileSync(vanishingStore, '{"v":5}');
    fs.writeFileSync(evictedStore, '{"v":5,"pad":"123456"}');

    const origStatSync = fs.statSync;
    const origUnlinkSync = fs.unlinkSync;
    fs.statSync = (p, ...rest) => {
        if (String(p) === vanishingStore) {
            const err = new Error('ENOENT');
            err.code = 'ENOENT';
            throw err;
        }
        return origStatSync.call(fs, p, ...rest);
    };
    fs.unlinkSync = (p) => {
        if (String(p) === evictedStore) {
            const err = new Error('ENOENT');
            err.code = 'ENOENT';
            throw err;
        }
        return origUnlinkSync.call(fs, p);
    };
    try {
        const res = pruneCache(layout, { maxEngineBytes: 0, maxBundleEntries: 0 });
        assert.equal(res.prunedTempEntries, 1);
    } finally {
        fs.statSync = origStatSync;
        fs.unlinkSync = origUnlinkSync;
    }

    assert.equal(fs.existsSync(liveStoreTmp), true);
    assert.equal(fs.existsSync(liveBundleTmp), true);
    assert.equal(fs.existsSync(liveBundleOldTmp), true);
    assert.equal(fs.existsSync(deadBundleTmp), false);

    // Verify wgslConfig invalidates both bundleCacheKey and StoreCache.
    const cfgA = validateConfig({
        wgsl: { compose: [{ shaders: ['shaders/*.wgsl'], preamble: [{ file: 'src/shader.rs', rustConst: 'A' }] }] },
    });
    const cfgB = validateConfig({
        wgsl: { compose: [{ shaders: ['shaders/*.wgsl'], preamble: [{ file: 'src/shader.rs', rustConst: 'B' }] }] },
    });
    assert.notEqual(
        bundleCacheKey(layout, {
            baseRevision: REV,
            headRevision: REV,
            config: cfgA,
            allowRevisionMismatch: false,
            repoTitle: 'repo',
        }),
        bundleCacheKey(layout, {
            baseRevision: REV,
            headRevision: REV,
            config: cfgB,
            allowRevisionMismatch: false,
            repoTitle: 'repo',
        }),
    );

    const { parser: wgslParser, parserKey: wgslParserKey } = await getWgslParser();
    const snap = {
        ...snapshotFromText(
            {
                'src/shader.rs':
                    'pub const A: &str = "const C: f32 = 1.0;";\npub const B: &str = "const C: f32 = 2.0;";\n',
                'shaders/pass.wgsl': '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(C); }\n',
            },
            'WgslInvalidation',
        ),
        revision: REV,
    };
    const data = await assembleReviewBundle(snap, snap, { config: cfgA, title: 'WgslInvalidation' });
    const stats = createCacheRunStats();
    const storeCache = openWrappedStoreCache(layout, layout.excludeRoots, stats);
    openReportEngine(data, 'head', { wgslParser, wgslParserKey, wgslConfig: cfgA.wgsl, cache: storeCache });
    openReportEngine(data, 'head', { wgslParser, wgslParserKey, wgslConfig: cfgA.wgsl, cache: storeCache });
    openReportEngine(data, 'head', { wgslParser, wgslParserKey, wgslConfig: cfgB.wgsl, cache: storeCache });
    assert.equal(stats.storeHits, 1);
    assert.equal(stats.storeMisses, 2);
    assert.equal(stats.storeWrites, 2);
});

test('facts populates store cache, non-execution config reuses stores, review honors --cache, and cached check prints timings', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cache-wiring-'));
    try {
        const repo = path.join(tmp, 'repo');
        const cacheDir = path.join(tmp, 'cache');
        const reviewOut = path.join(tmp, 'review-out');
        fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
        runGit(repo, ['init', '-q']);
        runGit(repo, ['config', 'user.name', 'Test']);
        runGit(repo, ['config', 'user.email', 'test@localhost']);
        fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
        fs.writeFileSync(path.join(repo, 'src/lib.ts'), 'export function work(): number { return 1; }\n');
        runGit(repo, ['add', '.']);
        runGit(repo, ['commit', '-qm', 'base']);
        const baseSha = runGit(repo, ['rev-parse', 'HEAD']).trim();
        fs.writeFileSync(path.join(repo, 'src/lib.ts'), 'export function work(): number { return 2; }\n');
        runGit(repo, ['add', '.']);
        runGit(repo, ['commit', '-qm', 'head']);
        const headSha = runGit(repo, ['rev-parse', 'HEAD']).trim();

        const cfgA = path.join(tmp, 'cfg-a.json');
        const cfgB = path.join(tmp, 'cfg-b.json');
        fs.writeFileSync(cfgA, JSON.stringify({ execution: { entries: [{ file: 'src/lib.ts', kind: 'node-main' }] } }));
        fs.writeFileSync(
            cfgB,
            JSON.stringify({
                execution: { entries: [{ file: 'src/lib.ts', kind: 'node-main' }] },
                frame: { callShapes: [{ mode: 'sample', pattern: 'custom(', label: 's' }] },
            }),
        );

        const runFacts = (config, ...args) =>
            spawnSync(
                process.execPath,
                [
                    path.join(ROOT, 'dist/cli/report.js'),
                    'facts',
                    '--repo',
                    repo,
                    '--base',
                    baseSha,
                    '--head',
                    headSha,
                    '--config',
                    config,
                    '--cache',
                    cacheDir,
                    ...args,
                ],
                { encoding: 'utf8', timeout: 60_000 },
            );
        const facts1 = runFacts(cfgA);
        assert.equal(facts1.status, 0, facts1.stderr);
        assert.match(facts1.stderr, /\(2 stores, 1 bundles, /);
        const fp = facts1.stdout.match(/fingerprint: (\S+)/)[1];

        // Changing non-execution config misses bundle cache but hits both TS+execution stores.
        const facts2 = runFacts(cfgB, '--timings');
        assert.equal(facts2.status, 0, facts2.stderr);
        assert.match(facts2.stderr, /\(2 stores, 2 bundles, /);

        // Unconditional review --cache hits the shared bundle cache (no "Inventoried " capture).
        const revCached = spawnSync(
            process.execPath,
            [
                path.join(ROOT, 'dist/cli/review.js'),
                '--repo',
                repo,
                '--base',
                baseSha,
                '--head',
                headSha,
                '--config',
                cfgA,
                '--cache',
                cacheDir,
                '--no-html',
                '--out',
                reviewOut,
            ],
            { encoding: 'utf8', timeout: 60_000 },
        );
        assert.equal(revCached.status, 0, revCached.stderr);
        assert.doesNotMatch(revCached.stderr, /Inventoried /);
        assert.match(revCached.stderr, /^Cache: .+ \(2 stores, 2 bundles,/m);

        const reportPath = path.join(tmp, 'change.report.yaml');
        fs.writeFileSync(
            reportPath,
            [
                'format: archlens-report/1',
                `baseRevision: ${baseSha}`,
                `headRevision: ${headSha}`,
                `fingerprint: ${fp}`,
                'title: Cached timings check',
                'lanes:',
                '  - { id: app, label: App, anchor: { at: head, file: src/lib.ts, lines: "1" } }',
                'pictures:',
                '  - id: after',
                '    side: head',
                '    boxes:',
                '      - { id: w, lane: app, title: work(), marker: modified, anchors: [{ at: head, file: src/lib.ts, lines: "1" }] }',
            ].join('\n'),
        );
        const checkTimed = spawnSync(
            process.execPath,
            [
                path.join(ROOT, 'dist/cli/report.js'),
                'check',
                '--report',
                reportPath,
                '--repo',
                repo,
                '--base',
                baseSha,
                '--head',
                headSha,
                '--config',
                cfgA,
                '--cache',
                cacheDir,
                '--timings',
            ],
            { encoding: 'utf8', timeout: 60_000 },
        );
        assert.equal(checkTimed.status, 0, checkTimed.stdout + checkTimed.stderr);
        assert.match(checkTimed.stderr, /Phase timings \(phase, ms\):\nBundle cache read\t\d+\nReport check\t\d+/);

        const bundleRoot = path.join(cacheDir, 'review-bundles');
        for (const contentId of fs.readdirSync(bundleRoot)) {
            const contentDir = path.join(bundleRoot, contentId);
            for (const key of fs.readdirSync(contentDir)) {
                const bundleDir = path.join(contentDir, key);
                if (fs.existsSync(path.join(bundleDir, 'facts.json'))) {
                    fs.rmSync(path.join(bundleDir, 'report'), { recursive: true, force: true });
                }
            }
        }
        const sidecarHit = runFacts(cfgB, '--timings');
        assert.equal(sidecarHit.status, 0, sidecarHit.stderr);
        assert.equal(sidecarHit.stdout, facts2.stdout);
        assert.match(sidecarHit.stderr, /\(3 stores, 2 bundles,/);
        assert.doesNotMatch(sidecarHit.stderr, /Bundle cache read|Inventoried /);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('facts sidecar rejects checksum corruption and recovers on rewrite', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-facts-cache-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: 'b'.repeat(64),
    });
    const key = 'c'.repeat(64);
    const text = 'facts output\n';
    assert.equal(writeCachedFacts(layout, key, text), true);
    assert.equal(readCachedFacts(layout, key), text);

    const factsPath = path.join(layout.bundleDir, key, 'facts.json');
    const payload = JSON.parse(fs.readFileSync(factsPath, 'utf8'));
    payload.sha256 = '0'.repeat(64);
    fs.writeFileSync(factsPath, JSON.stringify(payload));
    assert.equal(readCachedFacts(layout, key), undefined);
    assert.equal(writeCachedFacts(layout, key, text), true);
    assert.equal(readCachedFacts(layout, key), text);
});

test('a linked bundle directory cannot redirect facts reads or writes into the repo', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-linked-bundle-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = path.join(tmp, 'repo');
    const layout = resolveCacheLayout({
        repo,
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: 'b'.repeat(64),
    });
    const key = 'a'.repeat(64);
    const directory = path.join(layout.bundleDir, key);
    assert.equal(writeCachedFacts(layout, key, 'original'), true);
    fs.renameSync(directory, repo);
    fs.symlinkSync(repo, directory, 'junction');
    assert.equal(readCachedFacts(layout, key), undefined);
    assert.equal(writeCachedFacts(layout, key, 'replacement'), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'facts.json'), 'utf8')).text, 'original');
});

test('facts cache separates validated config orders with different fingerprints', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-facts-config-order-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: 'e'.repeat(64),
    });
    const configA = validateConfig({
        execution: { entries: [{ file: 'src/lib.ts', kind: 'node-main' }] },
        frame: { callShapes: [{ mode: 'sample', pattern: 'draw(', label: 'draw' }] },
    });
    const configB = validateConfig({
        frame: { callShapes: [{ label: 'draw', pattern: 'draw(', mode: 'sample' }] },
        execution: { entries: [{ kind: 'node-main', file: 'src/lib.ts' }] },
    });
    const keyFor = (config) =>
        bundleCacheKey(layout, {
            baseRevision: REV,
            headRevision: REV,
            config,
            allowRevisionMismatch: false,
            repoTitle: 'repo',
        });
    const keyA = keyFor(configA);
    const keyB = keyFor(configB);
    assert.notEqual(keyA, keyB);

    const snapshot = {
        ...snapshotFromText({ 'tsconfig.json': '{}', 'src/lib.ts': 'export function draw() {}\n' }, 'repo'),
        revision: REV,
    };
    const dataA = await assembleReviewBundle(snapshot, snapshot, { config: configA, title: 'repo' });
    const dataB = await assembleReviewBundle(snapshot, snapshot, { config: configB, title: 'repo' });
    const factsA = renderFactsText(reportFacts(dataA));
    const factsB = renderFactsText(reportFacts(dataB));
    assert.notEqual(factsA, factsB);
    assert.equal(writeCachedFacts(layout, keyA, factsA), true);
    assert.equal(readCachedFacts(layout, keyA), factsA);
    assert.equal(readCachedFacts(layout, keyB), undefined);
});

test('facts persistence waits for the writable completion callback', async () => {
    let releaseWrite;
    let persisted = false;
    let written = '';
    const output = new Writable({
        write(chunk, _encoding, callback) {
            written += chunk.toString();
            releaseWrite = callback;
        },
    });
    const completion = writeFactsAndPersist(
        'facts',
        async () => {
            assert.equal(written, 'facts');
            persisted = true;
        },
        output,
    );

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(written, 'facts');
    assert.equal(persisted, false);
    assert.equal(typeof releaseWrite, 'function');
    releaseWrite();
    await completion;
    assert.equal(persisted, true);
    output.end();
});

test('facts output errors reject without running cache persistence', async () => {
    let persisted = false;
    const output = new Writable({ write() {} });
    const completion = writeFactsAndPersist(
        'facts',
        async () => {
            persisted = true;
        },
        output,
    );

    await new Promise((resolve) => setImmediate(resolve));
    output.destroy(new Error('broken stdout'));
    await assert.rejects(completion, /broken stdout/);
    assert.equal(persisted, false);
});

test('review workers preserve synchronous facts and store bytes', { timeout: 60_000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-review-workers-'));
    let workers;
    t.after(async () => {
        await workers?.cancel();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const config = validateConfig({ execution: { entries: [{ file: 'src/lib.ts', kind: 'node-main' }] } });
    const files = (result) => ({
        'tsconfig.json': '{"compilerOptions":{"strict":true}}',
        'src/lib.ts': `export function work(): number { return ${result}; }\n`,
    });
    const base = { ...snapshotFromText(files(1), 'base'), revision: 'base' };
    const head = { ...snapshotFromText(files(2), 'head'), revision: 'head' };
    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: 'd'.repeat(64),
    });
    const serialLayout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'serial-cache'),
        cwd: tmp,
        contentIdentity: 'd'.repeat(64),
    });
    workers = startReviewAnalysisWorkers(base, head, config, layout);

    const workerData = await assembleReviewBundle(base, head, {
        config,
        title: 'Worker parity',
        analysis: workers.ready,
    });
    const serialData = await assembleReviewBundle(base, head, {
        config,
        title: 'Worker parity',
        storeCache: openWrappedStoreCache(serialLayout, serialLayout.excludeRoots, createCacheRunStats()),
    });
    assert.equal(renderFactsText(reportFacts(workerData)), renderFactsText(reportFacts(serialData)));
    assert.deepEqual(
        fs.existsSync(layout.engineDir) ? fs.readdirSync(layout.engineDir).filter(isStoreCacheFile) : [],
        [],
    );

    const flushed = await workers.flush();
    assert.deepEqual(flushed.errors, []);
    assert.deepEqual(
        flushed.summaries.map((summary) => summary.pendingKeys.length),
        [1, 1],
    );
    assert.equal(flushed.writtenKeys.length, 2);
    const workerFiles = flushed.writtenKeys.map((key) => storeCacheFileName(key)).sort();
    const workerDirectoryFiles = fs.readdirSync(layout.engineDir).filter(isStoreCacheFile).sort();
    const serialDirectoryFiles = fs.readdirSync(serialLayout.engineDir).filter(isStoreCacheFile).sort();
    assert.deepEqual(workerDirectoryFiles, workerFiles);
    assert.deepEqual(serialDirectoryFiles, workerFiles);
    for (const file of workerFiles) {
        assert.deepEqual(
            fs.readFileSync(path.join(layout.engineDir, file)),
            fs.readFileSync(path.join(serialLayout.engineDir, file)),
        );
    }
});

test('workers write a shared store key once across distinct snapshots', { timeout: 60_000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-shared-key-'));
    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: 'f'.repeat(64),
    });
    const base = snapshotFromText({ 'tsconfig.json': '{}', 'src/lib.ts': 'export const x = 1;' }, 'repo');
    const workers = startReviewAnalysisWorkers(base, { ...base }, validateConfig({}), layout);
    t.after(async () => {
        await workers.cancel();
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    await workers.ready;
    const { writtenKeys, errors, summaries } = await workers.flush();
    assert.deepEqual(errors, []);
    assert.equal(writtenKeys.length, 1);
    assert.deepEqual(
        summaries.map(({ pendingKeys }) => pendingKeys),
        [writtenKeys, writtenKeys],
    );
});

test('one invalid project rejects the worker pair and allows cleanup', { timeout: 60_000 }, async (t) => {
    const base = snapshotFromText({ 'tsconfig.json': '{}', 'lib.ts': 'export const x = 1;' }, 'base');
    const head = snapshotFromText({ 'lib.ts': 'export const x = 2;' }, 'head');
    const workers = startReviewAnalysisWorkers(base, head, validateConfig({ project: 'tsconfig.json' }), {
        enabled: false,
    });
    t.after(workers.cancel);
    await assert.rejects(workers.ready, /Project config not present in snapshot: tsconfig.json/);
});

test('parallel worker gate uses cgroup v2 headroom when tighter than host free memory', () => {
    const gib = 1024 ** 3;
    const readCgroup = (max, current) => (file) => (file.endsWith('memory.max') ? max : current);
    assert.equal(
        availableMemoryBytes({
            freemem: () => 32 * gib,
            readFile: readCgroup(`${50 * gib}\n`, `${30 * gib}\n`),
        }),
        20 * gib,
    );
    assert.equal(
        availableMemoryBytes({
            freemem: () => 16 * gib,
            readFile: readCgroup('max\n', `${30 * gib}\n`),
        }),
        16 * gib,
    );
    assert.equal(
        availableMemoryBytes({
            freemem: () => 16 * gib,
            readFile: readCgroup(`${50 * gib}\n`, `${55 * gib}\n`),
        }),
        0,
    );
    assert.equal(
        availableMemoryBytes({
            freemem: () => 16 * gib,
            readFile: () => {
                throw new Error('ENOENT');
            },
        }),
        16 * gib,
    );
    assert.equal(canAnalyzeSidesInParallel(PARALLEL_ANALYSIS_MIN_FREE_BYTES - 1), false);
    assert.equal(canAnalyzeSidesInParallel(PARALLEL_ANALYSIS_MIN_FREE_BYTES), true);
});

test('sequential review workers flush base before head and preserve parity', { timeout: 60_000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-seq-workers-'));
    let workers;
    t.after(async () => {
        await workers?.cancel();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const config = validateConfig({});
    const base = {
        ...snapshotFromText({ 'tsconfig.json': '{}', 'src/lib.ts': 'export const x = 1;\n' }, 'base'),
        revision: 'base',
    };
    const head = {
        ...snapshotFromText({ 'tsconfig.json': '{}', 'src/lib.ts': 'export const x = 2;\n' }, 'head'),
        revision: 'head',
    };
    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: path.join(tmp, 'cache'),
        cwd: tmp,
        contentIdentity: 'a'.repeat(64),
    });
    workers = startReviewAnalysisWorkers(base, head, config, layout, undefined, { parallel: false });
    const data = await assembleReviewBundle(base, head, { config, title: 'Seq', analysis: workers.ready });
    const serial = await assembleReviewBundle(base, head, { config, title: 'Seq' });
    assert.equal(renderFactsText(reportFacts(data)), renderFactsText(reportFacts(serial)));
    const beforeFlush = fs.readdirSync(layout.engineDir).filter(isStoreCacheFile);
    assert.equal(beforeFlush.length, 1);

    const flushed = await workers.flush();
    assert.deepEqual(flushed.errors, []);
    assert.equal(flushed.writtenKeys.length, 2);
    const afterFlush = fs.readdirSync(layout.engineDir).filter(isStoreCacheFile);
    assert.equal(afterFlush.length, 2);
});

test('pruneCache never follows linked engine-store or review-bundles kind folders', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-linked-kind-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cacheRoot = path.join(tmp, 'cache');
    fs.mkdirSync(cacheRoot, { recursive: true });

    const markers = [];
    for (const kind of ['engine-store', 'review-bundles']) {
        const target = path.join(tmp, `target-${kind}`);
        const entryDir = path.join(target, '0'.repeat(24), 'entry');
        fs.mkdirSync(entryDir, { recursive: true });
        const legacy = path.join(target, '0'.repeat(24), 'legacy.json');
        const bundleFile = path.join(entryDir, 'data.txt');
        fs.writeFileSync(legacy, '{}');
        fs.writeFileSync(bundleFile, 'keep');
        fs.symlinkSync(target, path.join(cacheRoot, kind));
        markers.push(legacy, bundleFile);
    }

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: cacheRoot,
        cwd: tmp,
        contentIdentity: 'a'.repeat(64),
    });
    pruneCache(layout, { maxEngineBytes: 0, maxBundleEntries: 0 });
    for (const marker of markers) {
        assert.equal(fs.existsSync(marker), true, `expected ${marker} to stay untouched`);
    }
});

test('openWrappedStoreCache and createDeferredStoreCache refuse linked engine-store directories', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-linked-open-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cacheRoot = path.join(tmp, 'cache');
    const outside = path.join(tmp, 'outside');
    const contentId = 'a'.repeat(24);
    const outsideCid = path.join(outside, contentId);
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.mkdirSync(outsideCid, { recursive: true });
    const marker = path.join(outsideCid, '.entry.0.1.tmp');
    fs.writeFileSync(marker, 'keep');
    fs.symlinkSync(outside, path.join(cacheRoot, 'engine-store'));

    const layout = resolveCacheLayout({
        repo: path.join(tmp, 'repo'),
        cacheDir: cacheRoot,
        cwd: tmp,
        contentIdentity: 'a'.repeat(64),
    });

    assert.equal(openWrappedStoreCache(layout, layout.excludeRoots), undefined);
    assert.equal(fs.existsSync(marker), true, 'openWrappedStoreCache must not delete through linked engine-store');

    assert.equal(createDeferredStoreCache(layout.engineDir, layout.excludeRoots, layout.cacheRoot), undefined);
    assert.equal(fs.existsSync(marker), true, 'createDeferredStoreCache must not delete through linked engine-store');

    assert.equal(createDeferredStoreCache(layout.engineDir, layout.excludeRoots), undefined);
    assert.equal(
        fs.existsSync(marker),
        true,
        'createDeferredStoreCache without cacheRoot must not delete through linked engine-store',
    );
});
