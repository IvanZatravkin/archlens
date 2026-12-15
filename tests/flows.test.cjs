const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseAuthoredFlows, FLOWS_MAX_INPUT_BYTES } = require('../dist/connectors/flows');
const { readLocalFlowsFile } = require('../dist/connectors/host');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { projectChangeFlows } = require('../dist/review/change-flows');
const { buildChangeView } = require('../dist/review/change-view');
const { slimReport } = require('../dist/server/review');
const { changeFixture, syntheticFlowsFixture } = require('./fixtures/change-view.cjs');
const { readReviewReport } = require('../dist/review/stored');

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

test('projectChangeFlows binds to baseRevision, headRevision, and fingerprint and rejects stale files visibly', () => {
    const { baseSnap, headSnap, config, prelim, flowsYaml } = syntheticFlowsFixture({ includeUnresolved: true });
    const parsed = parseAuthoredFlows(flowsYaml, 'synthetic.flows.yaml');
    const data = buildViews(baseSnap, headSnap, config, {}, [], parsed);
    assert.equal(data.changeFlows.usable, true);
    assert.equal(data.changeFlows.rejected, undefined);
    assert.equal(data.changeFlows.flows.length, 1);

    const staleBase = projectChangeFlows(prelim, { ...parsed, baseRevision: 'deadbeef' });
    assert.equal(staleBase.usable, false);
    assert.deepEqual(staleBase.flows, []);
    assert.equal(staleBase.rejected.status, 'rejected-flows');
    assert.match(staleBase.rejected.reason, /baseRevision/);
    assert.equal(staleBase.rejected.expected.baseRevision, 'base-1111aaaa');
    assert.equal(staleBase.rejected.actual.baseRevision, 'deadbeef');

    const staleFp = projectChangeFlows(prelim, { ...parsed, fingerprint: 'wrong-fp' });
    assert.equal(staleFp.usable, false);
    assert.equal(staleFp.rejected.status, 'rejected-flows');
    assert.match(staleFp.rejected.reason, /fingerprint/);

    // Directory mode expects explicit "directory" when revision is absent.
    const dirBase = snapshotFromText({ 'a.ts': 'export const a = 1;' }, 'Before');
    const dirHead = snapshotFromText({ 'a.ts': 'export const a = 2;' }, 'After');
    const dirData = buildViews(dirBase, dirHead);
    const dirBad = projectChangeFlows(dirData, {
        baseRevision: 'abc123',
        headRevision: 'directory',
        fingerprint: dirData.review.fingerprint,
        flows: [],
    });
    assert.equal(dirBad.rejected.status, 'rejected-flows');
    assert.equal(dirBad.rejected.expected.baseRevision, 'directory');

    const dirOk = projectChangeFlows(dirData, {
        baseRevision: 'directory',
        headRevision: 'directory',
        fingerprint: dirData.review.fingerprint,
        flows: [
            {
                id: 'f',
                title: 'Dir Flow',
                before: { boxes: [{ id: 'b', title: 'a.ts', file: 'a.ts', line: 1 }], arrows: [] },
                after: { boxes: [{ id: 'a', title: 'a.ts', file: 'a.ts', line: 1 }], arrows: [] },
            },
        ],
    });
    assert.equal(dirOk.rejected, undefined);
    assert.equal(dirOk.usable, true);
});

