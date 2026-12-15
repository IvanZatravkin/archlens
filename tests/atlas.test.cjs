const { test } = require('node:test'),
    assert = require('node:assert/strict');
const { analyze, compare } = require('../dist/core');
const { AtlasIndex, occurrences } = require('../dist/atlas');
const { project, elkInput, flattenLayout } = require('../dist/atlas/projection');
const { AtlasState } = require('../dist/atlas-viewer/state');
const { atlasData, renderAtlasHtml } = require('../dist/atlas/report');
const ELK = require('elkjs');
const snapshot = (files, label = 'fixture') => ({ files, label, scope: 'fixture' });
function make(before, after = before) {
    const b = snapshot(before, 'base'),
        h = snapshot(after, 'head');
    return new AtlasIndex(atlasData(compare(analyze(b), analyze(h), b, h)));
}
const files = {
    'tsconfig.json': '{"compilerOptions":{"strict":true,"paths":{"@lib/*":["./src/lib/*"]}}}',
    'src/lib/internal/value.ts':
        'export interface Value { n:number }; export function use(value:Value, amount=1){return value.n*amount}',
    'src/lib/index.ts': 'export {use} from "./internal/value"; export type {Value} from "./internal/value";',
    'src/ui/public.ts':
        'import {use} from "../lib"; import type {Value} from "../lib"; export function publicCaller(v:Value){ return use(v, 2) }',
    'src/ui/direct.ts':
        'import {use} from "@lib/internal/value"; import type {Value} from "../lib"; export function directCaller(v:Value){ return use(v, 1) }',
};
const shared = make(files),
    find = (index, name) => [...index.entities.values()].find((n) => n.node?.name === name && n.kind !== 'file');
