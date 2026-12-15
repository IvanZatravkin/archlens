const { test } = require('node:test');
const assert = require('node:assert/strict');
const { analyze, compare } = require('../dist/core');
const { AtlasIndex } = require('../dist/atlas');
const { atlasData } = require('../dist/atlas/report');
const { changedDeclarations, isCallable } = require('../dist/atlas/changes');
const { declarationSource, diffLines } = require('../dist/atlas/source-diff');
const { fitCamera, rectUnion, MAP_INSETS } = require('../dist/atlas-viewer/camera');
const { AtlasState } = require('../dist/atlas-viewer/state');
const { exportSession, importSession } = require('../dist/atlas-viewer/session');
const make = (before, after = before) => {
    const base = { files: before, label: 'Before', scope: 'fixture' },
        head = { files: after, label: 'After', scope: 'fixture' };
    return new AtlasIndex(atlasData(compare(analyze(base), analyze(head), base, head)));
};
const fixture = make(
    {
        'src/a.ts':
            'export function edited(){return 1}\nexport function removed(){return 9}\nexport class Thing { field=()=>1; value=1; run(){return 1} }\nexport function unchanged(){return 5}\nexport type Flag=string;',
        'src/tests/a.test.ts': 'export function check(){return true}',
    },
    {
        'src/a.ts':
            'export function edited(){return 2}\nexport function added(){return 3}\nexport class Thing { field=()=>2; value=2; run(){return 2} }\nexport function unchanged(){return 5}\nexport type Flag=number;',
        'src/tests/a.test.ts': 'export function check(){return false}',
    },
);
const find = (name) => fixture.sortedEntities.find((e) => e.node?.qualifiedName === name);
test('changed-functions index includes methods, function-valued fields, additions and removals', () => {
    const entries = changedDeclarations(fixture, { kind: 'functions' }).items;
    for (const name of ['edited', 'removed', 'added', 'Thing.field', 'Thing.run', 'check'])
        assert(
            entries.some((e) => e.node.qualifiedName === name),
            name,
        );
    assert(!entries.some((e) => ['Thing.value', 'Thing', 'Flag', 'unchanged'].includes(e.node.qualifiedName)));
    assert(isCallable(find('Thing.field')));
    assert(!isCallable(find('Thing.value')));
});
test('change navigation filters by status, name, tests without truncation from the map', () => {
    assert.deepEqual(
        changedDeclarations(fixture, { status: 'removed', kind: 'functions' }).items.map((e) => e.name),
        ['removed'],
    );
    assert.equal(changedDeclarations(fixture, { text: 'Thing.run' }).total, 1);
    assert(!changedDeclarations(fixture, { includeTests: false }).items.some((e) => e.name === 'check'));
    const all = changedDeclarations(fixture, { limit: 500 }).items.map((e) => e.id),
        ids = [];
    for (let offset = 0; offset < all.length; offset += 2)
        ids.push(...changedDeclarations(fixture, { offset, limit: 2 }).items.map((e) => e.id));
    assert.deepEqual(ids, all);
    assert.equal(new Set(ids).size, all.length);
});
test('comparison opens Changes; unchanged atlas opens Project', () => {
    const changed = new AtlasState(fixture);
    assert.equal(changed.explorerView, 'changes');
    assert.equal(changed.changeKind, 'functions');
    const unchanged = new AtlasState(make({ 'src/a.ts': 'export function f(){return 1}' }));
    assert.equal(unchanged.explorerView, 'project');
    const types = new AtlasState(make({ 'src/a.ts': 'type A=1' }, { 'src/a.ts': 'type A=2' }));
    assert.equal(types.changeKind, 'all');
});
test('one change selection opens exact declaration diff, correct snapshot and ownership path', () => {
    const state = new AtlasState(fixture),
        removed = find('removed');
    state.selectChange(removed.id);
    assert.equal(state.inspectorTab, 'changes');
    assert.equal(state.revision, 'base');
    assert.equal(state.pane, 'inspect');
    assert(state.expanded.has('src/a.ts#file'));
    assert.equal(state.selected, removed.id);
    state.selectChange(find('added').id);
    assert.equal(state.revision, 'head');
});
test('declaration extraction does not leak same-line sibling declarations', () => {
    const i = make({ 'src/a.ts': 'const x=0; export function f(){return 1} const y=2;' });
    const n = i.sortedEntities.find((e) => e.name === 'f');
    const s = declarationSource(i, n.id, 'head');
    assert.equal(s.lines.join('\n'), 'export function f(){return 1}');
    assert.equal(s.startLine, 1);
});
test('absent declarations are distinct from intentionally omitted source', () => {
    const removed = find('removed');
    assert(!declarationSource(fixture, removed.id, 'head').present);
    const source = fixture.review.sources.base[removed.file];
    delete fixture.review.sources.base[removed.file];
    assert(declarationSource(fixture, removed.id, 'base').omitted);
    fixture.review.sources.base[removed.file] = source;
});
function roundtrip(a, b) {
    const result = diffLines(a, b, 10, 20);
    assert.deepEqual(
        result.rows.filter((r) => r.kind !== 'add').map((r) => r.text),
        a,
    );
    assert.deepEqual(
        result.rows.filter((r) => r.kind !== 'remove').map((r) => r.text),
        b,
    );
    assert.deepEqual(
        result.rows.filter((r) => r.before !== undefined).map((r) => r.before),
        a.map((_, i) => i + 10),
    );
    assert.deepEqual(
        result.rows.filter((r) => r.after !== undefined).map((r) => r.after),
        b.map((_, i) => i + 20),
    );
    return result;
}
test('line diff round-trips empty, added, deleted, changed and duplicated lines', () => {
    for (const [a, b] of [
        [[], []],
        [[], ['a']],
        [['a'], []],
        [
            ['a', 'b', 'a'],
            ['a', 'c', 'a'],
        ],
        [
            ['x', 'x', 'y'],
            ['x', 'y', 'x'],
        ],
    ])
        roundtrip(a, b);
});
test('line diff has bounded work with explicit coarse fallback and no lost lines', () => {
    const a = Array.from({ length: 2600 }, (_, i) => 'old' + i),
        b = Array.from({ length: 2600 }, (_, i) => 'new' + i);
    assert(roundtrip(a, b).coarse);
    assert(!roundtrip(a.slice(0, 2400), b.slice(0, 2400)).coarse);
});
test('randomized line diffs reconstruct both inputs and line numbers', () => {
    let seed = 147;
    const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let k = 0; k < 100; k++)
        roundtrip(
            Array.from({ length: Math.floor(rand() * 25) }, () => String(Math.floor(rand() * 8))),
            Array.from({ length: Math.floor(rand() * 25) }, () => String(Math.floor(rand() * 8))),
        );
});
test('fit uses actual available width and height, reserves overlays, never crops at a fixed minimum scale', () => {
    for (const [width, height] of [
        [412, 469],
        [360, 319],
        [1280, 800],
    ]) {
        const r = { x: 800, y: 300, width: 244, height: 66 },
            c = fitCamera(r, width, height);
        assert(c && c.scale >= 0.8);
        assert(c.tx + r.x * c.scale >= MAP_INSETS.left - 0.01);
        assert(c.ty + (r.y + r.height) * c.scale <= height - MAP_INSETS.bottom + 0.01);
    }
    const r = { x: 0, y: 0, width: 100000, height: 5000 },
        c = fitCamera(r, 360, 500);
    assert(c.scale < 0.08);
    assert(c.tx + r.width * c.scale <= 340.001);
});
test('hidden canvas refuses a fit; rect union handles nested coordinate offsets', () => {
    assert.equal(fitCamera({ x: 0, y: 0, width: 10, height: 20 }, 0, 0), undefined);
    assert.deepEqual(
        rectUnion([
            { x: 10, y: 20, width: 50, height: 80 },
            { x: 100, y: 50, width: 40, height: 30 },
        ]),
        { x: 10, y: 20, width: 130, height: 80 },
    );
});
test('review session round-trip includes responsive and change navigation state', () => {
    const s = new AtlasState(fixture);
    s.selectChange(find('edited').id);
    s.changeStatus = 'modified';
    s.declarationSide = 'base';
    const next = new AtlasState(fixture);
    importSession(next, exportSession(s));
    assert.equal(next.pane, 'inspect');
    assert.equal(next.changeStatus, 'modified');
    assert.equal(next.declarationSide, 'base');
    const legacy = exportSession(s);
    for (const key of ['pane', 'explorerView', 'changeKind', 'changeStatus', 'declarationSide']) delete legacy[key];
    assert.doesNotThrow(() => importSession(new AtlasState(fixture), legacy));
});
test('compound ELK edge coordinates honor the declared container even when retained on root', () => {
    const { flattenLayout } = require('../dist/atlas/projection');
    const graph = {
        id: 'root',
        width: 500,
        height: 600,
        children: [
            {
                id: 'module',
                x: 50,
                y: 100,
                width: 400,
                height: 400,
                children: [
                    {
                        id: 'file',
                        x: 20,
                        y: 60,
                        width: 350,
                        height: 250,
                        children: [{ id: 'fn', x: 10, y: 10, width: 50, height: 30 }],
                    },
                ],
            },
        ],
        edges: [
            {
                id: 'edge',
                container: 'file',
                sections: [{ startPoint: { x: 60, y: 25 }, endPoint: { x: 100, y: 25 } }],
            },
        ],
    };
    const result = flattenLayout(graph);
    assert.deepEqual(result.edges.edge, [
        { x: 130, y: 185 },
        { x: 170, y: 185 },
    ]);
    assert.equal(result.edges.edge[0].x, result.nodes.fn.x + result.nodes.fn.width);
});
test('real ELK nested call/reference routes touch the source and target node boundaries', async () => {
    const { project, elkInput, flattenLayout } = require('../dist/atlas/projection');
    const i = make({
        'src/mod/file.ts': 'export class Thing { value=2; other(){return this.value}; run(){return this.other()} }',
    });
    const s = new AtlasState(i);
    s.select(i.sortedEntities.find((e) => e.node?.qualifiedName === 'Thing.run').id);
    const projection = project(i, s.display()),
        result = flattenLayout(await new (require('elkjs'))().layout(elkInput(projection)));
    const onFrame = (p, r) =>
        p.x >= r.x - 0.1 &&
        p.x <= r.x + r.width + 0.1 &&
        p.y >= r.y - 0.1 &&
        p.y <= r.y + r.height + 0.1 &&
        Math.min(
            Math.abs(p.x - r.x),
            Math.abs(p.x - r.x - r.width),
            Math.abs(p.y - r.y),
            Math.abs(p.y - r.y - r.height),
        ) < 0.1;
    let checked = 0;
    for (const bundle of projection.bundles.filter((b) => projection.layoutBundleIds.includes(b.id))) {
        const points = result.edges[bundle.id];
        assert(points?.length >= 2);
        assert(onFrame(points[0], result.nodes[bundle.source]), 'route must begin at source ' + bundle.id);
        assert(onFrame(points.at(-1), result.nodes[bundle.target]), 'route must end at target ' + bundle.id);
        checked++;
    }
    assert(checked > 0);
});