test('FlowModel preserves split origin/certainty, explicit endpoints, bindCall/binding unavailable, and unresolved anchors', () => {
    const { baseSnap, headSnap, config, flowsYaml } = syntheticFlowsFixture({ includeUnresolved: true });
    const parsed = parseAuthoredFlows(flowsYaml, 'synthetic.flows.yaml');
    const data = buildViews(baseSnap, headSnap, config, {}, [], parsed);
    const flow = data.changeFlows.flows[0];
    assert.equal(flow.origin, 'authored');
    assert.equal(flow.before.narrativeOrigin, 'authored');
    assert.equal(data.changeFlows.executionEntryRequired, true);

    const beforeArrow = flow.before.arrows[0];
    assert.equal(beforeArrow.fromMarkId, 'b-start');
    assert.equal(beforeArrow.toMarkId, 'b-runner');
    assert.equal(beforeArrow.origin, 'decision-ir');
    assert.equal(beforeArrow.certainty, 'resolved');
    assert.equal(beforeArrow.bindings[0].parameter, 'step');
    assert.equal(beforeArrow.bindings[0].value, '1');
    assert.equal(beforeArrow.inspect.kind, 'decision-evidence');
    assert.ok(beforeArrow.inspect.before);
    assert.equal(beforeArrow.inspect.after, undefined);

    const afterSpreadArrow = flow.after.arrows[0];
    assert.equal(afterSpreadArrow.bindings[0].value, '2');
    assert.match(afterSpreadArrow.bindings[2].unavailableReason, /Spread\/rest/);
    assert.equal(afterSpreadArrow.inspect.kind, 'decision-evidence');
    assert.ok(afterSpreadArrow.inspect.after);
    assert.equal(afterSpreadArrow.inspect.before, undefined);

    const postArrow = flow.after.arrows[1];
    assert.equal(postArrow.certainty, 'inferred');
    assert.match(postArrow.bindingUnavailableReason, /No CallBinding/);

    const unbackedArrow = flow.after.arrows[2];
    assert.equal(unbackedArrow.origin, undefined);
    assert.equal(unbackedArrow.certainty, undefined);
    assert.equal(unbackedArrow.codeText, undefined);

    // Continuity invariant: source-text-only arrow with an explicit captured line gets origin source-text and cannot be upgraded to resolved.
    const sourceOnlyRes = projectChangeFlows(data, {
        baseRevision: data.review.base.revision,
        headRevision: data.review.head.revision,
        fingerprint: data.review.fingerprint,
        flows: [
            {
                id: 'src-only',
                title: 'Source only',
                before: { boxes: [], arrows: [] },
                after: {
                    boxes: [
                        { id: 'b1', title: 'README', file: 'README.md', line: 1 },
                        { id: 'b2', title: 'Test', file: 'tests/entry.test.ts', line: 1 },
                    ],
                    arrows: [
                        {
                            id: 'a1',
                            fromMarkId: 'b1',
                            toMarkId: 'b2',
                            file: 'README.md',
                            line: 1,
                            certainty: 'resolved',
                            caption: 'manual doc step',
                        },
                    ],
                },
            },
        ],
    });
    const docBox = sourceOnlyRes.flows[0].after.boxes[0];
    assert.equal(docBox.symbol, undefined);
    assert.equal(docBox.sourceLine, '# Updated guide');
    assert.equal(docBox.origin, 'source-text');
    assert.equal(docBox.certainty, 'inferred');
    const srcArrow = sourceOnlyRes.flows[0].after.arrows[0];
    assert.equal(srcArrow.origin, 'source-text');
    assert.equal(srcArrow.certainty, 'inferred');
    assert.equal(srcArrow.codeText, '# Updated guide');
    assert.equal(srcArrow.caption, 'manual doc step');

    // Unresolved anchors are explicitly retained, never dropped.
    const unresolved = flow.after.witnessLinks.filter((w) => !w.resolved);
    assert.equal(unresolved.length, 2);
    assert.match(unresolved[0].unresolvedReason, /out of bounds/);
    assert.match(unresolved[1].unresolvedReason, /not found/);

    // Missing symbol with a valid file hint must stay unresolved, never silently degrade to #file.
    const badSymInFile = projectChangeFlows(data, {
        baseRevision: data.review.base.revision,
        headRevision: data.review.head.revision,
        fingerprint: data.review.fingerprint,
        flows: [
            {
                id: 'bad-sym',
                title: 'Missing symbol in file',
                before: { boxes: [], arrows: [] },
                after: {
                    boxes: [{ id: 'b', title: 'Bad', symbol: 'nonExistentFn', file: 'src/app/entry.ts', line: 1 }],
                    arrows: [],
                },
            },
        ],
    });
    const badBox = badSymInFile.flows[0].after.boxes[0];
    assert.match(badBox.unresolvedReason, /not found/);
    assert.equal(badBox.certainty, 'inferred');
    assert.equal(badBox.symbol, undefined);
    assert.equal(badBox.sourceLine, undefined);

    // Merged declarations (interface + class in same file) stay one symbol, not ambiguous.
    const mergedSnap = snapshotFromText(
        { 'src/spell.ts': 'export interface Spell { power: number }\nexport class Spell { power = 1; }' },
        'Same',
    );
    const mergedView = buildViews(mergedSnap, mergedSnap, {}, {}, [], {
        baseRevision: 'directory',
        headRevision: 'directory',
        fingerprint: buildViews(mergedSnap, mergedSnap).review.fingerprint,
        flows: [
            {
                id: 'm',
                title: 'Merged',
                before: { boxes: [{ id: 's', title: 'Spell', symbol: 'Spell' }], arrows: [] },
                after: { boxes: [{ id: 's', title: 'Spell', symbol: 'Spell' }], arrows: [] },
            },
        ],
    });
    assert.equal(mergedView.changeFlows.flows[0].after.boxes[0].unresolvedReason, undefined);
    assert.ok(mergedView.changeFlows.flows[0].after.boxes[0].nodeId);
});

