const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    CONNECTOR_REGISTRY,
    CONNECTORS,
    describeConnectors,
    findConnectorForKind,
    getConnector,
} = require('../dist/connectors/registry');
const {
    validateConnectorResult,
    validateInputsManifest,
    validateRuntimeManifest,
} = require('../dist/connectors/validate');
const { loadInputsFromManifest, readFileCapped, readManifestDependencyHashes } = require('../dist/connectors/host');
const { parseRuntimeInputs, parseSourceMapText, resolveSourceMapLocation } = require('../dist/connectors/runtime');
const { parseIstanbulCoverage } = require('../dist/connectors/istanbul-coverage');
const { readGitHistoryConnector } = require('../dist/connectors/git-history');
const { parseAuthoredDiagram } = require('../dist/connectors/authored-diagrams');
const { parseTestResults } = require('../dist/connectors/test-results');
const { parseTraceSpans } = require('../dist/connectors/trace-spans');
const { parseGates } = require('../dist/connectors/gates');
const { parseGpuFrame } = require('../dist/connectors/gpu-frame');
const captureManifest = require('../tools/capture-kit/manifest.cjs');
const { loadCliBundleInputs } = require('../dist/cli/inputs');
const { readReviewReport } = require('../dist/review/stored');

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

// Encodes a single-segment VLQ source map mapping (0, 0) -> source 0 (line 0, col 0),
// and (0, 15) -> source 0 (line 1, col 4).
// VLQ deltas: [0,0,0,0] = AAAA; [15,0,1,4] = eACI.
function makeTestSourceMap(sources, sourcesContent) {
    return JSON.stringify({
        version: 3,
        file: 'app.js',
        sources,
        sourcesContent,
        names: [],
        mappings: 'AAAA,eACI',
    });
}

test('connector registry registers all eight connectors and resolves kinds', () => {
    assert.deepEqual(
        CONNECTORS.map((c) => c.id),
        [
            'runtime',
            'istanbul-coverage',
            'git-history',
            'authored-diagrams',
            'test-results',
            'trace-spans',
            'gates',
            'gpu-frame',
        ],
    );
    assert.equal(describeConnectors().length, 8);
    assert.equal(getConnector('runtime'), CONNECTOR_REGISTRY.runtime);
    assert.equal(findConnectorForKind('runtime-manifest')?.id, 'runtime');
    assert.equal(findConnectorForKind('istanbul-coverage')?.id, 'istanbul-coverage');
    assert.equal(findConnectorForKind('git-history')?.id, 'git-history');
    assert.equal(findConnectorForKind('authored-diagrams')?.id, 'authored-diagrams');
    assert.equal(findConnectorForKind('jest-json')?.id, 'test-results');
    assert.equal(findConnectorForKind('playwright-json')?.id, 'test-results');
    assert.equal(findConnectorForKind('trace-events')?.id, 'trace-spans');
    assert.equal(findConnectorForKind('gates')?.id, 'gates');
    assert.equal(findConnectorForKind('gpu-frame')?.id, 'gpu-frame');
    assert.throws(() => getConnector('nonexistent'), /Unknown connector nonexistent/);
});

test('runtime connector parses runtime.json, decodes VLQ source maps, checks embedded blobs, and reports missing maps', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-rt-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const srcA = 'export function tick() {\n    return 42;\n}\n';
    const bundleJs = 'function tick(){return 42}\n';
    const sourceMapJson = makeTestSourceMap(
        ['../../work/repo/src/tick.ts', 'webpack/runtime/bootstrap'],
        [srcA, '// rt'],
    );
    const cpuProfile = JSON.stringify({
        nodes: [
            {
                id: 1,
                callFrame: { functionName: '(root)', scriptId: '0', url: '', lineNumber: -1, columnNumber: -1 },
                hitCount: 0,
                children: [2],
            },
            {
                id: 2,
                callFrame: {
                    functionName: 'tick',
                    scriptId: '1',
                    url: 'http://127.0.0.1/bundle/app.js',
                    lineNumber: 0,
                    columnNumber: 15,
                },
                hitCount: 5,
            },
        ],
        startTime: 1000,
        endTime: 2000,
        samples: [2, 2, 2],
        timeDeltas: [100, 100, 100],
    });
    const v8Cov = JSON.stringify({
        result: [
            {
                scriptId: '1',
                url: 'http://127.0.0.1/bundle/app.js',
                functions: [
                    {
                        functionName: 'tick',
                        ranges: [{ startOffset: 0, endOffset: 26, count: 9 }],
                        isBlockCoverage: true,
                    },
                ],
            },
        ],
    });

    fs.mkdirSync(path.join(dir, 'bundle'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile.cpuprofile'), cpuProfile);
    fs.writeFileSync(path.join(dir, 'coverage.json'), v8Cov);
    fs.writeFileSync(path.join(dir, 'bundle/app.js'), bundleJs);
    fs.writeFileSync(path.join(dir, 'bundle/app.js.map'), sourceMapJson);
    fs.writeFileSync(path.join(dir, 'bundle/vendor.js'), '/* vendor */\n');

    const runtimeManifest = {
        schemaVersion: 1,
        revision: 'abc1234',
        cpuProfilePath: 'profile.cpuprofile',
        cpuProfileSha256: sha256(cpuProfile),
        coveragePath: 'coverage.json',
        coverageSha256: sha256(v8Cov),
        bundles: [
            {
                bundlePath: 'bundle/app.js',
                sourceMapPath: 'bundle/app.js.map',
                sha256: sha256(bundleJs),
                sourceMapSha256: sha256(sourceMapJson),
            },
            {
                bundlePath: 'bundle/vendor.js',
                sha256: sha256('/* vendor */\n'),
            },
        ],
        sourceRoot: 'work/repo',
    };
    fs.writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify(runtimeManifest));
    const inputsManifest = {
        schemaVersion: 1,
        revision: 'abc1234',
        inputs: [
            { kind: 'runtime', path: 'runtime.json', sha256: sha256(fs.readFileSync(path.join(dir, 'runtime.json'))) },
        ],
    };
    fs.writeFileSync(path.join(dir, 'archlens-inputs.json'), JSON.stringify(inputsManifest));

    const ctx = {
        headRevision: 'abc1234def5678',
        capturedFiles: { 'src/tick.ts': srcA },
    };
    const loaded = loadInputsFromManifest(path.join(dir, 'archlens-inputs.json'), ctx);
    assert.ok(loaded.runtime);
    validateConnectorResult(loaded.runtime);

    assert.equal(loaded.runtime.checks.revision.status, 'matched');
    assert.equal(loaded.runtime.checks.content.status, 'matched');
    assert.equal(loaded.runtime.checks.content.kind, 'embedded-source');
    assert.equal(loaded.runtime.checks.content.matchedFiles, 1);
    assert.equal(loaded.runtime.checks.content.mappedFiles, 1);
    assert.equal(loaded.runtime.checks.missingInputs.length, 1);
    assert.equal(loaded.runtime.checks.missingInputs[0].path, 'bundle/vendor.js.map');
    assert.deepEqual(loaded.runtime.statusLines, [
        'Revision: matched (abc1234).',
        'Content check: 1 of 1 mapped files match captured blobs.',
        'Missing input: bundle/vendor.js.map (Frames in bundle/vendor.js count as unmapped).',
    ]);

    const appBundle = loaded.runtime.facts.bundles.find((b) => b.fileName === 'app.js');
    const resolvedLoc = resolveSourceMapLocation(appBundle.sourceMap, 0, 15);
    assert.deepEqual(resolvedLoc, { source: '../../work/repo/src/tick.ts', line: 2, column: 4 });
    assert.equal(loaded.runtime.facts.sourcePathMap['../../work/repo/src/tick.ts'], 'src/tick.ts');

    // A 1-field unmapped VLQ segment (column +5 via 'K') clears attribution after col 5.
    const unmappedGapMap = parseSourceMapText(
        JSON.stringify({
            version: 3,
            sources: ['src/a.ts'],
            mappings: 'AAAA,K',
        }),
    );
    assert.deepEqual(resolveSourceMapLocation(unmappedGapMap, 0, 4), { source: 'src/a.ts', line: 1, column: 0 });
    assert.equal(resolveSourceMapLocation(unmappedGapMap, 0, 5), undefined);

    // Content mismatch when captured file differs from embedded source.
    const mismatchRes = loadInputsFromManifest(path.join(dir, 'runtime.json'), {
        headRevision: 'abc1234def5678',
        capturedFiles: { 'src/tick.ts': 'export function tick() { return 99; }\n' },
    }).runtime;
    assert.equal(mismatchRes.checks.content.status, 'mismatch');
    assert.deepEqual(mismatchRes.checks.content.mismatchedFiles, ['src/tick.ts']);
    assert.match(mismatchRes.statusLines[1], /0 of 1 mapped files match captured blobs \(1 mismatched, 0 missing/);

    // Size cap refuses oversized cpuprofile before reading via host stat.
    const capCheck = readFileCapped(path.join(dir, 'profile.cpuprofile'), 10);
    assert.equal(capCheck.ok, false);
    assert.equal(capCheck.reason, 'too-large');

    // Outer manifest over cap throws; cpuprofile over cap returns a failed runtime result.
    assert.throws(
        () => loadInputsFromManifest(path.join(dir, 'runtime.json'), { ...ctx, maxFileBytes: 10 }),
        /exceeds 10 byte cap/,
    );
    const tinyRtPath = path.join(dir, 'tiny-runtime.json');
    const cpuCap = Buffer.byteLength(cpuProfile, 'utf8') - 1;
    fs.writeFileSync(
        tinyRtPath,
        JSON.stringify({ schemaVersion: 1, revision: 'abc1234', cpuProfilePath: 'profile.cpuprofile', bundles: [] }),
    );
    const tooLargeResult = loadInputsFromManifest(tinyRtPath, {
        ...ctx,
        maxFileBytes: cpuCap,
    }).runtime;
    assert.equal(tooLargeResult.facts, null);
    assert.equal(tooLargeResult.checks.schema, 'too-large');
    assert.match(tooLargeResult.statusLines[2], /too-large/);

    // Missing and malformed manifests throw through the live manifest entry point.
    assert.throws(() => loadInputsFromManifest(path.join(dir, 'missing-runtime.json'), ctx), /Could not read manifest/);
    const malformedRtPath = path.join(dir, 'malformed-runtime.json');
    fs.writeFileSync(malformedRtPath, JSON.stringify({ schemaVersion: 1, cpuProfilePath: 'p.cpuprofile' }));
    assert.throws(() => loadInputsFromManifest(malformedRtPath, ctx), /bundles must be an array/);

    // Bad cpuprofile checksum returns a failed runtime result with unknown-format schema.
    const badShaRtPath = path.join(dir, 'bad-sha-runtime.json');
    fs.writeFileSync(
        badShaRtPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'abc1234',
            cpuProfilePath: 'profile.cpuprofile',
            cpuProfileSha256: '0'.repeat(64),
            bundles: [],
        }),
    );
    const badShaResult = loadInputsFromManifest(badShaRtPath, ctx).runtime;
    assert.equal(badShaResult.facts, null);
    assert.equal(badShaResult.checks.schema, 'unknown-format');
    assert.match(badShaResult.checks.inputs[0].detail, /SHA-256 mismatch/);

    // Revision mismatch stops unless allowRevisionMismatch is set.
    assert.throws(
        () => loadInputsFromManifest(path.join(dir, 'runtime.json'), { headRevision: 'deadbeef0000' }),
        /revision mismatch/i,
    );
    const allowedMismatch = loadInputsFromManifest(path.join(dir, 'runtime.json'), {
        headRevision: 'deadbeef0000',
        allowRevisionMismatch: true,
    }).runtime;
    assert.equal(allowedMismatch.checks.revision.status, 'mismatch');
    assert.match(allowedMismatch.statusLines[0], /^Revision: mismatch/);
});

