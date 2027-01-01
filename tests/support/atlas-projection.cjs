const { project, elkInput, flattenLayout } = require('../../dist/atlas/projection');
const { AtlasState } = require('../../dist/atlas-viewer/state');
const ELK = require('elkjs');

function registerProjectionStructureTests({ test, assert, shared, target, find }) {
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
        for (const id of [
            '@directory/src/lib',
            '@directory/src/lib/internal',
            'src/lib/internal/value.ts#file',
            target,
        ])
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
}

function registerProjectionBudgetTests({ test, assert, make, find }) {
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
}

function registerProjectionRevealTests({ test, assert, shared, target, find }) {
    test('reveal group opens relevant consumers and persistent files, not the whole graph', () => {
        const s = new AtlasState(shared);
        s.select(target);
        const group = shared.query(s.query()).groups[0];
        s.revealGroup(group.id);
        const p = project(shared, s.display());
        assert(p.nodes.some((n) => n.id === find(shared, 'publicCaller').id));
        assert(p.nodes.some((n) => n.id === 'src/ui/public.ts#file' && n.expanded));
    });
}

function registerProjectionLayoutTests({ test, assert, shared, target }) {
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
}

function registerFocusedProjectionTests({ test, assert, shared, target, edgeBy }) {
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
}

module.exports = {
    registerProjectionStructureTests,
    registerProjectionBudgetTests,
    registerProjectionRevealTests,
    registerProjectionLayoutTests,
    registerFocusedProjectionTests,
};