test('pre-slim projection survives slimReport, supports configured execution entries, and falls back on old reports', () => {
    const { baseSnap, headSnap, config, flowsYaml } = syntheticFlowsFixture({ withExecutionEntries: true });
    const parsed = parseAuthoredFlows(flowsYaml, 'synthetic.flows.yaml');
    const full = buildViews(baseSnap, headSnap, config, {}, [], parsed);
    assert.equal(full.changeFlows.executionEntryRequired, false);
    const configuredSpreadArrow = full.changeFlows.flows[0].after.arrows[0];
    assert.match(configuredSpreadArrow.bindings[2].unavailableReason, /Spread\/rest/);
    const configuredMsgArrow = full.changeFlows.flows[0].after.arrows[1];
    assert.equal(configuredMsgArrow.origin, 'execution-ir');
    assert.equal(configuredMsgArrow.certainty, 'possible');
    assert.equal(configuredMsgArrow.inspect.kind, 'execution-route');

    const slim = slimReport(full);
    assert.equal(slim.decisions, undefined);
    assert.deepEqual(slim.review.sources, { base: {}, head: {} });
    assert.deepEqual(slim.changeFlows, full.changeFlows);
    assert.equal(buildChangeView(slim).flows.usable, true);

    // Old report without changeFlows falls back cleanly.
    const oldReport = { ...full, changeFlows: undefined };
    const fallback = buildChangeView(oldReport);
    assert.equal(fallback.flows.usable, false);
    assert.ok(fallback.flows.observations.staticObservations.total > 0);
    assert.equal(fallback.flows.observations.staticObservations.items[0].label, 'static observation');
    assert.ok(fallback.flows.observations.nonCodeArtifacts.items.some((a) => a.path === 'README.md'));
    assert.ok(fallback.flows.observations.collaboratorSignatures.items.some((s) => s.name === 'inspectHelper'));

    // apiChanged === null preserved as signatureStatus: 'unavailable'.
    const withUnknownApi = {
        ...oldReport,
        review: {
            ...oldReport.review,
            nodes: oldReport.review.nodes.map((n) =>
                n.qualifiedName === 'inspectHelper' ? { ...n, apiChanged: null } : n,
            ),
        },
    };
    const sigItem = buildChangeView(withUnknownApi).flows.observations.collaboratorSignatures.items.find(
        (s) => s.name === 'inspectHelper',
    );
    assert.equal(sigItem.signatureStatus, 'unavailable');

    // Unresolved import nodes (file: '', kind: 'unresolved') must never leak into collaboratorSignatures.
    const withUnresolvedNode = {
        ...oldReport,
        review: {
            ...oldReport.review,
            nodes: [
                ...oldReport.review.nodes,
                {
                    id: 'unresolved:./flux.frag',
                    file: '',
                    kind: 'unresolved',
                    qualifiedName: './flux.frag',
                    status: 'added',
                    test: false,
                    generated: false,
                    apiChanged: false,
                    location: { file: '', line: 3, endLine: 3, column: 1 },
                    after: {
                        id: 'unresolved:./flux.frag',
                        file: '',
                        name: './flux.frag',
                        qualifiedName: './flux.frag',
                        kind: 'unresolved',
                        location: { file: '', line: 3, endLine: 3, column: 1 },
                        fingerprint: '',
                        signature: '+ relative/absolute project import',
                        exported: false,
                        test: false,
                        generated: false,
                    },
                },
            ],
        },
    };
    const sigItems = buildChangeView(withUnresolvedNode).flows.observations.collaboratorSignatures.items;
    assert.equal(
        sigItems.some((s) => s.id === 'unresolved:./flux.frag' || s.name === './flux.frag'),
        false,
    );
    assert.equal(
        sigItems.some((s) => s.name === 'inspectHelper'),
        true,
    );
});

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