test('runtime connector handles missing V8 coverage and unknown-format cpuprofile uniformly', () => {
    const resMissingCov = parseRuntimeInputs(
        {
            manifest: {
                schemaVersion: 1,
                cpuProfilePath: 'p.cpuprofile',
                bundles: [],
            },
            cpuProfileRaw: JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 10 }),
            bundles: [],
        },
        {},
    );
    validateConnectorResult(resMissingCov);
    assert.equal(resMissingCov.facts.v8Coverage, null);
    assert.equal(resMissingCov.checks.revision.status, 'missing');
    assert.match(resMissingCov.statusLines[0], /^Revision: missing/);
    assert.match(resMissingCov.statusLines[2], /^Missing input: v8-coverage/);

    const badFormat = parseRuntimeInputs(
        {
            manifest: { schemaVersion: 1, cpuProfilePath: 'p.cpuprofile', bundles: [] },
            cpuProfileRaw: '{bad json',
            bundles: [],
        },
        {},
    );
    validateConnectorResult(badFormat);
    assert.equal(badFormat.facts, null);
    assert.equal(badFormat.checks.schema, 'unknown-format');
});

test('istanbul-coverage connector infers prefix without coverageRoot and checks path/line bounds', () => {
    const covJson = JSON.stringify({
        '/abs/worktrees/cov-abc1234/src/app.ts': {
            path: '/abs/worktrees/cov-abc1234/src/app.ts',
            statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 2, column: 1 } } },
            s: { 0: 3 },
            f: { 0: 1 },
            b: {},
        },
        '/abs/worktrees/cov-abc1234/.generated-temp/src/app.ts': {
            path: '/abs/worktrees/cov-abc1234/.generated-temp/src/app.ts',
            statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } } },
            s: { 0: 1 },
        },
    });
    const ok = parseIstanbulCoverage(
        { raw: covJson, sourcePath: 'cov-abc1234/coverage-final.json' },
        { headRevision: 'abc1234ff', capturedLineCounts: { 'src/app.ts': 5 } },
    );
    validateConnectorResult(ok);
    assert.equal(ok.checks.revision.status, 'matched');
    assert.equal(ok.checks.content.kind, 'path-and-line-bounds');
    assert.equal(ok.checks.content.status, 'mismatch');
    assert.equal(ok.checks.content.matchedFiles, 1);
    assert.equal(ok.checks.content.mappedFiles, 2);
    assert.deepEqual(ok.checks.content.missingFromCapture, ['.generated-temp/src/app.ts']);

    const badLine = parseIstanbulCoverage(
        {
            raw: JSON.stringify({
                '/abs/worktrees/cov-abc1234/src/app.ts': {
                    path: '/abs/worktrees/cov-abc1234/src/app.ts',
                    statementMap: { 0: { start: { line: 99, column: 0 }, end: { line: 99, column: 1 } } },
                    s: { 0: 1 },
                },
            }),
            revision: 'abc1234',
        },
        { headRevision: 'abc1234ff', capturedLineCounts: { 'src/app.ts': 5 } },
    );
    assert.equal(badLine.checks.content.status, 'mismatch');
    assert.deepEqual(badLine.checks.content.mismatchedFiles, ['src/app.ts']);
});

test('git-history connector produces ConnectorResult with standard checks', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-git-conn-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const git = (...args) =>
        execFileSync('git', ['-C', dir, ...args], {
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Test',
                GIT_AUTHOR_EMAIL: 'test@example.invalid',
                GIT_COMMITTER_NAME: 'Test',
                GIT_COMMITTER_EMAIL: 'test@example.invalid',
            },
        }).trim();

    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    const base = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 2;\n');
    git('add', '.');
    git('commit', '-qm', 'update');
    const head = git('rev-parse', 'HEAD');

    const res = readGitHistoryConnector(dir, base, head);
    validateConnectorResult(res);
    assert.equal(res.connectorId, 'git-history');
    assert.equal(res.checks.revision.status, 'matched');
    assert.equal(res.checks.content.status, 'not-available');
    assert.equal(res.facts.events.length, 1);
    assert.equal(res.statusLines[0], `Revision: matched (${head}).`);
});

