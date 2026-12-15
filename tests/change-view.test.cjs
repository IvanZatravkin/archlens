const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildChangeView, changeNodeDetail } = require('../dist/review/change-view');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { slimReport } = require('../dist/server/review');
const { changeFixture, syntheticFlowsFixture } = require('./fixtures/change-view.cjs');
const { parseAuthoredFlows } = require('../dist/connectors/flows');

const data = changeFixture();

test('ranks one static route, retaining the common hop with a distinct exact anchor at each revision', () => {
    const route = buildChangeView(data).route;
    assert.equal(route.entry, 'src/app/entry.ts#file');
    assert.deepEqual(
        route.lanes.map(({ side, hops }) => [
            side,
            hops.map((h) => [h.kind, h.presence, h.location.file, h.location.line]),
        ]),
        [
            [
                'base',
                [
                    ['import', 'retained', 'src/app/entry.ts', 1],
                    ['import', 'removed', 'src/app/middle.ts', 1],
                ],
            ],
            [
                'head',
                [
                    ['import', 'retained', 'src/app/entry.ts', 2],
                    ['import', 'added', 'src/app/middle.ts', 1],
                ],
            ],
        ],
    );
    const hop = data.review.edges.find((e) => e.id === route.lanes[1].hops[1].id);
    const shortcuts = ['reference', 'type-import'].map((kind) => ({
        ...hop,
        id: `shortcut:${kind}`,
        source: route.entry,
        kind,
        after: { ...hop.after, id: `shortcut:${kind}`, source: route.entry, kind },
    }));
    const reordered = {
        ...data,
        review: {
            ...data.review,
            edges: [...data.review.edges.slice().reverse(), ...shortcuts],
            nodes: data.review.nodes.slice().reverse(),
        },
    };
    assert.deepEqual(buildChangeView(reordered).route, route);
});

test('ranks the root with the most reachable changed nodes even when it is head-only', () => {
    const { route } = buildChangeView(changeFixture(true));
    assert.equal(route.entry, 'src/app/z-new.ts#file');
    assert.deepEqual(route.lanes[0], { side: 'base', nodes: [], hops: [], gaps: [] });
    assert.equal(route.lanes[1].hops[0].source, route.entry);
});

test('keeps removed and added import routes when only the entry changed', () => {
    const files = {
        'src/left/worker.ts': 'export function work() { return "left"; }',
        'src/right/worker.ts': 'export function work() { return "right"; }',
        'src/app/entry.ts': 'import { work } from "../left/worker";\nwork();',
    };
    const review = buildViews(
        snapshotFromText(files, 'Before'),
        snapshotFromText(
            {
                ...files,
                'src/app/entry.ts': files['src/app/entry.ts'].replace('/left/', '/right/'),
            },
            'After',
        ),
    );
    assert.deepEqual(
        review.review.files.filter((f) => f.status !== 'unchanged').map((f) => f.path),
        ['src/app/entry.ts'],
    );
    assert.deepEqual(
        buildChangeView(review).route.lanes.map(({ hops }) =>
            hops.map((h) => [h.kind, h.presence, h.target, h.location.file, h.location.line]),
        ),
        [
            [['import', 'removed', 'src/left/worker.ts#file', 'src/app/entry.ts', 1]],
            [['import', 'added', 'src/right/worker.ts#file', 'src/app/entry.ts', 1]],
        ],
    );
});

test('shows only new and cut production pairs, with a static kind breakdown and no false config deletion', () => {
    const { boundaries, configs } = buildChangeView(data);
    const pairs = boundaries.map(({ from, to, side, kinds }) => [from, to, side, kinds.map((k) => k.kind)]);
    assert.deepEqual(pairs, [
        ['app', 'new', 'head', ['call', 'import', 'reference']],
        ['app', 'old', 'base', ['call', 'import']],
        ['app', 'stable', 'head', ['import', 'reference']],
    ]);
    const unavailable = configs.find((c) => c.path === 'build.config.ts');
    assert.equal(unavailable.missing, true);
    assert.equal(unavailable.diff, undefined);
    assert.ok(data.review.head.inventory.includes(unavailable.path));
    assert.equal(data.review.sources.head[unavailable.path], undefined);
    const manifest = configs.find((c) => c.path === 'package.json');
    assert.deepEqual(manifest.json.changes, [{ path: '/version', kind: 'modified', before: '1.0.0', after: '2.0.0' }]);
    assert.deepEqual(
        manifest.diff.rows.find((r) => r.kind === 'add'),
        { kind: 'add', text: '  "version": "2.0.0"', after: 3 },
    );
});