test('tamper test: authored strings contradicting source never appear in code-derived fields or DOM markers', () => {
    const { renderReviewViews } = require('../dist/review/report');
    const { baseSnap, headSnap, config, prelim } = syntheticFlowsFixture();
    const tamperYaml = `schemaVersion: 1
baseRevision: ${prelim.review.base.revision}
headRevision: ${prelim.review.head.revision}
fingerprint: ${prelim.review.fingerprint}
flows:
  - id: tamper
    title: TAMPER_FLOW_TITLE
    question: TAMPER_FLOW_QUESTION?
    before:
      narrative: TAMPER_BEFORE_NARRATIVE
      boxes:
        - id: b1
          title: TAMPER_BOX_TITLE
          subtitle: TAMPER_BOX_SUBTITLE
          symbol: start
        - id: b2
          title: TAMPER_TARGET_TITLE
          subtitle: TAMPER_TARGET_SUBTITLE
          file: src/app/runner.ts
          line: 2
      arrows:
        - id: a1
          fromMarkId: b1
          toMarkId: b2
          file: src/app/entry.ts
          line: 3
          callee: runTask
          caption: TAMPER_ARROW_CAPTION
          codeText: TAMPER_FAKE_CALL_NEVER_IN_SOURCE()
          detail: TAMPER_FAKE_DETAIL
    after:
      boxes: []
      arrows: []
`;
    const parsed = parseAuthoredFlows(tamperYaml, 'tamper.flows.yaml');
    const data = buildViews(baseSnap, headSnap, config, {}, [], parsed);
    const lane = data.changeFlows.flows[0].before;
    const symBox = lane.boxes[0];
    const lineBox = lane.boxes[1];
    const arrow = lane.arrows[0];

    assert.equal(symBox.symbol?.name, 'start');
    assert.equal(symBox.symbol?.kind, 'function');
    assert.equal(JSON.stringify(symBox.symbol).includes('TAMPER_'), false);
    assert.equal(lineBox.symbol, undefined);
    assert.match(lineBox.sourceLine ?? '', /export function runTask/);
    assert.equal((lineBox.sourceLine ?? '').includes('TAMPER_'), false);
    assert.equal(arrow.codeText, "runTask(1, { mode: flag ? 'fast' : 'safe' })");
    assert.equal(arrow.codeText.includes('TAMPER_'), false);
    assert.equal(arrow.detail, undefined);

    // Code-derived fields never carry authored TAMPER_* strings; authored captions stay separate.
    const serializedCode = JSON.stringify({
        boxes: lane.boxes.map((b) => ({ symbol: b.symbol, sourceLine: b.sourceLine, location: b.location })),
        arrows: lane.arrows.map((a) => ({
            codeText: a.codeText,
            bindings: a.bindings,
            callerLocation: a.callerLocation,
        })),
    });
    assert.equal(serializedCode.includes('TAMPER_'), false);
    assert.equal(symBox.title, 'TAMPER_BOX_TITLE');
    assert.equal(arrow.caption, 'TAMPER_ARROW_CAPTION');

    const html = renderReviewViews(data, { modelDigest: 'fixture' });
    assert.match(html, /codeDerived/);
});

