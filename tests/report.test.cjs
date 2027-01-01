const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseGates } = require('../dist/connectors/gates');
const { parseTestResults } = require('../dist/connectors/test-results');
const { attachMeasuredInputs } = require('../dist/review/assemble');
const { parseReportFile } = require('../dist/report/file');
const { hunksBetween } = require('../dist/report/hunks');
const { resolveReport } = require('../dist/report/resolve');
const { renderReportPages } = require('../dist/report/html');
const { renderReportText, renderReportTextWithLedger, verifyEmittedReportLedger } = require('../dist/report/text');
const { renderFactsText, reportFacts } = require('../dist/report/facts');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { layoutPicture, PICTURE_FONTS } = require('../dist/report/picture');
const { layoutTimePicture } = require('../dist/report/time-picture');
const { geometryProblems } = require('./fixtures/picture-geometry.cjs');
const {
    reportFixture,
    reportYaml,
    reportWithTimingsFixture,
    reportWithTimingsYaml,
    reportWithOutcomesFixture,
    reportWithTimingsAndOutcomesYaml,
    tracePairDocuments,
} = require('./fixtures/report.cjs');
const { audioFixture } = require('./fixtures/report-template.cjs');
const { readReviewReport } = require('../dist/review/stored');

const data = reportFixture();
const yaml = reportYaml(data);
const run = (text) => resolveReport(parseReportFile(text), data);
const fails = (r) => r.findings.filter((f) => f.level === 'fail').map((f) => `${f.what}: ${f.message}`);

test('the fixture report passes and resolves panels to the changed lines', () => {
    const r = run(yaml);
    assert.deepEqual(fails(r), []);
    const start = r.model.panels.find((p) => p.id === 'after-start');
    assert.deepEqual(
        start.code[0].rows.map((x) => `${x.kind}${x.side[0]}${x.line}`),
        ['delb3', 'addh3', 'addh4'],
    );
    assert.equal(start.explore[0].procedureId, 'main.ts#function:start');
    assert.equal(r.model.fingerprint, data.review.fingerprint);
    const laneCode = r.model.panels.find((p) => p.id === 'lane-worker').code[0];
    assert.equal(laneCode.quote, 'new Worker(');
    const { text: reportText, ledger } = renderReportTextWithLedger(r.model);
    assert.match(reportText, new RegExp(`fingerprint ${data.review.fingerprint} \\(matched\\)`));
    assert.ok(reportText.includes(`[checked quote=${JSON.stringify(laneCode.quote)}]`));
    assert.deepEqual(verifyEmittedReportLedger(r.model, ledger), []);
    ledger.entries.delete('fingerprint');
    assert.ok(verifyEmittedReportLedger(r.model, ledger).some((drop) => drop.includes('fingerprint')));
    assert.deepEqual(
        r.model.also.map((a) => [a.file, a.stat, a.caption]),
        [['notes.md', '+1 −0', 'docs']],
    );
    assert.equal(r.model.panels.find((p) => p.id === 'after-post').message.movement, 'structured-clone-request');
});

test('a report bound to other revisions or another fingerprint is rejected', () => {
    for (const [from, to] of [
        ['headRevision: directory', 'headRevision: 0123'],
        [`fingerprint: ${data.review.fingerprint}`, 'fingerprint: stale'],
    ]) {
        const r = run(yaml.replace(from, to));
        assert.equal(r.ok, false);
        assert.equal(r.model, undefined);
        assert.match(fails(r)[0], /but the review is/);
    }
    const missingFingerprint = resolveReport(parseReportFile(yaml.replace(/^fingerprint:.*\n/m, '')), data);
    assert.equal(missingFingerprint.ok, false);
    assert.match(fails(missingFingerprint)[0], /missing fingerprint.*line 3 of facts output/);
});

test('hunks are numbered like git diff -U0 and slid to where git places them', () => {
    assert.deepEqual(hunksBetween('a\nb\nc\n', 'a\nB\nc\nd\n').hunks, [
        { old: [2, 1], new: [2, 1], added: [2], deleted: [2] },
        { old: [3, 0], new: [4, 1], added: [4], deleted: [] },
    ]);
    assert.deepEqual(hunksBetween('a\nb\nc\n', 'a\nc\n').hunks, [
        { old: [2, 1], new: [1, 0], added: [], deleted: [2] },
    ]);
    // git places an inserted paragraph after the shared blank line, not before it
    assert.deepEqual(hunksBetween('x\n\ny\n', 'x\n\nnew\n\ny\n').hunks, [
        { old: [2, 0], new: [3, 2], added: [3, 4], deleted: [] },
    ]);
    // Myers alone splits this into insertions at 2 and 4; sliding merges them into one block, as git does
    assert.deepEqual(hunksBetween('b\nb\n', 'b\na\nb\nb\n').hunks, [
        { old: [1, 0], new: [2, 2], added: [2, 3], deleted: [] },
    ]);
    assert.deepEqual(hunksBetween(undefined, 'a\nb').hunks, [{ old: [0, 0], new: [1, 2], added: [1, 2], deleted: [] }]);
});

// Each mutation of the passing report must fail with the message, except 'pass' cases (from the report kit selftest).
const mutations = [
    [
        'wrong line number',
        'lines: "3", quote: "new Worker("',
        'lines: "4", quote: "new Worker("',
        'is not in main.ts:4-4',
    ],
    ['line past end of file', 'file: main.ts, lines: "1" }', 'file: main.ts, lines: "1-90" }', 'is not a real range'],
    [
        'anchor at wrong revision',
        '{ at: head, file: draw.worker.ts, lines: "3" }',
        '{ at: base, file: draw.worker.ts, lines: "3" }',
        'does not exist at base',
    ],
    ['unknown symbol', 'symbol: onFrame', 'symbol: onFrames', 'does not exist at head'],
    [
        'added marker on unchanged code',
        'title: paint stays importable',
        'title: paint stays importable\n        marker: added',
        'are not all new',
    ],
    [
        'unmarked changed box',
        'title: onFrame\n        marker: added',
        'title: onFrame',
        'unmarked, but anchored code changed',
    ],
    [
        'wrong lane for code',
        'id: frame\n        lane: worker',
        'id: frame\n        lane: page',
        'is not reached by context main',
    ],
    [
        'message direction',
        'from: start\n        to: frame',
        'from: frame\n        to: start',
        'goes main -> draw.worker',
    ],
    [
        'free text outside captions',
        'id: helper\n',
        'id: helper\n        why: because it is fast\n',
        'neither an anchor/structure field nor a caption',
    ],
    ['unanchored box', '        anchors: [{ at: head, file: main.ts, lines: "1" }]\n', '', 'unanchored'],
    [
        'modified box of new lines inside an existing function',
        'symbol: start, lines: "3-4"',
        'symbol: start, lines: "3"',
        null,
        'pass',
    ],
    [
        'modified marker on a new function',
        'title: onFrame\n        marker: added',
        'title: onFrame\n        marker: modified',
        'onFrame did not exist at base: use added',
    ],
    [
        'moved without a head anchor in the target context',
        '          - { at: head, file: draw.worker.ts, lines: "3" }\n',
        '          - { at: head, file: main.ts, lines: "1" }\n',
        'no head anchor in code reached by draw.worker',
    ],
    [
        'caption quoting a line past the end',
        'panel: The worker paints each frame.',
        'panel: The worker paints at main.ts:99.',
        'past the end of the file',
    ],
    [
        'unanchored lane',
        'caption: UI thread, context: main, anchor: { at: head, file: main.ts, lines: "2" } }',
        'caption: UI thread, context: main }',
        'lane page: unanchored',
    ],
    ['row that is not a whole number', 'row: 1\n', 'row: 1.5\n', 'row must be a non-negative integer'],
    ['duplicate element id', 'id: helper\n', 'id: start\n', 'duplicate id start in picture after'],
    ['also naming an unchanged file', 'notes.md: docs', 'paint.ts: docs', 'not a changed file'],
];
for (const [name, from, to, expect, want = 'fail'] of mutations)
    test(`checker: ${name}`, () => {
        assert.ok(yaml.includes(from), 'mutation pattern present');
        const r = run(yaml.replace(from, to));
        if (want === 'pass') return assert.deepEqual(fails(r), []);
        assert.equal(r.ok, false);
        assert.ok(
            fails(r).some((f) => f.includes(expect)),
            fails(r).join('\n'),
        );
    });

test('the page opens panels from focusable elements and uses only --al-* colour tokens', async () => {
    const { model } = run(yaml);
    const { page, diffs } = await renderReportPages(model);
    assert.match(page, /<g class="bx modified" data-open="after-start" tabindex="0" role="button"/);
    assert.match(page, /<g class="lh" data-open="lane-worker" tabindex="0" role="button"/);
    assert.match(page, /<g class="wire message(?:\s+[^"]*)?" data-open="after-post" tabindex="0" role="button"/);
    assert.match(page, /<text class="t-caption empty"[^>]*>no worker in this build<\/text>/);
    assert.match(page, /<text class="t-note"[^>]*>anchored, not analysed<\/text>/);
    assert.match(page, /<section class="pn" id="p-after-start" hidden>/);
    assert.match(page, /<span class="au">authored<\/span>The worker paints each frame\./);
    assert.match(page, /href="diffs.html#main.ts"/);
    assert.equal(page.includes('href="diffs.html#paint.ts"'), false, 'unchanged files get no diff link');
    // colour literals appear only inside the one token block
    const style = page.slice(page.indexOf('<style>'), page.indexOf('</style>'));
    const outside = style.replace(/:root(\[data-theme="dark"\]|:not\(\[data-theme="light"\]\))?\{[^}]*\}/g, '');
    assert.deepEqual(outside.match(/#[0-9a-f]{3,8}\b|rgb\(/gi), null);
    assert.match(diffs, /id="notes.md"/);
    assert.equal(diffs.includes('id="paint.ts"'), false);
    assert.match(
        renderReportText(model),
        /box start in page \[modified\] "start\(\) spawns the worker"\n {4}main.ts:3-4@head \+\[3,4\] -\[3\]/,
    );
});

test('a large file with only its first and last lines changed gives exactly those lines', () => {
    const body = Array.from({ length: 640 }, (_, i) => `// line ${i}`).join('\n');
    const big = reportFixture({ 'big.md': [`old\n${body}\nold\n`, `new\n${body}\nnew\n`] });
    const r = resolveReport(parseReportFile(reportYaml(big)), big);
    assert.equal(r.ok, true, fails(r).join('\n'));
    assert.deepEqual(r.model.changedFiles.find((c) => c.file === 'big.md').hunks, [
        { old: [1, 1], new: [1, 1], added: [1], deleted: [1] },
        { old: [642, 1], new: [642, 1], added: [642], deleted: [642] },
    ]);
});