test('authored-diagrams connector validates links YAML, checks capture paths, and feeds review CLI via --inputs', (t) => {
    const bad = parseAuthoredDiagram({ path: 'bad.links.yaml', raw: 'boxes: [' });
    validateConnectorResult(bad);
    assert.equal(bad.facts, null);
    assert.equal(bad.checks.schema, 'unknown-format');

    const ok = parseAuthoredDiagram(
        {
            path: 'docs/arch.links.yaml',
            raw: 'diagram: docs/arch.md\nboxes:\n  Core: { files: [src/core.ts] }\n',
            revision: 'abc1234',
        },
        {
            headRevision: 'abc1234dead',
            capturedPaths: ['docs/arch.md', 'src/core.ts'],
        },
    );
    validateConnectorResult(ok);
    assert.equal(ok.checks.revision.status, 'matched');
    assert.equal(ok.checks.content.status, 'matched');
    assert.equal(ok.checks.content.matchedFiles, 2);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-diag-inputs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    fs.writeFileSync(path.join(repo, 'src/a.ts'), "import { b } from './b'; export const a = () => b();\n");
    fs.writeFileSync(path.join(repo, 'src/b.ts'), 'export function b() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'docs/d.md'), '```mermaid\ngraph LR\n  A --> B\n```\n');
    git('add', '.');
    git('commit', '-m', 'init');
    const baseRev = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'src/b.ts'), 'export function b() { return 2; }\n');
    git('add', '.');
    git('commit', '-m', 'update b');
    const rev = git('rev-parse', 'HEAD');

    const linksText = 'diagram: docs/d.md\nboxes:\n  A: { files: [src/a.ts] }\n  B: { files: [src/b.ts] }\n';
    fs.writeFileSync(path.join(root, 'd.links.yaml'), linksText);
    const makeHistoryText = (base, head) =>
        JSON.stringify({
            schemaVersion: 1,
            base,
            head,
            policy: 'first-parent',
            unit: 'commit',
            events: [],
            complete: true,
            structuralComplete: false,
            broadThreshold: 80,
            limitations: [],
        });
    const headHistoryText = makeHistoryText(baseRev, rev);
    const baseHistoryText = makeHistoryText(baseRev, baseRev);
    fs.writeFileSync(path.join(root, 'history.json'), headHistoryText);
    fs.writeFileSync(path.join(root, 'history-copy.json'), headHistoryText);
    fs.writeFileSync(path.join(root, 'history-base.json'), baseHistoryText);
    fs.writeFileSync(path.join(root, 'history-base-copy.json'), baseHistoryText);
    fs.writeFileSync(
        path.join(root, 'archlens-inputs.json'),
        JSON.stringify({
            schemaVersion: 1,
            revision: rev,
            inputs: [
                { kind: 'authored-diagrams', path: 'd.links.yaml', sha256: sha256(linksText) },
                { kind: 'git-history', path: 'history.json', sha256: sha256(headHistoryText) },
                { kind: 'git-history', path: 'history-copy.json', sha256: sha256(headHistoryText) },
            ],
        }),
    );
    fs.writeFileSync(
        path.join(root, 'base-inputs.json'),
        JSON.stringify({
            schemaVersion: 1,
            revision: baseRev,
            inputs: [
                { kind: 'git-history', path: 'history-base.json', sha256: sha256(baseHistoryText) },
                { kind: 'git-history', path: 'history-base-copy.json', sha256: sha256(baseHistoryText) },
            ],
        }),
    );

    const out = path.join(root, 'out');
    const cli = path.resolve(__dirname, '../dist/cli/review.js');
    const run = spawnSync(
        process.execPath,
        [
            cli,
            '--repo',
            repo,
            '--base',
            baseRev,
            '--head',
            rev,
            '--inputs',
            path.join(root, 'archlens-inputs.json'),
            '--inputs-base',
            path.join(root, 'base-inputs.json'),
            '--out',
            out,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(
        [...run.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((match) => match[1]),
        ['history.json', 'history-copy.json', 'history-base.json', 'history-base-copy.json'],
    );
    const review = readReviewReport(out).data;
    assert.equal(review.diagrams.diagrams.length, 1);
    assert.equal(review.diagrams.diagrams[0].id, 'd');
    assert.equal(review.history, undefined);

    const rtCpu = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 5 });
    fs.writeFileSync(path.join(root, 'rt.cpuprofile'), rtCpu);
    const headRtText = JSON.stringify({
        schemaVersion: 1,
        revision: rev,
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: sha256(rtCpu),
        bundles: [],
    });
    const baseRtText = JSON.stringify({
        schemaVersion: 1,
        revision: baseRev,
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: sha256(rtCpu),
        bundles: [],
    });
    fs.writeFileSync(path.join(root, 'runtime-head.json'), headRtText);
    fs.writeFileSync(path.join(root, 'runtime-base.json'), baseRtText);
    const headRtManifest = path.join(root, 'head-rt-inputs.json');
    const baseRtManifest = path.join(root, 'base-rt-inputs.json');
    fs.writeFileSync(
        headRtManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: rev,
            inputs: [
                { kind: 'runtime', path: 'runtime-head.json', sha256: sha256(headRtText) },
                { kind: 'git-history', path: 'history.json', sha256: sha256(headHistoryText) },
                { kind: 'git-history', path: 'history-copy.json', sha256: sha256(headHistoryText) },
            ],
        }),
    );
    fs.writeFileSync(
        baseRtManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseRev,
            inputs: [
                { kind: 'runtime', path: 'runtime-base.json', sha256: sha256(baseRtText) },
                { kind: 'git-history', path: 'history-base.json', sha256: sha256(baseHistoryText) },
                { kind: 'git-history', path: 'history-base-copy.json', sha256: sha256(baseHistoryText) },
            ],
        }),
    );
    const capturedWarnings = [];
    const origConsoleError = console.error;
    console.error = (...args) => {
        capturedWarnings.push(args.map(String).join(' '));
    };
    let cliInputs;
    try {
        cliInputs = loadCliBundleInputs({
            inputsPath: headRtManifest,
            inputsBasePath: baseRtManifest,
            headContext: { headRevision: rev },
            baseContext: { headRevision: baseRev, revisionSide: 'base' },
            allowRevisionMismatch: true,
        });
        assert.deepEqual(
            capturedWarnings.flatMap((line) =>
                [...line.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
            ),
            ['history.json', 'history-copy.json', 'history-base.json', 'history-base-copy.json'],
        );
        capturedWarnings.length = 0;
        assert.ok(cliInputs.runtime?.base);
        const reread = cliInputs.runtime.base.read({ headRevision: rev, allowRevisionMismatch: true });
        assert.ok(reread.runtime?.facts);
        assert.equal(capturedWarnings.length, 0);
    } finally {
        console.error = origConsoleError;
    }

    const badLinks = path.join(root, 'bad.links.yaml');
    fs.writeFileSync(badLinks, 'boxes: [\n');
    const badLinksRun = spawnSync(
        process.execPath,
        [cli, '--repo', repo, '--links', badLinks, '--out', path.join(root, 'out-bad-links')],
        { encoding: 'utf8' },
    );
    assert.equal(badLinksRun.status, 1);
    assert.match(badLinksRun.stderr, /Invalid links file.*Not valid YAML/);

    const missingManifest = path.join(root, 'missing-all.json');
    fs.writeFileSync(
        missingManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: rev,
            inputs: [
                { kind: 'istanbul-coverage', path: 'missing-cov.json', sha256: 'a'.repeat(64) },
                { kind: 'authored-diagrams', path: 'missing.links.yaml', sha256: 'b'.repeat(64) },
                { kind: 'test-results', path: 'missing-tests.json', sha256: 'c'.repeat(64) },
            ],
        }),
    );
    const failedBundle = loadInputsFromManifest(missingManifest, { headRevision: rev });
    assert.equal(failedBundle.coverage?.facts, null);
    assert.equal(failedBundle.coverage?.checks.presence, 'missing');
    assert.equal(failedBundle.diagrams.length, 1);
    assert.equal(failedBundle.diagrams[0].facts, null);
    assert.equal(failedBundle.diagrams[0].checks.presence, 'missing');
    assert.equal(failedBundle.testResults.length, 1);
    assert.equal(failedBundle.testResults[0].facts, null);
    assert.equal(failedBundle.testResults[0].checks.presence, 'missing');
});