const target = find(shared, 'use').id;
function edgeBy(index, name, kind = 'call') {
    return index.sortedEdges.find((e) => index.entities.get(e.source)?.name === name && e.kind === kind);
}
test('AST containment: methods belong to classes, classes to files, folders persist', () => {
    const i = make({
        'src/feature/owner.ts':
            'export class Owner { ["has.dot"](){return 2} run(){function inner(){return 3} return inner()} }',
    });
    const owner = find(i, 'Owner'),
        method = find(i, '["has.dot"]'),
        inner = find(i, 'inner');
    assert.equal(method.parentId, owner.id);
    assert.equal(owner.parentId, 'src/feature/owner.ts#file');
    assert.equal(inner.parentId, find(i, 'run').id);
    assert.equal(i.entities.get(owner.parentId).parentId, '@directory/src/feature');
});
test('namespace ownership is structural and local arrow functions are indexed', () => {
    const i = make({
        'src/feature/a.ts': 'export namespace N { export function outer(){const nested=()=>1;return nested()} }',
    });
    assert.equal(find(i, 'outer').parentId, find(i, 'N').id);
    assert.equal(find(i, 'nested').parentId, find(i, 'outer').id);
});
test('type annotations are type-reference, not value references or calls', () => {
    const edge = edgeBy(shared, 'publicCaller', 'type-reference');
    assert.equal(shared.entities.get(edge.target).kind, 'interface');
    assert(
        !shared.sortedEdges.some((e) => e.source === edge.source && e.target === edge.target && e.kind === 'reference'),
    );
});
test('every occurrence has exact source range and explicit owner', () => {
    const edge = edgeBy(shared, 'publicCaller'),
        occ = edge.occurrences[0];
    const src = shared.review.sources.head[occ.location.file];
    assert.equal(src.slice(occ.location.start, occ.location.end), 'use(v, 2)');
    assert.equal(occ.ownerId, edge.source);
    assert.equal(occ.location.endColumn - occ.location.column, 'use(v, 2)'.length);
});
test('retained topology with repeated calls has a usage delta, not a fake route delta', () => {
    const changed = {
        ...files,
        'src/ui/public.ts': files['src/ui/public.ts'].replace('use(v, 2)', 'use(v, 2) + use(v, 3)'),
    };
    const i = make(files, changed),
        e = edgeBy(i, 'publicCaller');
    assert.equal(e.status, 'modified');
    assert.equal(e.changes.topology, 'retained');
    assert.equal(e.changes.usage, true);
    assert.equal(e.changes.route, false);
    assert.equal(e.changes.beforeSites, 1);
    assert.equal(e.changes.afterSites, 2);
});
test('changed argument is usage-modified without changing topology or site count', () => {
    const i = make(files, {
        ...files,
        'src/ui/public.ts': files['src/ui/public.ts'].replace('use(v, 2)', 'use(v, 99)'),
    });
    const e = edgeBy(i, 'publicCaller');
    assert(e.changes.usage);
    assert.equal(e.changes.beforeSites, e.changes.afterSites);
    assert.equal(e.changes.topology, 'retained');
});
test('line shifts and whitespace do not create a usage change', () => {
    const i = make(files, {
        ...files,
        'src/ui/public.ts': '\n\n' + files['src/ui/public.ts'].replace('use(v, 2)', 'use( v , 2 )'),
    });
    const e = edgeBy(i, 'publicCaller');
    assert.equal(e.changes.usage, false);
    assert.equal(e.changes.route, false);
    assert.equal(e.status, 'unchanged');
});
test('surrounding guard change is separately recorded as context', () => {
    const i = make(files, {
        ...files,
        'src/ui/public.ts': files['src/ui/public.ts'].replace('return use', 'if(v.n<0) return 0; return use'),
    });
    const e = edgeBy(i, 'publicCaller');
    assert.equal(e.changes.usage, false);
    assert.equal(e.changes.context, true);
    assert.equal(e.status, 'unchanged');
    assert(i.query({ anchor: target, revision: 'head', preset: 'changes' }).items.some((x) => x.id === e.id));
});
test('public signature change is a contract delta independent of caller text', () => {
    const i = make(files, {
        ...files,
        'src/lib/internal/value.ts': files['src/lib/internal/value.ts']
            .replace('amount=1', 'amount:string="1"')
            .replace('value.n*amount', 'value.n*Number(amount)'),
    });
    const e = edgeBy(i, 'publicCaller');
    assert(e.changes.contract);
    assert(!e.changes.usage);
    assert(!e.changes.context);
});
test('barrel and direct alias import routes are distinguished, not declared good/bad', () => {
    const a = edgeBy(shared, 'publicCaller').occurrences[0].route,
        b = edgeBy(shared, 'directCaller').occurrences[0].route;
    assert.equal(a.via, 'reexport');
    assert.equal(a.entryFile, 'src/lib/index.ts');
    assert.equal(b.via, 'direct');
    assert.equal(b.specifier, '@lib/internal/value');
});
test('external scoped subpaths group under one package with separate occurrence evidence', () => {
    const i = make({
        'package.json': '{"dependencies":{"@scope/name":"1"}}',
        'src/ui/main.ts': 'import {x} from "@scope/name/sub"; import {y} from "@scope/name/other"; x(y)',
    });
    const packages = [...i.entities.values()].filter((n) => n.kind === 'package');
    assert.equal(packages.length, 1);
    assert.equal(packages[0].name, '@scope/name');
    const e = i.sortedEdges.find((e) => e.target === packages[0].id);
    assert.equal(e.evidence.length, 2);
    assert.equal(e.certainty, 'syntax');
    assert.equal(packages[0].parentId, '@external');
});
test('unresolved path aliases stay unknown rather than invented external packages', () => {
    const i = make({
        'tsconfig.json': '{"compilerOptions":{"paths":{"@app/*":["src/*"]}}}',
        'src/a.ts': 'import {missing} from "@app/missing"; missing()',
    });
    assert(![...i.entities.values()].some((n) => n.kind === 'package'));
    assert(i.review.unknowns.head.some((u) => u.kind === 'unresolved-import'));
});
test('JSX components and JSX use edges remain separately filterable', () => {
    const i = make({
        'src/ui/view.tsx': 'export function Child(){return <div/>} export function Parent(){return <Child/>}',
    });
    assert(find(i, 'Child').node.component);
    assert(i.query({ revision: 'head', preset: 'components' }).items.some((e) => e.kind === 'jsx'));
});
test('full-index search finds entities not in the current projection', () => {
    const state = new AtlasState(shared),
        p = project(shared, state.display());
    assert(!p.nodes.some((n) => n.id === target));
    assert.equal(shared.search('use').items.find((n) => n.name === 'use').id, target);
});
test('function selection opens exact owners while other modules stay collapsed', () => {
    const state = new AtlasState(shared);
    state.select(target);
    const p = project(shared, state.display());
    for (const id of ['@directory/src/lib', '@directory/src/lib/internal', 'src/lib/internal/value.ts#file', target])
        assert(p.nodes.some((n) => n.id === id));
    assert.equal(p.nodes.find((n) => n.id === '@directory/src/ui').expanded, false);
});
test('compound projection preserves file identity and owning boundaries on expand', () => {
    const state = new AtlasState(shared);
    state.expanded.add('@directory/src/ui');
    const a = project(shared, state.display());
    state.expanded.add('src/ui/public.ts#file');
    const b = project(shared, state.display());
    for (const n of a.nodes.filter((n) => n.kind !== 'more')) assert(b.nodes.some((m) => m.id === n.id));
    assert.equal(b.nodes.find((n) => n.id === find(shared, 'publicCaller').id).parentId, 'src/ui/public.ts#file');
});
test('collapsed bundles retain all underlying relations and internal counts', () => {
    const p = project(shared, new AtlasState(shared).display());
    const ids = p.bundles.flatMap((b) => b.memberIds);
    const internal = p.nodes.reduce((n, v) => n + v.internal, 0);
    assert.equal(ids.length + internal + p.unrepresentedRelations, shared.edges.size);
    assert.equal(new Set(ids).size, ids.length);
});
test('consumer, relationship and occurrence counts are distinct', () => {
    const i = make(files, {
        ...files,
        'src/ui/public.ts': files['src/ui/public.ts'].replace('use(v, 2)', 'use(v, 2)+use(v, 3)'),
    });
    const q = i.query({ anchor: target, revision: 'head', preset: 'consumers' });
    assert.equal(q.consumers, 2);
    assert.equal(q.total, 2);
    assert.equal(q.occurrences, 3);
    assert.equal(q.groups.length, 1);
});
test('before and after queries do not merge occurrences', () => {
    const i = make(files, {
        ...files,
        'src/ui/public.ts': files['src/ui/public.ts'].replace('use(v, 2)', 'use(v, 2)+use(v, 3)'),
    });
    const opts = { anchor: target, preset: 'consumers' };
    assert.equal(i.query({ ...opts, revision: 'base' }).occurrences, 2);
    assert.equal(i.query({ ...opts, revision: 'head' }).occurrences, 3);
    assert.equal(i.query({ ...opts, revision: 'delta' }).occurrences, 3);
});
test('transitive traversal never invents a path from mutually exclusive revisions', () => {
    const common = {
        'src/a.ts': 'export function a(){return 1}',
        'src/b.ts': 'export function b(){return 2}',
        'src/c.ts': 'export function c(){return 3}',
    };
    const i = make(
        { ...common, 'src/a.ts': 'import {b} from "./b";export function a(){return b()}' },
        { ...common, 'src/b.ts': 'import {c} from "./c";export function b(){return c()}' },
    );
    const a = find(i, 'a').id,
        c = find(i, 'c').id;
    assert(!i.neighborhood(a, 'base', 'out', 5).ids.includes(c));
    assert(!i.neighborhood(a, 'head', 'out', 5).ids.includes(c));
});
test('removed consumers are inspectable only in before or changes union', () => {
    const after = { ...files };
    delete after['src/ui/public.ts'];
    const i = make(files, after),
        q = { anchor: target, preset: 'consumers' };
    assert.equal(i.query({ ...q, revision: 'base' }).total, 2);
    assert.equal(i.query({ ...q, revision: 'head' }).total, 1);
    assert.equal(i.query({ ...q, revision: 'delta' }).total, 2);
    assert(occurrences(edgeBy(i, 'publicCaller'), 'base').length);
    assert.equal(occurrences(edgeBy(i, 'publicCaller'), 'head').length, 0);
});
test('tests/generated filters leave selected anchor valid', () => {
    const all = {
        ...files,
        'src/ui/a.test.ts': 'import {use} from "../lib";export function testIt(){return use({n:1})}',
        'src/ui/b.generated.ts': 'import {use} from "../lib";export function generated(){return use({n:1})}',
    };
    const i = make(all),
        state = new AtlasState(i);
    state.select(find(i, 'use').id);
    assert.equal(i.query(state.query()).total, 4);
    assert.equal(i.query(state.query({ includeTests: false, includeGenerated: false })).total, 2);
    assert(i.entities.has(state.selected));
});
test('pagination enumerates every high-fanout occurrence exactly once', () => {
    const all = { 'src/core/shared.ts': 'export function shared(n:number){return n}' };
    for (let k = 0; k < 85; k++)
        all[`src/consumers/c${k}.ts`] =
            `import {shared} from '../core/shared';export function c${k}(){return shared(1)+shared(2)}`;
    const i = make(all),
        target = find(i, 'shared').id,
        ids = [];
    let offset = 0;
    do {
        const p = i.query({ anchor: target, revision: 'head', preset: 'consumers', offset, limit: 13 });
        ids.push(...p.items.map((e) => e.id));
        if (p.next === undefined) break;
        offset = p.next;
        // oxlint-disable-next-line no-constant-condition -- Pagination terminates on the explicit next === undefined break above.
    } while (true);
    assert.equal(ids.length, 85);
    assert.equal(new Set(ids).size, 85);
    assert.equal(i.query({ anchor: target, revision: 'head', preset: 'consumers' }).occurrences, 170);
    const state = new AtlasState(i);
    state.select(target);
    const p = project(i, { ...state.display(), budget: 20 });
    assert(p.nodes.filter((n) => n.kind !== 'more').length <= 20);
    assert(i.search('c84').items.length);
});
test('diagram budget never affects query or search and hidden groups can be revealed', () => {
    const all = {};
    for (let k = 0; k < 50; k++)
        all[`src/module${String(k).padStart(2, '0')}/api.ts`] = `export function f${k}(){return ${k}}`;
    const i = make(all),
        state = new AtlasState(i),
        first = project(i, { ...state.display(), budget: 8 });
    assert(first.nodes.filter((n) => n.kind !== 'more').length <= 8);
    assert(first.omittedEntities > 100);
    const n = find(i, 'f49');
    state.select(n.id);
    const next = project(i, { ...state.display(), budget: 8 });
    assert(next.nodes.some((x) => x.id === n.id));
    assert(i.search('f49').total === 1);
});
test('state navigation preserves original anchor, consumers can be inspected and followed', () => {
    const s = new AtlasState(shared);
    s.select(target);
    const edge = edgeBy(shared, 'publicCaller');
    s.inspectEdge(edge.id);
    assert.equal(s.selected, target);
    assert(s.expanded.has('src/ui/public.ts#file'));
    s.select(edge.source);
    assert.equal(s.selected, edge.source);
    s.back();
    assert.equal(s.selected, target);
});
test('reveal group opens relevant consumers and persistent files, not the whole graph', () => {
    const s = new AtlasState(shared);
    s.select(target);
    const group = shared.query(s.query()).groups[0];
    s.revealGroup(group.id);
    const p = project(shared, s.display());
    assert(p.nodes.some((n) => n.id === find(shared, 'publicCaller').id));
    assert(p.nodes.some((n) => n.id === 'src/ui/public.ts#file' && n.expanded));
});
test('depth is folder penetration, not dependency hop count or a violation', () => {
    assert.equal(shared.depth(target), 1);
    assert.equal(shared.depth(find(shared, 'publicCaller').id), 0);
    assert.equal(edgeBy(shared, 'publicCaller').occurrences[0].route.via, 'reexport');
});
test('ELK compound geometry encloses every child and has routed edges', async () => {
    const s = new AtlasState(shared);
    s.select(target);
    s.revealGroup('@directory/src/ui');
    const p = project(shared, s.display());
    const l = flattenLayout(await new ELK().layout(elkInput(p)));
    assert.deepEqual(flattenLayout(await new ELK().layout(elkInput(p))), l);
    for (const n of p.nodes) {
        const r = l.nodes[n.id];
        assert(r && Number.isFinite(r.x) && r.width > 0);
        if (n.parentId) {
            const par = l.nodes[n.parentId];
            assert(
                r.x >= par.x - 1 &&
                    r.y >= par.y - 1 &&
                    r.x + r.width <= par.x + par.width + 1 &&
                    r.y + r.height <= par.y + par.height + 1,
                `Outside parent: ${n.id}`,
            );
        }
    }
    assert.equal(Object.keys(l.edges).length, p.layoutBundleIds.length);
});
test('projection geometry key is independent of revision, preset and hover', () => {
    const s = new AtlasState(shared);
    s.select(target);
    const a = project(shared, s.display());
    s.revision = 'base';
    s.preset = 'types';
    s.includeTests = false;
    const b = project(shared, s.display());
    assert.equal(a.key, b.key);
    assert.deepEqual(elkInput(a), elkInput(b));
});
test('offline export safely embeds hostile source and has no network capability', () => {
    const i = make({ 'src/hostile.ts': 'export const text="</script><img src=x onerror=globalThis.__PWNED=1>";' });
    i.data.title = '</script><script>alert(1)</script>';
    const html = renderAtlasHtml(i.data);
    assert(!html.includes('</script><img'));
    assert(html.includes("connect-src 'none'"));
    assert(html.includes('worker-src blob:'));
    assert(!html.includes('unsafe-eval'));
    assert(!/<script[^>]+src=/.test(html));
    assert(!/<link[^>]+href=/.test(html));
});
test('review-session round trip preserves investigation, filter, pagination and notes', () => {
    const { exportSession, importSession } = require('../dist/atlas-viewer/session');
    const s = new AtlasState(shared);
    s.select(target);
    const edge = edgeBy(shared, 'publicCaller');
    s.inspectEdge(edge.id);
    s.view = 'list';
    s.lens = 'depth';
    s.includeTests = false;
    s.notes[edge.id] = 'Verify the consumer';
    s.pins.add(target);
    s.revealAll.add('@directory/src/ui');
    s.limits.set('@directory/src/ui', 30);
    const value = exportSession(s),
        next = new AtlasState(shared);
    importSession(next, JSON.parse(JSON.stringify(value)));
    assert.equal(next.selected, target);
    assert.equal(next.selectedEdge, edge.id);
    assert.equal(next.inspectorTab, 'code');
    assert.equal(next.view, 'list');
    assert.equal(next.lens, 'depth');
    assert.equal(next.includeTests, false);
    assert(next.pins.has(target));
    assert.equal(next.limits.get('@directory/src/ui'), 30);
    assert.equal(next.notes[edge.id], 'Verify the consumer');
});
test('invalid/mismatched sessions do not corrupt existing selection', () => {
    const { exportSession, importSession } = require('../dist/atlas-viewer/session');
    const s = new AtlasState(shared);
    s.select(target);
    const exported = exportSession(s);
    assert.throws(() => importSession(s, { ...exported, fingerprint: 'wrong' }));
    assert.equal(s.selected, target);
    assert.throws(() => importSession(s, { ...exported, notes: { fake: 123 } }));
    assert.equal(s.selected, target);
    importSession(s, {
        ...exported,
        limits: [['@directory/src/ui', NaN]],
        expanded: [null, {}, 'does-not-exist'],
        pins: [],
    });
    assert.equal(s.limits.size, 0);
    assert(!s.expanded.has('does-not-exist'));
});
test('relationship inspection focuses layout without deleting underlying bundle evidence', () => {
    const s = new AtlasState(shared);
    s.select(target);
    s.inspectEdge(edgeBy(shared, 'publicCaller').id);
    const p = project(shared, s.display());
    assert.equal(p.focusEdge, s.selectedEdge);
    assert.equal(p.layoutBundleIds.length, 1);
    assert(p.bundles.length > p.layoutBundleIds.length);
    const bundle = p.bundles.find((b) => b.id === p.layoutBundleIds[0]);
    assert(bundle.memberIds.includes(s.selectedEdge));
    const input = elkInput(p);
    assert.equal(input.edges.length, 1);
    const total =
        p.bundles.reduce((n, b) => n + b.memberIds.length, 0) +
        p.nodes.reduce((n, v) => n + v.internal, 0) +
        p.unrepresentedRelations;
    assert.equal(total, shared.sortedEdges.length);
    s.inspectorTab = 'usages';
    const all = project(shared, s.display());
    assert(!all.focusEdge);
    assert(all.layoutBundleIds.length > p.layoutBundleIds.length);
});
test('unrelated relationships do not dictate selected-function layout', () => {
    const s = new AtlasState(shared);
    s.select(target);
    const p = project(shared, s.display());
    const expected = p.bundles
        .filter((b) =>
            b.memberIds.some((id) => {
                const e = shared.edges.get(id);
                return e.source === target || e.target === target;
            }),
        )
        .map((b) => b.id);
    assert.deepEqual(p.layoutBundleIds, expected);
});
test('focused relationship with disconnected sibling containers is safely routed by ELK', async () => {
    const s = new AtlasState(shared);
    s.select(target);
    s.revealGroup('@directory/src/ui');
    s.inspectEdge(edgeBy(shared, 'publicCaller').id);
    const p = project(shared, s.display());
    const l = flattenLayout(await new ELK().layout(elkInput(p)));
    assert.equal(Object.keys(l.edges).length, 1);
    assert(l.width < 1600 && l.height < 1200);
});
test('architectural rule configuration accepts precise type-position relations', () => {
    const { validateConfig } = require('../dist/core');
    const config = {
        rules: [{ name: 'Layer type boundary', from: 'src/ui/**', to: 'src/lib/**', kinds: ['type-reference'] }],
    };
    assert.deepEqual(validateConfig(config), config);
});
