const test = require('node:test'),
    assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { WorkspaceIndex, ROOT, directoryId, initialWorkspaceState } = require('../dist/workspace/index');
const {
    projectWorkspace,
    projectionConservation,
    revealEntity,
    workspaceElkInput,
} = require('../dist/workspace/projection');
const { flattenLayout } = require('../dist/atlas/projection');
const ELK = require('elkjs/lib/elk.bundled.js');
function data(before, after) {
    return buildViews(snapshotFromText(before, 'base'), snapshotFromText(after, 'head'));
}
const source = {
    'packages/provider/package.json': '{"name":"provider"}',
    'packages/provider/src/public.ts':
        'export function publicAPI(n:number){return n;} export type Settings={size:number};',
    'packages/provider/src/internal.ts': 'export function internal(n:number){return n+1;}',
    'apps/web/main.ts':
        'import {publicAPI} from "../../packages/provider/src/public"; export function render(){publicAPI(1);publicAPI(2);} export const api = publicAPI;',
    'README.md': '# Overview\n',
    'settings.json': '{"enabled":false}',
};
const next = {
    ...source,
    'apps/web/main.ts':
        source['apps/web/main.ts'] +
        '\nimport {internal} from "../../packages/provider/src/internal"; export function extra(){return internal(3);}',
    'settings.json': '{"enabled":true}',
};
const report = data(source, next),
    index = new WorkspaceIndex(report),
    state = initialWorkspaceState(index);