test('test-results connector parses Jest and Playwright JSON with durations, failures, and test-to-files mapping', (t) => {
    const jestRaw = JSON.stringify({
        success: false,
        testResults: [
            {
                name: '/repo/tests/math.test.ts',
                status: 'failed',
                startTime: 1000,
                endTime: 1125,
                assertionResults: [
                    {
                        fullName: 'adds numbers',
                        status: 'passed',
                        duration: 10,
                        location: { line: 3, column: 1 },
                        failureMessages: [],
                    },
                    {
                        fullName: 'divides by zero',
                        status: 'failed',
                        duration: 25,
                        location: { line: 7, column: 1 },
                        failureMessages: ['Expected Infinity'],
                    },
                ],
            },
        ],
    });
    const jestRes = parseTestResults(
        {
            raw: jestRaw,
            sourcePath: 'jest.json',
            rootDir: '/repo',
            revision: 'abc1234',
            perTestIstanbul: {
                'tests/math.test.ts': {
                    '/repo/src/math.ts': { path: '/repo/src/math.ts', s: { 0: 2 }, f: { 0: 1 } },
                    '/repo/src/unused.ts': { path: '/repo/src/unused.ts', s: { 0: 0 }, f: { 0: 0 } },
                },
            },
        },
        {
            headRevision: 'abc1234',
            capturedLineCounts: { 'tests/math.test.ts': 20, 'src/math.ts': 15 },
        },
    );
    validateConnectorResult(jestRes);
    assert.equal(jestRes.facts.framework, 'jest');
    assert.equal(jestRes.facts.totalDurationMs, 125);
    assert.equal(jestRes.facts.failedTests, 1);
    assert.equal(jestRes.facts.failures[0].name, 'divides by zero');
    assert.equal(jestRes.facts.mappingAvailable, true);
    assert.deepEqual(jestRes.facts.testToFiles, { 'tests/math.test.ts': ['src/math.ts'] });
    assert.equal(jestRes.checks.content.status, 'matched');
    assert.equal(jestRes.checks.missingInputs.length, 0);

    // Playwright JSON with missing per-test mapping reports test-file-coverage missing.
    const pwRaw = JSON.stringify({
        config: { rootDir: '/repo' },
        stats: { duration: 450 },
        suites: [
            {
                title: 'app.pw.ts',
                file: 'tests/app.pw.ts',
                suites: [
                    {
                        title: 'smoke',
                        specs: [
                            {
                                title: 'renders',
                                file: 'tests/app.pw.ts',
                                line: 5,
                                tests: [
                                    {
                                        projectName: 'chromium',
                                        status: 'unexpected',
                                        results: [{ status: 'failed', duration: 450, error: { message: 'Timeout' } }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
    });
    const pwRes = parseTestResults(
        { raw: pwRaw, sourcePath: 'playwright.json' },
        { headRevision: 'abc1234', capturedLineCounts: { 'tests/app.pw.ts': 10 } },
    );
    validateConnectorResult(pwRes);
    assert.equal(pwRes.facts.framework, 'playwright');
    assert.equal(pwRes.facts.totalDurationMs, 450);
    assert.equal(pwRes.facts.failedTests, 1);
    assert.equal(pwRes.facts.failures[0].failureMessages[0], 'Timeout');
    assert.equal(pwRes.facts.mappingAvailable, false);
    assert.equal(pwRes.checks.missingInputs[0].kind, 'test-file-coverage');

    // Also verify test-file-coverage companion entry in archlens-inputs.json.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-tests-manifest-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'pw.json'), pwRaw);
    const mapJson = JSON.stringify({ perTestFiles: { 'tests/app.pw.ts': ['src/app.ts'] } });
    fs.writeFileSync(path.join(dir, 'pw-map.json'), mapJson);
    fs.writeFileSync(
        path.join(dir, 'archlens-inputs.json'),
        JSON.stringify({
            schemaVersion: 1,
            revision: 'abc1234',
            inputs: [
                { kind: 'playwright-json', path: 'pw.json', sha256: sha256(pwRaw) },
                { kind: 'test-file-coverage', path: 'pw-map.json', sha256: sha256(mapJson) },
            ],
        }),
    );
    const loaded = loadInputsFromManifest(path.join(dir, 'archlens-inputs.json'), {
        headRevision: 'abc1234',
        capturedLineCounts: { 'tests/app.pw.ts': 10, 'src/app.ts': 25 },
    });
    assert.equal(loaded.testResults.length, 1);
    assert.equal(loaded.testResults[0].facts.mappingAvailable, true);
    assert.deepEqual(loaded.testResults[0].facts.testToFiles, { 'tests/app.pw.ts': ['src/app.ts'] });

    // Playwright config.rootDir normalizes perTestFiles paths even when rootDir is omitted on rawInput.
    const pwWithRoot = parseTestResults(
        {
            raw: pwRaw,
            sourcePath: 'playwright.json',
            perTestFiles: { '/repo/tests/app.pw.ts': ['/repo/src/app.ts'] },
        },
        { headRevision: 'abc1234', capturedLineCounts: { 'tests/app.pw.ts': 10, 'src/app.ts': 25 } },
    );
    assert.deepEqual(pwWithRoot.facts.testToFiles, { 'tests/app.pw.ts': ['src/app.ts'] });
    assert.equal(pwWithRoot.checks.content.status, 'matched');

    // Base-side revision binding reports capture base on both accepted-schema mismatch and failed reads.
    const baseTestMismatch = parseTestResults(
        { raw: jestRaw, sourcePath: 'base-jest.json', revision: 'deadbeef' },
        { headRevision: '11112222', revisionSide: 'base' },
    );
    validateConnectorResult(baseTestMismatch);
    assert.equal(baseTestMismatch.checks.revision.status, 'mismatch');
    assert.equal(baseTestMismatch.checks.revision.expectedSide, 'base');
    assert.match(
        baseTestMismatch.statusLines[0],
        /^Revision: mismatch \(deadbeef does not match capture base 11112222\)\./,
    );

    const baseTestBadJson = parseTestResults(
        { raw: '{bad json', sourcePath: 'bad-base-jest.json', revision: 'deadbeef' },
        { headRevision: '11112222', revisionSide: 'base' },
    );
    validateConnectorResult(baseTestBadJson);
    assert.equal(baseTestBadJson.facts, null);
    assert.equal(baseTestBadJson.checks.revision.status, 'mismatch');
    assert.equal(baseTestBadJson.checks.revision.expectedSide, 'base');
    assert.match(
        baseTestBadJson.statusLines[0],
        /^Revision: mismatch \(deadbeef does not match capture base 11112222\)\./,
    );
});

test('capture-kit manifest helpers write valid runtime.json and archlens-inputs.json that load through connectors', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-kit-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const distDir = path.join(dir, 'dist');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(distDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const src = 'export const x = 1;\n';
    fs.writeFileSync(path.join(distDir, 'index.js'), 'exports.x = 1;\n');
    fs.writeFileSync(path.join(distDir, 'index.js.map'), makeTestSourceMap(['src/index.ts'], [src]));
    fs.writeFileSync(
        path.join(outDir, 'run.cpuprofile'),
        JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 1 }),
    );
    fs.writeFileSync(path.join(outDir, 'coverage.json'), JSON.stringify({ result: [] }));

    const bundles = captureManifest.copyBundlesWithMaps(distDir, outDir);
    const rtPath = captureManifest.writeRuntimeManifest(outDir, {
        revision: '1234567',
        cpuProfilePath: 'run.cpuprofile',
        coveragePath: 'coverage.json',
        bundles,
        sourceRoot: 'repo',
        command: 'node probe.cjs',
        toolVersions: { node: process.versions.node },
    });
    const inputsPath = captureManifest.writeInputsManifest(outDir, [{ kind: 'runtime', path: 'runtime.json' }], {
        revision: '1234567',
        command: 'node probe.cjs',
    });

    const rtValidated = validateRuntimeManifest(JSON.parse(fs.readFileSync(rtPath, 'utf8')));
    const inputsValidated = validateInputsManifest(JSON.parse(fs.readFileSync(inputsPath, 'utf8')));
    assert.equal(rtValidated.bundles.length, 1);
    assert.equal(inputsValidated.inputs[0].kind, 'runtime');

    const loaded = loadInputsFromManifest(inputsPath, {
        headRevision: '1234567890',
        capturedFiles: { 'src/index.ts': src },
    });
    assert.ok(loaded.runtime);
    assert.equal(loaded.runtime.checks.revision.status, 'matched');
    assert.equal(loaded.runtime.checks.content.status, 'matched');
    assert.equal(loaded.runtime.checks.content.matchedFiles, 1);

    // Without sourceRoot, embedded source missing from capturedFiles is still reported in missingFromCapture.
    const missingSrcRes = parseRuntimeInputs(
        {
            manifest: {
                schemaVersion: 1,
                cpuProfilePath: 'p.cpuprofile',
                bundles: [{ bundlePath: 'app.js', sourceMapPath: 'app.js.map' }],
            },
            cpuProfileRaw: JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 10 }),
            bundles: [
                {
                    bundlePath: 'app.js',
                    sourceMapPath: 'app.js.map',
                    sourceMapRaw: makeTestSourceMap(
                        ['src/present.ts', 'src/absent.ts'],
                        ['const a = 1;', 'const b = 2;'],
                    ),
                },
            ],
        },
        { capturedFiles: { 'src/present.ts': 'const a = 1;' } },
    );
    assert.equal(missingSrcRes.checks.content.status, 'mismatch');
    assert.equal(missingSrcRes.checks.content.matchedFiles, 1);
    assert.equal(missingSrcRes.checks.content.mappedFiles, 2);
    assert.deepEqual(missingSrcRes.checks.content.missingFromCapture, ['src/absent.ts']);
});

test('trace-spans connector validates M/X/B/E/i events, args, 64 MiB cap, missing, and base/head revision binding', (t) => {
    const validTrace = JSON.stringify({
        displayTimeUnit: 'ms',
        metadata: { revision: 'abc1234', command: 'python convert.py' },
        traceEvents: [
            { ph: 'M', pid: 1, name: 'process_name', args: { name: 'trainer' } },
            { ph: 'M', pid: 1, tid: 10, name: 'thread_name', args: { name: 'main' } },
            {
                ph: 'X',
                pid: 1,
                tid: 10,
                name: 'round-4',
                cat: 'step',
                ts: 1000,
                dur: 500000,
                args: { unmeasured: true, resolutionUs: 500000, file: 'src/train.ts', line: 12 },
            },
            { ph: 'B', pid: 1, tid: 10, name: 'prefetch', ts: 2000, args: { file: 'src/train.ts', line: 20 } },
            { ph: 'E', pid: 1, tid: 10, name: 'prefetch', ts: 5200, args: { resolutionUs: 1000 } },
            { ph: 'i', pid: 1, tid: 10, name: 'cuda-reset', ts: 3000, s: 'p', args: { file: 'src/train.ts', line: 5 } },
        ],
    });
    const ok = parseTraceSpans(
        { raw: validTrace, sourcePath: 'traces/head.trace.json', revision: 'abc1234def' },
        { headRevision: 'abc1234def5678', capturedLineCounts: { 'src/train.ts': 40 } },
    );
    validateConnectorResult(ok);
    assert.equal(ok.connectorId, 'trace-spans');
    assert.equal(ok.facts.sourcePath, 'traces/head.trace.json');
    assert.equal(ok.facts.processes[0].name, 'trainer');
    assert.equal(ok.facts.threads[0].name, 'main');
    assert.equal(ok.facts.spans.length, 2);
    assert.equal(ok.facts.spans[0].unmeasured, true);
    assert.equal(ok.facts.spans[0].resolutionUs, 500000);
    assert.equal(ok.facts.spans[1].name, 'prefetch');
    assert.equal(ok.facts.spans[1].dur, 3200);
    assert.equal(ok.facts.spans[1].file, 'src/train.ts');
    assert.equal(ok.facts.spans[1].line, 20);
    assert.equal(ok.facts.spans[1].resolutionUs, 1000);
    assert.equal(ok.facts.instants.length, 1);
    assert.equal(ok.facts.instants[0].scope, 'p');
    assert.equal(ok.facts.minTsUs, 1000);
    assert.equal(ok.facts.maxTsUs, 501000);
    assert.equal(ok.checks.revision.status, 'matched');
    assert.equal(ok.checks.content.status, 'matched');
    assert.equal(ok.checks.inputs[0].path, 'traces/head.trace.json');

    // Structural rejections for malformed events and invalid args.
    const invalidDocs = [
        ['missing traceEvents', { displayTimeUnit: 'ms' }],
        ['bad ph', { traceEvents: [{ ph: 'Z', pid: 1, tid: 1, name: 'x', ts: 0 }] }],
        ['X missing dur', { traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'x', ts: 0 }] }],
        ['dur on B', { traceEvents: [{ ph: 'B', pid: 1, tid: 1, name: 'x', ts: 0, dur: 1 }] }],
        ['unmatched E', { traceEvents: [{ ph: 'E', pid: 1, tid: 1, ts: 10 }] }],
        ['unclosed B', { traceEvents: [{ ph: 'B', pid: 1, tid: 1, name: 'x', ts: 10 }] }],
        [
            'negative B/E dur',
            {
                traceEvents: [
                    { ph: 'B', pid: 1, tid: 1, name: 'x', ts: 20 },
                    { ph: 'E', pid: 1, tid: 1, name: 'x', ts: 10 },
                ],
            },
        ],
        [
            'bad unmeasured',
            { traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'x', ts: 0, dur: 1, args: { unmeasured: 'yes' } }] },
        ],
        [
            'non-positive resolutionUs',
            { traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'x', ts: 0, dur: 1, args: { resolutionUs: 0 } }] },
        ],
        [
            'invalid line',
            { traceEvents: [{ ph: 'i', pid: 1, tid: 1, name: 'x', ts: 0, args: { file: 'a.ts', line: 0 } }] },
        ],
    ];
    for (const [label, doc] of invalidDocs) {
        const res = parseTraceSpans({ raw: JSON.stringify(doc), sourcePath: 'bad.json' });
        validateConnectorResult(res);
        assert.equal(res.facts, null, label);
        assert.equal(res.checks.schema, 'unknown-format', label);
    }

    // Oversized check via maxFileBytes and 64 MiB cap through readFileCapped.
    const tooLarge = parseTraceSpans(
        { raw: validTrace, sourcePath: 'big.trace.json', revision: 'abc1234' },
        { maxFileBytes: 32 },
    );
    assert.equal(tooLarge.facts, null);
    assert.equal(tooLarge.checks.schema, 'too-large');
    assert.equal(tooLarge.checks.inputs[0].path, 'big.trace.json');
    assert.match(tooLarge.statusLines[2], /too-large/);

    // Revision mismatch (base against base, and fallback to metadata.revision) reported in statusLines and rejected by host.
    const baseMismatch = parseTraceSpans(
        { raw: validTrace, sourcePath: 'base.trace.json', revision: 'deadbeef' },
        { headRevision: '11112222', revisionSide: 'base' },
    );
    validateConnectorResult(baseMismatch);
    assert.equal(baseMismatch.checks.revision.status, 'mismatch');
    assert.equal(baseMismatch.checks.revision.expectedSide, 'base');
    assert.equal(baseMismatch.checks.inputs[0].path, 'base.trace.json');
    assert.match(
        baseMismatch.statusLines[0],
        /^Revision: mismatch \(deadbeef does not match capture base 11112222\)\./,
    );

    const metaFallback = parseTraceSpans(
        { raw: validTrace, sourcePath: 'meta.trace.json' },
        { headRevision: 'abc1234def5678' },
    );
    assert.equal(metaFallback.checks.revision.status, 'matched');

    // Missing file and revision mismatch through loadInputsFromManifest + readFileCapped.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-trace-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'trace.json'), validTrace);
    const traceSha = sha256(validTrace);

    const missingManifest = path.join(dir, 'missing.json');
    fs.writeFileSync(
        missingManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'abc1234',
            inputs: [{ kind: 'trace-events', path: 'absent.trace.json', sha256: 'a'.repeat(64) }],
        }),
    );
    const missingBundle = loadInputsFromManifest(missingManifest, { headRevision: 'abc1234' });
    assert.equal(missingBundle.spans?.facts, null);
    assert.equal(missingBundle.spans?.checks.presence, 'missing');
    assert.equal(missingBundle.spans?.checks.inputs[0].path, 'absent.trace.json');
    assert.match(missingBundle.spans?.statusLines[2], /Missing input: absent\.trace\.json/);

    const oversizeManifest = path.join(dir, 'oversize.json');
    fs.writeFileSync(
        oversizeManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'abc1234',
            inputs: [{ kind: 'trace-events', path: 'trace.json', sha256: traceSha }],
        }),
    );
    const smallCapBundle = loadInputsFromManifest(oversizeManifest, {
        headRevision: 'abc1234',
        maxFileBytes: 64 * 1024 * 1024,
    });
    assert.ok(smallCapBundle.spans?.facts);
    assert.equal(readFileCapped(path.join(dir, 'trace.json'), 32).reason, 'too-large');

    const mismatchManifest = path.join(dir, 'mismatch.json');
    fs.writeFileSync(
        mismatchManifest,
        JSON.stringify({
            schemaVersion: 1,
            inputs: [{ kind: 'trace-events', path: 'trace.json', sha256: traceSha, revision: 'deadbeef' }],
        }),
    );
    assert.throws(
        () => loadInputsFromManifest(mismatchManifest, { headRevision: '11112222', revisionSide: 'base' }),
        /trace-spans: revision mismatch \(deadbeef does not match capture base revision 11112222\)/,
    );
});

