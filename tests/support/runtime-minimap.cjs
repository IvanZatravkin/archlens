const assert = require('node:assert/strict');

function makeMinimapData() {
    const data = {
        schemaVersion: 3,
        title: 'fixture',
        artifacts: [
            { path: 'src/caller/a.ts', category: 'code', status: 'unchanged' },
            { path: 'src/caller/a.test.ts', category: 'code', status: 'unchanged' },
            { path: 'src/layers/direct.ts', category: 'code', status: 'unchanged' },
            { path: 'src/layers/sub1/f.ts', category: 'code', status: 'unchanged' },
            { path: 'src/layers/sub2/f.ts', category: 'code', status: 'unchanged' },
            { path: 'src/layers/sub3/f.ts', category: 'code', status: 'unchanged' },
            { path: 'src/layers/sub4/f.ts', category: 'code', status: 'unchanged' },
            { path: 'src/hot/h.ts', category: 'code', status: 'unchanged' },
        ],
        review: {
            base: { label: 'base', files: [] },
            head: { label: 'head', files: [] },
            files: [
                { path: 'src/caller/a.ts', after: { path: 'src/caller/a.ts', lines: 120 } },
                { path: 'src/caller/a.test.ts', after: { path: 'src/caller/a.test.ts', lines: 900, test: true } },
                { path: 'src/layers/direct.ts', after: { path: 'src/layers/direct.ts', lines: 100 } },
                { path: 'src/layers/sub1/f.ts', after: { path: 'src/layers/sub1/f.ts', lines: 80 } },
                { path: 'src/layers/sub2/f.ts', after: { path: 'src/layers/sub2/f.ts', lines: 80 } },
                { path: 'src/layers/sub3/f.ts', after: { path: 'src/layers/sub3/f.ts', lines: 80 } },
                { path: 'src/layers/sub4/f.ts', after: { path: 'src/layers/sub4/f.ts', lines: 80 } },
                { path: 'src/hot/h.ts', after: { path: 'src/hot/h.ts', lines: 150 } },
            ],
            nodes: [
                { id: 'c', after: { file: 'src/caller/a.ts' } },
                { id: 'l', after: { file: 'src/layers/direct.ts' } },
                { id: 'h', after: { file: 'src/hot/h.ts' } },
            ],
            edges: [{ source: 'l', target: 'h', after: { kind: 'import' } }],
        },
    };
    return data;
}

function makeMinimapRuntime() {
    const runtime = {
        schemaVersion: 1,
        view: 'runtime-routes',
        folderDepth: 1,
        coverageMissing: false,
        unmappedScripts: 0,
        ambiguousSources: 0,
        breakdown: { capturedMs: 1000, mappedMs: 1000, selfMs: 900, unmappedMs: 0, idleMs: 0 },
        statusLines: [],
        routes: [
            {
                callerFolder: 'caller',
                calleeFolder: 'layers',
                unionMs: 600,
                share: 0.6,
                calls: 50,
                noImport: true,
                landings: [
                    { folder: 'layers/sub1', unionMs: 200, share: 0.2 },
                    { folder: 'layers/(files)', unionMs: 150, share: 0.15 },
                    { folder: 'layers/sub2', unionMs: 100, share: 0.1 },
                    { folder: 'layers/sub3', unionMs: 80, share: 0.08 },
                    { folder: 'layers/sub4', unionMs: 70, share: 0.07 },
                ],
            },
            {
                callerFolder: 'layers',
                calleeFolder: 'hot',
                unionMs: 120,
                share: 0.12,
                calls: 10,
                noImport: false,
                landings: [{ folder: 'hot', unionMs: 120, share: 0.12 }],
            },
        ],
        folders: [
            { folder: 'hot', selfMs: 550, selfShare: 0.55, stackMs: 670, calls: 20 },
            { folder: 'layers', selfMs: 250, selfShare: 0.25, stackMs: 850, calls: 60 },
            { folder: 'caller', selfMs: 100, selfShare: 0.1, stackMs: 600, calls: 50 },
        ],
        subfolders: [
            { folder: 'hot', selfMs: 550, selfShare: 0.55, stackMs: 670, calls: 20 },
            { folder: 'layers/(files)', selfMs: 100, selfShare: 0.1, stackMs: 200, calls: 20 },
            { folder: 'layers/sub1', selfMs: 60, selfShare: 0.06, stackMs: 200, calls: 15 },
            { folder: 'layers/sub2', selfMs: 40, selfShare: 0.04, stackMs: 100, calls: 10 },
            { folder: 'layers/sub3', selfMs: 30, selfShare: 0.03, stackMs: 80, calls: 8 },
            { folder: 'layers/sub4', selfMs: 20, selfShare: 0.02, stackMs: 70, calls: 7 },
        ],
    };
    return runtime;
}