test('collaboratorSignatures excludes test, generated, package, and unchanged-null-api nodes', () => {
    const { prelim } = syntheticFlowsFixture();
    const tweaked = {
        ...prelim,
        changeFlows: undefined,
        review: {
            ...prelim.review,
            nodes: [
                ...prelim.review.nodes,
                {
                    id: 'test:specFn',
                    file: 'tests/spec.test.ts',
                    kind: 'function',
                    qualifiedName: 'specFn',
                    status: 'added',
                    test: true,
                    generated: false,
                    apiChanged: true,
                    location: { file: 'tests/spec.test.ts', line: 1, endLine: 3, column: 1 },
                    after: {
                        id: 'test:specFn',
                        file: 'tests/spec.test.ts',
                        name: 'specFn',
                        qualifiedName: 'specFn',
                        kind: 'function',
                        location: { file: 'tests/spec.test.ts', line: 1, endLine: 3, column: 1 },
                        fingerprint: 't1',
                        signature: '() => void',
                        exported: false,
                        test: true,
                        generated: false,
                    },
                },
                {
                    id: 'gen:genFn',
                    file: 'src/gen/out.ts',
                    kind: 'function',
                    qualifiedName: 'genFn',
                    status: 'added',
                    test: false,
                    generated: true,
                    apiChanged: true,
                    location: { file: 'src/gen/out.ts', line: 1, endLine: 2, column: 1 },
                    after: {
                        id: 'gen:genFn',
                        file: 'src/gen/out.ts',
                        name: 'genFn',
                        qualifiedName: 'genFn',
                        kind: 'function',
                        location: { file: 'src/gen/out.ts', line: 1, endLine: 2, column: 1 },
                        fingerprint: 'g1',
                        signature: '() => void',
                        exported: false,
                        test: false,
                        generated: true,
                    },
                },
                {
                    id: 'pkg:dep',
                    file: 'package.json',
                    kind: 'package',
                    qualifiedName: 'pkg:dep',
                    status: 'modified',
                    test: false,
                    generated: false,
                    apiChanged: null,
                    location: { file: 'package.json', line: 1, endLine: 1, column: 1 },
                    after: {
                        id: 'pkg:dep',
                        file: 'package.json',
                        name: 'pkg:dep',
                        qualifiedName: 'pkg:dep',
                        kind: 'package',
                        location: { file: 'package.json', line: 1, endLine: 1, column: 1 },
                        fingerprint: 'p1',
                        signature: '',
                        exported: false,
                        test: false,
                        generated: false,
                    },
                },
                {
                    id: 'unchanged:nullApi',
                    file: 'src/app/runner.ts',
                    kind: 'function',
                    qualifiedName: 'unchangedNullApi',
                    status: 'unchanged',
                    test: false,
                    generated: false,
                    apiChanged: null,
                    location: { file: 'src/app/runner.ts', line: 1, endLine: 1, column: 1 },
                    after: {
                        id: 'unchanged:nullApi',
                        file: 'src/app/runner.ts',
                        name: 'unchangedNullApi',
                        qualifiedName: 'unchangedNullApi',
                        kind: 'function',
                        location: { file: 'src/app/runner.ts', line: 1, endLine: 1, column: 1 },
                        fingerprint: 'u1',
                        signature: '() => void',
                        exported: true,
                        test: false,
                        generated: false,
                    },
                },
            ],
        },
    };
    const sigs = buildChangeView(tweaked).flows.observations.collaboratorSignatures.items;
    assert.equal(
        sigs.some((s) => s.name === 'specFn'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'genFn'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'pkg:dep'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'unchangedNullApi'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'inspectHelper'),
        true,
    );
});

test('callsAndOps preserves unlinked call operations such as postMessage without duplicating CallBindings', () => {
    const syn = changeFixture();
    const synCalls = syn.changeFlows.observations.callsAndOps.items;
    assert.equal(
        synCalls.some((x) => x.kind === 'call' && x.text.includes('postMessage')),
        true,
    );
    const { baseSnap, headSnap, config } = syntheticFlowsFixture();
    const withFlows = buildViews(baseSnap, headSnap, config);
    const postCalls = withFlows.changeFlows.observations.callsAndOps.items.filter(
        (x) => x.kind === 'call' && x.text.includes('worker.postMessage'),
    );
    assert.equal(postCalls.length, 1);
});