test('a change beyond the bounded diff gives no changed lines, only a stated limit', async () => {
    // 2,600 lines all replaced need 5,200 edits, past the diff bound
    const big = reportFixture({
        'big.md': [
            Array.from({ length: 2600 }, (_, i) => `old ${i}\n`).join(''),
            Array.from({ length: 2600 }, (_, i) => `new ${i}\n`).join(''),
        ],
    });
    const limit = 'changed lines not computable for big.md (change too large for the bounded diff)';
    const withYaml = (from, to) => resolveReport(parseReportFile(reportYaml(big).replace(from, to)), big);

    const marked = withYaml(
        'anchors: [{ at: head, file: main.ts, lines: "1" }]',
        'anchors: [{ at: head, file: big.md, lines: "300" }]\n        marker: modified',
    );
    assert.ok(
        fails(marked).some((f) => f.endsWith(limit)),
        fails(marked).join('\n'),
    );

    const lane = withYaml(
        'anchor: { at: head, file: main.ts, lines: "2" }',
        'anchor: { at: head, file: big.md, lines: "1-3" }',
    );
    assert.equal(lane.ok, true, fails(lane).join('\n'));
    assert.ok(lane.findings.some((f) => f.level === 'warn' && f.message === limit));
    const code = lane.model.panels.find((p) => p.id === 'lane-page').code[0];
    assert.equal(code.limit, limit);
    assert.deepEqual(
        code.rows.map((r) => r.kind),
        ['ctx', 'ctx', 'ctx'],
    );
    assert.match(renderReportText(lane.model), /big\.md:1-3@head \(changed lines not computable/);
    const { diffs } = await renderReportPages(lane.model);
    assert.match(diffs, /changed lines not computable for big\.md/);
    assert.match(diffs, /big\.md changed, lines not computable \(net ±0 lines\)<\/h2>/);
});

test('the fixture pictures meet the geometry rules, with the empty caption only in lanes without a box', async () => {
    const { model } = run(yaml);
    const [before, after] = await Promise.all(model.pictures.map((p) => layoutPicture(model, p)));
    for (const g of [before, after]) assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.deepEqual(
        before.empty.map((t) => t.text),
        ['no worker in this build', 'no worker in this build'],
    );
    const worker = before.lanes.find((l) => l.lane.id === 'worker').frame;
    assert.ok(before.empty.some((t) => t.x > worker.x && t.x + t.w < worker.x + worker.w));
    const post = after.wires.find((w) => w.element.id === 'post');
    assert.ok(post.ports[0].x < post.ports[1].x, 'a message to the right leaves the east side');
    const keep = after.wires.find((w) => w.element.id === 'keep');
    assert.deepEqual(
        [keep.points[0].y, keep.points.at(-1).y],
        [after.boxes[0].frame.y + after.boxes[0].frame.h, after.boxes[1].frame.y],
        'an in-lane call runs from the bottom of one box to the top of the next',
    );
});

test('an arrow shows its marker word only when neither endpoint box already shows it', async () => {
    const { model } = run(yaml);
    const after = await layoutPicture(model, model.pictures[1]);
    const post = after.wires.find((w) => w.element.id === 'post');
    assert.equal(post.badge, false, 'onFrame is added, so the added message shows no second badge');
    assert.deepEqual(
        post.lines.map((t) => t.cls),
        ['label'],
    );
    const lone = structuredClone(model);
    lone.pictures[1].elements.find((e) => e.id === 'frame').marker = undefined;
    const relabelled = await layoutPicture(lone, lone.pictures[1]);
    const shown = relabelled.wires.find((w) => w.element.id === 'post');
    assert.equal(shown.badge, true);
    assert.deepEqual(
        shown.lines.map((t) => [t.cls, t.text]),
        [
            ['badge', 'added'],
            ['label', 'frame number'],
        ],
    );
});

/** Five lanes, wires both ways, one skipping a lane, a call skipping a box, long text and one empty lane. */
function stressModel() {
    const box = (id, lane, row, title, marker) => ({
        id,
        kind: 'box',
        title,
        sub: `${title} sub line that is long enough to wrap twice inside the box`,
        lane,
        row,
        ...(marker ? { marker } : {}),
        refs: [`src/some/deep/path/${id}.ts:10-20`, 'other.ts:5'],
        panelId: id,
    });
    const arrow = (id, from, to, arrowKind, title, marker) => ({
        id,
        kind: 'arrow',
        title,
        from,
        to,
        arrowKind,
        ...(marker ? { marker } : {}),
        refs: [],
        panelId: id,
    });
    const lanes = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({
        id,
        label: `Lane ${id} with a long label`,
        ...(i < 2 ? { context: id } : {}),
        panelId: `lane-${id}`,
    }));
    const elements = [
        box('a0', 'a', 0, 'Engine.create, WORKER_CORE=1 with a long title', 'modified'),
        box('a1', 'a', 1, 'State'),
        box('a2', 'a', 2, 'SourcePort.publish()', 'added'),
        box('b0', 'b', 0, 'battle.worker.ts start()', 'added'),
        box('b1', 'b', 1, 'ReplicaPort'),
        box('c0', 'c', 2, 'WebGL on OffscreenCanvas', 'moved'),
        box('e0', 'e', 0, 'Far lane'),
        arrow('x1', 'a0', 'b0', 'transfer', 'transfer: OffscreenCanvas, MessagePort', 'added'),
        arrow('x2', 'b0', 'a0', 'message', 'clone: ready, fault', 'added'),
        arrow('x3', 'a2', 'b1', 'message', 'clone: batch'),
        arrow('x4', 'b1', 'a2', 'message', 'clone: ack, call'),
        arrow('x5', 'a1', 'c0', 'gpu', 'WebGL draw calls across a lane'),
        arrow('x6', 'a0', 'a2', 'call', 'call: a0 → a2'),
        arrow('x7', 'b1', 'e0', 'message', 'to the far lane'),
    ];
    return {
        lanes,
        pictures: [{ id: 'stress', side: 'head', title: 'Stress', empty: 'nothing here at this side', elements }],
    };
}

test('a dense five-lane picture meets the geometry rules', async () => {
    const model = stressModel();
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.equal(g.lanes.filter((l) => l.lines.some((t) => t.text === 'anchored, not analysed')).length, 3);
    assert.ok(g.wires.find((w) => w.element.id === 'x6').points.length === 4, 'a call over a box runs in the gutter');
});

test('an empty-lane caption stays clear of arrows crossing that lane', async () => {
    const lanes = ['a', 'b', 'c'].map((id) => ({ id, label: `Lane ${id}`, panelId: `lane-${id}` }));
    const box = (id, lane, row) => ({ id, kind: 'box', title: id, lane, row, refs: [], panelId: id });
    const elements = [0, 1, 2].flatMap((r) => [box(`a${r}`, 'a', r), box(`c${r}`, 'c', r)]);
    for (const r of [0, 1, 2])
        elements.push({
            id: `x${r}`,
            kind: 'arrow',
            title: `m${r}`,
            from: `a${r}`,
            to: `c${r}`,
            arrowKind: 'message',
            refs: [],
            panelId: `x${r}`,
        });
    const picture = {
        id: 'p',
        side: 'head',
        title: 'P',
        empty: 'no worker at base: the solver ran inline on the page thread',
        elements,
    };
    const g = await layoutPicture({ lanes, pictures: [picture] }, picture);
    assert.equal(g.empty.length, 2);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
});

test('a lane-level empty caption replaces the picture caption in that lane only', async () => {
    const withLane = yaml.replace(
        '    empty: no worker in this build\n',
        '    empty: no worker in this build\n    laneEmpty: { worker: "not started at base" }\n',
    );
    const { model } = run(withLane);
    const before = await layoutPicture(model, model.pictures[0]);
    const inLane = (id) => {
        const frame = before.lanes.find((l) => l.lane.id === id).frame;
        return before.empty.filter((t) => t.x >= frame.x && t.x + t.w <= frame.x + frame.w).map((t) => t.text);
    };
    assert.deepEqual(inLane('worker'), ['not started at base']);
    assert.deepEqual(inLane('screen'), ['no worker in this build']);
    for (const [bad, message] of [
        ['laneEmpty: { gpu: "x" }', /laneEmpty names lane "gpu", which is not declared/],
        ['laneEmpty: { worker: { text: x } }', /laneEmpty\.worker must be one caption/],
    ])
        assert.match(
            fails(run(withLane.replace('laneEmpty: { worker: "not started at base" }', bad))).join('\n'),
            message,
        );
    const blank = withLane
        .replace('laneEmpty: { worker: "not started at base" }', 'laneEmpty: ~')
        .replace('title: onFrame', 'title: onFrame\n        sub:');
    assert.deepEqual(fails(run(blank)), []);
    const mapped = yaml.replace('empty: no worker in this build', 'empty: { worker: none }');
    assert.match(fails(run(mapped)).join('\n'), /empty must be one caption/);
});

test('facts list contexts, messages, membership changes, changed files and gaps from the bundle', () => {
    const text = renderFactsText(reportFacts(data));
    for (const line of [
        `fingerprint: ${data.review.fingerprint}`,
        'contexts at head: main (browser-main, entry main.ts, created at main.ts:1); draw.worker (dedicated-worker, entry draw.worker.ts, created at main.ts:3)',
        '  m1 main -> draw.worker structured-clone-request  send main.ts:4  receive draw.worker.ts:5',
        '  [main] -> [draw.worker]\n    paint.ts: paint',
        '  code (2)\n    A draw.worker.ts +7 −0  [-] -> [draw.worker]\n      head lines 1-7\n    M main.ts +3 −1  [main] -> [main]\n      head lines 3-5\n      base lines 3',
        '  markdown (1)\n    M notes.md +1 −0  [-] -> [-]',
    ])
        assert.ok(text.includes(line), `missing:\n${line}\nin:\n${text}`);
    const noEntry = buildViews(snapshotFromText({ 'a.ts': 'x;\n' }), snapshotFromText({ 'a.ts': 'y;\n' }), {});
    assert.match(renderFactsText(reportFacts(noEntry)), /no entry point found at head: add a trusted config/);
    const unreached = buildViews(
        snapshotFromText({ 'main.ts': 'x;\n', 'w.ts': '' }),
        snapshotFromText({
            'main.ts': `import {later} from 'mystery';\nexport function spawn() { return new Worker(new URL('./w.ts', import.meta.url)); }\nlater(() => spawn());\n`,
            'w.ts': '',
        }),
        { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } },
    );
    const gaps = renderFactsText(reportFacts(unreached));
    assert.ok(
        gaps.includes(
            '    callables in changed files that no context reaches (their calls, and any worker they create, are not analysed):\n      main.ts: spawn\n    sites in changed files whose function gets no context:\n      main.ts:3 callback-contract-unknown',
        ),
        gaps,
    );
});

test('a message arrow without message: warns, in an authored lane as in a context lane', () => {
    const unconfirmed = reportYaml(data).replace(
        'message: m1',
        'anchors: [{ at: head, file: draw.worker.ts, lines: "5" }]',
    );
    const authored = unconfirmed.replace(
        'lane: worker\n        title: onFrame',
        'lane: screen\n        title: onFrame',
    );
    for (const text of [unconfirmed, authored]) {
        const r = resolveReport(parseReportFile(text), data);
        assert.deepEqual(fails(r), []);
        assert.ok(
            r.findings.some(
                (f) => f.level === 'warn' && f.message === 'names no message; the review did not confirm this channel',
            ),
            r.findings.map((f) => f.message).join('\n'),
        );
    }
});

test('the skill template passes the check against the synthetic audio fixture', () => {
    const audio = audioFixture();
    const text = fs
        .readFileSync(path.join(__dirname, '../skills/archlens-report/template.report.yaml'), 'utf8')
        .replace('<baseRevision from facts>', 'directory')
        .replace('<headRevision from facts>', 'directory')
        .replace('<fingerprint from facts>', audio.review.fingerprint);
    const r = resolveReport(parseReportFile(text), audio);
    assert.deepEqual(fails(r), []);
    assert.equal(r.model.title, 'Audio mixing moves to a DSP worker (#12)');
});

test('an authored "anchored, not analysed" in a context-less lane caption is dropped, since the page writes it', () => {
    const audio = audioFixture();
    const text = fs
        .readFileSync(path.join(__dirname, '../skills/archlens-report/template.report.yaml'), 'utf8')
        .replace('<baseRevision from facts>', 'directory')
        .replace('<headRevision from facts>', 'directory')
        .replace('<fingerprint from facts>', audio.review.fingerprint)
        .replace('caption: output,', 'caption: "output, Anchored, not analysed",')
        .replace('caption: UI thread,', 'caption: "UI thread, anchored, not analysed",');
    const lanes = resolveReport(parseReportFile(text), audio).model.lanes;
    assert.equal(lanes.find((l) => l.id === 'speaker').caption, 'output');
    assert.equal(lanes.find((l) => l.id === 'page').caption, 'UI thread, anchored, not analysed');
});

test('each geometry rule reports a layout perturbed to break it', async () => {
    const model = stressModel();
    const laid = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(laid, PICTURE_FONTS), []);
    const box = (g, id) => g.boxes.find((b) => b.element.id === id);
    const wire = (g, id) => g.wires.find((w) => w.element.id === id);
    const cases = [
        [(g) => (box(g, 'a1').frame = { ...box(g, 'a0').frame }), /boxes a0 and a1 overlap/],
        [(g) => (wire(g, 'x1').points[0].y += 7), /wire x1 does not end on its ports/],
        [(g) => (box(g, 'b1').lines[0].x += 1000), /text "ReplicaPort" leaves box b1/],
        [(g) => (g.width = 2 * g.height + 10), /is wider than 2:1/],
        [
            (g) => {
                const [t] = wire(g, 'x1').lines;
                const b = box(g, 'a0').badge;
                Object.assign(t, { x: b.x, y: b.y + 12 });
            },
            /label ".*" covers the badge of a0/,
        ],
        [
            (g) => {
                const [t] = wire(g, 'x3').lines;
                const [p, q] = wire(g, 'x1').points;
                Object.assign(t, { x: Math.min(p.x, q.x) + 4, y: p.y + 6 });
            },
            /wire x1 crosses label/,
        ],
        [
            (g) => {
                const [t] = g.empty;
                const [p, q] = wire(g, 'x7').points;
                Object.assign(t, { x: Math.min(p.x, q.x) + 4, y: p.y + 6 });
            },
            /wire x7 crosses caption/,
        ],
    ];
    for (const [perturb, problem] of cases) {
        const g = structuredClone(laid);
        perturb(g);
        assert.ok(
            geometryProblems(g, PICTURE_FONTS).some((m) => problem.test(m)),
            `${problem} in ${geometryProblems(g, PICTURE_FONTS)}`,
        );
    }
});

test('labelled calls inside a lane keep their whole label clear of every box', async () => {
    const model = stressModel();
    const rows = Array.from({ length: 8 }, (_, i) => `r${i}`);
    const base = model.pictures[0].elements.find((e) => e.id === 'a0');
    const boxes = rows.map((id, i) => ({ ...base, id, row: i, title: `Box ${i}`, marker: undefined, panelId: id }));
    const call = (id, from, to, title, marker) => ({
        id,
        kind: 'arrow',
        title,
        from,
        to,
        arrowKind: 'call',
        ...(marker ? { marker } : {}),
        refs: [],
        panelId: id,
    });
    const calls = [
        call('down', 'r0', 'r1', 'render() then flush() each frame through the scheduler queue', 'added'),
        call('up', 'r3', 'r2', 'returns the frame handle to the caller'),
        call('skip', 'r4', 'r7', 'skips two boxes on the way down through the gutter'),
    ];
    model.pictures[0].elements = [...boxes, ...calls];
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    for (const c of calls) {
        const w = g.wires.find((x) => x.element.id === c.id);
        const text = w.lines
            .filter((t) => t.cls === 'label')
            .map((t) => t.text)
            .join('');
        assert.equal(text.replace(/ /g, ''), c.title.replace(/ /g, ''), `${c.id} keeps its whole label`);
    }
    const [first] = g.wires.find((x) => x.element.id === 'down').lines;
    assert.deepEqual([first.cls, first.text], ['badge', 'added']);
});