test('gates connector validates schema, missing/oversized files, and base/head revision binding', (t) => {
    const validGates = JSON.stringify({
        schemaVersion: 1,
        command: 'pytest scores',
        gates: [
            { id: 'cpu-wide', label: 'CPU WIDE s1', passed: true, detail: '7/7', source: 'scores.json' },
            { id: 'gpu-wide', passed: false, detail: '2 failed' },
        ],
    });
    const ok = parseGates(
        { raw: validGates, sourcePath: 'gates/head.json', revision: 'abc1234' },
        { headRevision: 'abc1234def', revisionSide: 'head' },
    );
    validateConnectorResult(ok);
    assert.equal(ok.connectorId, 'gates');
    assert.equal(ok.facts.sourcePath, 'gates/head.json');
    assert.equal(ok.facts.totalGates, 2);
    assert.equal(ok.facts.passedGates, 1);
    assert.equal(ok.facts.failedGates, 1);
    assert.equal(ok.checks.revision.status, 'matched');
    assert.equal(ok.checks.inputs[0].path, 'gates/head.json');

    for (const badDoc of [
        { schemaVersion: 2, gates: [] },
        { schemaVersion: 1, gates: [{ id: 'g1', passed: 'yes' }] },
        {
            schemaVersion: 1,
            gates: [
                { id: 'dup', passed: true },
                { id: 'dup', passed: false },
            ],
        },
        { schemaVersion: 1, gates: [], extra: true },
    ]) {
        const res = parseGates({ raw: JSON.stringify(badDoc), sourcePath: 'bad-gates.json' });
        validateConnectorResult(res);
        assert.equal(res.facts, null);
        assert.equal(res.checks.schema, 'unknown-format');
    }

    const oversized = parseGates(
        { raw: validGates, sourcePath: 'big-gates.json', revision: 'abc1234' },
        { maxFileBytes: 16 },
    );
    assert.equal(oversized.facts, null);
    assert.equal(oversized.checks.schema, 'too-large');

    const baseMismatch = parseGates(
        { raw: validGates, sourcePath: 'base-gates.json', revision: 'deadbeef' },
        { headRevision: 'base1234', revisionSide: 'base' },
    );
    validateConnectorResult(baseMismatch);
    assert.equal(baseMismatch.checks.revision.status, 'mismatch');
    assert.equal(baseMismatch.checks.inputs[0].path, 'base-gates.json');
    assert.match(
        baseMismatch.statusLines[0],
        /^Revision: mismatch \(deadbeef does not match capture base base1234\)\./,
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-gates-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'gates.json'), validGates);
    const gatesSha = sha256(validGates);
    const manifestPath = path.join(dir, 'archlens-inputs.json');
    fs.writeFileSync(
        manifestPath,
        JSON.stringify({
            schemaVersion: 1,
            inputs: [{ kind: 'gates', path: 'gates.json', sha256: gatesSha, revision: 'deadbeef' }],
        }),
    );
    assert.throws(
        () => loadInputsFromManifest(manifestPath, { headRevision: 'head1234' }),
        /gates: revision mismatch \(deadbeef does not match capture head revision head1234\)/,
    );
    const missingManifest = path.join(dir, 'missing-gates.json');
    fs.writeFileSync(
        missingManifest,
        JSON.stringify({
            schemaVersion: 1,
            inputs: [{ kind: 'gates', path: 'absent.json', sha256: 'b'.repeat(64) }],
        }),
    );
    const missingBundle = loadInputsFromManifest(missingManifest, { headRevision: 'head1234' });
    assert.equal(missingBundle.gates.length, 1);
    assert.equal(missingBundle.gates[0].facts, null);
    assert.equal(missingBundle.gates[0].checks.presence, 'missing');
    assert.equal(missingBundle.gates[0].checks.inputs[0].path, 'absent.json');

    // Multiple gates and test-results entries are all preserved; duplicate trace-spans is rejected clearly.
    const gates2 = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'extra-gate', passed: false }] });
    const jest1 = JSON.stringify({
        success: true,
        testResults: [
            {
                name: 'tests/a.test.ts',
                status: 'passed',
                assertionResults: [{ fullName: 'a works', status: 'passed', duration: 5 }],
            },
        ],
    });
    const jest2 = JSON.stringify({
        success: false,
        testResults: [
            {
                name: 'tests/b.test.ts',
                status: 'failed',
                assertionResults: [{ fullName: 'b fails', status: 'failed', duration: 7 }],
            },
        ],
    });
    fs.writeFileSync(path.join(dir, 'gates2.json'), gates2);
    fs.writeFileSync(path.join(dir, 'jest1.json'), jest1);
    fs.writeFileSync(path.join(dir, 'jest2.json'), jest2);
    const multiManifest = path.join(dir, 'multi.json');
    fs.writeFileSync(
        multiManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'head1234',
            inputs: [
                { kind: 'gates', path: 'gates.json', sha256: gatesSha },
                { kind: 'gates', path: 'gates2.json', sha256: sha256(gates2) },
                { kind: 'jest-json', path: 'jest1.json', sha256: sha256(jest1) },
                { kind: 'jest-json', path: 'jest2.json', sha256: sha256(jest2) },
            ],
        }),
    );
    const multiBundle = loadInputsFromManifest(multiManifest, { headRevision: 'head1234' });
    assert.equal(multiBundle.gates.length, 2);
    assert.deepEqual(
        multiBundle.gates.map((g) => g.checks.inputs[0].path),
        ['gates.json', 'gates2.json'],
    );
    assert.equal(multiBundle.testResults.length, 2);
    assert.deepEqual(
        multiBundle.testResults.map((t) => t.checks.inputs[0].path),
        ['jest1.json', 'jest2.json'],
    );

    const traceOne = JSON.stringify({ traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'a', ts: 0, dur: 100 }] });
    fs.writeFileSync(path.join(dir, 't1.trace.json'), traceOne);
    fs.writeFileSync(path.join(dir, 't2.trace.json'), traceOne);
    const dupSpansManifest = path.join(dir, 'dup-spans.json');
    fs.writeFileSync(
        dupSpansManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'head1234',
            inputs: [
                { kind: 'trace-events', path: 't1.trace.json', sha256: sha256(traceOne) },
                { kind: 'trace-events', path: 't2.trace.json', sha256: sha256(traceOne) },
            ],
        }),
    );
    assert.throws(
        () => loadInputsFromManifest(dupSpansManifest, { headRevision: 'head1234' }),
        /Duplicate trace-spans input.*t2\.trace\.json.*t1\.trace\.json/,
    );
});