function assertMinimapTrees(buildMinimapTree, data, runtime) {
    const tree = buildMinimapTree(data, runtime, { x: 8, y: 30, width: 524, height: 642 });
    const callerLeaf = tree.byUnit.get('caller');
    assert.equal(callerLeaf.lines, 120);
    assert(tree.byUnit.has('layers/(files)'));
    assert.equal(tree.clickTarget(tree.byUnit.get('layers/(files)')), 'layers');

    // Partial captures where runtime.subfolders includes foo/(files) while review files only have foo/f.ts merge without duplicate (files).
    const partialTree = buildMinimapTree(
        {
            ...data,
            artifacts: [{ path: 'src/foo/a.ts', category: 'code', status: 'unchanged' }],
            review: {
                ...data.review,
                files: [{ path: 'src/foo/a.ts', after: { path: 'src/foo/a.ts', lines: 90 } }],
            },
        },
        {
            ...runtime,
            folders: [{ folder: 'foo', selfMs: 40, selfShare: 1, stackMs: 40, calls: 5 }],
            subfolders: [
                { folder: 'foo/(files)', selfMs: 25, selfShare: 0.625, stackMs: 25, calls: 3 },
                { folder: 'foo/sub', selfMs: 15, selfShare: 0.375, stackMs: 15, calls: 2 },
            ],
        },
        { x: 8, y: 30, width: 524, height: 642 },
    );
    assert.equal(partialTree.leaves.filter((l) => l.path === 'foo/(files)').length, 1);
    assert.equal(partialTree.byUnit.get('foo/(files)').lines, 90);
}

function assertRuntimeFlowView(runtimeFlowView, data, runtime, withFakeDom, findNodes) {
    withFakeDom(() => {
        const origins = [];
        const modes = [];
        const handle = runtimeFlowView(
            data,
            runtime,
            'caller',
            'table',
            (o) => origins.push(o),
            (m) => modes.push(m),
        );

        assert.equal(handle.diagnostics().mode, 'table');
        assert.equal(handle.diagnostics().origin, 'caller');
        const tblHeadings = findNodes(handle.host, (n) => n.className === 'ws-rf-tbl-h').map((n) => n.textContent);
        assert(tblHeadings.some((t) => t.includes('Sends time to')));
        assert(tblHeadings.some((t) => t.includes('Receives time from')));

        // 1-click re-origin from table and 1-click mode switches keep origin intact.
        findNodes(handle.host, (n) => n.className === 'ws-rf-mod-btn')[0].click();
        assert.equal(origins[0], 'layers');
        findNodes(handle.host, (n) => n.dataset.runtimeMode === 'flow')[0].click();
        findNodes(handle.host, (n) => n.dataset.runtimeMode === 'flow-minimap')[0].click();
        assert.deepEqual(modes, ['flow', 'flow-minimap']);

        // Flow + minimap on caller: all 5 landings rendered including (files), START mark & hottest label present.
        handle.update('caller', 'flow-minimap');
        const baseRects = JSON.stringify(handle.diagnostics().minimapRects);
        const landingLabels = findNodes(handle.host, (n) => n.className.includes('ws-rf-landing-lbl')).map(
            (n) => n.textContent,
        );
        assert.equal(landingLabels.length, 5);
        assert(landingLabels.some((t) => t.startsWith('(files)')));
        assert(landingLabels.every((t) => !/^\d/.test(t.trim())));
        assert(findNodes(handle.host, (n) => n.className.includes('ws-rf-start-mark')).length >= 2);
        assert(
            findNodes(handle.host, (n) => n.className.includes('ws-rf-hot-lbl')).some((n) =>
                n.textContent.includes('hot'),
            ),
        );

        // Minimap stays fixed when switching to an origin where incoming > outgoing (layers: 600ms in vs 120ms out).
        handle.update('layers', 'flow-minimap');
        const dLayers = handle.diagnostics();
        assert.equal(JSON.stringify(dLayers.minimapRects), baseRects);
        const dashedPaths = findNodes(
            handle.host,
            (n) => n.tagName === 'path' && n.attrs['stroke-dasharray'] === '1 4.5',
        );
        assert(dashedPaths.length >= 1);
        assert(
            findNodes(handle.host, (n) => n.className.includes('ws-rf-col-hdr')).some(
                (n) => n.textContent === 'Callers (into origin)',
            ),
        );
        assert(dLayers.scalePxPerMs > 0);

        // Overview mode leads with HOTTEST PATH, never draws all routes at once, and draws each hovered/focused route with arrowhead and dotted noImport stroke.
        handle.update(null, 'flow-minimap');
        assert.equal(JSON.stringify(handle.diagnostics().minimapRects), baseRects);
        assert(findNodes(handle.host, (n) => n.className === 'ws-rf-hottest-banner').length === 1);
        assert.equal(findNodes(handle.host, (n) => n.className.includes('ws-rf-mm-routes')).length, 0);
        const ovRows = findNodes(handle.host, (n) => Boolean(n.dataset.rfRoute));
        assert.equal(ovRows.length, 2);
        // Hover/select each listed route and verify minimap draws only that straight route + arrowhead (+ the dotted no-import class when noImport).
        for (const h of ovRows[1].listeners.get('mouseenter') ?? []) h({ target: ovRows[1] });
        assert.equal(findNodes(handle.host, (n) => n.className.includes('ws-rf-mm-focus-arrow')).length, 1);
        assert(
            findNodes(
                handle.host,
                (n) =>
                    n.className.includes('ws-rf-mm-focus-arrow') &&
                    findNodes(n, (p) => p.tagName === 'path').length === 1,
            ).length === 1,
        );
        assert.equal(
            findNodes(handle.host, (n) => n.attrs.class === 'ws-rf-ni' && n.attrs['stroke-dasharray'] === '1 5.5')
                .length,
            0,
        );
        assert.equal(
            findNodes(handle.host, (n) => n.attrs.class === 'ws-rf-route-outline' && n.attrs.stroke === 'var(--al-ink)')
                .length,
            1,
        );
        for (const h of ovRows[0].listeners.get('mouseenter') ?? []) h({ target: ovRows[0] });
        assert.equal(findNodes(handle.host, (n) => n.className.includes('ws-rf-mm-focus-arrow')).length, 1);
        assert.equal(
            findNodes(handle.host, (n) => n.attrs.class === 'ws-rf-ni' && n.attrs['stroke-dasharray'] === '1 5.5')
                .length,
            1,
        );
        for (const h of ovRows[0].listeners.get('mouseleave') ?? []) h({ target: ovRows[0] });

        handle.dispose();
    });
}

