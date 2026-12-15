const test = require('node:test'),
    assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { WorkspaceIndex, initialWorkspaceState } = require('../dist/workspace/index');
const { projectWorkspace, projectionConservation } = require('../dist/workspace/projection');
const { springLayout, boxCollisions, connectionWeight, placeWireLabel } = require('../dist/workspace/spring');
const { buildGuide, structuralAreas, structureLinks, structureTopology } = require('../dist/workspace/guide');
const base = {
    'package.json': '{"dependencies":{"pixi.js":"8"}}',
    'tsconfig.json': '{"compilerOptions":{"paths":{"engine/*":["./src/engine/*"],"utils/*":["./src/utils/*"]}}}',
    'src/engine/a.ts': 'import {f} from "utils/index"; export function run(){return f()}',
    'src/utils/index.ts': 'export function f(){return 1}',
    'src/other/a.ts': 'export const flag=false',
    'README.md': '# Example\n',
};
const head = {
    ...base,
    'src/utils/index.ts': 'export function f(extra?:boolean){return 2} export type Settings={enabled:boolean};',
    'src/other/a.ts': 'import type {Settings} from "../utils"; export const flag:Settings={enabled:true};',
    'src/engine/a.ts': base['src/engine/a.ts'] + '\nimport "engine/deep/missing";',
};
const d = buildViews(snapshotFromText(base, 'before'), snapshotFromText(head, 'head')),
    i = new WorkspaceIndex(d),
    s = initialWorkspaceState(i),
    p = projectWorkspace(i, s);
test('cluster projection keeps canonical relationships conserved', () => assert(projectionConservation(p).valid));
test('spring positions deterministic, finite, no sibling overlap at phone and desktop widths', () => {
    for (const w of [320, 360, 412, 900, 1440]) {
        const a = springLayout(p, w),
            b = springLayout(p, w);
        assert.deepEqual(a, b);
        assert(a.height > 0 && a.width > 0);
        assert.equal(boxCollisions(a.nodes, [p.leaves]).length, 0);
        for (const r of Object.values(a.nodes)) assert(Object.values(r).every(Number.isFinite));
    }
});
test('wire label reports no clear spot instead of covering a card in a dense layout', () => {
    const cards = [0, 172].flatMap((x) =>
        Array.from({ length: 7 }, (_, i) => ({ x, y: i * 48, width: 150, height: 48 })),
    );
    const route = [
        { x: 150, y: 72 },
        { x: 172, y: 72 },
    ];
    assert.equal(placeWireLabel(route, 83, 17, cards, 322), undefined);
});
test('cluster parent frames still contain each child', () => {
    const expanded = { ...s, expanded: [...i.nodes.keys()] },
        pr = projectWorkspace(i, expanded),
        l = springLayout(pr, 412, { nested: true });
    for (const n of pr.nodes)
        if (n.parent) {
            const c = l.nodes[n.id],
                b = l.nodes[n.parent];
            assert(
                c.x >= b.x &&
                    c.y >= b.y &&
                    c.x + c.width <= b.x + b.width + 0.2 &&
                    c.y + c.height <= b.y + b.height + 0.2,
                n.id,
            );
        }
});
test('higher distinct breadth tightens spring while hub degree normalizes it', () => {
    assert(connectionWeight(10, 2, 2) > connectionWeight(1, 2, 2));
    assert(connectionWeight(10, 20, 20) < connectionWeight(10, 2, 2));
});
test('spring geometry does not depend on selected measure or heat', () => {
    const a = springLayout(p, 412),
        q = projectWorkspace(i, { ...s, measure: 'sites', view: 'activity' });
    assert.deepEqual(a, springLayout(q, 412));
});
test('connection routes have evidence endpoints, not shared three phone rails', () => {
    const l = springLayout(p, 412);
    for (let n = 0; n < p.bundles.length; n++) {
        const b = p.bundles[n],
            line = l.edges['ws-edge-' + n];
        assert(line.length >= 2);
        for (const [point, id] of [
            [line[0], b.source],
            [line.at(-1), b.target],
        ]) {
            const r = l.nodes[id];
            assert(
                point.x >= r.x - 0.01 &&
                    point.x <= r.x + r.width + 0.01 &&
                    point.y >= r.y - 0.01 &&
                    point.y <= r.y + r.height + 0.01,
            );
        }
    }
});
test('guidance selects evidence, not a narrative or only the visible projection', () => {
    const g = buildGuide(i, s.filter);
    assert(g.counts.boundaries >= 1);
    assert(g.counts.contracts >= 2);
    assert.equal(g.changedFiles, 3);
    const boundary = g.items.find((x) => x.category === 'boundaries' && x.title.includes('src/other'));
    assert(boundary);
    assert(boundary.edgeIds.every((id) => i.edges.has(id)));
    assert(boundary.facts.includes('1 new consumer'));
    const type = g.items.find((x) => x.category === 'contracts' && x.title === 'Settings');
    assert(type);
    assert(type.edgeIds.length > 0);
});
test('missing aliases have their own explicit guide category, never external boundary findings', () => {
    const g = buildGuide(i, s.filter);
    assert(g.items.some((x) => x.category === 'inputs' && x.title === 'engine/deep/missing'));
    assert(!g.items.some((x) => x.category === 'boundaries' && x.title.includes('engine/deep/missing')));
});
test('exact class search outranks substring parameters and test locals', () => {
    const r = buildViews(
        snapshotFromText({}, 'empty'),
        snapshotFromText(
            {
                'pool.ts': 'export class Pool{} export function make(poolOwner:any){const pool=poolOwner;return pool;}',
                'pool.test.ts': 'const poolOwner=2;',
            },
            'head',
        ),
    );
    const index = new WorkspaceIndex(r),
        found = index.search('Pool');
    assert.equal(found.rows[0].name, 'Pool');
    assert.equal(found.rows[0].kind, 'class');
});
test('every changed file remains in exactly one area guide', () => {
    const g = buildGuide(i, s.filter),
        paths = g.items.filter((x) => x.category === 'areas').flatMap((x) => x.filePaths);
    assert.equal(paths.length, g.changedFiles);
    assert.equal(new Set(paths).size, paths.length);
});

