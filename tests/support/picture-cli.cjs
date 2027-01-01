const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildCoverageFacts } = require('../../dist/pictures/facts');
const { encodeCoverageText } = require('../../dist/pictures/encode');
const { writeReviewReport } = require('../../dist/review/stored');
const { DEFAULT_MAX_INPUT_BYTES } = require('../../dist/connectors/checks');

function createCliScenario(t, reportSource, prefix) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reportPath = path.join(root, 'review');
    const report = typeof reportSource === 'function' ? reportSource() : reportSource;
    writeReviewReport(reportPath, report);

    const cli = path.resolve(__dirname, '../../dist/cli/pictures.js');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    return { root, reportPath, run };
}

function createCoverageData(baseReport) {
    const report = {
        ...baseReport,
        review: {
            ...baseReport.review,
            base: { ...baseReport.review.base, revision: '1111111111111111111111111111111111111111' },
            head: { ...baseReport.review.head, revision: '3af17adbd1a53204d985760abe0b483e53f1385e' },
        },
        history: {
            base: '1111111111111111111111111111111111111111',
            head: '3af17adbd1a53204d985760abe0b483e53f1385e',
            events: [
                {
                    id: 'c0',
                    order: 0,
                    subject: 'rename old store',
                    broad: false,
                    files: [{ path: 'src/state/oldStore.ts', status: 'modified', added: 3, removed: 1 }],
                },
                {
                    id: 'c1',
                    order: 1,
                    subject: 'move oldStore to store',
                    broad: false,
                    files: [
                        {
                            path: 'src/state/store.ts',
                            previousPath: 'src/state/oldStore.ts',
                            status: 'renamed',
                            added: 2,
                            removed: 0,
                        },
                        { path: 'src/engine/core.ts', status: 'modified', added: 4, removed: 1 },
                    ],
                },
            ],
        },
    };
    const covInput = {
        coverageRoot: '/worktrees/coverage-3af17adbd/',
        entries: {
            '/worktrees/coverage-3af17adbd/src/state/store.ts': {
                path: '/worktrees/coverage-3af17adbd/src/state/store.ts',
                f: { 0: 5 },
                s: { 0: 10 },
                b: { 0: [5, 0], 1: [3, 2] },
            },
            '/worktrees/coverage-3af17adbd/src/engine/core.ts': {
                path: '/worktrees/coverage-3af17adbd/src/engine/core.ts',
                f: {},
                s: { 0: 0, 1: 0 },
                b: { 0: [0, 0] },
            },
        },
    };
    const expectedText = encodeCoverageText(buildCoverageFacts(report, covInput));
    return { report, covInput, expectedText };
}

function createCoverageScenario(t, data) {
    const { report, covInput, expectedText } = data;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-pictures-inputs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reportPath = path.join(root, 'review');
    writeReviewReport(reportPath, report);
    const covPath = path.join(root, 'coverage-final.json');
    const covBytes = JSON.stringify(covInput.entries);
    fs.writeFileSync(covPath, covBytes);
    const covSha = crypto.createHash('sha256').update(covBytes).digest('hex');
    const historyPath = path.join(root, 'history.json');
    const historyCopyPath = path.join(root, 'history-copy.json');
    const historyBytes = JSON.stringify({ ...report.history, schemaVersion: 1 });
    const historySha = crypto.createHash('sha256').update(historyBytes).digest('hex');
    fs.writeFileSync(historyPath, historyBytes);
    fs.writeFileSync(historyCopyPath, historyBytes);
    const oversizedGpuPath = path.join(root, 'oversized-gpu-frame.json');
    fs.writeFileSync(oversizedGpuPath, '');
    fs.truncateSync(oversizedGpuPath, DEFAULT_MAX_INPUT_BYTES + 1);

    const manifestPath = path.join(root, 'archlens-inputs.json');
    fs.writeFileSync(
        manifestPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [
                { kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: covSha },
                { kind: 'git-history', path: 'history.json', sha256: historySha },
                { kind: 'git-history', path: 'history-copy.json', sha256: historySha },
                { kind: 'trace-events', path: 'absent-trace.json', sha256: 'a'.repeat(64) },
                { kind: 'gpu-frame', path: 'oversized-gpu-frame.json', sha256: 'b'.repeat(64) },
            ],
        }),
    );

    const cli = path.resolve(__dirname, '../../dist/cli/pictures.js');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    return { root, report, reportPath, covPath, covBytes, covSha, historySha, manifestPath, expectedText, run };
}

