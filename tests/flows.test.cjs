const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseAuthoredFlows, FLOWS_MAX_INPUT_BYTES } = require('../dist/connectors/flows');
const { readLocalFlowsFile } = require('../dist/connectors/host');
const { readReviewReport } = require('../dist/review/stored');
const flowProjection = require('./support/flow-projection.cjs');
const flowSelection = require('./support/flow-selection.cjs');

test('parseAuthoredFlows enforces 1 MiB cap, forbids aliases, and drops nested story/links fields without file reads', () => {
    const oversized = Buffer.alloc(FLOWS_MAX_INPUT_BYTES + 1, 'a');
    assert.throws(() => parseAuthoredFlows(oversized), /1 MiB/);

    const aliased = `baseRevision: a\nheadRevision: b\nfingerprint: fp\nflows:\n  - &item\n    id: one\n    title: One\n    before: { boxes: [], arrows: [] }\n    after: { boxes: [], arrows: [] }\n  - *item\n`;
    assert.throws(() => parseAuthoredFlows(aliased));

    const dupArrowIds = `baseRevision: a
headRevision: b
fingerprint: fp
flows:
  - id: f1
    title: Dup arrows
    before:
      boxes: [{ id: b1, title: B1 }, { id: b2, title: B2 }]
      arrows:
        - { id: a1, fromMarkId: b1, toMarkId: b2, caption: one }
        - { id: a1, fromMarkId: b1, toMarkId: b2, caption: two }
    after:
      boxes: []
      arrows: []
`;
    assert.throws(() => parseAuthoredFlows(dupArrowIds), /duplicate mark id a1/);

    const withNested = `baseRevision: a
headRevision: b
fingerprint: fp
story: /nonexistent/story.md
links: /nonexistent/links.yaml
flows:
  - id: f1
    title: Flow 1
    storyPath: /nonexistent/nested-story.md
    before:
      linksPath: /nonexistent/nested-links.yaml
      boxes: [{ id: b1, title: B1 }]
      arrows: []
    after:
      boxes: [{ id: a1, title: A1 }]
      arrows: []
`;
    const parsed = parseAuthoredFlows(withNested);
    assert.equal(parsed.flows.length, 1);
    assert.equal(Object.hasOwn(parsed, 'story'), false);
    assert.equal(Object.hasOwn(parsed, 'links'), false);
    assert.equal(Object.hasOwn(parsed.flows[0], 'storyPath'), false);
    assert.equal(Object.hasOwn(parsed.flows[0].before, 'linksPath'), false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-flows-cap-'));
    try {
        const bigPath = path.join(tmp, 'big.flows.yaml');
        fs.writeFileSync(bigPath, oversized);
        const res = readLocalFlowsFile(bigPath);
        assert.equal(res.ok, false);
        assert.match(res.error, /exceeds/);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test(
    'projectChangeFlows binds to baseRevision, headRevision, and fingerprint and rejects stale files visibly',
    flowProjection.revisionBinding,
);
test(
    'FlowModel preserves split origin/certainty, explicit endpoints, bindCall/binding unavailable, and unresolved anchors',
    flowProjection.flowModelProjection,
);
test(
    'pre-slim projection survives slimReport, supports configured execution entries, and falls back on old reports',
    flowProjection.preSlimProjection,
);

test('review CLI --flows attaches flows to the review report and review.html and rejects stale flows visibly', (t) => {
    const { execFileSync } = require('node:child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cli-flows-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export function run(x = 1) { return x; }\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseRev = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export function run(x = 2) { return x + 1; }\n');
    git('add', '.');
    git('commit', '-m', 'head');
    const headRev = git('rev-parse', 'HEAD');

    const cli = path.resolve(__dirname, '../dist/cli/review.js');
    const baseOut = path.join(root, 'out-base');
    const first = spawnSync(
        process.execPath,
        [cli, '--repo', repo, '--base', baseRev, '--head', headRev, '--out', baseOut],
        {
            encoding: 'utf8',
        },
    );
    assert.equal(first.status, 0, first.stderr);
    const report = readReviewReport(baseOut).data;
    assert.equal(report.changeFlows.usable, false);

    const flowsFile = path.join(root, 'story.flows.yaml');
    fs.writeFileSync(
        flowsFile,
        `baseRevision: ${baseRev}\nheadRevision: ${headRev}\nfingerprint: ${report.review.fingerprint}\nflows:\n  - id: run\n    title: Run\n    before: { boxes: [{ id: b, title: run, symbol: run }], arrows: [] }\n    after: { boxes: [{ id: a, title: run, symbol: run }], arrows: [] }\n`,
    );
    const flowsOut = path.join(root, 'out-flows');
    const second = spawnSync(
        process.execPath,
        [cli, '--repo', repo, '--base', baseRev, '--head', headRev, '--flows', flowsFile, '--out', flowsOut],
        { encoding: 'utf8' },
    );
    assert.equal(second.status, 0, second.stderr);
    const withFlows = readReviewReport(flowsOut).data;
    assert.equal(withFlows.changeFlows.usable, true);
    assert.equal(withFlows.changeFlows.flows[0].id, 'run');

    const staleFile = path.join(root, 'stale.flows.yaml');
    fs.writeFileSync(
        staleFile,
        `baseRevision: ${baseRev}\nheadRevision: ${headRev}\nfingerprint: stale-fp\nflows: []\n`,
    );
    const staleRun = spawnSync(
        process.execPath,
        [
            cli,
            '--repo',
            repo,
            '--base',
            baseRev,
            '--head',
            headRev,
            '--flows',
            staleFile,
            '--out',
            path.join(root, 'out-stale'),
        ],
        { encoding: 'utf8' },
    );
    assert.equal(staleRun.status, 1);
    assert.match(staleRun.stderr, /rejected-flows/);
    assert.match(staleRun.stderr, /stale-fp/);
});

test(
    'tamper test: authored strings contradicting source never appear in code-derived fields or DOM markers',
    flowProjection.tamperProjection,
);

test(
    'collaboratorSignatures excludes test, generated, package, and unchanged-null-api nodes',
    flowSelection.collaboratorSignatures,
);
test(
    'callsAndOps preserves unlinked call operations such as postMessage without duplicating CallBindings',
    flowSelection.callsAndOps,
);
test(
    'resolveSymbolNode rejects multi-file ambiguous symbols and excludes package/unresolved nodes',
    flowSelection.resolveSymbolNode,
);
test(
    'resolveArrow rejects enclosing or partial IR fallbacks and preserves targeted matches',
    flowSelection.resolveArrow,
);