test('resolveSymbolNode rejects multi-file ambiguous symbols and excludes package/unresolved nodes', () => {
    const base = snapshotFromText(
        { 'src/a.ts': 'export function dup() { return 1; }', 'src/b.ts': 'export function dup() { return 2; }' },
        'Before',
    );
    const head = snapshotFromText(
        { 'src/a.ts': 'export function dup() { return 3; }', 'src/b.ts': 'export function dup() { return 4; }' },
        'After',
    );
    const data = buildViews(base, head);
    const projected = projectChangeFlows(data, {
        baseRevision: 'directory',
        headRevision: 'directory',
        fingerprint: data.review.fingerprint,
        flows: [
            {
                id: 'ambig',
                title: 'Ambiguity check',
                before: {
                    anchors: ['dup'],
                    boxes: [
                        { id: 'b1', title: 'Ambiguous without file', symbol: 'dup' },
                        { id: 'b2', title: 'Disambiguated with file', symbol: 'dup', file: 'src/b.ts' },
                    ],
                    arrows: [],
                },
                after: { boxes: [], arrows: [] },
            },
        ],
    });
    const lane = projected.flows[0].before;
    assert.equal(lane.anchors[0].resolved, false);
    assert.match(lane.anchors[0].unresolvedReason, /Ambiguous symbol "dup"/);
    assert.equal(lane.boxes[0].symbol, undefined);
    assert.match(lane.boxes[0].unresolvedReason, /Ambiguous symbol "dup"/);
    assert.equal(lane.boxes[1].unresolvedReason, undefined);
    assert.equal(lane.boxes[1].location.file, 'src/b.ts');
});