function assertCoverageManifestRuns(scenario) {
    const { root, reportPath, covPath, manifestPath, expectedText, run } = scenario;
    const legacyFlag = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--coverage',
        covPath,
        '--out',
        path.join(root, 'legacy'),
    );
    assert.equal(legacyFlag.status, 1);
    assert.match(legacyFlag.stderr, /Unknown option '--coverage'/);

    const outMatched = path.join(root, 'out-matched');
    const matched = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        manifestPath,
        '--mode',
        'text',
        '--out',
        outMatched,
    );
    assert.equal(matched.status, 0, matched.stderr);
    assert.deepEqual(
        [...matched.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json'],
    );
    assert.match(matched.stderr, /git-history input history\.json \(revision matched\).*archlens-review --history/);
    const actualText = fs.readFileSync(path.join(outMatched, 'overview.txt'), 'utf8');
    assert.equal(actualText, expectedText);
}

function assertHistoryAndEmbeddedCoverageRuns(scenario) {
    const { root, report, covBytes, manifestPath, expectedText, run } = scenario;
    const noHistoryReportPath = path.join(root, 'review-without-history');
    writeReviewReport(noHistoryReportPath, { ...report, history: undefined });
    const ignoredHistory = run(
        '--report',
        noHistoryReportPath,
        '--view',
        'co-change',
        '--inputs',
        manifestPath,
        '--mode',
        'text',
        '--out',
        path.join(root, 'out-co-change'),
    );
    assert.equal(ignoredHistory.status, 1);
    assert.deepEqual(
        [...ignoredHistory.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json'],
    );
    assert.match(ignoredHistory.stderr, /no history section/);

    // Pipeline slice 2: reading coverage embedded on the ReviewViewsData bundle without --inputs matches --inputs.
    const { parseIstanbulCoverage } = require('../../dist/connectors/istanbul-coverage');
    const embeddedReportPath = path.join(root, 'review-with-coverage');
    const embeddedCov = parseIstanbulCoverage(
        { raw: covBytes, sourcePath: 'coverage-final.json', revision: '3af17adbd' },
        { headRevision: report.review.head.revision },
    );
    writeReviewReport(embeddedReportPath, { ...report, coverage: embeddedCov });
    const outEmbedded = path.join(root, 'out-embedded');
    const embedded = run('--report', embeddedReportPath, '--view', 'coverage', '--mode', 'text', '--out', outEmbedded);
    assert.equal(embedded.status, 0, embedded.stderr);
    assert.equal(fs.readFileSync(path.join(outEmbedded, 'overview.txt'), 'utf8'), expectedText);
}

function assertRuntimeManifest(scenario) {
    const { root, reportPath, run } = scenario;
    // Direct runtime.json manifest is also accepted by --inputs and enforces revision against capture head.
    const rtCpu = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 5 });
    const rtCpuPath = path.join(root, 'rt.cpuprofile');
    fs.writeFileSync(rtCpuPath, rtCpu);
    const rtCpuSha = crypto.createHash('sha256').update(rtCpu).digest('hex');
    const rtManifest = path.join(root, 'runtime.json');
    const rtManifestText = JSON.stringify({
        schemaVersion: 1,
        revision: '3af17adbd',
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: rtCpuSha,
        bundles: [],
    });
    fs.writeFileSync(rtManifest, rtManifestText);
    const rtList = run('--report', reportPath, '--inputs', rtManifest);
    assert.equal(rtList.status, 0, rtList.stderr);
    assert.match(rtList.stdout, /coverage\tboard/);
    return { rtCpuSha, rtManifestText };
}

