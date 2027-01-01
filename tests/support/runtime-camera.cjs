const assert = require('node:assert/strict');

function registerRuntimeCameraHistoryTest(test, fixture, withFakeDom, withLayoutInput) {
    const { findNodes } = fixture;
    test('Crates fitting and scrolling preserve the All camera through investigation history', async () => {
        const { snapshotFromText } = require('../../dist/review/build');
        const { assembleReviewBundle } = require('../../dist/review/assemble');
        const { hierarchyWorkspace } = require('../../dist/workspace-viewer/workspace');
        const { WorkspaceIndex, directoryId, initialWorkspaceState } = require('../../dist/workspace/index');
        const { LayoutService } = require('../../dist/atlas-viewer/layout');
        let laidOut;
        await withLayoutInput(
            LayoutService,
            function (_key, input) {
                const nodes = {};
                let left = 28;
                const place = (entry, x, y) => {
                    const width = entry.id === directoryId('components') ? 1800 : Math.max(320, entry.width ?? 0);
                    const height = entry.id === directoryId('components') ? 1000 : Math.max(220, entry.height ?? 0);
                    nodes[entry.id] = { x, y, width, height };
                    for (const [i, child] of (entry.children ?? []).entries()) place(child, x + 24, y + 52 + i * 24);
                    return width;
                };
                for (const root of input.children) left += place(root, left, 28) + 42;
                laidOut = { nodes, edges: {}, width: left, height: 1800 };
                return { then: (paint) => (paint(laidOut), { catch() {} }) };
            },
            async () => {
                const files = {
                    'src/caller/a.ts': 'export function callA() { return 1; }',
                    'src/layers/direct.ts':
                        'import { hotFn } from "../hot/h"; export function layerFn() { return hotFn(); }',
                    'src/hot/h.ts': 'export function hotFn() { return 2; }',
                    'engine/Cargo.toml': '[workspace]\nmembers = ["../components/*"]',
                    'components/a/Cargo.toml':
                        '[package]\nname = "a"\nversion = "0.1.0"\n[dependencies]\nb = { path = "../b" }',
                    'components/b/Cargo.toml': '[package]\nname = "b"\nversion = "0.1.0"',
                };
                const wsData = await assembleReviewBundle(
                    snapshotFromText(files, 'base'),
                    snapshotFromText(files, 'head'),
                    {
                        title: 'Cargo camera fixture',
                    },
                );
                withFakeDom(() => {
                    const savedStates = [];
                    const ws = hierarchyWorkspace(
                        wsData,
                        {
                            ...initialWorkspaceState(new WorkspaceIndex(wsData)),
                            layout: 'hierarchy',
                            camera: { x: 23, y: 17, scale: 1 },
                        },
                        () => {},
                        (state) => savedStates.push(structuredClone(state)),
                    );
                    const allNode = findNodes(ws, (node) => node.classList.contains('ws-node-name'))[0];
                    assert(allNode);
                    allNode.click();
                    const family = findNodes(ws, (node) => node.attrs['aria-label'] === 'Relationship family')[0];
                    const layoutChoice = findNodes(ws, (node) => node.attrs['aria-label'] === 'Map layout')[0];
                    const back = findNodes(ws, (node) => node.attrs['aria-label'] === 'Previous investigation')[0];

                    family.value = 'crates';
                    family.onchange();
                    assert.equal(layoutChoice.value, 'hierarchy');
                    assert.equal(layoutChoice.disabled, true);
                    const cratesMap = findNodes(ws, (node) => node.classList.contains('ws-map-scroll'))[0];
                    assert.equal(cratesMap.dataset.ready, 'true');
                    const frame = laidOut.nodes[directoryId('components')];
                    const zoom = Number(cratesMap.children[0].style.zoom);
                    assert.equal(
                        zoom,
                        Math.min(
                            1,
                            (cratesMap.clientWidth - 48) / frame.width,
                            (cratesMap.clientHeight - 48) / frame.height,
                        ),
                    );
                    assert(frame.x * zoom - cratesMap.scrollLeft >= 0);
                    assert(frame.y * zoom - cratesMap.scrollTop >= 0);
                    assert((frame.x + frame.width) * zoom - cratesMap.scrollLeft <= cratesMap.clientWidth);
                    assert((frame.y + frame.height) * zoom - cratesMap.scrollTop <= cratesMap.clientHeight);
                    assert.deepEqual(savedStates.at(-1).camera, { x: 23, y: 17, scale: 1 });
                    cratesMap.scrollLeft = 162;
                    cratesMap.scrollTop = 108;
                    cratesMap.onscroll();
                    assert.deepEqual(savedStates.at(-1).camera, { x: 23, y: 17, scale: 1 });

                    back.click();
                    assert.equal(savedStates.at(-1).filter.family, 'all');
                    assert.deepEqual(savedStates.at(-1).camera, { x: 23, y: 17, scale: 1 });
                    assert.equal(layoutChoice.value, 'hierarchy');
                    assert.equal(layoutChoice.disabled, false);
                    const restoredMap = findNodes(ws, (node) => node.classList.contains('ws-map-scroll'))[0];
                    assert.equal(restoredMap.dataset.ready, 'true');
                    assert.equal(restoredMap.scrollLeft, 23);
                    assert.equal(restoredMap.scrollTop, 17);
                });
            },
        );
    });
}

