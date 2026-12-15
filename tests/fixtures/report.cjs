const { parseGates } = require('../../dist/connectors/gates');
const { parseTestResults } = require('../../dist/connectors/test-results');
const { parseTraceSpans } = require('../../dist/connectors/trace-spans');
const { attachMeasuredInputs } = require('../../dist/review/assemble');
const { buildViews, snapshotFromText } = require('../../dist/review/build');

const config = { execution: { entries: [{ file: 'main.ts', kind: 'browser-main', label: 'Main', mode: 'app' }] } };
const before = {
    'main.ts': `import { paint } from './paint';
export function start() {
    return paint(1);
}
start();
`,
    'paint.ts': `export function paint(n: number) {
    return n + 1;
}
`,
    'notes.md': 'one\n',
};
const after = {
    'main.ts': `import { paint } from './paint';
export function start() {
    const w = new Worker(new URL('./draw.worker.ts', import.meta.url));
    w.postMessage({ n: 1 });
    return 0;
}
start();
`,
    'draw.worker.ts': `import { paint } from './paint';
export function onFrame(n: number) {
    return paint(n);
}
self.onmessage = (event) => {
    onFrame(event.data.n);
};
`,
    'paint.ts': before['paint.ts'],
    'notes.md': 'one\ntwo\n',
};

/** A page that drew on its own thread at base and hands drawing to a worker at head; `extra` adds [base, head] files. */
function reportFixture(extra = {}) {
    const side = (i) => Object.fromEntries(Object.entries(extra).map(([file, texts]) => [file, texts[i]]));
    return buildViews(
        snapshotFromText({ ...before, ...side(0) }, 'Before'),
        snapshotFromText({ ...after, ...side(1) }, 'After'),
        config,
    );
}

const reportYaml = (data) => `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${data.review.fingerprint}
title: Drawing moves to a worker
lead: The page starts a worker and posts it the frame number.
terms:
  - { term: Web Worker, text: a separate JS thread }
lanes:
  - { id: page, label: Page, caption: UI thread, context: main, anchor: { at: head, file: main.ts, lines: "2" } }
  - { id: worker, label: Worker, context: draw.worker, anchor: { at: head, file: main.ts, lines: "3", quote: "new Worker(" } }
  - { id: screen, label: Screen, caption: pixels on the display, anchor: { at: head, file: paint.ts, lines: "1" } }
pictures:
  - id: before
    side: base
    title: Before
    empty: no worker in this build
    boxes:
      - id: paint
        lane: page
        title: paint on the page
        marker: moved
        moved: { from: page, to: worker }
        panel: Painting ran on the page.
        anchors:
          - { at: base, file: main.ts, lines: "3", quote: "paint(1)" }
          - { at: head, file: draw.worker.ts, lines: "3" }
  - id: after
    side: head
    title: After
    boxes:
      - id: start
        lane: page
        row: 0
        title: start() spawns the worker
        marker: modified
        anchors: [{ at: head, symbol: start, lines: "3-4" }]
      - id: helper
        lane: page
        row: 1
        title: paint stays importable
        anchors: [{ at: head, file: main.ts, lines: "1" }]
      - id: frame
        lane: worker
        title: onFrame
        marker: added
        panel: The worker paints each frame.
        anchors: [{ at: head, symbol: onFrame }]
    arrows:
      - id: post
        from: start
        to: frame
        kind: message
        message: m1
        marker: added
        label: [frame number]
      - id: keep
        from: start
        to: helper
        kind: call
        anchors: [{ at: head, file: main.ts, lines: "1" }]
also:
  notes.md: docs
`;

function tracePairDocuments() {
    const baseTrace = {
        displayTimeUnit: 'ms',
        metadata: { command: 'synthetic-bench --base' },
        traceEvents: [
            { ph: 'M', pid: 1, name: 'process_name', args: { name: 'app' } },
            { ph: 'M', pid: 1, tid: 1, name: 'thread_name', args: { name: 'main' } },
            {
                ph: 'X',
                pid: 1,
                tid: 1,
                name: 'frame-setup',
                ts: 1000,
                dur: 2500,
                args: { file: 'main.ts', line: 3 },
            },
            {
                ph: 'X',
                pid: 1,
                tid: 1,
                name: 'paint',
                ts: 4000,
                dur: 12000,
                args: { unmeasured: true, resolutionUs: 500, file: 'paint.ts', line: 1 },
            },
            {
                ph: 'i',
                pid: 1,
                tid: 1,
                name: 'frame-reset',
                ts: 3700,
                s: 't',
                args: { file: 'main.ts', line: 3 },
            },
        ],
    };
    const headTrace = {
        displayTimeUnit: 'ms',
        metadata: { command: 'synthetic-bench --head' },
        traceEvents: [
            { ph: 'M', pid: 1, name: 'process_name', args: { name: 'app' } },
            { ph: 'M', pid: 1, tid: 1, name: 'thread_name', args: { name: 'main' } },
            { ph: 'M', pid: 1, tid: 2, name: 'thread_name', args: { name: 'draw.worker' } },
            {
                ph: 'X',
                pid: 1,
                tid: 1,
                name: 'postMessage',
                ts: 2000,
                dur: 50,
                args: { file: 'main.ts', line: 4 },
            },
            {
                ph: 'X',
                pid: 1,
                tid: 1,
                name: 'idle',
                ts: 2060,
                dur: 20,
                args: { file: 'main.ts', line: 4 },
            },
            {
                ph: 'X',
                pid: 1,
                tid: 2,
                name: 'onFrame',
                ts: 2500,
                dur: 6000,
                args: { file: 'draw.worker.ts', line: 2 },
            },
            {
                ph: 'i',
                pid: 1,
                tid: 2,
                name: 'buffer-reset',
                ts: 2500,
                s: 't',
                args: { file: 'draw.worker.ts', line: 5 },
            },
        ],
    };
    return { baseTrace, headTrace };
}