function prepareRuntimeHistoryInputs(scenario, runtime) {
    const { root, report, historySha } = scenario;
    const { rtCpuSha, rtManifestText } = runtime;
    const baseRevision = report.review.base.revision;
    const headRtInputsPath = path.join(root, 'head-rt-inputs.json');
    fs.writeFileSync(
        headRtInputsPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [
                {
                    kind: 'runtime',
                    path: 'runtime.json',
                    sha256: crypto.createHash('sha256').update(rtManifestText).digest('hex'),
                },
                { kind: 'git-history', path: 'history.json', sha256: historySha },
                { kind: 'git-history', path: 'history-copy.json', sha256: historySha },
            ],
        }),
    );
    const baseRuntimePath = path.join(root, 'runtime-base.json');
    const baseRuntimeText = JSON.stringify({
        schemaVersion: 1,
        revision: baseRevision,
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: rtCpuSha,
        bundles: [],
    });
    fs.writeFileSync(baseRuntimePath, baseRuntimeText);
    const baseHistoryText = JSON.stringify({
        ...report.history,
        schemaVersion: 1,
        base: baseRevision,
        head: baseRevision,
    });
    const baseHistorySha = crypto.createHash('sha256').update(baseHistoryText).digest('hex');
    fs.writeFileSync(path.join(root, 'history-base.json'), baseHistoryText);
    fs.writeFileSync(path.join(root, 'history-base-copy.json'), baseHistoryText);
    const baseInputsPath = path.join(root, 'base-inputs.json');
    fs.writeFileSync(
        baseInputsPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseRevision,
            inputs: [
                {
                    kind: 'runtime',
                    path: 'runtime-base.json',
                    sha256: crypto.createHash('sha256').update(baseRuntimeText).digest('hex'),
                },
                { kind: 'git-history', path: 'history-base.json', sha256: baseHistorySha },
                { kind: 'git-history', path: 'history-base-copy.json', sha256: baseHistorySha },
            ],
        }),
    );
    return { headRtInputsPath, baseInputsPath, baseHistorySha, rtCpuSha };
}

function assertBaseRuntimeHistory(scenario, runtimeHistory) {
    const { root, reportPath, run } = scenario;
    const { headRtInputsPath, baseInputsPath } = runtimeHistory;
    const baseHistory = run(
        '--report',
        reportPath,
        '--view',
        'runtime-delta',
        '--inputs',
        headRtInputsPath,
        '--inputs-base',
        baseInputsPath,
        '--mode',
        'text',
        '--out',
        path.join(root, 'out-base-history'),
    );
    assert.equal(baseHistory.status, 0, baseHistory.stderr);
    assert.deepEqual(
        [...baseHistory.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json', 'history-base.json', 'history-base-copy.json'],
    );
    assert.match(
        baseHistory.stderr,
        /git-history input history-base\.json \(revision matched\).*archlens-review --history/,
    );
}

function assertBaseRuntimeReread(scenario, runtimeHistory) {
    const { root, reportPath, run } = scenario;
    const { headRtInputsPath, baseHistorySha, rtCpuSha } = runtimeHistory;
    // Base profile targeting head triggers a head-context reread; accepted base histories must not re-warn.
    const baseHeadTargetPath = path.join(root, 'runtime-base-head-target.json');
    const baseHeadTargetText = JSON.stringify({
        schemaVersion: 1,
        revision: '3af17adbd',
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: rtCpuSha,
        bundles: [],
    });
    fs.writeFileSync(baseHeadTargetPath, baseHeadTargetText);
    const baseRereadInputsPath = path.join(root, 'base-reread-inputs.json');
    fs.writeFileSync(
        baseRereadInputsPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [
                {
                    kind: 'runtime',
                    path: 'runtime-base-head-target.json',
                    sha256: crypto.createHash('sha256').update(baseHeadTargetText).digest('hex'),
                },
                { kind: 'git-history', path: 'history-base.json', sha256: baseHistorySha },
                { kind: 'git-history', path: 'history-base-copy.json', sha256: baseHistorySha },
            ],
        }),
    );
    const baseReread = run(
        '--report',
        reportPath,
        '--view',
        'runtime-delta',
        '--inputs',
        headRtInputsPath,
        '--inputs-base',
        baseRereadInputsPath,
        '--allow-revision-mismatch',
        '--mode',
        'text',
        '--out',
        path.join(root, 'out-base-reread'),
    );
    assert.equal(baseReread.status, 0, baseReread.stderr);
    assert.deepEqual(
        [...baseReread.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json', 'history-base.json', 'history-base-copy.json'],
    );
}

function registerCoverageCli(test, getReport, coverage) {
    test('pictures CLI replaces --coverage with --inputs manifest, enforces revision mismatch, and keeps coverage output byte-identical', (t) => {
        const data = createCoverageData(getReport());
        const scenario = createCoverageScenario(t, data);
        assertCoverageManifestRuns(scenario);
        assertHistoryAndEmbeddedCoverageRuns(scenario);
        coverage.assertRevisionMismatch(scenario);
        coverage.assertMissingEntry(scenario);
        coverage.assertMismatchedMissingTrace(scenario);
        coverage.assertBadHash(scenario);
        const runtime = assertRuntimeManifest(scenario);
        const runtimeHistory = prepareRuntimeHistoryInputs(scenario, runtime);
        assertBaseRuntimeHistory(scenario, runtimeHistory);
        assertBaseRuntimeReread(scenario, runtimeHistory);
    });
}

module.exports = {
    createCliScenario,
    registerCoverageCli,
};