test('gpu-frame connector validates passCounts, unmeasured flags, anchor bounds, and revision mismatch enforcement', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-gpu-frame-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const validDoc = JSON.stringify({
        schemaVersion: 1,
        revision: 'abc12345',
        backend: 'webgpu',
        scope: 'partial',
        scenario: { fixture: 'synth-pad', width: 1024, height: 256, dpr: 1, frameIndex: 0 },
        measured: { passCounts: true, timestamps: false, resourceAccesses: false },
        passes: [
            {
                id: 'fft-spectrum',
                kind: 'render-pass',
                recordedOps: 64,
                encodedPasses: 1,
                target: 'spectrum-tex',
                loadOp: 'clear',
                anchor: { file: 'src/audio/spectrum.rs', line: 12 },
            },
        ],
    });
    const ok = parseGpuFrame(
        { raw: validDoc, sourcePath: 'gpu-frame.json' },
        { headRevision: 'abc12345', capturedLineCounts: { 'src/audio/spectrum.rs': 40 } },
    );
    assert.equal(ok.connectorId, 'gpu-frame');
    assert.equal(ok.checks.schema, 'accepted');
    assert.equal(ok.checks.revision.status, 'matched');
    assert.equal(ok.checks.content.status, 'matched');
    assert.equal(ok.facts.passes[0].recordedOps, 64);
    assert.equal(ok.facts.passes[0].encodedPasses, 1);
    assert.equal(ok.facts.passes[0].durationUs, undefined);

    const outOfBounds = parseGpuFrame(
        { raw: validDoc, sourcePath: 'gpu-frame.json' },
        { headRevision: 'abc12345', capturedLineCounts: { 'src/audio/spectrum.rs': 5 } },
    );
    assert.equal(outOfBounds.checks.content.status, 'mismatch');
    assert.deepEqual(outOfBounds.checks.content.mismatchedFiles, ['src/audio/spectrum.rs']);

    const badTimestamps = parseGpuFrame(
        JSON.stringify({
            ...JSON.parse(validDoc),
            passes: [
                {
                    id: 'fft-spectrum',
                    kind: 'render-pass',
                    durationUs: 0,
                    anchor: { file: 'src/audio/spectrum.rs', line: 12 },
                },
            ],
        }),
    );
    assert.equal(badTimestamps.facts, null);
    assert.equal(badTimestamps.checks.schema, 'unknown-format');

    fs.writeFileSync(path.join(dir, 'gpu-frame.json'), validDoc);
    const manifestPath = path.join(dir, 'archlens-inputs.json');
    fs.writeFileSync(
        manifestPath,
        JSON.stringify({
            schemaVersion: 1,
            inputs: [{ kind: 'gpu-frame', path: 'gpu-frame.json', sha256: sha256(validDoc) }],
        }),
    );

    assert.throws(
        () => loadInputsFromManifest(manifestPath, { headRevision: 'deadbeef' }),
        /gpu-frame: revision mismatch \(abc12345 does not match capture head revision deadbeef\)/,
    );
    const allowed = loadInputsFromManifest(manifestPath, {
        headRevision: 'deadbeef',
        allowRevisionMismatch: true,
    });
    assert.equal(allowed.gpuFrame.length, 1);
    assert.equal(allowed.gpuFrame[0].checks.revision.status, 'mismatch');
    assert.match(allowed.gpuFrame[0].statusLines[0], /^Revision: mismatch/);
});