function assertWorkspaceRuntimeHistory(data, runtime, withFakeDom, findNodes) {
    const { buildViews, snapshotFromText } = require('../../dist/review/build');
    const { hierarchyWorkspace } = require('../../dist/workspace-viewer/workspace');
    const { WorkspaceIndex, initialWorkspaceState } = require('../../dist/workspace/index');
    withFakeDom(() => {
        const files = {
            'src/caller/a.ts': 'export function callA() { return 1; }',
            'src/layers/direct.ts': 'import { hotFn } from "../hot/h"; export function layerFn() { return hotFn(); }',
            'src/hot/h.ts': 'export function hotFn() { return 2; }',
        };
        const wsData = buildViews(snapshotFromText(files, 'base'), snapshotFromText(files, 'head'));
        wsData.runtime = runtime;
        const savedStates = [];
        const ws = hierarchyWorkspace(
            wsData,
            {
                ...initialWorkspaceState(new WorkspaceIndex(wsData)),
                view: 'runtime',
                runtimeOrigin: 'caller',
                runtimeMode: 'table',
            },
            () => {},
            (s) => savedStates.push(structuredClone(s)),
        );
        // Switch mode to flow and re-origin to layers, then click Previous investigation (Back) twice.
        findNodes(ws, (n) => n.dataset.runtimeMode === 'flow')[0].click();
        assert.equal(savedStates.at(-1).runtimeMode, 'flow');
        assert.equal(savedStates.at(-1).runtimeOrigin, 'caller');
        findNodes(ws, (n) => n.className === 'ws-rf-mod-btn' || n.attrs['data-rf-callee'] === 'layers')[0].click();
        assert.equal(savedStates.at(-1).runtimeOrigin, 'layers');
        const backBtn = findNodes(ws, (n) => n.attrs['aria-label'] === 'Previous investigation')[0];
        assert(backBtn);
        backBtn.click();
        assert.equal(savedStates.at(-1).runtimeOrigin, 'caller');
        assert.equal(savedStates.at(-1).runtimeMode, 'flow');
        backBtn.click();
        assert.equal(savedStates.at(-1).runtimeOrigin, 'caller');
        assert.equal(savedStates.at(-1).runtimeMode, 'table');

        const family = findNodes(ws, (n) => n.attrs['aria-label'] === 'Relationship family')[0];
        const layoutChoice = findNodes(ws, (n) => n.attrs['aria-label'] === 'Map layout')[0];
        family.value = 'crates';
        family.onchange();
        assert.equal(layoutChoice.value, 'hierarchy');
        assert.equal(layoutChoice.disabled, true);
        family.value = 'all';
        family.onchange();
        assert.equal(layoutChoice.value, 'cluster');
        assert.equal(layoutChoice.disabled, false);

        const matrixWs = hierarchyWorkspace(
            wsData,
            { ...initialWorkspaceState(new WorkspaceIndex(wsData)), view: 'matrix' },
            () => {},
            () => {},
        );
        const matrixFamily = findNodes(matrixWs, (n) => n.attrs['aria-label'] === 'Relationship family')[0];
        matrixFamily.value = 'crates';
        matrixFamily.onchange();
        const matrixLayout = findNodes(matrixWs, (n) => n.attrs['aria-label'] === 'Map layout')[0];
        assert.equal(matrixLayout.value, 'hierarchy');
        assert.equal(matrixLayout.disabled, true);
    });
}