test('resolveArrow rejects enclosing or partial IR fallbacks and preserves targeted matches', () => {
    const files = {
        'src/physics.ts': [
            'export class Physics {',
            '    tick(v: number) {',
            '        return v + 1;',
            '    }',
            '}',
        ].join('\n'),
        'src/cell.ts': ['export interface Cell {', '    blocked: boolean;', '}'].join('\n'),
        'src/blast.ts': [
            "import { Physics } from './physics';",
            'function withContext(tag: string, fn: () => void) {',
            '    void tag;',
            '    fn();',
            '}',
            'function throwUnit(n: number) {',
            '    return n * 2;',
            '}',
            'export function runBlast(physics: Physics, n: number) {',
            "    withContext('burst', () => {",
            '        if (n > 0) throwUnit(n);',
            '        throwUnit(n + 1);',
            '    });',
            '    physics.tick(',
            '        n',
            '    );',
            '}',
        ].join('\n'),
        'src/spread.ts': [
            "import type { Cell } from './cell';",
            'export function spread(cell: Cell, fallbackFlag: boolean) {',
            '    if (cell.blocked) return;',
            '    if (fallbackFlag) return;',
            '    return 1;',
            '}',
        ].join('\n'),
        'src/layer.ts': [
            "import type { Cell } from './cell';",
            'function subscribe(cb: () => void) {',
            '    cb();',
            '}',
            'export class Layer {',
            '    mount(cell: Cell, flag: boolean) {',
            '        subscribe(() => {',
            '            const blocked = cell.blocked ? 1 : 0;',
            '            const mode = flag ? 1 : 0;',
            '            return blocked + mode;',
            '        });',
            '    }',
            '}',
        ].join('\n'),
        'src/recorder.ts': [
            'export interface Counters { total: number; }',
            'export function record(counters: Counters, stats?: { count?: number }) {',
            '    const hits = stats?.count ?? 0;',
            '    return counters.total + hits;',
            '}',
        ].join('\n'),
    };
    const snap = snapshotFromText(files, 'Head');
    const data = buildViews(snap, snap);
    const targetedCallId = data.decisions.head.calls.find(
        (c) => c.location.file === 'src/blast.ts' && c.text.includes('physics.tick'),
    )?.id;
    assert.ok(targetedCallId);

    const projected = projectChangeFlows(data, {
        baseRevision: 'directory',
        headRevision: 'directory',
        fingerprint: data.review.fingerprint,
        flows: [
            {
                id: 'regression-shapes',
                title: 'Arrow fallback regressions',
                before: { boxes: [], arrows: [] },
                after: {
                    boxes: [
                        { id: 'b-blast', title: 'runBlast', symbol: 'runBlast' },
                        { id: 'b-physics', title: 'Physics.tick', symbol: 'Physics.tick' },
                        { id: 'b-spread', title: 'spread', symbol: 'spread' },
                        { id: 'b-layer', title: 'Layer.mount', symbol: 'Layer.mount' },
                        { id: 'b-cell', title: 'Cell', symbol: 'Cell' },
                        { id: 'b-recorder', title: 'record', symbol: 'record' },
                        { id: 'b-counters', title: 'Counters', symbol: 'Counters' },
                    ],
                    arrows: [
                        {
                            id: 'a-enclosing-cond',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 11,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-enclosing-callee',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 11,
                            callee: 'throwUnit',
                        },
                        {
                            id: 'a-enclosing-stmt',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 12,
                        },
                        {
                            id: 'a-same-line-if-edge',
                            fromMarkId: 'b-spread',
                            toMarkId: 'b-cell',
                            file: 'src/spread.ts',
                            line: 3,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-same-line-if-source',
                            fromMarkId: 'b-spread',
                            toMarkId: 'b-cell',
                            file: 'src/spread.ts',
                            line: 4,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-callback-prop-edge',
                            fromMarkId: 'b-layer',
                            toMarkId: 'b-cell',
                            file: 'src/layer.ts',
                            line: 8,
                        },
                        {
                            id: 'a-callback-prop-source',
                            fromMarkId: 'b-layer',
                            toMarkId: 'b-cell',
                            file: 'src/layer.ts',
                            line: 9,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-nullish-fallback',
                            fromMarkId: 'b-recorder',
                            toMarkId: 'b-counters',
                            file: 'src/recorder.ts',
                            line: 3,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-targeted-callee',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 15,
                            callee: 'tick',
                        },
                        {
                            id: 'a-targeted-evidence',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            evidence: targetedCallId,
                        },
                    ],
                },
            },
        ],
    });

    const arrows = Object.fromEntries(projected.flows[0].after.arrows.map((a) => [a.id, a]));

    assert.equal(arrows['a-enclosing-cond'].codeText, 'if (n > 0) throwUnit(n);');
    assert.equal(arrows['a-enclosing-cond'].origin, 'source-text');
    assert.equal(arrows['a-enclosing-cond'].certainty, 'inferred');
    assert.equal(arrows['a-enclosing-cond'].codeText.includes('withContext'), false);

    assert.equal(arrows['a-enclosing-callee'].codeText, 'throwUnit(n)');
    assert.equal(arrows['a-enclosing-callee'].origin, 'decision-ir');
    assert.equal(arrows['a-enclosing-callee'].certainty, 'resolved');

    assert.equal(arrows['a-enclosing-stmt'].codeText, 'throwUnit(n + 1)');
    assert.equal(arrows['a-enclosing-stmt'].origin, 'decision-ir');
    assert.equal(arrows['a-enclosing-stmt'].codeText.includes('withContext'), false);

    assert.equal(arrows['a-same-line-if-edge'].codeText, 'if (cell.blocked) return;');
    assert.equal(arrows['a-same-line-if-edge'].origin, 'decision-ir');

    assert.equal(arrows['a-same-line-if-source'].codeText, 'if (fallbackFlag) return;');
    assert.equal(arrows['a-same-line-if-source'].origin, 'source-text');
    assert.equal(arrows['a-same-line-if-source'].certainty, 'inferred');

    assert.equal(arrows['a-callback-prop-edge'].codeText, 'const blocked = cell.blocked ? 1 : 0;');
    assert.equal(arrows['a-callback-prop-edge'].origin, 'decision-ir');
    assert.equal(arrows['a-callback-prop-edge'].codeText.includes('subscribe'), false);

    assert.equal(arrows['a-callback-prop-source'].codeText, 'const mode = flag ? 1 : 0;');
    assert.equal(arrows['a-callback-prop-source'].origin, 'source-text');
    assert.equal(arrows['a-callback-prop-source'].certainty, 'inferred');
    assert.equal(arrows['a-callback-prop-source'].codeText.includes('subscribe'), false);

    assert.equal(arrows['a-nullish-fallback'].codeText, 'const hits = stats?.count ?? 0;');
    assert.equal(arrows['a-nullish-fallback'].origin, 'source-text');
    assert.equal(arrows['a-nullish-fallback'].certainty, 'inferred');

    assert.match(arrows['a-targeted-callee'].codeText, /physics\.tick/);
    assert.equal(arrows['a-targeted-callee'].origin, 'decision-ir');
    assert.equal(arrows['a-targeted-callee'].certainty, 'resolved');

    assert.match(arrows['a-targeted-evidence'].codeText, /physics\.tick/);
    assert.equal(arrows['a-targeted-evidence'].origin, 'decision-ir');
    assert.equal(arrows['a-targeted-evidence'].certainty, 'resolved');
});