test('nested runtime compares declared and embedded revisions, inherits metadata, and exposes manifest dir', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-nested-rt-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const subDir = path.join(dir, 'run');
    fs.mkdirSync(subDir, { recursive: true });

    const cpu = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 10 });
    fs.writeFileSync(path.join(subDir, 'p.cpuprofile'), cpu);
    const cov = JSON.stringify({ result: [] });
    fs.writeFileSync(path.join(subDir, 'c.json'), cov);

    const writeNested = (rtDoc, entryRev, manifestRev, extra = {}) => {
        const rtText = JSON.stringify(rtDoc);
        fs.writeFileSync(path.join(subDir, 'profile.manifest'), rtText);
        const manifestPath = path.join(dir, 'inputs.json');
        fs.writeFileSync(
            manifestPath,
            JSON.stringify({
                schemaVersion: 1,
                ...(manifestRev ? { revision: manifestRev } : {}),
                ...extra.root,
                inputs: [
                    {
                        kind: 'runtime',
                        path: 'run/profile.manifest',
                        sha256: sha256(rtText),
                        ...(entryRev ? { revision: entryRev } : {}),
                        ...extra.entry,
                    },
                ],
            }),
        );
        return manifestPath;
    };

    const current = 'aaaa11112222';
    const stale = 'bbbb33334444';

    // Current outer manifest cannot mask stale embedded runtime.json revision.
    const staleInner = writeNested(
        { schemaVersion: 1, revision: stale, cpuProfilePath: 'p.cpuprofile', bundles: [] },
        undefined,
        current,
    );
    assert.throws(
        () => loadInputsFromManifest(staleInner, { headRevision: current }),
        /embedded revision bbbb33334444 conflicts with declared revision aaaa11112222/,
    );
    const allowedInner = loadInputsFromManifest(staleInner, {
        headRevision: current,
        allowRevisionMismatch: true,
    });
    assert.equal(allowedInner.runtimeManifestDir, subDir);
    assert.equal(allowedInner.runtime.checks.revision.status, 'mismatch');
    assert.match(allowedInner.runtime.checks.revision.detail, /embedded revision bbbb33334444/);

    // Stale outer manifest cannot hide behind current embedded runtime.json revision.
    const staleOuter = writeNested(
        { schemaVersion: 1, revision: current, cpuProfilePath: 'p.cpuprofile', bundles: [] },
        stale,
        stale,
    );
    assert.throws(
        () => loadInputsFromManifest(staleOuter, { headRevision: current }),
        /declared revision bbbb33334444 conflicts with embedded revision aaaa11112222/,
    );

    // Conflict still surfaces when cpuprofile fails to read.
    const missingCpu = writeNested(
        { schemaVersion: 1, revision: stale, cpuProfilePath: 'missing.cpuprofile', bundles: [] },
        undefined,
        current,
    );
    assert.throws(
        () => loadInputsFromManifest(missingCpu, { headRevision: current }),
        /embedded revision bbbb33334444 conflicts with declared revision aaaa11112222/,
    );

    // Command, toolVersions, and createdAt inherit root -> entry -> embedded precedence.
    const metaPath = writeNested(
        {
            schemaVersion: 1,
            revision: current,
            cpuProfilePath: 'p.cpuprofile',
            bundles: [],
            toolVersions: { node: 'embedded-node' },
        },
        undefined,
        current,
        {
            root: {
                command: 'node root.js',
                toolVersions: { node: 'root-node', chrome: '130' },
                createdAt: '2026-01-01T00:00:00Z',
            },
            entry: { command: 'node entry.js', toolVersions: { chrome: '131', custom: 'yes' } },
        },
    );
    const metaLoaded = loadInputsFromManifest(metaPath, { headRevision: current });
    assert.equal(metaLoaded.runtimeManifestDir, subDir);
    assert.equal(metaLoaded.runtime.facts.manifest.command, 'node entry.js');
    assert.deepEqual(metaLoaded.runtime.facts.manifest.toolVersions, {
        node: 'embedded-node',
        chrome: '131',
        custom: 'yes',
    });
    assert.equal(metaLoaded.runtime.facts.manifest.createdAt, '2026-01-01T00:00:00Z');

    // Flat runtime inherits outer command/toolVersions and reports outer manifest dir.
    const flatPath = path.join(dir, 'flat-inputs.json');
    fs.writeFileSync(
        flatPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: current,
            command: 'node flat.js',
            toolVersions: { chrome: '129' },
            inputs: [
                { kind: 'cpuprofile', path: 'run/p.cpuprofile', sha256: sha256(cpu) },
                { kind: 'v8-coverage', path: 'run/c.json', sha256: sha256(cov) },
            ],
        }),
    );
    const flatLoaded = loadInputsFromManifest(flatPath, { headRevision: current });
    assert.equal(flatLoaded.runtimeManifestDir, dir);
    assert.equal(flatLoaded.runtime.facts.manifest.command, 'node flat.js');
    assert.deepEqual(flatLoaded.runtime.facts.manifest.toolVersions, { chrome: '129' });
});

test('companion inputs enforce revision checks before merging and preserve allowed warnings', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-companion-rev-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const current = 'aaaa11112222';
    const stale = 'bbbb33334444';

    const jestRaw = JSON.stringify({
        success: true,
        testResults: [
            {
                name: 'tests/a.test.ts',
                status: 'passed',
                assertionResults: [{ fullName: 'ok', status: 'passed', duration: 1 }],
            },
        ],
    });
    const mapRaw = JSON.stringify({ revision: stale, perTestFiles: { 'tests/a.test.ts': ['src/a.ts'] } });
    fs.writeFileSync(path.join(dir, 'jest.json'), jestRaw);
    fs.writeFileSync(path.join(dir, 'map.json'), mapRaw);
    const testManifest = path.join(dir, 'test-inputs.json');
    fs.writeFileSync(
        testManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: current,
            inputs: [
                { kind: 'jest-json', path: 'jest.json', sha256: sha256(jestRaw) },
                { kind: 'test-file-coverage', path: 'map.json', sha256: sha256(mapRaw) },
            ],
        }),
    );
    assert.throws(
        () => loadInputsFromManifest(testManifest, { headRevision: current }),
        /test-file-coverage: revision mismatch/,
    );
    const allowedTest = loadInputsFromManifest(testManifest, {
        headRevision: current,
        allowRevisionMismatch: true,
    });
    validateConnectorResult(allowedTest.testResults[0]);
    assert.equal(allowedTest.testResults[0].checks.revision.status, 'mismatch');
    assert.match(allowedTest.testResults[0].statusLines[0], /companion test-file-coverage \(map\.json\)/);

    const cpuRaw = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 10 });
    const covRaw = JSON.stringify({ result: [] });
    fs.writeFileSync(path.join(dir, 'p.cpuprofile'), cpuRaw);
    fs.writeFileSync(path.join(dir, 'c.json'), covRaw);
    const flatManifest = path.join(dir, 'flat-inputs.json');
    fs.writeFileSync(
        flatManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: current,
            inputs: [
                { kind: 'cpuprofile', path: 'p.cpuprofile', sha256: sha256(cpuRaw) },
                { kind: 'v8-coverage', path: 'c.json', sha256: sha256(covRaw), revision: stale },
            ],
        }),
    );
    assert.throws(
        () => loadInputsFromManifest(flatManifest, { headRevision: current }),
        /runtime: revision mismatch.*bbbb33334444/,
    );
    const allowedFlat = loadInputsFromManifest(flatManifest, {
        headRevision: current,
        allowRevisionMismatch: true,
    });
    validateConnectorResult(allowedFlat.runtime);
    assert.equal(allowedFlat.runtime.checks.revision.status, 'mismatch');
    assert.match(allowedFlat.runtime.statusLines[0], /companion v8-coverage \(c\.json\)/);
});