test('labelled calls fanning out from one box take separate slots in the shared gap', async () => {
    const model = stressModel();
    const base = model.pictures[0].elements.find((e) => e.id === 'a0');
    const boxes = [0, 1, 2, 3].map((i) => ({ ...base, id: `b${i}`, row: i, title: `Box ${i}`, marker: undefined }));
    const call = (id, to, title) => ({
        id,
        kind: 'arrow',
        title,
        from: 'b0',
        to,
        arrowKind: 'call',
        refs: [],
        panelId: id,
    });
    model.pictures[0].elements = [...boxes, call('c2', 'b2', 'First call'), call('c3', 'b3', 'Second call')];
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const [first, second] = ['c2', 'c3'].map((id) => g.wires.find((w) => w.element.id === id).lines);
    assert.deepEqual([first.map((t) => t.text), second.map((t) => t.text)], [['First call'], ['Second call']]);
    assert.notEqual(first[0].y, second[0].y);
    // The same picture with both labels in one slot, as before separate slots, is caught by the check.
    second[0].x = first[0].x;
    second[0].y = first[0].y;
    assert.ok(geometryProblems(g, PICTURE_FONTS).some((p) => /labels "First call" and "Second call" overlap/.test(p)));
});

test('a call between boxes without a row runs downward in model order', async () => {
    const model = stressModel();
    const base = model.pictures[0].elements.find((e) => e.id === 'a0');
    const boxes = [0, 1].map((i) => ({ ...base, id: `b${i}`, row: undefined, title: `Box ${i}`, marker: undefined }));
    const call = {
        id: 'c1',
        kind: 'arrow',
        title: 'calls second',
        from: 'b0',
        to: 'b1',
        arrowKind: 'call',
        refs: [],
        panelId: 'c1',
    };
    model.pictures[0].elements = [...boxes, call];
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const [b0, b1] = ['b0', 'b1'].map((id) => g.boxes.find((b) => b.element.id === id).frame);
    assert.ok(b0.y < b1.y);
    const label = g.wires.find((w) => w.element.id === 'c1').lines[0];
    assert.ok(label.y > b0.y + b0.h && label.y < b1.y, `label y ${label.y} sits between the two boxes`);
});

test('a wide two-row picture is padded, not spread: no row gap exceeds its tallest box plus normal spacing', async () => {
    const model = stressModel();
    const keep = new Set(['a0', 'a1', 'e0']);
    model.pictures[0].elements = model.pictures[0].elements.filter((e) => keep.has(e.id));
    model.pictures[0].elements.push({
        id: 'c1',
        kind: 'arrow',
        title: 'call: a0 → a1',
        from: 'a0',
        to: 'a1',
        arrowKind: 'call',
        refs: [],
        panelId: 'c1',
    });
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const [r0, r1] = g.boxes.filter((b) => b.element.lane === 'a').map((b) => b.frame);
    const tallest = Math.max(...g.boxes.map((b) => b.frame.h));
    assert.ok(r1.y - (r0.y + r0.h) <= tallest + 30, `gap ${r1.y - (r0.y + r0.h)} between rows`);
    assert.ok(g.width <= 2 * g.height);
});

test('a wide one-row picture is padded to 2:1 rather than drawn as a strip', async () => {
    const model = stressModel();
    model.pictures[0].elements = model.pictures[0].elements.filter((e) => e.kind === 'box' && e.row === 0);
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.ok(g.width <= 2 * g.height);
});

