const assert = require('node:assert/strict');
const { parseAuthoredFlows } = require('../../dist/connectors/flows');
const { buildViews, snapshotFromText } = require('../../dist/review/build');
const { projectChangeFlows } = require('../../dist/review/change-flows');
const { buildChangeView } = require('../../dist/review/change-view');
const { slimReport } = require('../../dist/server/review');
const { syntheticFlowsFixture } = require('../fixtures/change-view.cjs');

const revisionBinding = () => {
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
};

const flowModelProjection = () => {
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
};

const preSlimProjection = () => {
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
};

const tamperProjection = () => {
    const { renderReviewViews } = require('../../dist/review/report');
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
};

module.exports = { revisionBinding, flowModelProjection, preSlimProjection, tamperProjection };