test('workspace hierarchy input yields stable nested geometry and complete cross-container routes', async () => {
    const nested = new WorkspaceIndex(
        data(
            {},
            {
                'apps/web/main.ts': 'import {core} from "../../packages/core"; export const app=core;',
                'packages/core/index.ts': 'import {contract} from "../contracts"; export const core=contract;',
                'packages/contracts/index.ts': 'export const contract=1;',
                'packages/telemetry/index.ts': 'export const telemetry=0;',
                'docs/intro.md': '# Intro',
                'package.json': '{}',
                'README.md': '# Workspace',
                'tsconfig.json': '{}',
            },
        ),
    );
    const p = projectWorkspace(nested, initialWorkspaceState(nested));
    const layout = async () => flattenLayout(await new ELK().layout(workspaceElkInput(p)));
    const result = await layout();
    assert.deepEqual(await layout(), result);
    assert.ok(p.bundles.length > 0);
    assert.equal(Object.keys(result.edges).length, p.bundles.length);
    for (const [i, b] of p.bundles.entries()) {
        assert.ok(result.edges['ws-edge-' + i].length >= 2);
        const points = result.edges['ws-edge-' + i];
        const source = result.nodes[b.source],
            target = result.nodes[b.target];
        const from = points[0],
            to = points.at(-1);
        assert.ok(
            from.x >= source.x &&
                from.x <= source.x + source.width &&
                from.y >= source.y &&
                from.y <= source.y + source.height,
        );
        assert.ok(
            to.x >= target.x && to.x <= target.x + target.width && to.y >= target.y && to.y <= target.y + target.height,
        );
    }
    for (const n of p.nodes) {
        const box = result.nodes[n.id];
        assert.ok(Number.isFinite(box.x) && box.width > 0 && box.height > 0);
        if (n.parent && result.nodes[n.parent]) {
            const parent = result.nodes[n.parent];
            assert.ok(box.x >= parent.x && box.y >= parent.y);
            assert.ok(box.x + box.width <= parent.x + parent.width && box.y + box.height <= parent.y + parent.height);
        }
        for (const other of p.nodes.filter((other) => other.id !== n.id && other.parent === n.parent)) {
            const sibling = result.nodes[other.id];
            assert.ok(
                box.x + box.width <= sibling.x ||
                    sibling.x + sibling.width <= box.x ||
                    box.y + box.height <= sibling.y ||
                    sibling.y + sibling.height <= box.y,
            );
        }
    }
});
test('mixed-depth cuts conserve every eligible canonical relationship', () => {
    for (const open of [
        [],
        [directoryId('apps')],
        [directoryId('apps'), directoryId('apps/web')],
        [...index.nodes.keys()],
    ]) {
        const p = projectWorkspace(index, { ...state, expanded: open });
        assert.equal(projectionConservation(p).valid, true);
        assert.equal(p.eligibleRelations, index.edges.size);
        assert.equal(p.unknownEndpoints.length, 0);
        for (const b of [...p.bundles, ...p.internal]) assert.equal(new Set(b.edgeIds).size, b.edgeIds.length);
    }
});
test('remainder nodes retain relations and exact access beyond the display budget', () => {
    const p = projectWorkspace(
        index,
        {
            ...state,
            expanded: [ROOT, directoryId('apps'), directoryId('apps/web')],
            limits: Object.fromEntries([...index.nodes.keys()].map((id) => [id, 1])),
        },
        5,
    );
    assert.ok(p.nodes.some((n) => n.kind === 'remainder'));
    assert.equal(projectionConservation(p).valid, true);
    assert.ok(
        p.bundles
            .flatMap((b) => b.edgeIds)
            .concat(p.internal.flatMap((b) => b.edgeIds))
            .some((id) => index.edges.get(id).status === 'added'),
    );
});
test('each source endpoint maps once even when it is an expanded owning declaration', () => {
    const p = projectWorkspace(index, { ...state, expanded: [...index.nodes.keys()] });
    for (const e of index.edges.values()) assert.ok(p.representatives.has(e.source) && p.representatives.has(e.target));
    assert.ok(p.nodes.some((n) => n.kind === 'scope'));
    assert.equal(projectionConservation(p).valid, true);
});
test('metadata and unavailable binary inventory remain in recursive containment', () => {
    const r = structuredClone(report);
    r.artifacts.push({
        path: 'assets/image.png',
        category: 'binary',
        status: 'added',
        after: { path: 'assets/image.png', availability: 'binary', size: 123 },
    });
    const i = new WorkspaceIndex(r);
    assert.ok(i.byPath.has('README.md'));
    assert.ok(i.byPath.has('settings.json'));
    assert.ok(i.byPath.has('assets/image.png'));
    assert.equal(i.nodes.get(ROOT).files, r.artifacts.length);
});
test('1000 calls by one declaration do not become 1000 independent consumers', () => {
    const files = {
        'lib.ts': 'export function f(x:number){return x;}',
        'a.ts': `import {f} from './lib';export function g(){${'f(1);'.repeat(1000)}}`,
    };
    const i = new WorkspaceIndex(data(files, files)),
        es = [...i.edges.values()].filter((e) => e.kind === 'call');
    const m = i.metrics(es);
    assert.equal(m.after.sites, 1000);
    assert.equal(m.after.sources, 1);
    assert.equal(m.after.files, 1);
    assert.equal(m.after.targets, 1);
});
test('unchanged count cannot hide a removed and replacement relationship', () => {
    const a = {
        ...source,
        'apps/web/main.ts':
            'import {publicAPI} from "../../packages/provider/src/public"; export function render(){return publicAPI(1);}',
    };
    const b = {
        ...a,
        'apps/web/main.ts':
            'import {internal} from "../../packages/provider/src/internal"; export function render(){return internal(1);}',
    };
    const i = new WorkspaceIndex(data(a, b));
    const m = i.metrics([...i.edges.values()].filter((e) => e.kind === 'call'));
    assert.equal(m.before.relations, m.after.relations);
    assert.equal(m.added, 1);
    assert.equal(m.removed, 1);
});
test('families stay distinct; imports and calls are not labeled independent call sites', () => {
    const m = index.metrics([...index.edges.values()]);
    assert.ok(m.families.calls);
    assert.ok(m.families.imports);
    assert.ok(m.families.references);
    const p = projectWorkspace(index, { ...state, filter: { ...state.filter, family: 'calls' } });
    assert.equal(
        p.eligibleRelations,
        [...index.edges.values()].filter((e) => ['call', 'construct'].includes(e.kind)).length,
    );
});
test('projection topology and entity ordering are stable across shading/selection changes', () => {
    const p = projectWorkspace(index, state);
    const q = projectWorkspace(index, { ...state, measure: 'sites', view: 'activity' });
    assert.equal(p.key, q.key);
    assert.deepEqual(
        p.bundles.map((b) => b.id),
        q.bundles.map((b) => b.id),
    );
});
test('search and reveal find declarations outside collapsed groups', () => {
    const id = index.search('extra').rows.find((n) => n.name === 'extra').id;
    const s = revealEntity(index, state, id);
    const p = projectWorkspace(index, s);
    assert.ok(p.nodes.some((n) => n.id === id));
    assert.ok(index.ancestors.get(id).every((p) => s.expanded.includes(p)));
});
test('popular does not imply public and direct route does not imply a violation', () => {
    const m = index.metrics([...index.edges.values()].filter((e) => e.status === 'added'));
    assert.ok(m.newDirectRoutes > 0);
    assert.equal(m.configuredViolations, 0);
});
test('history-only files remain visible without being called net additions', () => {
    const r = structuredClone(report);
    r.history = { events: [{ files: [{ path: 'src/temporary.ts', added: 10, removed: 0, status: 'added' }] }] };
    const i = new WorkspaceIndex(r),
        n = i.nodes.get(i.byPath.get('src/temporary.ts'));
    assert.equal(n.historyOnly, true);
    assert.equal(n.before, false);
    assert.equal(n.after, false);
    assert.notEqual(n.status, 'added');
});
require('./support/workspace-cargo.cjs');