function registerRuntimeCameraSplitRootsTest(test, fixture, withFakeDom, withLayoutInput) {
    const { findNodes } = fixture;
    test('Crates fitting follows primary Cargo manifests across split roots and removed base crates', async () => {
        const { snapshotFromText } = require('../../dist/review/build');
        const { assembleReviewBundle } = require('../../dist/review/assemble');
        const { hierarchyWorkspace } = require('../../dist/workspace-viewer/workspace');
        const { WorkspaceIndex, directoryId, initialWorkspaceState } = require('../../dist/workspace/index');
        const { LayoutService } = require('../../dist/atlas-viewer/layout');
        let laidOut;
        await withLayoutInput(
            LayoutService,
            function (_key, input) {
                const nodes = {};
                const place = (entry, x, y) => {
                    const width =
                        entry.id === directoryId('components/a')
                            ? 1800
                            : entry.id === directoryId('archive/old')
                              ? 520
                              : entry.id === directoryId('tools')
                                ? 6000
                                : Math.max(320, entry.width ?? 0);
                    const height = entry.id === directoryId('components/a') ? 1000 : Math.max(220, entry.height ?? 0);
                    nodes[entry.id] = { x, y, width, height };
                    for (const [i, child] of (entry.children ?? []).entries()) place(child, x + 24, y + 52 + i * 24);
                    return width;
                };
                // The non-crate `tools` box is placed last, so it never sits inside the crate bounding box.
                const toolsLast = (a, b) =>
                    Number(a.id === directoryId('tools')) - Number(b.id === directoryId('tools'));
                let left = 28;
                for (const root of [...input.children].sort(toolsLast)) left += place(root, left, 28) + 42;
                laidOut = { nodes, edges: {}, width: left, height: 1800 };
                return { then: (paint) => (paint(laidOut), { catch() {} }) };
            },
            async () => {
                const base = snapshotFromText(
                    {
                        'Cargo.toml':
                            '[package]\nname = "root-app"\nversion = "0.1.0"\n[workspace]\nmembers = ["components/a", "archive/old"]\n[dependencies]\na = { path = "components/a" }\nold = { path = "archive/old" }',
                        'components/a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"',
                        'archive/old/Cargo.toml': '[package]\nname = "old"\nversion = "0.1.0"',
                        'archive/old/README.md': 'Retained directory after crate removal.',
                        'tools/Cargo.toml': '[workspace]\nmembers = ["cli"]',
                        'tools/cli/Cargo.toml': '[package]\nname = "cli"\nversion = "0.1.0"',
                    },
                    'base',
                );
                const head = snapshotFromText({ 'src/main.rs': 'fn main() {}' }, 'head');
                const data = await assembleReviewBundle(base, head, { title: 'Cargo fit fixture' });
                assert.equal(data.rust.head, undefined);
                assert.ok(data.rust.base.workspaces.some((workspace) => workspace.manifest === 'tools/Cargo.toml'));
                assert.ok(data.rust.base.crates.some((crate) => crate.manifest === 'tools/cli/Cargo.toml'));
                const index = new WorkspaceIndex(data);
                const initial = initialWorkspaceState(index);
                withFakeDom(() => {
                    const ws = hierarchyWorkspace(
                        data,
                        {
                            ...initial,
                            expanded: [...initial.expanded, directoryId('tools')],
                            filter: { ...initial.filter, family: 'crates' },
                        },
                        () => {},
                        () => {},
                    );
                    const map = findNodes(ws, (node) => node.classList.contains('ws-map-scroll'))[0];
                    assert(map);
                    assert.equal(map.dataset.ready, 'true');
                    const projected = findNodes(map, (node) => node.dataset.visualNode);
                    const byEntity = new Map(projected.map((node) => [node.dataset.entity, node]));
                    const manifest = byEntity.get(index.byPath.get('Cargo.toml'));
                    const component = byEntity.get(directoryId('components/a'));
                    const removed = byEntity.get(directoryId('archive/old'));
                    assert(manifest && component && removed);
                    assert.equal(
                        data.rust.base.crates.some((crate) => crate.manifest === 'archive/old/Cargo.toml'),
                        true,
                    );
                    assert.equal(data.rust.head, undefined);
                    const tools = byEntity.get(directoryId('tools'));
                    assert(tools);
                    const ids = [
                        index.byPath.get('Cargo.toml'),
                        directoryId('components/a'),
                        directoryId('archive/old'),
                    ];
                    const rects = ids.map((id) => laidOut.nodes[id]);
                    const left = Math.min(...rects.map((r) => r.x));
                    const top = Math.min(...rects.map((r) => r.y));
                    const right = Math.max(...rects.map((r) => r.x + r.width));
                    const bottom = Math.max(...rects.map((r) => r.y + r.height));
                    const expected = Math.min(
                        1,
                        (map.clientWidth - 48) / (right - left),
                        (map.clientHeight - 48) / (bottom - top),
                    );
                    const zoom = Number(map.children[0].style.zoom);
                    assert.equal(zoom, expected);
                    assert(zoom < 1);
                    assert(zoom > (map.clientWidth - 48) / laidOut.nodes[directoryId('tools')].width);
                    for (const r of rects) {
                        assert(r.x * zoom - map.scrollLeft >= 0);
                        assert(r.y * zoom - map.scrollTop >= 0);
                        assert((r.x + r.width) * zoom - map.scrollLeft <= map.clientWidth);
                        assert((r.y + r.height) * zoom - map.scrollTop <= map.clientHeight);
                    }
                });
            },
        );
    });
}