test('projects the authored narrative for the single mode property shown at the call site', () => {
    const { baseSnap, headSnap, config, flowsYaml } = syntheticFlowsFixture();
    const parsed = parseAuthoredFlows(flowsYaml, 'synthetic.flows.yaml');
    const { changeFlows } = buildViews(baseSnap, headSnap, config, {}, [], parsed);
    assert.equal(
        changeFlows.flows[0].before.narrative,
        'Before, start called runTask directly with one conditional mode property and no worker boundary.',
    );
});

test('reports recorded route-file gaps on the revision and exact line where they occur', () => {
    const unknowns = structuredClone(data.review.unknowns);
    for (const [kind, line] of [
        ['unresolved-import', 1],
        ['signature-unavailable', 1],
    ])
        unknowns.head.push({ file: 'src/app/middle.ts', line, kind, detail: kind });
    const route = buildChangeView({ ...data, review: { ...data.review, unknowns } }).route;
    assert.deepEqual(route.lanes[0].gaps, []);
    assert.deepEqual(
        route.lanes[1].gaps.map((g) => [g.file, g.kind, g.line]),
        [
            ['src/app/middle.ts', 'unresolved-import', 1],
            ['src/app/middle.ts', 'dynamic-boundary', 4],
            ['src/app/middle.ts', 'unresolved-call', 4],
            ['src/app/middle.ts', 'dynamic-import', 5],
            ['src/app/middle.ts', 'unresolved-call', 5],
            ['src/new/task.ts', 'unresolved-call', 1],
        ],
    );
});

test('drill-in preserves unavailable signatures, separates call sites and shows only Git renames', () => {
    const node = data.review.nodes.find((n) => n.qualifiedName === 'newTask' && n.kind === 'function');
    const detail = changeNodeDetail(data, { ...node, apiChanged: null });
    assert.equal(detail.apiChanged, null);
    assert.equal(detail.status, 'added');
    assert.deepEqual(detail.head, { call: 1, construct: 0, reference: 1, jsx: 0 });
    assert.equal(detail.syntax.gates[0].status, 'added');
    assert.equal(detail.syntax.operations.find((d) => d.after?.kind === 'throw').status, 'added');
    assert.equal(detail.rename, undefined);
    const renames = buildViews(
        snapshotFromText({ 'src/a.ts': 'export function a() {}' }, 'Before'),
        snapshotFromText({ 'src/b.ts': 'export function a() {}' }, 'After'),
        {},
        { 'src/b.ts': 'src/a.ts' },
    );
    const moved = renames.review.nodes.find((n) => n.kind === 'function');
    assert.deepEqual(changeNodeDetail(renames, moved).rename, { before: 'src/a.ts', after: 'src/b.ts' });
});

test('follows creation into the added declaration instead of a longer chain of existing members', () => {
    const files = {
        'src/app.ts': `export function open() { new Mode(); }
class Mode {
    constructor() { this.activate(); }
    activate() { this.reset(); }
    reset() { this.release(); }
    release() { this.clear(); }
    clear() { return 0; }
}`,
    };
    const head = {
        'src/app.ts':
            files['src/app.ts']
                .replace('this.reset();', 'this.reset(); new Feature();')
                .replace('return 0;', 'return 1;') + '\nclass Feature {}',
    };
    const { route } = buildChangeView(buildViews(snapshotFromText(files, 'Before'), snapshotFromText(head, 'After')));
    assert.deepEqual(
        route.lanes[1].nodes.map((n) => n.label),
        ['open', 'Mode.constructor', 'Mode.activate', 'Feature'],
    );
    assert.deepEqual(
        route.lanes[1].hops.map((hop) => hop.kind),
        ['construct', 'call', 'construct'],
    );
});

test('names a touched Worker URL target after an anchored gap and keeps construction sites independent', () => {
    const files = {
        'src/app.ts': `import { Page } from "./page";
export function open() { new Page({}); }`,
        'src/page.ts': 'export class Page { constructor(options: object) {} }',
        'src/replica.ts': 'export class Replica {}',
    };
    const head = {
        ...files,
        'src/app.ts': `import { Page } from "./page";
import { Bridge } from "./bridge";
export function open(worker: boolean) { if (worker) new Bridge(); else new Page({ local: true }); }`,
        'src/bridge.ts': `export class Bridge {
    constructor() { new Worker(new URL("./worker.ts", import.meta.url)); }
}`,
        'src/worker.ts': `import { Replica } from "./replica";
import { Page } from "./page";
new Replica();
new Page({ replica: true });`,
    };
    const { route } = buildChangeView(buildViews(snapshotFromText(files, 'Before'), snapshotFromText(head, 'After')));
    const [base, after] = route.lanes;
    assert.deepEqual(
        base.nodes.map((n) => n.label),
        ['open', 'Page.constructor'],
    );
    assert.deepEqual(
        after.nodes.map((n) => n.label),
        ['open', 'Bridge.constructor'],
    );
    assert.deepEqual(
        after.retained.map((site) => [site.label, site.location.line]),
        [['Page', 3]],
    );
    assert.deepEqual(
        after.inline.map((gap) => [gap.file, gap.line, gap.kind]),
        [['src/bridge.ts', 2, 'dynamic-boundary']],
    );
    assert.equal(after.continuation.entry.location.file, 'src/worker.ts');
    assert.deepEqual(
        after.continuation.constructions.map((site) => [site.label, site.location.line]),
        [
            ['Replica', 3],
            ['Page', 4],
        ],
    );
});