test('archlens-report accepts --inputs and --inputs-base, reads saved review report inputs, and rejects mismatches', (t) => {
    const os = require('node:os');
    const crypto = require('node:crypto');
    const cp = require('node:child_process');
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-report-inputs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => cp.execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export function run() { return 1; }\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export function run() { return 2; }\n');
    git('add', '.');
    git('commit', '-qm', 'head');
    const headSha = git('rev-parse', 'HEAD');

    const traceBase = JSON.stringify({ traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'run', ts: 0, dur: 500 }] });
    const traceHead = JSON.stringify({ traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'run', ts: 0, dur: 300 }] });
    const gatesBase = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'g', passed: true }] });
    const gatesHead = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'g', passed: true }] });
    fs.writeFileSync(path.join(root, 'trace-base.json'), traceBase);
    fs.writeFileSync(path.join(root, 'trace-head.json'), traceHead);
    fs.writeFileSync(path.join(root, 'gates-base.json'), gatesBase);
    fs.writeFileSync(path.join(root, 'gates-head.json'), gatesHead);

    const baseManifest = path.join(root, 'base-inputs.json');
    fs.writeFileSync(
        baseManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseSha,
            inputs: [
                { kind: 'trace-events', path: 'trace-base.json', sha256: sha(traceBase) },
                { kind: 'gates', path: 'gates-base.json', sha256: sha(gatesBase) },
            ],
        }),
    );
    const headManifest = path.join(root, 'head-inputs.json');
    fs.writeFileSync(
        headManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: headSha,
            inputs: [
                { kind: 'trace-events', path: 'trace-head.json', sha256: sha(traceHead) },
                { kind: 'gates', path: 'gates-head.json', sha256: sha(gatesHead) },
            ],
        }),
    );

    const reportCli = path.resolve(__dirname, '../dist/cli/report.js');
    const reviewCli = path.resolve(__dirname, '../dist/cli/review.js');

    const repoFacts = cp.spawnSync(
        process.execPath,
        [
            reportCli,
            'facts',
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(repoFacts.status, 0, repoFacts.stderr);
    assert.match(repoFacts.stdout, new RegExp(`headRevision: ${headSha}`));

    // Review CLI produces a report carrying spans and gates, and archlens-report reads it via --review.
    const reviewOut = path.join(root, 'review-out');
    const revRun = cp.spawnSync(
        process.execPath,
        [
            reviewCli,
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
            '--out',
            reviewOut,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(revRun.status, 0, revRun.stderr);
    const saved = readReviewReport(reviewOut).data;
    assert.equal(saved.spans.base.checks.inputs[0].path, 'trace-base.json');
    assert.equal(saved.spans.head.checks.inputs[0].path, 'trace-head.json');
    assert.equal(saved.gates.base.checks.inputs[0].path, 'gates-base.json');
    assert.equal(saved.gates.head.checks.inputs[0].path, 'gates-head.json');

    const reviewFacts = cp.spawnSync(process.execPath, [reportCli, 'facts', '--review', reviewOut], {
        encoding: 'utf8',
    });
    assert.equal(reviewFacts.status, 0, reviewFacts.stderr);
    assert.equal(reviewFacts.stdout, repoFacts.stdout);

    // Mismatched base manifest against head revision on --inputs-base is rejected.
    const badBase = cp.spawnSync(
        process.execPath,
        [reportCli, 'facts', '--review', reviewOut, '--inputs-base', headManifest],
        { encoding: 'utf8' },
    );
    assert.equal(badBase.status, 1);
    assert.match(badBase.stderr, /revision mismatch.*capture base/i);
});

test('timings bar width equals (dur / axisMax) * plotWidth, hairlines clamp >= 2 px, and missing data hatches', async () => {
    const data = reportWithTimingsFixture();
    const tYaml = reportWithTimingsYaml(data);
    const r = resolveReport(parseReportFile(tYaml), data);
    assert.deepEqual(fails(r), []);
    const g = layoutTimePicture(r.model.timings);

    assert.ok(g.width <= 2 * g.height, `${g.width}x${g.height} exceeds 2:1`);
    // Height is sized strictly by tracks + axis without dead-space padding: adding a track grows height.
    const moreTracksYaml = tYaml.replace(
        '    - { id: worker, label: Draw worker, lane: worker, thread_name: draw.worker }\n',
        '    - { id: worker, label: Draw worker, lane: worker, thread_name: draw.worker }\n    - { id: extra, label: Extra thread, pid: 99, tid: 99 }\n',
    );
    const rMore = resolveReport(parseReportFile(moreTracksYaml), data);
    assert.deepEqual(fails(rMore), []);
    const gMore = layoutTimePicture(rMore.model.timings);
    assert.ok(gMore.height > g.height, 'adding a track grows time picture height instead of filling dead space');

    const [baseGroup, headGroup] = g.groups;
    const baseMain = baseGroup.tracks.find((t) => t.track.id === 'main');
    const baseWorker = baseGroup.tracks.find((t) => t.track.id === 'worker');
    const headMain = headGroup.tracks.find((t) => t.track.id === 'main');
    const headWorker = headGroup.tracks.find((t) => t.track.id === 'worker');

    // Proportional scaling on shared [0, axisMax] = [0, 20000 us].
    assert.equal(r.model.timings.axisMaxUs, 20_000);
    const setupBar = baseMain.bars.find((b) => b.bar.name === 'frame-setup');
    const expectedSetupW = (2500 / 20_000) * g.plotWidth;
    assert.ok(Math.abs(setupBar.rect.w - expectedSetupW) < 1e-6, `${setupBar.rect.w} vs ${expectedSetupW}`);

    const workerBar = headWorker.bars.find((b) => b.bar.name === 'onFrame');
    const expectedWorkerW = (6000 / 20_000) * g.plotWidth;
    assert.ok(Math.abs(workerBar.rect.w - expectedWorkerW) < 1e-6, `${workerBar.rect.w} vs ${expectedWorkerW}`);

    // Unmeasured span is hatched across its measured interval and prints numeric duration + not measured.
    const paintBar = baseMain.bars.find((b) => b.bar.name === 'paint');
    assert.equal(paintBar.kind, 'unmeasured');
    assert.ok(Math.abs(paintBar.rect.w - (12_000 / 20_000) * g.plotWidth) < 1e-6);
    assert.match(paintBar.lines.map((l) => l.text).join(' '), /12 ms/);
    assert.match(paintBar.lines.map((l) => l.text).join(' '), /not measured/);

    // Short spans get >= 2 px hairline, separate subRows when within 2 px, and non-overlapping labels.
    const postBar = headMain.bars.find((b) => b.bar.name === 'postMessage');
    const idleBar = headMain.bars.find((b) => b.bar.name === 'idle');
    for (const shortBar of [postBar, idleBar]) {
        assert.ok(shortBar.rect.w >= 2, `${shortBar.bar.name} width ${shortBar.rect.w} < 2`);
        assert.equal(shortBar.rect.w, 2);
        assert.ok(shortBar.lines.some((l) => l.text.includes('ms')));
    }
    assert.notEqual(postBar.rect.y, idleBar.rect.y, 'adjacent 2px hairline bars must not overlap on the same subRow');

    // Beside label must not jump over a nearby sibling bar on the same subRow, and right-edge leaderX stays on bar.
    const edgeData = reportWithTimingsFixture({
        headTrace: {
            displayTimeUnit: 'ms',
            traceEvents: [
                { ph: 'M', pid: 1, tid: 1, name: 'thread_name', args: { name: 'main' } },
                { ph: 'X', pid: 1, tid: 1, name: 'first', ts: 1000, dur: 20 },
                { ph: 'X', pid: 1, tid: 1, name: 'blocker', ts: 1200, dur: 20 },
                { ph: 'X', pid: 1, tid: 1, name: 'tail-spike', ts: 19800, dur: 20 },
            ],
        },
    });
    const rEdge = resolveReport(parseReportFile(reportWithTimingsYaml(edgeData)), edgeData);
    assert.deepEqual(fails(rEdge), []);
    const gEdge = layoutTimePicture(rEdge.model.timings);
    const edgeMain = gEdge.groups[1].tracks.find((t) => t.track.id === 'main');
    const firstEdge = edgeMain.bars.find((b) => b.bar.name === 'first');
    const blockerEdge = edgeMain.bars.find((b) => b.bar.name === 'blocker');
    assert.equal(firstEdge.rect.y, blockerEdge.rect.y, 'bars >2px apart share subRow 0');
    assert.ok(
        firstEdge.lines[0].y < firstEdge.rect.y,
        'first bar label stacks above instead of jumping beside over sibling blocker bar',
    );
    const tailBar = edgeMain.bars.find((b) => b.bar.name === 'tail-spike');
    assert.ok(tailBar.leader, 'right-edge short bar places label above with a leader line');
    const tailLeaderX = tailBar.leader[0].x;
    assert.ok(
        tailLeaderX >= tailBar.rect.x - 0.5 && tailLeaderX <= tailBar.rect.x + tailBar.rect.w + 0.5,
        `leaderX ${tailLeaderX} fell outside bar [${tailBar.rect.x}, ${tailBar.rect.x + tailBar.rect.w}]`,
    );
    assert.ok(
        tailLeaderX >= tailBar.lines[0].x && tailLeaderX <= tailBar.lines[0].x + tailBar.lines[0].w,
        `leaderX ${tailLeaderX} fell outside label [${tailBar.lines[0].x}, ${tailBar.lines[0].x + tailBar.lines[0].w}]`,
    );

    // Missing track on base gets a full-length hatched bar labelled "not measured".
    assert.equal(baseWorker.track.missing, true);
    assert.equal(baseWorker.bars.length, 1);
    assert.equal(baseWorker.bars[0].kind, 'missing');
    assert.equal(baseWorker.bars[0].rect.x, g.plotX);
    assert.equal(baseWorker.bars[0].rect.w, g.plotWidth);
    assert.equal(baseWorker.bars[0].lines[0].text, 'not measured');

    // Missing whole side also yields full-length hatched bars without failing checkReport.
    const noBase = reportWithTimingsFixture({ omitBase: true });
    const rNoBase = resolveReport(parseReportFile(reportWithTimingsYaml(noBase)), noBase);
    assert.deepEqual(fails(rNoBase), []);
    const gNoBase = layoutTimePicture(rNoBase.model.timings);
    for (const tr of gNoBase.groups[0].tracks) {
        assert.equal(tr.bars[0].kind, 'missing');
        assert.equal(tr.bars[0].rect.w, gNoBase.plotWidth);
        assert.equal(tr.bars[0].lines[0].text, 'not measured');
    }

    // Rendered SVG uses url(#time-hatch), --al-* tokens only, and exact bar width attributes.
    const { page } = await renderReportPages(r.model);
    assert.match(page, /<svg class="pic time-pic"/);
    assert.match(page, /<pattern id="time-hatch"/);
    assert.match(page, /class="tbar unmeasured"[^>]*>[\s\S]*?<rect class="tbar-r"[^>]*width="/);
    assert.ok(page.includes(`width="${expectedSetupW}"`), 'rendered SVG includes proportional bar width');
    assert.ok(page.includes(`width="${g.plotWidth}"`), 'rendered SVG includes full-width missing track bar');
    const style = page.slice(page.indexOf('<style>'), page.indexOf('</style>'));
    const outside = style.replace(/:root(\[data-theme="dark"\]|:not\(\[data-theme="light"\]\))?\{[^}]*\}/g, '');
    assert.deepEqual(outside.match(/#[0-9a-f]{3,8}\b|rgb\(/gi), null);
    assert.equal(page.includes('class="tbar fault"'), false);

    // Every span panel and report.txt line names source file, run, revision status and resolutionUs caveat.
    const paintPanel = r.model.panels.find((p) => p.id === paintBar.panelId);
    assert.equal(paintPanel.timing.sourcePath, 'traces/base-run.json');
    assert.equal(paintPanel.timing.run, 'base-run-1');
    assert.equal(paintPanel.timing.revisionStatus, 'matched');
    assert.equal(paintPanel.timing.resolutionUs, 500);
    assert.equal(paintPanel.code[0].file, 'paint.ts');

    const txt = renderReportText(r.model);
    assert.match(
        txt,
        /span main "paint" \[unmeasured\] start=3 ms dur=12 ms source=traces\/base-run\.json run=base-run-1 revision=matched \([^)]+\) resolutionUs=500 \(!\) at paint\.ts:1@base/,
    );
    assert.match(
        txt,
        /track worker "Draw worker" \[not-measured\] source=traces\/base-run\.json run=base-run-1 revision=matched/,
    );
});

test('checkReport rejects authored timing widths, starts, durations, and invalid timings specs', () => {
    const data = reportWithTimingsFixture();
    const baseYaml = reportWithTimingsYaml(data);
    const check = (y) => resolveReport(parseReportFile(y), data);

    const badMutations = [
        [
            'authored width on timings',
            'unit: ms\n',
            'unit: ms\n  width: 200\n',
            /forbidden in timings: widths, start times, and durations are never authored/,
        ],
        [
            'authored duration on track',
            'thread_name: main }',
            'thread_name: main, duration: 15 }',
            /forbidden in timings: widths, start times, and durations are never authored/,
        ],
        [
            'authored start on side',
            'run: base-run-1\n',
            'run: base-run-1\n    start: 10\n',
            /forbidden in timings: widths, start times, and durations are never authored/,
        ],
        [
            'authored spans array',
            'unit: ms\n',
            'unit: ms\n  spans: []\n',
            /forbidden in timings: widths, start times, and durations are never authored/,
        ],
        ['ticks not starting at 0', 'ticks: [0, 5, 10, 15, 20]', 'ticks: [1, 5, 10]', /ticks must start at 0/],
        ['non-increasing ticks', 'ticks: [0, 5, 10, 15, 20]', 'ticks: [0, 10, 5]', /ticks must be strictly increasing/],
        ['undeclared lane', 'lane: page,', 'lane: missingLane,', /lane "missingLane" is not declared/],
        [
            'mismatched source path',
            'source: traces/base-run.json',
            'source: traces/other.json',
            /does not match bundle spans path/,
        ],
        ['track missing matcher', 'thread_name: main }', '}', /track needs thread_name or pid\/tid mapping/],
        [
            'duplicate track id',
            '- { id: worker, label: Draw worker',
            '- { id: main, label: Draw worker',
            /duplicate track id "main"/,
        ],
    ];
    for (const [label, from, to, expectRe] of badMutations) {
        const res = check(baseYaml.replace(from, to));
        assert.equal(res.ok, false, label);
        assert.ok(
            fails(res).some((m) => expectRe.test(m)),
            `${label}: ${fails(res).join('\n')}`,
        );
    }

    // pid/tid track mapping works when thread_name is omitted, and revision mismatch surfaces with caution.
    const pidTidYaml = baseYaml
        .replace('thread_name: main', 'pid: 1, tid: 1')
        .replace('thread_name: draw.worker', 'pid: 1, tid: 2');
    const mismatched = reportWithTimingsFixture({
        headRevision: 'wrongsha',
        allowRevisionMismatch: true,
    });
    const rPid = resolveReport(parseReportFile(pidTidYaml), mismatched);
    assert.deepEqual(fails(rPid), []);
    assert.equal(rPid.model.timings.head.revisionStatus, 'mismatch');
    assert.match(renderReportText(rPid.model), /revision=mismatch/);
});

test('archlens-report check and render produce HTML and text for a report with timings via CLI', async (t) => {
    const os = require('node:os');
    const crypto = require('node:crypto');
    const cp = require('node:child_process');
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-timings-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => cp.execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export function run() { return 1; }\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export function run() { return 2; }\n');
    git('add', '.');
    git('commit', '-qm', 'head');
    const headSha = git('rev-parse', 'HEAD');

    const { baseTrace, headTrace } = tracePairDocuments();
    baseTrace.traceEvents.forEach((e) => {
        if (e.args?.file) e.args = { ...e.args, file: 'app.ts', line: 1 };
    });
    headTrace.traceEvents.forEach((e) => {
        if (e.args?.file) e.args = { ...e.args, file: 'app.ts', line: 1 };
    });
    const baseRaw = JSON.stringify(baseTrace);
    const headRaw = JSON.stringify(headTrace);
    fs.mkdirSync(path.join(root, 'traces'), { recursive: true });
    fs.writeFileSync(path.join(root, 'traces/base-run.json'), baseRaw);
    fs.writeFileSync(path.join(root, 'traces/head-run.json'), headRaw);
    const baseManifest = path.join(root, 'base-inputs.json');
    const headManifest = path.join(root, 'head-inputs.json');
    fs.writeFileSync(
        baseManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseSha,
            inputs: [{ kind: 'trace-events', path: 'traces/base-run.json', sha256: sha(baseRaw) }],
        }),
    );
    fs.writeFileSync(
        headManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: headSha,
            inputs: [{ kind: 'trace-events', path: 'traces/head-run.json', sha256: sha(headRaw) }],
        }),
    );

    const reportCli = path.resolve(__dirname, '../dist/cli/report.js');
    const factsRun = cp.spawnSync(
        process.execPath,
        [
            reportCli,
            'facts',
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(factsRun.status, 0, factsRun.stderr);
    const fp = factsRun.stdout.match(/fingerprint: (\S+)/)[1];
    assert.match(factsRun.stdout, /spans at base: 2 spans, 1 instants from traces\/base-run\.json/);

    const yamlPath = path.join(root, 'change.report.yaml');
    fs.writeFileSync(
        yamlPath,
        `format: archlens-report/1
baseRevision: ${baseSha}
headRevision: ${headSha}
fingerprint: ${fp}
title: Synthetic timings CLI test
lanes:
  - { id: app, label: App, anchor: { at: head, file: app.ts, lines: "1" } }
pictures:
  - id: after
    side: head
    title: After
    boxes:
      - { id: run, lane: app, title: run(), marker: modified, anchors: [{ at: head, file: app.ts, lines: "1" }] }
timings:
  title: App timing
  axisLabel: Time (ms)
  unit: ms
  ticks: [0, 5, 10, 15, 20]
  base: { label: Before, run: r1, source: traces/base-run.json }
  head: { label: After, run: r2, source: traces/head-run.json }
  tracks:
    - { id: main, label: Main, thread_name: main }
    - { id: worker, label: Worker, thread_name: draw.worker }
`,
    );

    const outDir = path.join(root, 'out');
    const renderRun = cp.spawnSync(
        process.execPath,
        [
            reportCli,
            'render',
            '--report',
            yamlPath,
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
            '--out',
            outDir,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(renderRun.status, 0, renderRun.stderr);
    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    const txt = fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8');
    assert.match(html, /class="pic time-pic"/);
    assert.match(txt, /timings "App timing" \[ms\]/);

    // Missing trace file renders hatched "not measured" track naming the file and reason instead of throwing.
    const missingBaseManifest = path.join(root, 'missing-base-inputs.json');
    fs.writeFileSync(
        missingBaseManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseSha,
            inputs: [
                { kind: 'trace-events', path: 'traces/absent-base.json', sha256: 'a'.repeat(64) },
                { kind: 'gates', path: 'gates/absent-base.json', sha256: 'b'.repeat(64) },
            ],
        }),
    );
    const missingYaml = path.join(root, 'missing.report.yaml');
    fs.writeFileSync(
        missingYaml,
        fs.readFileSync(yamlPath, 'utf8').replace('source: traces/base-run.json', 'source: traces/absent-base.json'),
    );
    const missingOut = path.join(root, 'out-missing');
    const missingRender = cp.spawnSync(
        process.execPath,
        [
            reportCli,
            'render',
            '--report',
            missingYaml,
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            missingBaseManifest,
            '--out',
            missingOut,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(missingRender.status, 0, missingRender.stderr);
    const missingHtml = fs.readFileSync(path.join(missingOut, 'report.html'), 'utf8');
    const missingTxt = fs.readFileSync(path.join(missingOut, 'report.txt'), 'utf8');
    assert.match(missingHtml, /traces\/absent-base\.json/);
    assert.match(missingHtml, /not measured/);
    assert.match(missingHtml, /Missing input: traces\/absent-base\.json/);
    assert.match(
        missingTxt,
        /track main "Main" \[not-measured\] source=traces\/absent-base\.json .*Missing input: traces\/absent-base\.json/,
    );

    // Mismatched revision on a missing or present trace file still fails unless --allow-revision-mismatch is set.
    const mismatchBaseManifest = path.join(root, 'mismatch-base-inputs.json');
    fs.writeFileSync(
        mismatchBaseManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: headSha,
            inputs: [{ kind: 'trace-events', path: 'traces/absent-base.json', sha256: 'a'.repeat(64) }],
        }),
    );
    const mismatchRun = cp.spawnSync(
        process.execPath,
        [
            reportCli,
            'facts',
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            mismatchBaseManifest,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(mismatchRun.status, 1);
    assert.match(mismatchRun.stderr, /revision mismatch.*capture base/i);

    // Head runtime + trace-events with base holding only trace-events does not throw 'has no runtime input'.
    const { loadCliBundleInputs } = require('../dist/cli/inputs');
    const { attachRuntime } = require('../dist/runtime/join');
    const { captureGitRevisions } = require('../dist/cli/capture');
    const { assembleReviewBundle } = require('../dist/review/assemble');
    const cpuProfile = JSON.stringify({
        nodes: [
            {
                id: 1,
                callFrame: { functionName: '(root)', scriptId: '0', url: '', lineNumber: -1, columnNumber: -1 },
                hitCount: 0,
            },
        ],
        startTime: 0,
        endTime: 100,
        samples: [],
        timeDeltas: [],
    });
    const rtManifest = JSON.stringify({
        schemaVersion: 1,
        revision: headSha,
        cpuProfilePath: 'profile.cpuprofile',
        cpuProfileSha256: sha(cpuProfile),
        bundles: [],
    });
    fs.writeFileSync(path.join(root, 'profile.cpuprofile'), cpuProfile);
    fs.writeFileSync(path.join(root, 'runtime.json'), rtManifest);
    const headWithRuntimeManifest = path.join(root, 'head-rt-inputs.json');
    fs.writeFileSync(
        headWithRuntimeManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: headSha,
            inputs: [
                { kind: 'runtime', path: 'runtime.json', sha256: sha(rtManifest) },
                { kind: 'trace-events', path: 'traces/head-run.json', sha256: sha(headRaw) },
            ],
        }),
    );
    const cap = captureGitRevisions(repo, baseSha, headSha, false, {});
    const mixedInputs = loadCliBundleInputs({
        inputsPath: headWithRuntimeManifest,
        inputsBasePath: baseManifest,
        headContext: { headRevision: headSha, capturedFiles: cap.head.files, capturedPaths: cap.head.inventory },
        baseContext: {
            headRevision: baseSha,
            revisionSide: 'base',
            capturedFiles: cap.base.files,
            capturedPaths: cap.base.inventory,
        },
        allowRevisionMismatch: false,
        repoPath: repo,
        baseRevision: baseSha,
        headRevision: headSha,
    });
    assert.ok(mixedInputs.runtime);
    assert.equal(mixedInputs.runtime.base, undefined);
    const assembled = await assembleReviewBundle(cap.base, cap.head, {
        title: 'mixed',
        runtime: mixedInputs.runtime,
        ...mixedInputs.measured,
    });
    assert.ok(assembled.runtime);
    assert.ok(assembled.spans.base.facts);
    assert.ok(assembled.spans.head.facts);
    attachRuntime(assembled, mixedInputs.runtime);
});

test('outcomes grid renders before/after test-results and gates with regression fault, ink fail->fail, caution missing, and TSV rows', async () => {
    const data = reportWithOutcomesFixture();
    const yamlText = reportWithTimingsAndOutcomesYaml(data);
    const r = resolveReport(parseReportFile(yamlText), data);
    assert.deepEqual(fails(r), []);
    assert.ok(r.model.outcomes);

    const byId = new Map(r.model.outcomes.rows.map((row) => [row.id, row]));
    assert.equal(byId.get('tests/worker.test.ts').change, 'unchanged');
    assert.equal(byId.get('smoke').change, 'unchanged');
    assert.equal(byId.get('perf').change, 'improved');
    assert.equal(byId.get('conj').change, 'unchanged');
    assert.equal(byId.get('conj').before.state, 'fail');
    assert.equal(byId.get('conj').after.state, 'fail');
    assert.equal(byId.get('memory').change, 'regressed');
    assert.equal(byId.get('new-gate').before.state, 'not-measured');
    assert.equal(byId.get('new-gate').after.state, 'pass');
    assert.equal(byId.get('new-gate').change, 'not-measured');

    const { page } = await renderReportPages(r.model);
    assert.match(
        page,
        /<table class="outcomes-table"><thead><tr><th>Check<\/th><th>Before<\/th><th>After<\/th><th>Change<\/th><th>Source<\/th><\/tr><\/thead>/,
    );
    // Regression gets fault red with "✕ fail" and "regressed".
    assert.match(
        page,
        /<tr class="outcome-row regressed"><td>Memory leak \(memory\)<span class="outcome-sub">gates<\/span><\/td><td><span class="outcome-state ink">✓ pass<\/span><\/td><td><span class="outcome-state fault">✕ fail<\/span>[\s\S]*?<\/td><td><span class="outcome-change fault">regressed<\/span><\/td>/,
    );
    // Unchanged fail->fail gets "✕ fail" in ink, never fault.
    assert.match(
        page,
        /<tr class="outcome-row unchanged"><td>Conjunction gate \(conj\)<span class="outcome-sub">gates<\/span><\/td><td><span class="outcome-state ink">✕ fail<\/span>[\s\S]*?<\/td><td><span class="outcome-state ink">✕ fail<\/span>[\s\S]*?<\/td><td><span class="outcome-change ink">unchanged<\/span><\/td>/,
    );
    // Improvement and pass get "✓ pass" in ink.
    assert.match(
        page,
        /<tr class="outcome-row improved"><td>Frame budget \(perf\)<span class="outcome-sub">gates<\/span><\/td><td><span class="outcome-state ink">✕ fail<\/span>[\s\S]*?<\/td><td><span class="outcome-state ink">✓ pass<\/span>[\s\S]*?<\/td><td><span class="outcome-change ink">improved<\/span><\/td>/,
    );
    // Missing side gets "! not measured" in caution.
    assert.match(
        page,
        /<tr class="outcome-row not-measured"><td>Worker handshake \(new-gate\)<span class="outcome-sub">gates<\/span><\/td><td><span class="outcome-state caution">! not measured<\/span>[\s\S]*?<\/td><td><span class="outcome-state ink">✓ pass<\/span><\/td><td><span class="outcome-change caution">not measured<\/span><\/td>/,
    );
    assert.match(page, /<span class="mono">gates\/base-gates\.json<\/span> \(matched\)/);
    assert.match(page, /<span class="mono">gates\/head-gates\.json<\/span> \(matched\)/);
    assert.match(page, /<span class="mono">tests\/base-jest\.json<\/span> \(matched\)/);
    assert.match(page, /<span class="mono">tests\/head-jest\.json<\/span> \(matched\)/);

    const txt = renderReportText(r.model);
    const lines = txt.split('\n');
    const hdrIdx = lines.indexOf('Check\tBefore\tAfter\tChange\tSource');
    assert.ok(hdrIdx >= 0);
    const tsvRows = lines.slice(hdrIdx + 1, hdrIdx + 7).map((l) => l.split('\t'));
    assert.equal(tsvRows.length, 6);
    for (const cols of tsvRows) assert.equal(cols.length, 5);
    assert.equal(tsvRows[4][0], 'Memory leak (memory)');
    assert.match(tsvRows[4][1], /^✓ pass/);
    assert.match(tsvRows[4][2], /^✕ fail/);
    assert.equal(tsvRows[4][3], 'regressed');
    assert.match(
        tsvRows[4][4],
        /before: gates\/base-gates\.json \(matched\); after: gates\/head-gates\.json \(matched\)/,
    );

    // Featured gate/suite filtering preserves authored order.
    const featuredYaml = yamlText.replace(
        '  sources: [test-results, gates]',
        '  sources: [gates]\n  gates: [memory, conj]',
    );
    const rFeatured = resolveReport(parseReportFile(featuredYaml), data);
    assert.deepEqual(fails(rFeatured), []);
    assert.deepEqual(
        rFeatured.model.outcomes.rows.map((row) => row.id),
        ['memory', 'conj'],
    );
});

test('checkReport rejects authored pass/fail values and invalid outcomes specs', () => {
    const data = reportWithOutcomesFixture();
    const baseYaml = reportWithTimingsAndOutcomesYaml(data);
    const check = (y) => resolveReport(parseReportFile(y), data);

    const badMutations = [
        [
            'authored passed',
            'sources: [test-results, gates]',
            'sources: [gates]\n  passed: true',
            /forbidden in outcomes: pass\/fail values are never authored/,
        ],
        [
            'authored status',
            'sources: [test-results, gates]',
            'sources: [gates]\n  status: pass',
            /forbidden in outcomes: pass\/fail values are never authored/,
        ],
        [
            'authored rows',
            'sources: [test-results, gates]',
            'sources: [gates]\n  rows: []',
            /forbidden in outcomes: pass\/fail values are never authored/,
        ],
        ['empty sources', 'sources: [test-results, gates]', 'sources: []', /sources must be a nonempty list/],
        [
            'unknown source',
            'sources: [test-results, gates]',
            'sources: [coverage]',
            /sources entries must be one of test-results, gates/,
        ],
        [
            'suites without test-results',
            'sources: [test-results, gates]',
            'sources: [gates]\n  suites: [tests/worker.test.ts]',
            /suites requires "test-results" in outcomes\.sources/,
        ],
        [
            'nonexistent gate id',
            'sources: [test-results, gates]',
            'sources: [gates]\n  gates: [MISSING_GATE]',
            /gate "MISSING_GATE" not found in base or head gates/,
        ],
    ];
    for (const [label, from, to, expectRe] of badMutations) {
        const res = check(baseYaml.replace(from, to));
        assert.equal(res.ok, false, label);
        assert.ok(
            fails(res).some((m) => expectRe.test(m)),
            `${label}: ${fails(res).join('\n')}`,
        );
    }
});

test('archlens-report renders timings + outcomes with no lane picture and multiple suites/gates via CLI', (t) => {
    const os = require('node:os');
    const crypto = require('node:crypto');
    const cp = require('node:child_process');
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-outcomes-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => cp.execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    fs.writeFileSync(path.join(repo, 'app.py'), 'def step():\n    return 1\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'app.py'), 'def step():\n    return 2\n');
    git('add', '.');
    git('commit', '-qm', 'head');
    const headSha = git('rev-parse', 'HEAD');

    const traceBase = JSON.stringify({
        displayTimeUnit: 'ms',
        traceEvents: [
            { ph: 'M', pid: 1, tid: 1, name: 'thread_name', args: { name: 'main' } },
            { ph: 'X', pid: 1, tid: 1, name: 'round1', ts: 0, dur: 10000, args: { resolutionUs: 500 } },
        ],
    });
    const traceHead = JSON.stringify({
        displayTimeUnit: 'ms',
        traceEvents: [
            { ph: 'M', pid: 1, tid: 1, name: 'thread_name', args: { name: 'main' } },
            { ph: 'X', pid: 1, tid: 1, name: 'round1', ts: 0, dur: 6000, args: { resolutionUs: 500 } },
        ],
    });
    const gatesBase1 = JSON.stringify({
        schemaVersion: 1,
        gates: [
            { id: 'G1', passed: true },
            { id: 'G2', passed: false },
        ],
    });
    const gatesHead1 = JSON.stringify({
        schemaVersion: 1,
        gates: [
            { id: 'G1', passed: true },
            { id: 'G2', passed: false },
        ],
    });
    const gatesHead2 = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'G3', passed: false }] });
    const jest1 = JSON.stringify({
        success: true,
        testResults: [
            {
                name: 'tests/unit.test.ts',
                status: 'passed',
                assertionResults: [{ fullName: 'ok', status: 'passed', duration: 1 }],
            },
        ],
    });
    const jest2 = JSON.stringify({
        success: false,
        testResults: [
            {
                name: 'tests/e2e.test.ts',
                status: 'failed',
                assertionResults: [{ fullName: 'bad', status: 'failed', duration: 2 }],
            },
        ],
    });

    fs.mkdirSync(path.join(root, 'inputs'), { recursive: true });
    for (const [name, content] of [
        ['trace-base.json', traceBase],
        ['trace-head.json', traceHead],
        ['gates-base-1.json', gatesBase1],
        ['gates-head-1.json', gatesHead1],
        ['gates-head-2.json', gatesHead2],
        ['jest-1.json', jest1],
        ['jest-2.json', jest2],
    ]) {
        fs.writeFileSync(path.join(root, 'inputs', name), content);
    }

    const baseManifest = path.join(root, 'base-inputs.json');
    fs.writeFileSync(
        baseManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseSha,
            inputs: [
                { kind: 'trace-events', path: 'inputs/trace-base.json', sha256: sha(traceBase) },
                { kind: 'gates', path: 'inputs/gates-base-1.json', sha256: sha(gatesBase1) },
                { kind: 'jest-json', path: 'inputs/jest-1.json', sha256: sha(jest1) },
            ],
        }),
    );
    const headManifest = path.join(root, 'head-inputs.json');
    fs.writeFileSync(
        headManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: headSha,
            inputs: [
                { kind: 'trace-events', path: 'inputs/trace-head.json', sha256: sha(traceHead) },
                { kind: 'gates', path: 'inputs/gates-head-1.json', sha256: sha(gatesHead1) },
                { kind: 'gates', path: 'inputs/gates-head-2.json', sha256: sha(gatesHead2) },
                { kind: 'jest-json', path: 'inputs/jest-1.json', sha256: sha(jest1) },
                { kind: 'jest-json', path: 'inputs/jest-2.json', sha256: sha(jest2) },
            ],
        }),
    );

    const reportCli = path.resolve(__dirname, '../dist/cli/report.js');
    const factsRun = cp.spawnSync(
        process.execPath,
        [
            reportCli,
            'facts',
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(factsRun.status, 0, factsRun.stderr);
    const fp = factsRun.stdout.match(/fingerprint: (\S+)/)[1];
    assert.match(factsRun.stdout, /gates at head: 1\/2 passed.*gates-head-1\.json/);
    assert.match(factsRun.stdout, /gates at head: 0\/1 passed.*gates-head-2\.json/);

    const yamlPath = path.join(root, 'no-lanes.report.yaml');
    fs.writeFileSync(
        yamlPath,
        `format: archlens-report/1
baseRevision: ${baseSha}
headRevision: ${headSha}
fingerprint: ${fp}
title: Python timings and outcomes without lane picture
timings:
  title: Step timings
  axisLabel: Time (ms)
  unit: ms
  ticks: [0, 5, 10]
  base: { label: Before, source: inputs/trace-base.json }
  head: { label: After, source: inputs/trace-head.json }
  tracks:
    - { id: main, label: Main, thread_name: main }
outcomes:
  title: All suites and gates
  sources: [test-results, gates]
`,
    );

    const outDir = path.join(root, 'out');
    const renderRun = cp.spawnSync(
        process.execPath,
        [
            reportCli,
            'render',
            '--report',
            yamlPath,
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
            '--out',
            outDir,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(renderRun.status, 0, renderRun.stderr);
    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    const txt = fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8');
    assert.equal(html.includes('<svg class="pic"'), false);
    assert.match(html, /<svg class="pic time-pic"/);
    assert.match(html, /<table class="outcomes-table">/);
    assert.match(html, /inputs\/gates-head-1\.json/);
    assert.match(html, /inputs\/gates-head-2\.json/);
    assert.match(html, /inputs\/jest-2\.json/);
    assert.match(txt, /tests\/e2e\.test\.ts\t! not measured/);
    assert.match(txt, /G3\t! not measured \([^)]+\)\t✕ fail/);
});

test('clustered instant events near the axis end keep measured x and stagger vertically without collapsing', async () => {
    const data = reportWithTimingsFixture({
        headTrace: {
            displayTimeUnit: 'ms',
            traceEvents: [
                { ph: 'M', pid: 1, tid: 1, name: 'thread_name', args: { name: 'main' } },
                { ph: 'X', pid: 1, tid: 1, name: 'work', ts: 0, dur: 100_000 },
                { ph: 'i', pid: 1, tid: 1, name: 'ev-97.5', ts: 97_500, s: 't' },
                { ph: 'i', pid: 1, tid: 1, name: 'ev-98', ts: 98_000, s: 't' },
                { ph: 'i', pid: 1, tid: 1, name: 'ev-99', ts: 99_000, s: 't' },
                { ph: 'i', pid: 1, tid: 1, name: 'ev-100', ts: 100_000, s: 't' },
            ],
        },
    });
    const yamlText = reportWithTimingsYaml(data).replace('ticks: [0, 5, 10, 15, 20]', 'ticks: [0, 25, 50, 75, 100]');
    const r = resolveReport(parseReportFile(yamlText), data);
    assert.deepEqual(fails(r), []);
    const g = layoutTimePicture(r.model.timings);
    const headMain = g.groups[1].tracks.find((t) => t.track.id === 'main');
    assert.equal(headMain.instants.length, 4);

    // Every instant keeps its exact scaled x for its drop line.
    const expectedLineXs = [97_500, 98_000, 99_000, 100_000].map((us) => g.plotX + (us / 100_000) * g.plotWidth);
    for (const [i, inst] of headMain.instants.entries()) {
        assert.ok(Math.abs(inst.lineX - expectedLineXs[i]) < 1e-6);
    }

    // Clustered points never collapse onto the same (x, y) target and stay within track bounds.
    const coords = new Set(headMain.instants.map((inst) => `${inst.point.x.toFixed(2)},${inst.point.y.toFixed(2)}`));
    assert.equal(coords.size, 4, 'all 4 clustered instants have distinct coordinates');
    const ys = headMain.instants.map((inst) => inst.point.y);
    for (let i = 0; i < ys.length; i++) {
        for (let j = i + 1; j < ys.length; j++) {
            const dx = Math.abs(headMain.instants[i].point.x - headMain.instants[j].point.x);
            const dy = Math.abs(ys[i] - ys[j]);
            assert.ok(dx >= 16 || dy >= 18, `instants ${i} and ${j} too close: dx=${dx}, dy=${dy}`);
        }
    }
    const { page } = await renderReportPages(r.model);
    for (const inst of headMain.instants) {
        assert.ok(page.includes(`data-open="${inst.panelId}"`), `missing click target for ${inst.panelId}`);
    }
});

function outcomeMultiSourceData({ baseGates, headGates, baseTests = [], headTests = [] }) {
    const d = reportFixture();
    const ctx = (side, rev) => ({
        headRevision: d.review[side].revision || rev,
        revisionSide: side,
    });
    attachMeasuredInputs(d, {
        ...(baseGates.length || headGates.length
            ? {
                  gates: {
                      base: baseGates.map(([sourcePath, gates]) =>
                          parseGates(
                              {
                                  raw: JSON.stringify({ schemaVersion: 1, gates }),
                                  sourcePath,
                                  revision: d.review.base.revision || 'Before',
                              },
                              ctx('base', 'Before'),
                          ),
                      ),
                      head: headGates.map(([sourcePath, gates]) =>
                          parseGates(
                              {
                                  raw: JSON.stringify({ schemaVersion: 1, gates }),
                                  sourcePath,
                                  revision: d.review.head.revision || 'After',
                              },
                              ctx('head', 'After'),
                          ),
                      ),
                  },
              }
            : {}),
        ...(baseTests.length || headTests.length
            ? {
                  testResults: {
                      base: baseTests.map(([sourcePath, testResults]) =>
                          parseTestResults(
                              {
                                  raw: JSON.stringify({ success: true, testResults }),
                                  sourcePath,
                                  revision: d.review.base.revision || 'Before',
                              },
                              ctx('base', 'Before'),
                          ),
                      ),
                      head: headTests.map(([sourcePath, testResults]) =>
                          parseTestResults(
                              {
                                  raw: JSON.stringify({ success: true, testResults }),
                                  sourcePath,
                                  revision: d.review.head.revision || 'After',
                              },
                              ctx('head', 'After'),
                          ),
                      ),
                  },
              }
            : {}),
    });
    return d;
}

function outcomesOnlyYaml(d, sources) {
    return `format: archlens-report/1
baseRevision: ${d.review.base.revision || 'directory'}
headRevision: ${d.review.head.revision || 'directory'}
fingerprint: ${d.review.fingerprint}
title: Outcome pairing
outcomes:
  sources: [${sources.join(', ')}]
`;
}

test('outcomes grid pairs duplicate gate and suite ids by suite identity regardless of source order', () => {
    // Swapped source order across sides: alpha stays pass, beta stays fail -> both unchanged.
    const swappedData = outcomeMultiSourceData({
        baseGates: [
            ['base/alpha.json', [{ id: 'smoke', label: 'Smoke', passed: true }]],
            ['base/beta.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
        ],
        headGates: [
            ['head/beta.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
            ['head/alpha.json', [{ id: 'smoke', label: 'Smoke', passed: true }]],
        ],
        baseTests: [
            [
                'base/unit-jest.json',
                [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'passed',
                        assertionResults: [{ fullName: 'ok', status: 'passed', duration: 1 }],
                    },
                ],
            ],
            [
                'base/e2e-jest.json',
                [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'failed',
                        assertionResults: [{ fullName: 'bad', status: 'failed', duration: 2 }],
                    },
                ],
            ],
        ],
        headTests: [
            [
                'head/e2e-jest.json',
                [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'failed',
                        assertionResults: [{ fullName: 'bad', status: 'failed', duration: 2 }],
                    },
                ],
            ],
            [
                'head/unit-jest.json',
                [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'passed',
                        assertionResults: [{ fullName: 'ok', status: 'passed', duration: 1 }],
                    },
                ],
            ],
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(swappedData, ['test-results', 'gates'])), swappedData);
    assert.equal(r.ok, true);
    assert.deepEqual(fails(r), []);
    const testRows = r.model.outcomes.rows.filter((row) => row.kind === 'test-results');
    assert.equal(testRows.length, 2);
    assert.equal(testRows[0].before.sourcePath, 'base/unit-jest.json');
    assert.equal(testRows[0].after.sourcePath, 'head/unit-jest.json');
    assert.equal(testRows[0].change, 'unchanged');
    assert.equal(testRows[1].before.sourcePath, 'base/e2e-jest.json');
    assert.equal(testRows[1].after.sourcePath, 'head/e2e-jest.json');
    assert.equal(testRows[1].change, 'unchanged');

    const gateRows = r.model.outcomes.rows.filter((row) => row.kind === 'gates');
    assert.equal(gateRows.length, 2);
    assert.equal(gateRows[0].before.sourcePath, 'base/alpha.json');
    assert.equal(gateRows[0].after.sourcePath, 'head/alpha.json');
    assert.equal(gateRows[0].before.state, 'pass');
    assert.equal(gateRows[0].after.state, 'pass');
    assert.equal(gateRows[0].change, 'unchanged');
    assert.equal(gateRows[1].before.sourcePath, 'base/beta.json');
    assert.equal(gateRows[1].after.sourcePath, 'head/beta.json');
    assert.equal(gateRows[1].before.state, 'fail');
    assert.equal(gateRows[1].after.state, 'fail');
    assert.equal(gateRows[1].change, 'unchanged');

    // Genuine pass -> fail regression within a paired suite still reports 'regressed'.
    const regressedData = outcomeMultiSourceData({
        baseGates: [
            ['base/alpha.json', [{ id: 'smoke', label: 'Smoke', passed: true }]],
            ['base/beta.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
        ],
        headGates: [
            ['head/beta.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
            ['head/alpha.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
        ],
    });
    const reg = resolveReport(parseReportFile(outcomesOnlyYaml(regressedData, ['gates'])), regressedData);
    assert.equal(reg.ok, true);
    assert.deepEqual(
        reg.model.outcomes.rows.map((row) => [row.before.sourcePath, row.after.sourcePath, row.change]),
        [
            ['base/alpha.json', 'head/alpha.json', 'regressed'],
            ['base/beta.json', 'head/beta.json', 'unchanged'],
        ],
    );
});

test('checkReport fails when duplicate outcome ids share a suite key or cannot be matched across sides', () => {
    const sameBasenameData = outcomeMultiSourceData({
        baseGates: [
            ['dir1/gates.json', [{ id: 'smoke', passed: true }]],
            ['dir2/gates.json', [{ id: 'smoke', passed: false }]],
        ],
        headGates: [['head/gates.json', [{ id: 'smoke', passed: true }]]],
    });
    const r1 = resolveReport(parseReportFile(outcomesOnlyYaml(sameBasenameData, ['gates'])), sameBasenameData);
    assert.equal(r1.ok, false);
    assert.ok(
        fails(r1).some((m) => m.includes('smoke') && m.includes('dir1/gates.json') && m.includes('dir2/gates.json')),
        fails(r1).join('\n'),
    );

    const unmatchedSuiteKeysData = outcomeMultiSourceData({
        baseGates: [
            ['base-alpha.json', [{ id: 'smoke', passed: true }]],
            ['base-beta.json', [{ id: 'smoke', passed: false }]],
        ],
        headGates: [
            ['head-beta.json', [{ id: 'smoke', passed: false }]],
            ['head-alpha.json', [{ id: 'smoke', passed: true }]],
        ],
    });
    const r2 = resolveReport(
        parseReportFile(outcomesOnlyYaml(unmatchedSuiteKeysData, ['gates'])),
        unmatchedSuiteKeysData,
    );
    assert.equal(r2.ok, false);
    assert.ok(
        fails(r2).some(
            (m) =>
                m.includes('smoke') &&
                m.includes('base-alpha.json') &&
                m.includes('base-beta.json') &&
                m.includes('head-beta.json') &&
                m.includes('head-alpha.json'),
        ),
        fails(r2).join('\n'),
    );

    const dupSuiteData = outcomeMultiSourceData({
        baseGates: [],
        headGates: [],
        baseTests: [
            [
                'dir1/jest.json',
                [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'passed',
                        assertionResults: [{ fullName: 'ok', status: 'passed', duration: 1 }],
                    },
                ],
            ],
            [
                'dir2/jest.json',
                [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'failed',
                        assertionResults: [{ fullName: 'bad', status: 'failed', duration: 1 }],
                    },
                ],
            ],
        ],
        headTests: [
            [
                'head/jest.json',
                [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'passed',
                        assertionResults: [{ fullName: 'ok', status: 'passed', duration: 1 }],
                    },
                ],
            ],
        ],
    });
    const r3 = resolveReport(parseReportFile(outcomesOnlyYaml(dupSuiteData, ['test-results'])), dupSuiteData);
    assert.equal(r3.ok, false);
    assert.ok(
        fails(r3).some(
            (m) => m.includes('tests/worker.test.ts') && m.includes('dir1/jest.json') && m.includes('dir2/jest.json'),
        ),
        fails(r3).join('\n'),
    );
});

