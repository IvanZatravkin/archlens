const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { WorkspaceIndex, initialWorkspaceState } = require('../dist/workspace/index');
const { projectWorkspace } = require('../dist/workspace/projection');
const {
    buildModuleGrid,
    cellKey,
    cellStatus,
    gridCellHoverDetail,
    gridColumnHoverDetail,
    isBusyModule,
    LEFT_SUMMARY_ID,
    metricValue,
    moduleGraphCounts,
    RIGHT_SUMMARY_ID,
} = require('../dist/workspace/grid');

function projectWithExpanded(data, pathsToExpand) {
    const index = new WorkspaceIndex(data);
    const state = initialWorkspaceState(index);
    for (const p of pathsToExpand) {
        const node = [...index.nodes.values()].find((n) => n.path === p);
        assert.ok(node, `Expected node for path ${p}`);
        state.expanded.push(node.id);
        state.limits[node.id] = Math.max(20, node.children.length);
    }
    const targetPath = pathsToExpand[pathsToExpand.length - 1];
    const scope = [...index.nodes.values()].find((n) => n.path === targetPath);
    state.matrixScope = scope?.id;
    return { index, state, scope, projection: projectWorkspace(index, state) };
}

test('module grid folds identical unchanged units into one row with summed cells and unfolds in place', () => {
    const before = {
        'src/shared/ext.ts': 'export function ext() { return 1; }',
        'src/app/caller.ts':
            'import { leafA } from "../mod/leafA"; import { leafB } from "../mod/leafB"; import { changedLeaf } from "../mod/changedLeaf"; export function run() { return leafA() + leafB() + changedLeaf(); }',
        'src/mod/base.ts':
            'export function one(x: number) { return x; } export function two(x: number) { return x * 2; }',
        'src/mod/other.ts': 'export function alt() { return 9; }',
        'src/mod/leafA.ts':
            'import { one } from "./base"; import { ext } from "../shared/ext"; export function leafA() { return one(1) + ext(); }',
        'src/mod/leafB.ts':
            'import { one, two } from "./base"; import { ext } from "../shared/ext"; export function leafB() { return one(2) + two(3) + ext(); }',
        'src/mod/differentLeaf.ts': 'import { alt } from "./other"; export function diff() { return alt(); }',
        'src/mod/changedLeaf.ts':
            'import { one } from "./base"; import { ext } from "../shared/ext"; export function changedLeaf() { return one(4) + ext(); }',
    };
    const after = {
        ...before,
        'src/mod/changedLeaf.ts':
            'import { one, two } from "./base"; import { ext } from "../shared/ext"; export function changedLeaf() { return one(4) + two(5) + ext(); }',
    };
    const data = buildViews(snapshotFromText(before, 'Before'), snapshotFromText(after, 'After'));
    const { index, state, projection } = projectWithExpanded(data, ['src/mod']);

    const collapsed = buildModuleGrid(index, projection, { scopeId: state.matrixScope });
    const folded = collapsed.rows.filter((r) => r.foldedCount > 0);
    assert.equal(folded.length, 1);
    assert.equal(folded[0].foldedCount, 2);
    assert.deepEqual(
        folded[0].unitIds.map((id) => index.nodes.get(id)?.name),
        ['leafA.ts', 'leafB.ts'],
    );
    assert.equal(collapsed.summary.foldedGroupCount, 1);
    assert.equal(collapsed.summary.foldedUnitCount, 2);

    // leafA (1 edge -> base, file=leafA) + leafB (1 edge -> base, file=leafB) sum on the folded row.
    const baseNode = [...index.nodes.values()].find((n) => n.path === 'src/mod/base.ts');
    const summedCell = collapsed.cells.get(cellKey(folded[0].id, baseNode.id));
    assert.ok(summedCell);
    assert.equal(summedCell.metrics.retained, 5);
    assert.equal(metricValue(summedCell.metrics, 'files'), 2);
    assert.equal(
        collapsed.rows.some((r) => r.primaryNode.path === 'src/mod/differentLeaf.ts'),
        true,
    );
    assert.equal(
        collapsed.rows.some((r) => r.primaryNode.path === 'src/mod/changedLeaf.ts'),
        true,
    );

    const unfolded = buildModuleGrid(index, projection, {
        scopeId: state.matrixScope,
        unfoldedGroups: new Set([folded[0].foldKey]),
    });
    assert.equal(unfolded.summary.foldedGroupCount, 0);
    assert.equal(
        unfolded.rows.some((r) => r.primaryNode.path === 'src/mod/leafA.ts'),
        true,
    );
    assert.equal(
        unfolded.rows.some((r) => r.primaryNode.path === 'src/mod/leafB.ts'),
        true,
    );
});