async function assertCollapsedCrateTargets(runtime) {
    const {
        snapshotFromText,
        assembleReviewBundle,
        WorkspaceIndex,
        ROOT,
        directoryId,
        remainderId,
        initialWorkspaceState,
        crateFitTargets,
        projectWorkspace,
    } = runtime;
    // Collapsed root package in remainder + segment boundary (pkg vs pkg-extra).
    const rootSnap = snapshotFromText(
        {
            'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n[workspace]\nmembers = ["pkg", "pkg-extra"]\n',
            'pkg/Cargo.toml': '[package]\nname = "pkg"\nversion = "0.1.0"\n',
            'pkg-extra/Cargo.toml': '[package]\nname = "pkg-extra"\nversion = "0.1.0"\n',
            ...Object.fromEntries(
                Array.from({ length: 12 }, (_, i) => [`a${String(i).padStart(2, '0')}/x.ts`, 'export const x = 1;']),
            ),
        },
        'head',
    );
    const rootData = await assembleReviewBundle(rootSnap, rootSnap, { title: 'Collapsed root package' });
    const rootIdx = new WorkspaceIndex(rootData);
    const rootProj = projectWorkspace(rootIdx, initialWorkspaceState(rootIdx));
    const rootTargets = crateFitTargets(rootData, rootIdx, rootProj);
    assert.equal(rootTargets.frame, undefined);
    assert.ok(rootTargets.boxes.includes(remainderId(ROOT)));
    assert.ok(!rootTargets.boxes.includes(undefined));

    const pkgSnap = snapshotFromText(
        {
            'Cargo.toml': '[workspace]\nmembers = ["pkg", "pkg-extra"]\n',
            'pkg/Cargo.toml': '[package]\nname = "pkg"\nversion = "0.1.0"\n',
            'pkg-extra/Cargo.toml': '[package]\nname = "pkg-extra"\nversion = "0.1.0"\n',
        },
        'head',
    );
    const pkgData = await assembleReviewBundle(pkgSnap, pkgSnap, { title: 'Segment boundary' });
    const pkgIdx = new WorkspaceIndex(pkgData);
    const pkgProj = projectWorkspace(pkgIdx, initialWorkspaceState(pkgIdx), undefined, 'crates');
    const pkgTargets = crateFitTargets(pkgData, pkgIdx, pkgProj);
    assert.equal(pkgTargets.frame, undefined);
    assert.deepEqual(pkgTargets.boxes.sort(), [directoryId('pkg'), directoryId('pkg-extra')].sort());
}