/** Synthetic report fixture with a paired Trace Event capture attached on base and head. */
function reportWithTimingsFixture(opts = {}) {
    const data = reportFixture(opts.extra);
    const { baseTrace, headTrace } = tracePairDocuments();
    const baseRev = opts.baseRevision ?? 'Before';
    const headRev = opts.headRevision ?? 'After';
    const baseSpans =
        opts.omitBase === true
            ? undefined
            : parseTraceSpans(
                  {
                      raw: JSON.stringify(opts.baseTrace ?? baseTrace),
                      sourcePath: 'traces/base-run.json',
                      revision: baseRev,
                  },
                  {
                      headRevision: data.review.base.revision || 'Before',
                      revisionSide: 'base',
                      allowRevisionMismatch: opts.allowRevisionMismatch,
                      capturedFiles: data.review.sources.base,
                  },
              );
    const headSpans =
        opts.omitHead === true
            ? undefined
            : parseTraceSpans(
                  {
                      raw: JSON.stringify(opts.headTrace ?? headTrace),
                      sourcePath: 'traces/head-run.json',
                      revision: headRev,
                  },
                  {
                      headRevision: data.review.head.revision || 'After',
                      revisionSide: 'head',
                      allowRevisionMismatch: opts.allowRevisionMismatch,
                      capturedFiles: data.review.sources.head,
                  },
              );
    attachMeasuredInputs(data, {
        spans: {
            ...(baseSpans ? { base: baseSpans } : {}),
            ...(headSpans ? { head: headSpans } : {}),
        },
    });
    return data;
}

const reportWithTimingsYaml = (data) => `${reportYaml(data)}timings:
  title: Frame timing (synthetic)
  caption: Shared 0-20 ms axis across main thread and draw worker.
  axisLabel: Elapsed time (ms)
  unit: ms
  ticks: [0, 5, 10, 15, 20]
  base:
    label: Before · inline paint
    run: base-run-1
    source: traces/base-run.json
  head:
    label: After · worker offloaded
    run: head-run-2
    source: traces/head-run.json
  tracks:
    - { id: main, label: Page main, lane: page, thread_name: main }
    - { id: worker, label: Draw worker, lane: worker, thread_name: draw.worker }
`;

function reportWithOutcomesFixture(opts = {}) {
    const data = reportWithTimingsFixture(opts);
    const baseRev = opts.baseRevision ?? 'Before';
    const headRev = opts.headRevision ?? 'After';
    const ctx = (side, rev) => ({
        headRevision: data.review[side].revision || rev,
        revisionSide: side,
        allowRevisionMismatch: opts.allowRevisionMismatch,
    });

    const baseGates = parseGates(
        {
            raw: JSON.stringify({
                schemaVersion: 1,
                gates: [
                    { id: 'smoke', label: 'Smoke suite', passed: true, detail: '10/10' },
                    { id: 'perf', label: 'Frame budget', passed: false, detail: '18 ms > 16 ms' },
                    { id: 'conj', label: 'Conjunction gate', passed: false, detail: '0/2' },
                    { id: 'memory', label: 'Memory leak', passed: true },
                ],
            }),
            sourcePath: 'gates/base-gates.json',
            revision: baseRev,
        },
        ctx('base', 'Before'),
    );
    const headGates = parseGates(
        {
            raw: JSON.stringify({
                schemaVersion: 1,
                gates: [
                    { id: 'smoke', label: 'Smoke suite', passed: true, detail: '10/10' },
                    { id: 'perf', label: 'Frame budget', passed: true, detail: '8.5 ms < 16 ms' },
                    { id: 'conj', label: 'Conjunction gate', passed: false, detail: '0/2' },
                    { id: 'memory', label: 'Memory leak', passed: false, detail: 'leaked 1 buffer' },
                    { id: 'new-gate', label: 'Worker handshake', passed: true },
                ],
            }),
            sourcePath: 'gates/head-gates.json',
            revision: headRev,
        },
        ctx('head', 'After'),
    );

    const baseJest = parseTestResults(
        {
            raw: JSON.stringify({
                success: true,
                testResults: [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'passed',
                        assertionResults: [{ fullName: 'posts frame', status: 'passed', duration: 12 }],
                    },
                ],
            }),
            sourcePath: 'tests/base-jest.json',
            revision: baseRev,
        },
        ctx('base', 'Before'),
    );
    const headJest = parseTestResults(
        {
            raw: JSON.stringify({
                success: true,
                testResults: [
                    {
                        name: 'tests/worker.test.ts',
                        status: 'passed',
                        assertionResults: [{ fullName: 'posts frame', status: 'passed', duration: 8 }],
                    },
                ],
            }),
            sourcePath: 'tests/head-jest.json',
            revision: headRev,
        },
        ctx('head', 'After'),
    );

    attachMeasuredInputs(data, {
        gates: { base: baseGates, head: headGates },
        testResults: { base: baseJest, head: headJest },
    });
    return data;
}

const reportWithTimingsAndOutcomesYaml = (data) => `${reportWithTimingsYaml(data)}outcomes:
  title: Outcome check (synthetic)
  caption: Before/after tests and gates with regression, unchanged fail, improvement and unmeasured rows.
  sources: [test-results, gates]
`;

module.exports = {
    reportFixture,
    reportYaml,
    tracePairDocuments,
    reportWithTimingsFixture,
    reportWithTimingsYaml,
    reportWithOutcomesFixture,
    reportWithTimingsAndOutcomesYaml,
};