test('module grid groups outside callers left and outside targets right and opens each in place', () => {
    const files = {
        'src/alphaCaller/one.ts': 'import { svc } from "../mod/service"; export function c1() { return svc(); }',
        'src/betaCaller/two.ts': 'import { svc } from "../mod/service"; export function c2() { return svc(); }',
        'src/alphaTarget/depA.ts': 'export function depA() { return 1; }',
        'src/betaTarget/depB.ts': 'export function depB() { return 2; }',
        'src/mod/helper.ts': 'import { depA } from "../alphaTarget/depA"; export function help() { return depA(); }',
        'src/mod/service.ts':
            'import { help } from "./helper"; import { depB } from "../betaTarget/depB"; export function svc() { return help() + depB(); }',
    };
    const data = buildViews(snapshotFromText(files, 'Before'), snapshotFromText(files, 'After'));
    const { index, state, projection } = projectWithExpanded(data, ['src/mod']);

    const collapsed = buildModuleGrid(index, projection, { scopeId: state.matrixScope });
    assert.equal(collapsed.columns[0].id, LEFT_SUMMARY_ID);
    assert.equal(collapsed.columns[0].direction, 'used-by');
    assert.equal(collapsed.columns[0].collapsedCount, 2);
    assert.equal(collapsed.columns[collapsed.columns.length - 1].id, RIGHT_SUMMARY_ID);
    assert.equal(collapsed.columns[collapsed.columns.length - 1].direction, 'uses');
    assert.equal(collapsed.columns[collapsed.columns.length - 1].collapsedCount, 2);
    assert.equal(collapsed.summary.leftCallerCount, 2);
    assert.equal(collapsed.summary.rightTargetCount, 2);

    const svcNode = [...index.nodes.values()].find((n) => n.path === 'src/mod/service.ts');
    const leftCell = collapsed.cells.get(cellKey(svcNode.id, LEFT_SUMMARY_ID));
    const rightCell = collapsed.cells.get(cellKey(svcNode.id, RIGHT_SUMMARY_ID));
    assert.ok(leftCell && leftCell.edgeIds.length >= 2);
    assert.ok(rightCell && rightCell.edgeIds.length >= 2);

    const opened = buildModuleGrid(index, projection, {
        scopeId: state.matrixScope,
        expandLeft: true,
        expandRight: true,
    });
    assert.deepEqual(
        opened.columns.filter((c) => c.group === 'left').map((c) => c.label),
        ['alphaCaller', 'betaCaller'],
    );
    assert.deepEqual(
        opened.columns.filter((c) => c.group === 'right').map((c) => c.label),
        ['alphaTarget', 'betaTarget'],
    );
    const expandedLeftEdgeCount = opened.columns
        .filter((c) => c.group === 'left')
        .reduce((n, col) => n + (opened.cells.get(cellKey(svcNode.id, col.id))?.edgeIds.length ?? 0), 0);
    assert.equal(expandedLeftEdgeCount, leftCell.edgeIds.length);
});