function assertInitialCrateMap(mapFixture, withFakeDom) {
    const { hierarchyMap, projection, state, geometry, layoutService } = mapFixture;
    withFakeDom(() => {
        const map = hierarchyMap(
            projection,
            state,
            layoutService,
            () => {},
            () => {},
            () => {},
            () => {},
            { frame: 'crates', boxes: ['member'] },
        );
        const frame = map.geometry().crates;
        const zoom = Number(map.host.children[0].style.zoom);
        assert.ok(zoom < 1);
        assert.ok(Math.abs(frame.width / geometry.nodes.crates.width - zoom) < 1e-12);
        assert.ok(frame.x - map.host.scrollLeft >= 0);
        assert.ok(frame.y - map.host.scrollTop >= 0);
        assert.ok(frame.x + frame.width - map.host.scrollLeft <= map.host.clientWidth);
        assert.ok(frame.y + frame.height - map.host.scrollTop <= map.host.clientHeight);
        const member = map.geometry().member;
        map.focus('member');
        assert.equal(map.host.scrollLeft, Math.max(0, member.x - 24));
        map.dispose();
    });
}

function assertCrateMapResizeCases(mapFixture, withFakeDom) {
    const { hierarchyMap, projection, state, geometry, layoutService } = mapFixture;
    withFakeDom(
        () => {
            const map = hierarchyMap(
                projection,
                state,
                layoutService,
                () => {},
                () => {},
                () => {},
                () => {},
                { frame: 'crates', boxes: ['member'] },
            );
            assert.deepEqual(map.host.events, []);
            map.host.clientWidth = 800;
            map.host.clientHeight = 600;
            global.__fakeResizeObservers.at(-1).callback();
            assert.deepEqual(map.host.events, ['workspace-layout']);
            map.dispose();

            const noFrameProjection = {
                ...projection,
                nodes: [{ ...projection.nodes[0], children: [] }],
                leaves: [],
            };
            const noFrameLayout = {
                ...geometry,
                nodes: { root: geometry.nodes.root },
            };
            const noFrameMap = hierarchyMap(
                noFrameProjection,
                state,
                { runInput: () => ({ then: (paint) => (paint(noFrameLayout), { catch() {} }) }) },
                () => {},
                () => {},
                () => {},
                () => {},
                { boxes: [] },
            );
            assert.deepEqual(noFrameMap.host.events, ['workspace-layout']);
            noFrameMap.dispose();

            const emptyRectsMap = hierarchyMap(
                noFrameProjection,
                state,
                { runInput: () => ({ then: (paint) => (paint(noFrameLayout), { catch() {} }) }) },
                () => {},
                () => {},
                () => {},
                () => {},
                { frame: 'crates', boxes: ['member'] },
            );
            assert.deepEqual(emptyRectsMap.host.events, ['workspace-layout']);
            emptyRectsMap.dispose();
        },
        { width: 0, height: 0 },
    );
}

function registerRuntimeMinimapTests(test, fixture, withFakeDom) {
    const { findNodes, createCrateMapFixture } = fixture;
    test('buildMinimapTree and runtimeFlowView handle table-first, flow, minimap, and overview invariants', () => {
        const { buildMinimapTree } = require('../../dist/workspace-viewer/treemap');
        const { runtimeFlowView } = require('../../dist/workspace-viewer/runtime-flow');
        const data = makeMinimapData();
        const runtime = makeMinimapRuntime();
        assertMinimapTrees(buildMinimapTree, data, runtime);
        assertRuntimeFlowView(runtimeFlowView, data, runtime, withFakeDom, findNodes);
        assertWorkspaceRuntimeHistory(data, runtime, withFakeDom, findNodes);
        const mapFixture = createCrateMapFixture();
        assertInitialCrateMap(mapFixture, withFakeDom);
        assertCrateMapResizeCases(mapFixture, withFakeDom);
    });
}

module.exports = registerRuntimeMinimapTests;
