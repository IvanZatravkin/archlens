const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildCoverageFacts } = require('../../dist/pictures/facts');

function createCoverageReport(baseReport) {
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
    return report;
}

function assertMissingCoverageFacts(missingFacts) {
    assert.equal(missingFacts.coverageMissing, true);
    assert.equal(missingFacts.coverageRevisionStatus, 'missing');
    assert.deepEqual(
        missingFacts.tracks.map((t) => [t.key, t.scale]),
        [
            ['lines', 'sqrt'],
            ['churn', 'linear'],
        ],
    );
    assert(missingFacts.files.every((f) => f.status === 'missing' && f.hits === null));
}

function assertMatchedCoverageFacts(report) {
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
            // src/ui/panel.ts and src/i18n/locale.ts are omitted -> must count as "not-loaded".
        },
    };
    const covFacts = buildCoverageFacts(report, covInput);
    const stateRow = covFacts.rows.find((r) => r.label === 'state');
    const engineRow = covFacts.rows.find((r) => r.label === 'engine');
    const uiRow = covFacts.rows.find((r) => r.label === 'ui');
    assert.equal(stateRow.untestedLines, 0);
    assert.equal(stateRow.coldBranches, 1);
    assert.equal(stateRow.churn, 2); // chained across rename c0 + c1
    assert.equal(engineRow.untestedLines, engineRow.lines);
    assert.equal(engineRow.coldBranches, 0); // 0-hit file branch arms do not count as cold tested branches
    assert.equal(uiRow.notLoadedFiles, 1);
    assert.equal(uiRow.notLoadedLines, uiRow.lines);
    assert.equal(uiRow.untestedLines, uiRow.lines);

    const uiFile = covFacts.files.find((f) => f.path === 'src/ui/panel.ts');
    assert.equal(uiFile.status, 'not-loaded');
    return { covInput, covFacts };
}

function assertUncheckedCoverageFacts(report, covInput) {
    // 3. Unchecked revision is explicitly disclosed (including UUID temp dirs and hex workspace IDs); mismatched revision throws.
    const uncheckedFacts = buildCoverageFacts(report, {
        coverageRoot: '/work/sample-agent-a/repo/',
        sourcePath: '/tmp/0e5c4198-bc6b-497d-b756-e50408788c88/coverage-final.json',
        entries: covInput.entries,
    });
    assert.equal(uncheckedFacts.coverageRevisionStatus, 'unchecked');
    return uncheckedFacts;
}

function registerCoverageView(test, getReport, views) {
    test('coverage view facts, missing/not-loaded states, revision check, and card-to-picture parity', () => {
        const report = createCoverageReport(getReport());
        const missingFacts = buildCoverageFacts(report);
        assertMissingCoverageFacts(missingFacts);
        views.assertMissingCoverageOutput(missingFacts);

        const { covInput, covFacts } = assertMatchedCoverageFacts(report);
        views.assertMatchedCoverageOutput(covFacts);

        const uncheckedFacts = assertUncheckedCoverageFacts(report, covInput);
        views.assertUncheckedCoverageOutput(uncheckedFacts);

        const matchedInsideUuid = buildCoverageFacts(report, {
            coverageRoot: '/work/sample-agent-a/repo/',
            sourcePath: '/tmp/0e5c4198-bc6b-497d-b756-e50408788c88/coverage-3af17adbd/coverage-final.json',
            entries: covInput.entries,
        });
        assert.equal(matchedInsideUuid.coverageRevisionStatus, 'matched');
        assert.equal(matchedInsideUuid.coverageRevision, '3af17adbd');

        assert.throws(
            () =>
                buildCoverageFacts(report, {
                    coverageRoot: '/worktrees/coverage-deadbeef0/',
                    entries: covInput.entries,
                }),
            /Coverage revision deadbeef0 does not match capture head revision 3af17adbd/,
        );
    });
}

function assertRevisionMismatch(ctx) {
    const { root, reportPath, run, covSha } = ctx;
    const mismatchManifest = path.join(root, 'mismatch-inputs.json');
    fs.writeFileSync(
        mismatchManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'deadbeef0',
            inputs: [{ kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: covSha }],
        }),
    );
    const rejected = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        mismatchManifest,
        '--out',
        path.join(root, 'out-rej'),
    );
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /revision mismatch/i);

    const outAllowed = path.join(root, 'out-allowed');
    const allowed = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        mismatchManifest,
        '--allow-revision-mismatch',
        '--mode',
        'text',
        '--out',
        outAllowed,
    );
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(
        fs.readFileSync(path.join(outAllowed, 'overview.txt'), 'utf8'),
        /coverage revision mismatch \(deadbeef0\)/,
    );
}

function assertMissingEntry(ctx) {
    const { root, reportPath, run, covSha } = ctx;
    const missingEntryManifest = path.join(root, 'missing-entry-inputs.json');
    fs.writeFileSync(
        missingEntryManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [{ kind: 'istanbul-coverage', path: 'does-not-exist.json', sha256: covSha }],
        }),
    );
    const missingEntryRun = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        missingEntryManifest,
        '--out',
        path.join(root, 'out-missing-entry'),
    );
    assert.equal(missingEntryRun.status, 1);
    assert.match(missingEntryRun.stderr, /does-not-exist\.json/);
}

function assertMismatchedMissingTrace(ctx) {
    const { root, reportPath, run } = ctx;
    const mismatchedMissingTrace = path.join(root, 'mismatched-missing-trace.json');
    fs.writeFileSync(
        mismatchedMissingTrace,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'deadbeef0',
            inputs: [{ kind: 'trace-events', path: 'absent-trace.json', sha256: 'a'.repeat(64) }],
        }),
    );
    const rejectedMissingTrace = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        mismatchedMissingTrace,
        '--out',
        path.join(root, 'out-mismatched-missing-trace'),
    );
    assert.equal(rejectedMissingTrace.status, 1);
    assert.match(rejectedMissingTrace.stderr, /revision mismatch/i);
}

function assertBadHash(ctx) {
    const { root, reportPath, run } = ctx;
    const badHashManifest = path.join(root, 'bad-hash-inputs.json');
    fs.writeFileSync(
        badHashManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [{ kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: '0'.repeat(64) }],
        }),
    );
    const badHashRun = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        badHashManifest,
        '--out',
        path.join(root, 'out-bad-hash'),
    );
    assert.equal(badHashRun.status, 1);
    assert.match(badHashRun.stderr, /SHA-256 mismatch/);
}

module.exports = {
    registerCoverageView,
    assertRevisionMismatch,
    assertMissingEntry,
    assertMismatchedMissingTrace,
    assertBadHash,
};