test('structural areas retain complete canonical internal, boundary and unchanged neighborhoods', () => {
    const areas = structuralAreas(i);
    assert.deepEqual(areas.map((a) => a.name).sort(), ['src/engine', 'src/other', 'src/utils']);
    const area = areas.find((a) => a.name === 'src/engine');
    const expected = [...i.edges.values()].filter((e) =>
        [e.source, e.target].some((id) => area.fileIds.some((f) => i.within(id, f))),
    );
    assert.deepEqual(area.links.flatMap((g) => g.edgeIds).sort(), expected.map((e) => e.id).sort());
    assert(expected.some((e) => e.status === 'unchanged'));
    assert(expected.some((e) => e.status === 'added'));
    for (const g of structureLinks(i, area, 'declarations')) {
        for (const id of g.edgeIds) {
            const e = i.edges.get(id);
            assert.deepEqual([g.source, g.target], [e.source, e.target]);
        }
    }
    const internal = structuralAreas(
        new WorkspaceIndex(
            buildViews(
                snapshotFromText(
                    {
                        'src/a.ts': 'function a(){return 1} export function b(){return a()}',
                    },
                    'base',
                ),
                snapshotFromText(
                    {
                        'src/a.ts': 'function a(){return 2} export function b(){return a()+a()}',
                    },
                    'head',
                ),
            ),
        ),
    )[0];
    assert(internal.links.some((g) => g.source === g.target));
    assert(internal.links.flatMap((g) => g.edgeIds).length > 0);
});

test('area gaps retain every observation class and unavailable side even without resolved links', () => {
    const report = structuredClone(d);
    const observations = [
        'unresolved-call',
        'unresolved-import',
        'external-import',
        'dynamic-import',
        'dynamic-boundary',
    ].map((kind, n) => ({
        file: 'tools/scan.ts',
        line: n + 1,
        kind,
        detail: kind,
    }));
    report.review.unknowns = {
        base: observations,
        head: [...observations, observations[0]],
    };
    report.artifacts.push({
        path: 'tools/scan.ts',
        status: 'modified',
        category: 'code',
        before: { path: 'tools/scan.ts', availability: 'embedded' },
        after: { path: 'tools/scan.ts', availability: 'oversize' },
    });
    report.review.sources.base['tools/scan.ts'] = 'old source';
    report.artifacts.push({
        path: 'tools/missing.ts',
        status: 'added',
        category: 'code',
        after: { path: 'tools/missing.ts', availability: 'embedded' },
    });
    const area = structuralAreas(new WorkspaceIndex(report)).find((a) => a.name === 'tools');
    assert.deepEqual(area.unknowns, report.review.unknowns);
    assert.equal(area.links.length, 0);
    assert.deepEqual(
        area.unavailable.map((f) => [f.artifact.path, f.before, f.after]),
        [
            ['tools/scan.ts', 'captured', 'oversize'],
            ['tools/missing.ts', 'absent', 'source omitted from report'],
        ],
    );
});