test('cellStatus distinguishes revision colors and hover details provide names, counts, deltas and sites', () => {
    const before = {
        'src/mod/hub.ts':
            'export function keep() { return 1; } export function oldFn() { return 2; } export function chg() { return 3; }',
        'src/mod/retained.ts': 'import { keep } from "./hub"; export function r() { return keep(); }',
        'src/mod/mixed.ts': 'import { keep, oldFn } from "./hub"; export function m() { return keep() + oldFn(); }',
        'src/mod/dropped.ts': 'import { oldFn } from "./hub"; export function d() { return oldFn(); }',
    };
    const after = {
        'src/mod/hub.ts':
            'export function keep() { return 1; } export function newFn() { return 2; } export function chg() { return 3; }',
        'src/mod/retained.ts': 'import { keep } from "./hub"; export function r() { return keep(); }',
        'src/mod/mixed.ts': 'import { keep, newFn } from "./hub"; export function m() { return keep() + newFn(); }',
        'src/mod/dropped.ts': 'export function d() { return 0; }',
        'src/mod/fresh.ts': 'import { newFn } from "./hub"; export function f() { return newFn(); }',
    };
    const data = buildViews(snapshotFromText(before, 'Before'), snapshotFromText(after, 'After'));
    const { index, state, projection } = projectWithExpanded(data, ['src/mod']);
    const grid = buildModuleGrid(index, projection, { scopeId: state.matrixScope });
    const byId = new Map(projection.nodes.map((n) => [n.id, n]));
    const hub = [...index.nodes.values()].find((n) => n.path === 'src/mod/hub.ts');

    const findRow = (p) => grid.rows.find((r) => r.primaryNode.path === p);
    const retainedCell = grid.cells.get(cellKey(findRow('src/mod/retained.ts').id, hub.id));
    const mixedCell = grid.cells.get(cellKey(findRow('src/mod/mixed.ts').id, hub.id));
    const droppedCell = grid.cells.get(cellKey(findRow('src/mod/dropped.ts').id, hub.id));
    const freshCell = grid.cells.get(cellKey(findRow('src/mod/fresh.ts').id, hub.id));

    assert.equal(cellStatus(retainedCell.metrics), 'unchanged');
    assert.equal(cellStatus(mixedCell.metrics), 'modified');
    assert.equal(cellStatus(droppedCell.metrics), 'removed');
    assert.equal(cellStatus(freshCell.metrics), 'added');

    const mixedRow = findRow('src/mod/mixed.ts');
    const hubCol = grid.columns.find((c) => c.id === hub.id);
    const tip = gridCellHoverDetail(index, mixedCell, mixedRow, hubCol, byId, 'consumers');
    assert.ok(tip.title.includes('src/mod/mixed.ts') && tip.title.includes('src/mod/hub.ts'));
    assert.ok(/\+\d+ −\d+/.test(tip.deltaLabel));
    assert.ok(tip.sites.some((s) => s.includes('src/mod/mixed.ts:')));
});

test('isBusyModule triggers only when internal module links outnumber child boxes', () => {
    const files = {
        // Dense 3-box cycle + extra links -> 3 boxes, 4+ directed links
        'src/dense/a.ts': 'import { b } from "./b"; import { c } from "./c"; export function a() { return b() + c(); }',
        'src/dense/b.ts': 'import { c } from "./c"; export function b() { return c(); }',
        'src/dense/c.ts': 'import { a } from "./a"; export function c() { return a(); }',
        'src/dense/d.ts': 'import { a } from "./a"; import { b } from "./b"; export function d() { return a() + b(); }',
        // Sparse 4-box chain -> 4 boxes, 3 links
        'src/sparse/p1.ts': 'import { p2 } from "./p2"; export function p1() { return p2(); }',
        'src/sparse/p2.ts': 'import { p3 } from "./p3"; export function p2() { return p3(); }',
        'src/sparse/p3.ts': 'import { p4 } from "./p4"; export function p3() { return p4(); }',
        'src/sparse/p4.ts': 'export function p4() { return 1; }',
    };
    const data = buildViews(snapshotFromText(files, 'Before'), snapshotFromText(files, 'After'));
    const index = new WorkspaceIndex(data);
    const filter = { family: 'all', tests: true, generated: true, changesOnly: false };
    const dense = [...index.nodes.values()].find((n) => n.path === 'src/dense');
    const sparse = [...index.nodes.values()].find((n) => n.path === 'src/sparse');

    const denseCounts = moduleGraphCounts(index, dense.id, filter);
    const sparseCounts = moduleGraphCounts(index, sparse.id, filter);
    assert.ok(denseCounts.links > denseCounts.boxes, JSON.stringify(denseCounts));
    assert.ok(sparseCounts.links <= sparseCounts.boxes, JSON.stringify(sparseCounts));
    assert.equal(isBusyModule(index, dense.id, filter), true);
    assert.equal(isBusyModule(index, sparse.id, filter), false);
});