test('readManifestDependencyHashes uses capped declared reads and follows non-.json runtime manifests by kind', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-dep-hashes-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Trap file referenced by a test-results JSON `file` field must never be read.
    const trapPath = path.join(dir, 'trap.txt');
    fs.writeFileSync(trapPath, 'do-not-read');
    const jestRaw = JSON.stringify({
        success: true,
        testResults: [{ name: 'trap.txt', file: 'trap.txt', status: 'passed', assertionResults: [] }],
    });
    fs.writeFileSync(path.join(dir, 'jest.json'), jestRaw);

    const cpuPath = path.join(dir, 'p.cpuprofile');
    const cpuV1 = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 10 });
    fs.writeFileSync(cpuPath, cpuV1);
    const rtText = JSON.stringify({
        schemaVersion: 1,
        cpuProfilePath: 'p.cpuprofile',
        bundles: [],
    });
    fs.writeFileSync(path.join(dir, 'profile.manifest'), rtText);

    const manifestPath = path.join(dir, 'inputs.json');
    fs.writeFileSync(
        manifestPath,
        JSON.stringify({
            schemaVersion: 1,
            inputs: [
                { kind: 'jest-json', path: 'jest.json', sha256: sha256(jestRaw) },
                { kind: 'runtime', path: 'profile.manifest', sha256: sha256(rtText) },
            ],
        }),
    );

    const origReadFileSync = fs.readFileSync;
    const reads = [];
    fs.readFileSync = function patchedRead(target, ...rest) {
        reads.push(path.resolve(String(target)));
        return origReadFileSync.call(this, target, ...rest);
    };
    try {
        const res1 = readManifestDependencyHashes(manifestPath);
        assert.equal(res1.ok, true);
        assert.equal(reads.includes(trapPath), false, 'test-results JSON fields must not trigger reads');
        const cpuHash1 = res1.dependencies.find((d) => d.kind === 'cpuprofile')?.sha256;
        assert.equal(cpuHash1, sha256(cpuV1));

        // Changing CPU bytes behind non-.json profile.manifest changes the returned hash.
        const cpuV2 = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 25 });
        fs.writeFileSync(cpuPath, cpuV2);
        const res2 = readManifestDependencyHashes(manifestPath);
        assert.equal(res2.ok, true);
        const cpuHash2 = res2.dependencies.find((d) => d.kind === 'cpuprofile')?.sha256;
        assert.equal(cpuHash2, sha256(cpuV2));
        assert.notEqual(cpuHash1, cpuHash2);

        // Oversized dependency fails with too-large without calling fs.readFileSync on it.
        const bigCpu = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 999999, pad: 'x'.repeat(2048) });
        fs.writeFileSync(cpuPath, bigCpu);
        reads.length = 0;
        const capped = readManifestDependencyHashes(manifestPath, 1024);
        assert.equal(capped.ok, false);
        assert.equal(capped.reason, 'too-large');
        assert.equal(reads.includes(cpuPath), false, 'oversized cpuprofile must not be read');
    } finally {
        fs.readFileSync = origReadFileSync;
    }
});

test('validateInputsManifest rejects competing singleton inputs and aliases in either order', () => {
    const e = (kind, p) => ({ kind, path: p, sha256: 'a'.repeat(64) });
    const cases = [
        [
            'duplicate cpuprofile',
            [e('cpuprofile', 'a.cpuprofile'), e('cpuprofile', 'b.cpuprofile')],
            /Duplicate runtime input/,
        ],
        ['duplicate v8-coverage', [e('v8-coverage', 'a.json'), e('v8-coverage', 'b.json')], /Duplicate runtime input/],
        [
            'runtime + runtime-manifest',
            [e('runtime', 'a.json'), e('runtime-manifest', 'b.json')],
            /Duplicate runtime input/,
        ],
        ['runtime + cpuprofile', [e('runtime', 'a.json'), e('cpuprofile', 'b.cpuprofile')], /Duplicate runtime input/],
        ['cpuprofile + runtime', [e('cpuprofile', 'b.cpuprofile'), e('runtime', 'a.json')], /Duplicate runtime input/],
        ['runtime + v8-coverage', [e('runtime', 'a.json'), e('v8-coverage', 'b.json')], /Duplicate runtime input/],
        ['v8-coverage + runtime', [e('v8-coverage', 'b.json'), e('runtime', 'a.json')], /Duplicate runtime input/],
        [
            'istanbul-coverage + coverage',
            [e('istanbul-coverage', 'a.json'), e('coverage', 'b.json')],
            /Duplicate istanbul-coverage input/,
        ],
        [
            'coverage + istanbul-coverage',
            [e('coverage', 'b.json'), e('istanbul-coverage', 'a.json')],
            /Duplicate istanbul-coverage input/,
        ],
        ['duplicate bundle path', [e('bundle', './app.js'), e('bundle', 'app.js')], /Duplicate runtime input/],
    ];
    for (const [label, inputs, re] of cases) {
        assert.throws(() => validateInputsManifest({ schemaVersion: 1, inputs }), re, label);
    }
});

test('loadInputsFromManifest names base side for stale coverage, diagram, git-history, and runtime inputs', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-base-side-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stale = 'bbbb33334444';
    const baseRev = 'aaaa11112222';

    const files = [
        [
            'istanbul-coverage',
            'cov.json',
            JSON.stringify({ revision: stale, 'src/a.ts': { path: 'src/a.ts', s: { 0: 1 } } }),
            undefined,
        ],
        ['authored-diagrams', 'd.links.yaml', 'boxes: []\n', stale],
        ['git-history', 'h.json', JSON.stringify({ schemaVersion: 1, head: stale, events: [] }), undefined],
        [
            'runtime',
            'rt.json',
            JSON.stringify({ schemaVersion: 1, revision: stale, cpuProfilePath: 'p.cpuprofile', bundles: [] }),
            undefined,
        ],
    ];
    fs.writeFileSync(
        path.join(dir, 'p.cpuprofile'),
        JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 1 }),
    );

    for (const [kind, file, body, entryRevision] of files) {
        fs.writeFileSync(path.join(dir, file), body);
        const manifestPath = path.join(dir, `${kind}.manifest.json`);
        fs.writeFileSync(
            manifestPath,
            JSON.stringify({
                schemaVersion: 1,
                inputs: [
                    { kind, path: file, sha256: sha256(body), ...(entryRevision ? { revision: entryRevision } : {}) },
                ],
            }),
        );
        assert.throws(
            () => loadInputsFromManifest(manifestPath, { headRevision: baseRev, revisionSide: 'base' }),
            /does not match capture base revision aaaa11112222/,
            `${kind} thrown message`,
        );
        const allowed = loadInputsFromManifest(manifestPath, {
            headRevision: baseRev,
            revisionSide: 'base',
            allowRevisionMismatch: true,
        });
        assert.equal(allowed.results[0].checks.revision.expectedSide, 'base', kind);
        assert.match(allowed.results[0].statusLines[0], /capture base aaaa11112222/, `${kind} statusLine`);
    }

    // Missing base input also names base.
    const missingPath = path.join(dir, 'missing.manifest.json');
    fs.writeFileSync(
        missingPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: stale,
            inputs: [{ kind: 'istanbul-coverage', path: 'absent.json', sha256: '0'.repeat(64) }],
        }),
    );
    assert.throws(
        () => loadInputsFromManifest(missingPath, { headRevision: baseRev, revisionSide: 'base' }),
        /does not match capture base revision aaaa11112222/,
    );
});