test('outcomes grid does not pair a single id across two distinct suites that exist on both sides', async () => {
    const crossSuiteData = outcomeMultiSourceData({
        baseGates: [
            ['base/alpha.json', [{ id: 'smoke', label: 'Smoke', passed: true }]],
            ['base/beta.json', [{ id: 'other', label: 'Other', passed: true }]],
        ],
        headGates: [
            ['head/alpha.json', [{ id: 'other', label: 'Other', passed: true }]],
            ['head/beta.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(crossSuiteData, ['gates'])), crossSuiteData);
    assert.equal(r.ok, true);
    assert.deepEqual(fails(r), []);
    assert.equal(
        r.model.outcomes.rows.some((row) => row.change === 'regressed'),
        false,
    );

    const smokeRows = r.model.outcomes.rows.filter((row) => row.id === 'smoke');
    assert.equal(smokeRows.length, 2);
    assert.equal(smokeRows[0].before.sourcePath, 'base/alpha.json');
    assert.equal(smokeRows[0].before.state, 'pass');
    assert.equal(smokeRows[0].after.state, 'not-measured');
    assert.equal(smokeRows[0].change, 'not-measured');
    assert.equal(smokeRows[1].before.state, 'not-measured');
    assert.equal(smokeRows[1].after.sourcePath, 'head/beta.json');
    assert.equal(smokeRows[1].after.state, 'fail');
    assert.equal(smokeRows[1].change, 'not-measured');

    const { page } = await renderReportPages(r.model);
    assert.equal(page.includes('outcome-row regressed'), false);
    assert.equal(page.includes('outcome-state fault'), false);
    assert.equal(page.includes('outcome-change fault'), false);

    // Filtering to featured gate id still keeps alpha and beta separate using all suite keys on each side.
    const featuredYaml = `${outcomesOnlyYaml(crossSuiteData, ['gates'])}  gates: [smoke]\n`;
    const rFeatured = resolveReport(parseReportFile(featuredYaml), crossSuiteData);
    assert.equal(rFeatured.ok, true);
    assert.equal(
        rFeatured.model.outcomes.rows.some((row) => row.change === 'regressed'),
        false,
    );
    assert.equal(rFeatured.model.outcomes.rows.length, 2);
});

test('outcomes grid still pairs a single-file rename and reports a genuine pass-to-fail regression', () => {
    const renameData = outcomeMultiSourceData({
        baseGates: [['before-gates.json', [{ id: 'smoke', label: 'Smoke', passed: true }]]],
        headGates: [['after-gates.json', [{ id: 'smoke', label: 'Smoke', passed: false }]]],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(renameData, ['gates'])), renameData);
    assert.equal(r.ok, true);
    assert.deepEqual(fails(r), []);
    assert.equal(r.model.outcomes.rows.length, 1);
    assert.equal(r.model.outcomes.rows[0].before.sourcePath, 'before-gates.json');
    assert.equal(r.model.outcomes.rows[0].after.sourcePath, 'after-gates.json');
    assert.equal(r.model.outcomes.rows[0].before.state, 'pass');
    assert.equal(r.model.outcomes.rows[0].after.state, 'fail');
    assert.equal(r.model.outcomes.rows[0].change, 'regressed');
});

test('outcomes grid does not pair retired and added suites across multi-file sides', async () => {
    const retiredAndAddedData = outcomeMultiSourceData({
        baseGates: [
            ['alpha.json', [{ id: 'smoke', label: 'Smoke', passed: true }]],
            ['stable.json', [{ id: 'stable', label: 'Stable', passed: true }]],
        ],
        headGates: [
            ['beta.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
            ['stable.json', [{ id: 'stable', label: 'Stable', passed: true }]],
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(retiredAndAddedData, ['gates'])), retiredAndAddedData);
    assert.equal(r.ok, true);
    assert.deepEqual(fails(r), []);
    assert.equal(
        r.model.outcomes.rows.some((row) => row.change === 'regressed'),
        false,
    );

    const smokeRows = r.model.outcomes.rows.filter((row) => row.id === 'smoke');
    assert.equal(smokeRows.length, 2);
    assert.equal(smokeRows[0].before.sourcePath, 'alpha.json');
    assert.equal(smokeRows[0].before.state, 'pass');
    assert.equal(smokeRows[0].after.state, 'not-measured');
    assert.equal(smokeRows[0].change, 'not-measured');
    assert.equal(smokeRows[1].before.state, 'not-measured');
    assert.equal(smokeRows[1].after.sourcePath, 'beta.json');
    assert.equal(smokeRows[1].after.state, 'fail');
    assert.equal(smokeRows[1].change, 'not-measured');

    const stableRow = r.model.outcomes.rows.find((row) => row.id === 'stable');
    assert.ok(stableRow);
    assert.equal(stableRow.before.sourcePath, 'stable.json');
    assert.equal(stableRow.after.sourcePath, 'stable.json');
    assert.equal(stableRow.change, 'unchanged');

    const { page } = await renderReportPages(r.model);
    assert.equal(page.includes('outcome-row regressed'), false);
    assert.equal(page.includes('outcome-state fault'), false);
    assert.equal(page.includes('outcome-change fault'), false);
});

test('outcomes grid does not pair all-renamed multi-file sides when ids sit in opposite files', async () => {
    const allRenamedData = outcomeMultiSourceData({
        baseGates: [
            ['base-alpha.json', [{ id: 'smoke', label: 'Smoke', passed: true }]],
            ['base-beta.json', [{ id: 'other', label: 'Other', passed: true }]],
        ],
        headGates: [
            ['head-alpha.json', [{ id: 'other', label: 'Other', passed: true }]],
            ['head-beta.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(allRenamedData, ['gates'])), allRenamedData);
    assert.equal(r.ok, true);
    assert.deepEqual(fails(r), []);
    assert.equal(
        r.model.outcomes.rows.some((row) => row.change === 'regressed'),
        false,
    );

    const smokeRows = r.model.outcomes.rows.filter((row) => row.id === 'smoke');
    assert.equal(smokeRows.length, 2);
    assert.equal(smokeRows[0].before.sourcePath, 'base-alpha.json');
    assert.equal(smokeRows[0].before.state, 'pass');
    assert.equal(smokeRows[0].after.state, 'not-measured');
    assert.equal(smokeRows[0].change, 'not-measured');
    assert.equal(smokeRows[1].before.state, 'not-measured');
    assert.equal(smokeRows[1].after.sourcePath, 'head-beta.json');
    assert.equal(smokeRows[1].after.state, 'fail');
    assert.equal(smokeRows[1].change, 'not-measured');

    const { page } = await renderReportPages(r.model);
    assert.equal(page.includes('outcome-row regressed'), false);
    assert.equal(page.includes('outcome-state fault'), false);
    assert.equal(page.includes('outcome-change fault'), false);
});

test('outcomes grid still pairs a 1-to-2 split and reports a genuine pass-to-fail regression', () => {
    const splitData = outcomeMultiSourceData({
        baseGates: [
            [
                'gates-base-1.json',
                [
                    { id: 'smoke', label: 'Smoke', passed: true },
                    { id: 'lint', label: 'Lint', passed: true },
                ],
            ],
        ],
        headGates: [
            ['gates-head-1.json', [{ id: 'smoke', label: 'Smoke', passed: false }]],
            ['gates-head-2.json', [{ id: 'lint', label: 'Lint', passed: true }]],
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(splitData, ['gates'])), splitData);
    assert.equal(r.ok, true);
    assert.deepEqual(fails(r), []);
    assert.equal(r.model.outcomes.rows.length, 2);

    const byId = new Map(r.model.outcomes.rows.map((row) => [row.id, row]));
    assert.equal(byId.get('smoke').before.sourcePath, 'gates-base-1.json');
    assert.equal(byId.get('smoke').after.sourcePath, 'gates-head-1.json');
    assert.equal(byId.get('smoke').before.state, 'pass');
    assert.equal(byId.get('smoke').after.state, 'fail');
    assert.equal(byId.get('smoke').change, 'regressed');

    assert.equal(byId.get('lint').before.sourcePath, 'gates-base-1.json');
    assert.equal(byId.get('lint').after.sourcePath, 'gates-head-2.json');
    assert.equal(byId.get('lint').before.state, 'pass');
    assert.equal(byId.get('lint').after.state, 'pass');
    assert.equal(byId.get('lint').change, 'unchanged');
});

test('outcomes grid attributes missing gates files per suite and keeps unestablished missing files as side context', async (t) => {
    const os = require('node:os');
    const crypto = require('node:crypto');
    const { loadCliBundleInputs } = require('../dist/cli/inputs');
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-outcomes-missing-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'base'), { recursive: true });
    fs.mkdirSync(path.join(root, 'head'), { recursive: true });

    const data = reportFixture();
    const baseRev = data.review.base.revision || 'Before';
    const headRev = data.review.head.revision || 'After';

    const baseCore = JSON.stringify({
        schemaVersion: 1,
        gates: [
            { id: 'smoke', label: 'Smoke', passed: true },
            { id: 'lint', label: 'Lint', passed: true },
        ],
    });
    const baseBroken = JSON.stringify({
        schemaVersion: 1,
        gates: [{ id: 'e2e', label: 'E2E', passed: true }],
    });
    const headCore = JSON.stringify({
        schemaVersion: 1,
        gates: [{ id: 'smoke', label: 'Smoke', passed: true }],
    });
    fs.writeFileSync(path.join(root, 'base', 'core.json'), baseCore);
    fs.writeFileSync(path.join(root, 'base', 'broken.json'), baseBroken);
    fs.writeFileSync(path.join(root, 'head', 'core.json'), headCore);

    const baseManifest = path.join(root, 'base-inputs.json');
    fs.writeFileSync(
        baseManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseRev,
            inputs: [
                { kind: 'gates', path: 'base/core.json', sha256: sha(baseCore) },
                { kind: 'gates', path: 'base/broken.json', sha256: sha(baseBroken) },
            ],
        }),
    );
    const headManifest = path.join(root, 'head-inputs.json');
    fs.writeFileSync(
        headManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: headRev,
            inputs: [
                { kind: 'gates', path: 'head/core.json', sha256: sha(headCore) },
                { kind: 'gates', path: 'head/broken.json', sha256: '0'.repeat(64) },
                { kind: 'gates', path: 'head/unrelated.json', sha256: '0'.repeat(64) },
            ],
        }),
    );

    const loaded = loadCliBundleInputs({
        inputsPath: headManifest,
        inputsBasePath: baseManifest,
        baseContext: { headRevision: baseRev, revisionSide: 'base' },
        headContext: { headRevision: headRev, revisionSide: 'head' },
        allowRevisionMismatch: false,
    });
    attachMeasuredInputs(data, loaded.measured);
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(data, ['gates'])), data);
    assert.equal(r.ok, true);

    const byId = new Map(r.model.outcomes.rows.map((row) => [row.id, row]));
    assert.equal(byId.get('smoke').change, 'unchanged');

    assert.equal(byId.get('lint').after.state, 'not-measured');
    assert.equal(byId.get('lint').after.sourcePath, 'head/core.json');
    assert.equal(byId.get('lint').after.missingReason, 'not listed in gates');

    assert.equal(byId.get('e2e').after.state, 'not-measured');
    assert.equal(byId.get('e2e').after.sourcePath, 'head/broken.json');
    assert.match(byId.get('e2e').after.missingReason, /^Missing input: head\/broken\.json/);
    assert.equal(byId.get('e2e').after.missingReason.includes('unrelated.json'), false);

    assert.deepEqual(
        r.model.outcomes.missingInputs.map((m) => [m.side, m.kind, m.sourcePath]),
        [['head', 'gates', 'head/unrelated.json']],
    );
    assert.match(r.model.outcomes.missingInputs[0].reason, /^Missing input: head\/unrelated\.json/);

    const { page } = await renderReportPages(r.model);
    assert.match(page, /class="outcome-missing"[\s\S]*head\/unrelated\.json/);
    assert.match(renderReportText(r.model), /! after gates source=head\/unrelated\.json/);
});

const gatesBody = (gate) => JSON.stringify({ schemaVersion: 1, gates: [gate] });
const testsBody = (name, status) =>
    JSON.stringify({
        success: status === 'passed',
        testResults: [{ name, status, assertionResults: [{ fullName: name, status, duration: 1 }] }],
    });

/** Writes each side's inputs manifest beside its files and loads them the way `archlens-report --inputs` does. */
function suiteSides(t, { baseInputs, headInputs }) {
    const os = require('node:os');
    const crypto = require('node:crypto');
    const { loadCliBundleInputs } = require('../dist/cli/inputs');
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-suite-ids-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const data = reportFixture();
    const revisions = { base: data.review.base.revision || 'Before', head: data.review.head.revision || 'After' };
    const writeManifest = (side, inputs) => {
        const entries = inputs.map(({ path: rel, kind = 'gates', suite, body, missing }) => {
            if (!missing) {
                fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
                fs.writeFileSync(path.join(root, rel), body);
            }
            return {
                kind,
                path: rel,
                sha256: missing ? '0'.repeat(64) : sha(Buffer.from(body)),
                ...(suite ? { suite } : {}),
            };
        });
        const file = path.join(root, `${side}-inputs.json`);
        fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, revision: revisions[side], inputs: entries }));
        return file;
    };
    const loaded = loadCliBundleInputs({
        inputsPath: writeManifest('head', headInputs),
        inputsBasePath: writeManifest('base', baseInputs),
        baseContext: { headRevision: revisions.base, revisionSide: 'base' },
        headContext: { headRevision: revisions.head, revisionSide: 'head' },
        allowRevisionMismatch: false,
    });
    attachMeasuredInputs(data, loaded.measured);
    return data;
}