test('paired topology covers all source areas and independent internal owners at each revision', () => {
    for (const side of ['before', 'after']) {
        const graph = structureTopology(i, side, s.filter);
        const expected = [...i.edges.values()]
            .filter((e) => e[side])
            .map((e) => e.id)
            .sort();
        assert.deepEqual(graph.links.flatMap((g) => g.edgeIds).sort(), expected);
        assert.equal(graph.unmappedIds.length, 0);
        assert(graph.nodes.some((n) => n.path === 'src/engine'));
        assert(graph.nodes.some((n) => n.path === 'src/utils'));
    }
    const files = {
        'pkg/src/a.ts': 'import {b} from "./b"; export const a=b;',
        'pkg/src/b.ts': 'export const b=1;',
        'pkg/src/c.ts': 'import {b} from "./b"; export const c=b;',
    };
    const report = buildViews(
        snapshotFromText(files, 'before'),
        snapshotFromText({ ...files, 'pkg/src/a.ts': 'import {c} from "./c"; export const a=c;' }, 'after'),
    );
    const index = new WorkspaceIndex(report);
    const pairs = (side) =>
        structureTopology(index, side, s.filter, 'pkg')
            .links.filter((g) => g.source !== g.target)
            .map((g) => [g.source, g.target])
            .sort();
    assert.deepEqual(pairs('before'), [
        ['pkg/src/a.ts#file', 'pkg/src/b.ts#file'],
        ['pkg/src/c.ts#file', 'pkg/src/b.ts#file'],
    ]);
    assert.deepEqual(pairs('after'), [
        ['pkg/src/a.ts#file', 'pkg/src/c.ts#file'],
        ['pkg/src/c.ts#file', 'pkg/src/b.ts#file'],
    ]);
    const filtered = structureTopology(index, 'after', { ...s.filter, family: 'calls' }, 'pkg');
    assert.equal(filtered.eligibleIds.length, 0);
    assert.deepEqual(
        filtered.filteredIds.sort(),
        report.review.edges
            .filter((e) => e.after)
            .map((e) => e.id)
            .sort(),
    );
});

test('paired source-area owners follow physical revision paths across a canonical file rename', () => {
    const report = buildViews(
        snapshotFromText({ 'old/a.ts': 'export const a=1;' }, 'before'),
        snapshotFromText({ 'new/a.ts': 'export const a=1;' }, 'after'),
        {},
        { 'new/a.ts': 'old/a.ts' },
    );
    const index = new WorkspaceIndex(report);
    const before = structureTopology(index, 'before', s.filter),
        after = structureTopology(index, 'after', s.filter);
    assert.deepEqual(
        before.nodes.map((n) => n.path),
        ['old'],
    );
    assert.deepEqual(
        after.nodes.map((n) => n.path),
        ['new'],
    );
    assert.deepEqual(before.nodes[0].entityIds.sort(), after.nodes[0].entityIds.sort());
});

test('exact file path outranks functions contained in that file', () => {
    const found = i.search('src/utils/index.ts');
    assert.equal(found.rows[0].kind, 'file');
    assert.equal(found.rows[0].path, 'src/utils/index.ts');
});

test('initial mobile cluster fits the available width without shrinking labels', () => {
    for (const w of [256, 276, 285, 360, 397]) {
        const l = springLayout(p, w);
        assert(l.width <= w + 1, JSON.stringify({ w, actual: l.width }));
        for (const r of Object.values(l.nodes)) assert(r.x + r.width <= w + 1);
    }
});

test('increasing a spring weight reduces separation in a controlled mobile fixture', () => {
    const nodes = ['a', 'b', 'c'].map((id) => ({
        id,
        label: id,
        path: id,
        kind: 'directory',
        status: 'unchanged',
        children: [],
        expanded: false,
        height: 94,
    }));
    const graph = (w) => ({
        nodes,
        roots: nodes.map((n) => n.id),
        leaves: nodes.map((n) => n.id),
        bundles: [
            {
                source: 'a',
                target: 'b',
                metrics: { before: { sources: 0 }, after: { sources: w } },
            },
            {
                source: 'a',
                target: 'c',
                metrics: { before: { sources: 0 }, after: { sources: 1 } },
            },
        ],
    });
    const distance = (w) => {
        const n = springLayout(graph(w), 412).nodes;
        return Math.hypot(n.a.x - n.b.x, n.a.y - n.b.y);
    };
    assert(distance(32) < distance(1));
});