function registerRuntimeCrateTargetsTest(test, fixture, withFakeDom, withLayoutInput) {
    const { findNodes } = fixture;
    test('crateFitTargets includes collapsed root packages, enforces segment boundaries, and tracks renamed collapsed crates', async () => {
        const { snapshotFromText } = require('../../dist/review/build');
        const { assembleReviewBundle } = require('../../dist/review/assemble');
        const { crateFitTargets, hierarchyWorkspace } = require('../../dist/workspace-viewer/workspace');
        const {
            WorkspaceIndex,
            ROOT,
            directoryId,
            remainderId,
            initialWorkspaceState,
        } = require('../../dist/workspace/index');
        const { projectWorkspace } = require('../../dist/workspace/projection');
        const { LayoutService } = require('../../dist/atlas-viewer/layout');

        await assertCollapsedCrateTargets({
            snapshotFromText,
            assembleReviewBundle,
            WorkspaceIndex,
            ROOT,
            directoryId,
            remainderId,
            initialWorkspaceState,
            crateFitTargets,
            projectWorkspace,
        });

        // Renamed + collapsed crate preserves route and fits canonical directory box.
        let laidOut;
        await withLayoutInput(
            LayoutService,
            function (_key, input) {
                const nodes = {};
                const place = (entry, x, y) => {
                    const width = entry.id === directoryId('new/a') ? 1400 : Math.max(320, entry.width ?? 0);
                    const height = entry.id === directoryId('new/a') ? 800 : Math.max(220, entry.height ?? 0);
                    nodes[entry.id] = { x, y, width, height };
                    for (const [i, child] of (entry.children ?? []).entries()) place(child, x + 24, y + 52 + i * 24);
                    return width;
                };
                let left = 28;
                for (const root of input.children) left += place(root, left, 28) + 42;
                laidOut = { nodes, edges: {}, width: left, height: 1400 };
                return { then: (paint) => (paint(laidOut), { catch() {} }) };
            },
            async () => {
                const base = snapshotFromText(
                    {
                        'Cargo.toml': '[workspace]\nmembers = ["old/a", "crates/b"]\n',
                        'old/a/Cargo.toml':
                            '[package]\nname = "a"\nversion = "0.1.0"\n[dependencies]\nb = { path = "../../crates/b" }\n',
                        'crates/b/Cargo.toml': '[package]\nname = "b"\nversion = "0.1.0"\n',
                    },
                    'base',
                );
                const head = snapshotFromText(
                    {
                        'Cargo.toml': '[workspace]\nmembers = ["new/a", "crates/b"]\n',
                        'new/a/Cargo.toml':
                            '[package]\nname = "a"\nversion = "0.1.0"\n[dependencies]\nb = { path = "../../crates/b" }\n',
                        'crates/b/Cargo.toml': '[package]\nname = "b"\nversion = "0.1.0"\n',
                    },
                    'head',
                );
                const renamedData = await assembleReviewBundle(base, head, {
                    title: 'Renamed crate fixture',
                    renames: { 'new/a/Cargo.toml': 'old/a/Cargo.toml' },
                });
                const renamedIdx = new WorkspaceIndex(renamedData);
                const initial = initialWorkspaceState(renamedIdx);
                const renamedProj = projectWorkspace(renamedIdx, initial, undefined, 'crates');
                const targets = crateFitTargets(renamedData, renamedIdx, renamedProj);
                assert.equal(targets.frame, undefined);
                assert.deepEqual(targets.boxes.sort(), [directoryId('crates/b'), directoryId('new/a')].sort());
                assert.ok(
                    renamedProj.bundles.some(
                        (b) => b.source === directoryId('new/a') && b.target === directoryId('crates/b'),
                    ),
                );

                withFakeDom(() => {
                    const ws = hierarchyWorkspace(
                        renamedData,
                        { ...initial, filter: { ...initial.filter, family: 'crates' } },
                        () => {},
                        () => {},
                    );
                    const map = findNodes(ws, (node) => node.classList.contains('ws-map-scroll'))[0];
                    assert.equal(map.dataset.ready, 'true');
                    const zoom = Number(map.children[0].style.zoom);
                    assert.ok(zoom < 1);
                    const rects = [directoryId('new/a'), directoryId('crates/b')].map((id) => laidOut.nodes[id]);
                    for (const r of rects) {
                        assert.ok(r.x * zoom - map.scrollLeft >= 0);
                        assert.ok(r.y * zoom - map.scrollTop >= 0);
                        assert.ok((r.x + r.width) * zoom - map.scrollLeft <= map.clientWidth);
                        assert.ok((r.y + r.height) * zoom - map.scrollTop <= map.clientHeight);
                    }
                });
            },
        );
    });
}

function registerRuntimeCameraTests(test, fixture, withFakeDom, withLayoutInput) {
    registerRuntimeCameraHistoryTest(test, fixture, withFakeDom, withLayoutInput);
    registerRuntimeCameraSplitRootsTest(test, fixture, withFakeDom, withLayoutInput);
    registerRuntimeCrateTargetsTest(test, fixture, withFakeDom, withLayoutInput);
}

module.exports = registerRuntimeCameraTests;