test('explicit suite ids pair gates and test results across renamed files on multi-file sides', (t) => {
    const data = suiteSides(t, {
        baseInputs: [
            { path: 'base/alpha.json', suite: 'smoke', body: gatesBody({ id: 'smoke', label: 'Smoke', passed: true }) },
            { path: 'base/beta.json', suite: 'lint', body: gatesBody({ id: 'lint', label: 'Lint', passed: true }) },
            {
                path: 'base/unit-before.json',
                kind: 'test-results',
                suite: 'unit',
                body: testsBody('tests/unit.test.ts', 'passed'),
            },
        ],
        headInputs: [
            { path: 'head/gamma.json', suite: 'lint', body: gatesBody({ id: 'lint', label: 'Lint', passed: true }) },
            {
                path: 'head/delta.json',
                suite: 'smoke',
                body: gatesBody({ id: 'smoke', label: 'Smoke', passed: false }),
            },
            {
                path: 'head/unit-after.json',
                kind: 'test-results',
                suite: 'unit',
                body: testsBody('tests/unit.test.ts', 'failed'),
            },
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(data, ['gates', 'test-results'])), data);
    assert.deepEqual(fails(r), []);

    const rows = new Map(r.model.outcomes.rows.map((row) => [row.id, row]));
    assert.equal(rows.get('smoke').before.sourcePath, 'base/alpha.json');
    assert.equal(rows.get('smoke').after.sourcePath, 'head/delta.json');
    assert.equal(rows.get('smoke').change, 'regressed');
    assert.equal(rows.get('lint').before.sourcePath, 'base/beta.json');
    assert.equal(rows.get('lint').after.sourcePath, 'head/gamma.json');
    assert.equal(rows.get('lint').change, 'unchanged');
    assert.equal(rows.get('tests/unit.test.ts').before.sourcePath, 'base/unit-before.json');
    assert.equal(rows.get('tests/unit.test.ts').after.sourcePath, 'head/unit-after.json');
    assert.equal(rows.get('tests/unit.test.ts').change, 'regressed');
});

test('an explicit suite id on one side only fails the outcome check and names both sources', (t) => {
    const data = suiteSides(t, {
        baseInputs: [
            { path: 'base/core.json', suite: 'smoke', body: gatesBody({ id: 'smoke', label: 'Smoke', passed: true }) },
        ],
        headInputs: [{ path: 'head/core.json', body: gatesBody({ id: 'smoke', label: 'Smoke', passed: false }) }],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(data, ['gates'])), data);
    assert.deepEqual(fails(r), [
        'outcomes: gates inputs set "suite" at base (base/core.json (suite "smoke")) but not at head (head/core.json); set "suite" on every gates input on both sides, or on neither',
    ]);
});

test('a checks input entry accepts its suite id, which validateConnectorResult keeps', () => {
    const { validateConnectorResult } = require('../dist/connectors/validate');
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'connector-result.json'), 'utf8'));
    const input = { kind: 'gates', path: 'ci/gates.json', suite: 'smoke', presence: 'present', schema: 'accepted' };
    const res = validateConnectorResult({ ...fixture, checks: { ...fixture.checks, inputs: [input] } });
    assert.equal(res.checks.inputs[0].suite, 'smoke');
});