test('keeps the resolved call to a changed nested declaration and its source line', () => {
    const file = 'src/app.ts';
    const before = snapshotFromText({ [file]: 'export function open() { return 0; }' }, 'Before');
    const head = snapshotFromText(
        {
            [file]: `export function open() {
    function helper() { return 1; }
    return helper();
}`,
        },
        'After',
    );
    const after = buildChangeView(buildViews(before, head)).route.lanes[1];
    assert.deepEqual(
        after.nodes.map((n) => n.label),
        ['open', 'open.helper'],
    );
    assert.deepEqual(
        after.hops.map((h) => [h.kind, h.presence, h.location.file, h.location.line]),
        [['call', 'added', file, 3]],
    );
});

test('keeps the Worker gap without naming a second segment from a same-line comment', () => {
    const file = 'src/app.ts';
    const before = snapshotFromText({ [file]: 'export function open() {}' }, 'Before');
    const head = snapshotFromText(
        {
            [file]: `export function open() {
    /* new Worker(new URL("./unrelated.ts", import.meta.url)) */ new Worker("other.js");
}`,
            'src/unrelated.ts': 'export const unrelated = 1;',
        },
        'After',
    );
    const data = buildViews(before, head);
    for (const capture of capturesWithAndWithoutWorkerEvidence(data)) {
        const after = buildChangeView(capture).route.lanes[1];
        assert.deepEqual(
            after.inline.map((gap) => [gap.file, gap.line, gap.kind]),
            [[file, 2, 'dynamic-boundary']],
        );
        assert.equal(after.continuation, undefined);
    }
});

function capturesWithAndWithoutWorkerEvidence(data) {
    return [
        data,
        {
            ...data,
            review: {
                ...data.review,
                unknowns: {
                    ...data.review.unknowns,
                    head: data.review.unknowns.head.map(({ workerEntry, ...gap }) => gap),
                },
            },
        },
    ];
}

test('keeps Worker and URL bindings owned by local declarations out of older entry evidence', () => {
    const file = 'src/app.ts';
    const before = snapshotFromText({ [file]: 'export function start() {}' }, 'Before');
    for (const local of ['Worker', 'URL']) {
        const head = snapshotFromText(
            {
                [file]: `export function start() { open(); }
class ${local} { constructor(...args: unknown[]) {} }
function open() {
    new Worker(new URL("./unrelated.ts", import.meta.url));
}`,
                'src/unrelated.ts': 'export const unrelated = 1;',
            },
            'After',
        );
        for (const capture of capturesWithAndWithoutWorkerEvidence(buildViews(before, head))) {
            const after = buildChangeView(capture).route.lanes[1];
            assert.deepEqual(
                after.gaps.filter((gap) => gap.kind === 'dynamic-boundary').map((gap) => [gap.file, gap.line]),
                [[file, 4]],
                local,
            );
            assert.equal(after.continuation, undefined, local);
        }
    }
});

test('carries a module-scope Worker URL through the slim report and Git rename identities', () => {
    const before = snapshotFromText({ 'src/a.ts': '', 'src/old-worker.ts': 'export const ready = false;' }, 'Before');
    const head = snapshotFromText(
        {
            'src/app.ts': 'new Worker(new URL("./worker.ts", import.meta.url));',
            'src/worker.ts': 'export const ready = true;',
        },
        'After',
    );
    const capture = buildViews(before, head, {}, { 'src/app.ts': 'src/a.ts', 'src/worker.ts': 'src/old-worker.ts' });
    const after = buildChangeView(slimReport(capture)).route.lanes[1];
    assert.deepEqual(
        after.inline.map((gap) => [gap.file, gap.line, gap.node]),
        [['src/app.ts', 1, 'src/a.ts#file']],
    );
    assert.equal(after.continuation.verifiedBinding, true);
    assert.equal(after.continuation.entry.id, 'src/old-worker.ts#file');
    assert.equal(after.continuation.entry.location.file, 'src/worker.ts');
});