test('overlapping outside caller and target retains distinct used-by and uses columns and cells when both expand', () => {
    const files = {
        'src/peer/entry.ts': 'import { svc } from "../mod/service"; export function callMod() { return svc(); }',
        'src/peer/util.ts': 'export function util() { return 42; }',
        'src/mod/service.ts': 'import { util } from "../peer/util"; export function svc() { return util(); }',
        'src/mod/leaf.ts': 'import { svc } from "./service"; export function leaf() { return svc(); }',
    };
    const data = buildViews(snapshotFromText(files, 'Before'), snapshotFromText(files, 'After'));
    const { index, state, projection } = projectWithExpanded(data, ['src/mod']);
    const byId = new Map(projection.nodes.map((n) => [n.id, n]));
    const svcNode = [...index.nodes.values()].find((n) => n.path === 'src/mod/service.ts');

    const grid = buildModuleGrid(index, projection, {
        scopeId: state.matrixScope,
        expandLeft: true,
        expandRight: true,
    });
    const leftPeer = grid.columns.find((c) => c.group === 'left' && c.label === 'peer');
    const rightPeer = grid.columns.find((c) => c.group === 'right' && c.label === 'peer');
    assert.ok(leftPeer && rightPeer);
    assert.notEqual(leftPeer.id, rightPeer.id);
    assert.equal(leftPeer.direction, 'used-by');
    assert.equal(rightPeer.direction, 'uses');

    const leftCell = grid.cells.get(cellKey(svcNode.id, leftPeer.id));
    const rightCell = grid.cells.get(cellKey(svcNode.id, rightPeer.id));
    assert.ok(leftCell && rightCell);
    assert.equal(leftCell.direction, 'used-by');
    assert.equal(rightCell.direction, 'uses');
    assert.notEqual(leftCell.id, rightCell.id);

    const svcRow = grid.rows.find((r) => r.id === svcNode.id);
    const leftCellTip = gridCellHoverDetail(index, leftCell, svcRow, leftPeer, byId, 'consumers');
    const rightCellTip = gridCellHoverDetail(index, rightCell, svcRow, rightPeer, byId, 'consumers');
    const leftColTip = gridColumnHoverDetail(index, grid, leftPeer, 'consumers');
    const rightColTip = gridColumnHoverDetail(index, grid, rightPeer, 'consumers');

    assert.ok(
        leftCellTip.subtitle.startsWith('used by') && leftCellTip.sites.some((s) => s.includes('src/peer/entry.ts:')),
    );
    assert.ok(
        rightCellTip.subtitle.startsWith('uses') && rightCellTip.sites.some((s) => s.includes('src/mod/service.ts:')),
    );
    assert.ok(
        leftColTip.subtitle.startsWith('used by') && leftColTip.sites.some((s) => s.includes('src/peer/entry.ts:')),
    );
    assert.ok(
        rightColTip.subtitle.startsWith('uses') && rightColTip.sites.some((s) => s.includes('src/mod/service.ts:')),
    );
});