test('a jest-json input shares the test-results suite bucket, so mixing it with a suite-less test-results input is rejected', () => {
    const { validateInputsManifest } = require('../dist/connectors/validate');
    const entry = (overrides) => ({ kind: 'test-results', path: 't.json', sha256: 'a'.repeat(64), ...overrides });
    assert.throws(
        () =>
            validateInputsManifest({
                schemaVersion: 1,
                inputs: [entry({ suite: 'unit' }), entry({ kind: 'jest-json', path: 'j.json' })],
            }),
        /test-results inputs must all set "suite" or none in one manifest: 1 of 2 lack it/,
    );
});

test('explicit suite ids pair by suite and gate id, and a suite present on one side only is a one-sided row', (t) => {
    const data = suiteSides(t, {
        baseInputs: [
            {
                path: 'base/primary.json',
                suite: 'primary',
                body: gatesBody({ id: 'smoke', label: 'Smoke', passed: true }),
            },
            {
                path: 'base/retired.json',
                suite: 'retired',
                body: gatesBody({ id: 'smoke', label: 'Smoke', passed: true }),
            },
        ],
        headInputs: [
            {
                path: 'head/primary.json',
                suite: 'primary',
                body: gatesBody({ id: 'smoke', label: 'Smoke', passed: false }),
            },
            { path: 'head/new.json', suite: 'new', body: gatesBody({ id: 'smoke', label: 'Smoke', passed: true }) },
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(data, ['gates'])), data);
    assert.deepEqual(fails(r), []);

    const smokeRows = r.model.outcomes.rows.filter((row) => row.id === 'smoke');
    assert.equal(smokeRows.length, 3);
    const paired = smokeRows.find((row) => row.before?.sourcePath === 'base/primary.json');
    assert.equal(paired.after.sourcePath, 'head/primary.json');
    assert.equal(paired.change, 'regressed');
    const retired = smokeRows.find((row) => row.before?.sourcePath === 'base/retired.json');
    assert.equal(retired.after.missingReason, 'no input for suite retired');
    assert.equal(retired.after.revisionDetail, 'no input for suite retired');
    assert.equal(retired.after.sourcePath, undefined);
    const added = smokeRows.find((row) => row.after?.sourcePath === 'head/new.json');
    assert.equal(added.before.missingReason, 'no input for suite new');
    assert.equal(added.before.sourcePath, undefined);
});

test('a missing gates file that shares a basename with a loaded one stays at side level', (t) => {
    const data = suiteSides(t, {
        baseInputs: [{ path: 'base/core.json', body: gatesBody({ id: 'smoke', label: 'Smoke', passed: true }) }],
        headInputs: [
            { path: 'head/primary/core.json', body: gatesBody({ id: 'lint', label: 'Lint', passed: true }) },
            {
                path: 'head/other/core.json',
                missing: true,
                body: gatesBody({ id: 'smoke', label: 'Smoke', passed: true }),
            },
        ],
    });
    const r = resolveReport(parseReportFile(outcomesOnlyYaml(data, ['gates'])), data);
    assert.deepEqual(fails(r), []);

    const smoke = r.model.outcomes.rows.find((row) => row.id === 'smoke');
    assert.equal(smoke.after.missingReason, 'not listed in gates');
    assert.deepEqual(
        r.model.outcomes.missingInputs.map((m) => [m.side, m.kind, m.sourcePath]),
        [['head', 'gates', 'head/other/core.json']],
    );
});

test('the inputs manifest rejects suite ids that are duplicated, mixed within a kind, malformed, or on other kinds', () => {
    const { validateInputsManifest } = require('../dist/connectors/validate');
    const entry = (overrides) => ({ kind: 'gates', path: 'g.json', sha256: 'a'.repeat(64), ...overrides });
    const manifest = (inputs) => ({ schemaVersion: 1, inputs });

    assert.throws(
        () => validateInputsManifest(manifest([entry({ suite: 'a' }), entry({ path: 'h.json', suite: 'a' })])),
        /duplicate gates suite "a" in one manifest: g\.json and h\.json/,
    );
    assert.throws(
        () => validateInputsManifest(manifest([entry({ suite: 'a' }), entry({ path: 'h.json' })])),
        /gates inputs must all set "suite" or none in one manifest: 1 of 2 lack it/,
    );
    assert.throws(() => validateInputsManifest(manifest([entry({ suite: 'has space' })])), /suite must match/);
    assert.throws(
        () => validateInputsManifest(manifest([entry({ kind: 'trace-spans', suite: 'a' })])),
        /suite is only supported for gates and test-results inputs, not trace-spans/,
    );
});

const textLangBase = {
    'app.py': 'def run(x):\n    return x\n',
    'main.go': 'package main\n\nfunc Run() int {\n\treturn 1\n}\n',
    'worker.rb': 'def run\n  1\nend\n',
    'query.sql': 'select 1;\n',
    'Svc.java': 'class Svc {\n    int run() {\n        return 1;\n    }\n}\n',
    'ci.yaml': 'build:\n  script: make\n',
};
const textLangHead = {
    ...textLangBase,
    'app.py': 'def run(x):\n    return x + 1\n\n\ndef extra():\n    return 0\n',
    'main.go': 'package main\n\nfunc Run() int {\n\treturn 2\n}\n',
    'worker.rb': 'def run\n  2\nend\n',
    'query.sql': 'select 2;\n',
    'Svc.java': 'class Svc {\n    int run() {\n        return 2;\n    }\n}\n',
    'ci.yaml': 'build:\n  script: make\n\nintegration:\n  script: make it\n',
    'new.py': 'def fresh():\n    return 1\n',
};
const textLangData = buildViews(snapshotFromText(textLangBase, 'Before'), snapshotFromText(textLangHead, 'After'), {});
const textLangYaml = (marker, anchor) => `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${textLangData.review.fingerprint}
title: Text languages
lead: Six languages.
lanes:
  - { id: svc, label: Service, caption: authored, anchor: { at: head, file: main.go, lines: "3", quote: "func Run" } }
pictures:
  - id: after
    side: head
    title: After
    boxes:
      - id: box
        lane: svc
        title: a box
        marker: ${marker}
        panel: A box.
        anchors:
          - ${anchor}
`;
const textLangFails = (text) => fails(resolveReport(parseReportFile(text), textLangData));

test('line anchors with quotes check in Python, Go, Java and YAML files, and a wrong quote fails', () => {
    for (const [file, lines, quote] of [
        ['app.py', '2', 'x + 1'],
        ['main.go', '4', 'return 2'],
        ['Svc.java', '3', 'return 2'],
        ['ci.yaml', '4-5', 'integration'],
    ])
        assert.deepEqual(
            textLangFails(
                textLangYaml('modified', `{ at: head, file: ${file}, lines: "${lines}", quote: "${quote}" }`),
            ),
            [],
            file,
        );
    assert.match(
        textLangFails(textLangYaml('modified', '{ at: head, file: app.py, lines: "2", quote: "x + 2" }')).join('\n'),
        /is not in/,
    );
});

test('in a Python file, an unchanged line cannot be modified and new lines of an old file cannot be added', () => {
    assert.match(
        textLangFails(textLangYaml('modified', '{ at: head, file: app.py, lines: "1", quote: "def run" }')).join('\n'),
        /modified/,
    );
    assert.match(
        textLangFails(textLangYaml('added', '{ at: head, file: app.py, lines: "5-6", quote: "def extra" }')).join('\n'),
        /use modified/,
    );
    assert.deepEqual(
        textLangFails(textLangYaml('added', '{ at: head, file: new.py, lines: "1", quote: "def fresh" }')),
        [],
    );
});

test('facts print changed line ranges per file, and name authored lanes when no code file exists', () => {
    const text = renderFactsText(
        reportFacts({
            ...textLangData,
            artifacts: [...textLangData.artifacts, { path: 'binary.py', status: 'added', category: 'binary' }],
        }),
    );
    assert.match(text, / {2}binary \(1\)\n {4}A binary\.py /);
    assert.match(text, /M ci\.yaml .*\n {6}head lines 3-5\n/);
    assert.match(text, /M app\.py .*\n {6}head lines 2-6\n {6}base lines 2\n/);
    for (const [category, support] of [
        ['python', 'Python: call arrows are checked syntactically'],
        ['go', 'Go: symbol anchors are name-only; call arrows are not checked'],
        ['ruby', 'Ruby: symbol anchors are name-only; call arrows are not checked'],
        ['java', 'Java: symbol and call facts are not collected'],
        ['sql', 'SQL: symbol and call facts are not collected'],
    ]) {
        assert.match(text, new RegExp(`  ${category} \\(`));
        assert.equal(text.split(support).length - 1, 1);
    }
    assert.match(text, /no TypeScript or JavaScript at head: lanes are authored lanes/);
    assert.equal(text.includes('no entry point found'), false);
});

test('facts only hints at nested tsconfigs for changed TypeScript files outside the root project', () => {
    const makeData = (include) => {
        const before = {
            'tsconfig.json': JSON.stringify({ include }),
            'src/main.ts': 'export const root = 1;\n',
            'packages/app/tsconfig.json': '{}',
            'packages/app/src/app.ts': 'export const app = "before";\n',
        };
        const after = { ...before, 'packages/app/src/app.ts': 'export const app = "after";\n' };
        return buildViews(snapshotFromText(before, 'Before'), snapshotFromText(after, 'After'), {});
    };
    const outside = renderFactsText(reportFacts(makeData(['src/**/*'])));
    const inside = renderFactsText(reportFacts(makeData(['**/*.ts'])));

    assert.match(
        outside,
        /outside root tsconfig\.json project selection; relevant nested tsconfig\(s\): packages\/app\/tsconfig\.json/,
    );
    assert.doesNotMatch(inside, /relevant nested tsconfig/);
});

test('Python, Go and Java file diffs get highlight.js keyword tokens', async () => {
    const { model } = resolveReport(
        parseReportFile(textLangYaml('modified', '{ at: head, file: app.py, lines: "2", quote: "x + 1" }')),
        textLangData,
    );
    const { diffs } = await renderReportPages(model);
    for (const [file, token] of [
        ['app.py', 'def'],
        ['main.go', 'func'],
        ['Svc.java', 'class'],
    ])
        assert.match(
            diffs.slice(diffs.indexOf(`id="${file}"`)),
            new RegExp(`<span class="hljs-keyword">${token}</span>`),
            file,
        );
});
