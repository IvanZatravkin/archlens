const test = require('node:test'),
    assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../../dist/review/build');
const { WorkspaceIndex, ROOT, directoryId, initialWorkspaceState } = require('../../dist/workspace/index');
const { projectWorkspace, projectionConservation, revealEntity } = require('../../dist/workspace/projection');
function data(before, after) {
    return buildViews(snapshotFromText(before, 'base'), snapshotFromText(after, 'head'));
}
test('Cargo crate dependencies are a Crates family between crate folders with manifest-line evidence', async () => {
    const { buildRustGraph } = require('../../dist/rust/cargo');
    const { familyOf } = require('../../dist/workspace/model');
    const crate = (name, deps = '') => `[package]\nname = "${name}"\nversion = "0.1.0"\n${deps}`;
    const files = (deps) => ({
        'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
        'crates/a/Cargo.toml': crate('a', deps.a),
        'crates/b/Cargo.toml': crate('b', deps.b),
        'crates/c/Cargo.toml': crate('c', deps.c),
        'crates/a/src/lib.ts': 'export const a = 1;',
        'crates/b/src/lib.ts': 'import {a} from "../../a/src/lib"; export const b = a;',
    });
    const dep = (name, extra = '') => `${name} = { path = "../${name}"${extra} }\n`;
    const baseFiles = files({
        a: `[dependencies]\n${dep('b', ', optional = true')}\n[features]\nx = ["dep:b"]\n`,
        b: `[dependencies]\n${dep('c')}`,
        c: '',
    });
    const headFiles = files({
        a: `[dependencies]\n${dep('b', ', optional = true')}\n[features]\nx = ["dep:b"]\ny = ["dep:b"]\n`,
        b: `[dev-dependencies]\n${dep('a')}\n[target.wasm32-unknown-unknown.dependencies]\n${dep('c')}`,
        c: `[dependencies]\n${dep('a')}`,
    });
    const views = data(baseFiles, headFiles);
    views.rust = await buildRustGraph({ revision: 'base', files: baseFiles }, { revision: 'head', files: headFiles });
    const idx = new WorkspaceIndex(views);
    const crates = [...idx.edges.values()].filter((e) => e.kind === 'crate-dependency');
    const status = (from, to, kind) =>
        crates.find((e) => {
            const m = idx.rust.get(e.id);
            return m.from === from && m.to === to && m.dependencyKind === kind;
        })?.status;
    assert.equal(familyOf('crate-dependency'), 'crates');
    assert.equal(crates.length, 5);
    assert.equal(status('a', 'b', 'normal'), 'modified');
    assert.equal(status('b', 'c', 'normal'), 'removed');
    assert.equal(status('b', 'a', 'dev'), 'added');
    assert.equal(status('c', 'a', 'normal'), 'added');
    const wasm = crates.find((e) => idx.rust.get(e.id).platform === 'wasm32-unknown-unknown');
    assert.equal(wasm.status, 'added');
    assert.equal(wasm.after.evidence[0].file, 'crates/b/Cargo.toml');

    const folded = {
        ...initialWorkspaceState(idx),
        expanded: [ROOT, directoryId('crates')],
        filter: { family: 'crates', tests: true, generated: true, changesOnly: false },
    };
    const projection = projectWorkspace(idx, folded);
    assert.ok(projectionConservation(projection).valid);
    assert.equal(projection.eligibleRelations, 5);
    const path = (id) => projection.nodes.find((n) => n.id === id)?.path;
    const between = projection.bundles.find((b) => path(b.source) === 'crates/a' && path(b.target) === 'crates/b');
    assert.equal(between?.edgeIds.length, 1);
    const imports = projectWorkspace(idx, { ...folded, filter: { ...folded.filter, family: 'imports' } });
    const typed = [...imports.bundles, ...imports.internal].flatMap((b) => b.edgeIds);
    assert.ok(typed.length > 0 && typed.every((id) => !id.startsWith('rust-crate:')));

    const orphan = new WorkspaceIndex({
        ...views,
        review: { ...views.review, nodes: views.review.nodes.filter((n) => n.file !== 'crates/c/Cargo.toml') },
        artifacts: views.artifacts.filter((a) => a.path !== 'crates/c/Cargo.toml'),
    });
    assert.ok(orphan.unplacedRust.length > 0);
    assert.ok(orphan.unplacedRust.every((id) => !orphan.edges.has(id)));
});
async function assertCratesMemberRoot(workspaceDir, membersDir) {
    const { buildRustGraph } = require('../../dist/rust/cargo');
    const names = Array.from({ length: 12 }, (_, i) => `c${String(i).padStart(2, '0')}`);
    const rootDir = `${workspaceDir}/${membersDir}`;
    const files = {
        [`${workspaceDir}/Cargo.toml`]: `[workspace]\nmembers = ["${membersDir}/*"]\n`,
        ...Object.fromEntries(
            names.map((n, i) => [
                `${rootDir}/${n}/Cargo.toml`,
                `[package]\nname = "${n}"\nversion = "0.1.0"\n` +
                    (i ? `[dependencies]\n${names[i - 1]} = { path = "../${names[i - 1]}" }\n` : ''),
            ]),
        ),
        [`${rootDir}/c00/src/lib.ts`]: 'export const a = 1;',
        'README.md': '# fixture\n',
    };
    const views = data(files, files);
    views.rust = await buildRustGraph({ revision: 'base', files }, { revision: 'head', files });
    const idx = new WorkspaceIndex(views);
    const filter = (family) => ({ family, tests: true, generated: true, changesOnly: false });
    const state = (family) => ({ ...initialWorkspaceState(idx), filter: filter(family) });
    const frameId = directoryId(rootDir);
    const crateNodes = (p) => p.nodes.filter((n) => n.path.startsWith(`${rootDir}/`) && n.kind === 'directory');

    const crates = projectWorkspace(idx, state('crates'));
    const frame = crates.nodes.find((n) => n.id === frameId);
    assert.ok(frame?.expanded);
    assert.deepEqual(
        crateNodes(crates).map((n) => n.parent),
        names.map(() => frameId),
    );
    assert.equal(crateNodes(crates).length, names.length);
    assert.ok(!crates.nodes.some((n) => n.kind === 'remainder' && n.revealParent === frameId));
    assert.equal(crates.bundles.length, names.length - 1);
    assert.equal(crates.unknownEndpoints.length, 0);
    assert.ok(projectionConservation(crates).valid);
    // The viewer lays out with every filter off but the Crates reveal; it must match the filtered nodes.
    const layout = projectWorkspace(idx, state('all'), undefined, 'crates');
    assert.equal(layout.key, crates.key);

    const all = projectWorkspace(idx, state('all'));
    assert.equal(projectWorkspace(idx, state('imports')).key, all.key);
    assert.equal(crateNodes(all).length, 0);
    const picked = directoryId(`${rootDir}/c11`);
    const selected = projectWorkspace(idx, revealEntity(idx, state('all'), picked));
    assert.ok(selected.nodes.some((n) => n.id === picked));
}
test('Crates family opens rust/crates and shows every linked crate past the member limit; other families keep their grouping', async () => {
    await assertCratesMemberRoot('rust', 'crates');
});
test('Crates family opens the Cargo member root and shows every linked crate past the member limit; other families keep their grouping', async () => {
    await assertCratesMemberRoot('engine', 'components');
});
test('cargoCratesRoot handles root Cargo.toml without slicing and enforces segment boundaries', async () => {
    const { buildRustGraph } = require('../../dist/rust/cargo');
    const { cargoCratesRoot, sharedDirectoryPrefix } = require('../../dist/workspace-viewer/map');

    const rootPkgFiles = {
        'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n[workspace]\nmembers = ["pkg", "crates/core"]\n',
        'pkg/Cargo.toml': '[package]\nname = "pkg"\nversion = "0.1.0"\n',
        'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
        'pkg-extra/Cargo.toml': '[package]\nname = "pkg-extra"\nversion = "0.1.0"\n',
    };
    const rootPkgRust = await buildRustGraph(
        { revision: 'base', files: rootPkgFiles },
        { revision: 'head', files: rootPkgFiles },
    );
    assert.equal(cargoCratesRoot(rootPkgRust), '');

    const singleRootFiles = {
        'Cargo.toml': '[package]\nname = "solo"\nversion = "0.1.0"\n[workspace]\nmembers = ["."]\n',
    };
    const singleRootRust = await buildRustGraph(
        { revision: 'base', files: singleRootFiles },
        { revision: 'head', files: singleRootFiles },
    );
    assert.equal(cargoCratesRoot(singleRootRust), '');

    const altRootFiles = {
        'engine/Cargo.toml': '[workspace]\nmembers = ["components/*"]\n',
        'engine/components/c00/Cargo.toml': '[package]\nname = "c00"\nversion = "0.1.0"\n',
        'engine/components/c01/Cargo.toml': '[package]\nname = "c01"\nversion = "0.1.0"\n',
    };
    const altRootRust = await buildRustGraph(
        { revision: 'base', files: altRootFiles },
        { revision: 'head', files: altRootFiles },
    );
    assert.equal(cargoCratesRoot(altRootRust), 'engine/components');

    // pkg must not match pkg-extra via string prefix without a '/' boundary.
    assert.equal(
        cargoCratesRoot({
            head: {
                revision: 'head',
                workspaces: [{ manifest: 'pkg/Cargo.toml', members: ['*'] }],
                crates: [{ id: 'pkg-extra', manifest: 'pkg-extra/Cargo.toml', line: 1, external: 0 }],
                edges: [],
                modules: [],
                uses: [],
                limits: [],
            },
            changes: [],
            moduleChanges: [],
            useChanges: [],
        }),
        undefined,
    );
    assert.equal(sharedDirectoryPrefix(['pkg', 'pkg-extra']), '');
    assert.equal(sharedDirectoryPrefix(['a/shared', 'b/shared']), '');
});
test('Crates family keeps a root package manifest visible behind more root entries than the member limit', async () => {
    const { buildRustGraph } = require('../../dist/rust/cargo');
    const files = {
        'Cargo.toml':
            '[workspace]\nmembers = [".", "crates/*"]\n[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\nlib = { path = "crates/lib" }\n',
        'crates/lib/Cargo.toml': '[package]\nname = "lib"\nversion = "0.1.0"\n',
        ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`d${i}/x.ts`, 'export const x = 1;'])),
    };
    const views = data(files, files);
    views.rust = await buildRustGraph({ revision: 'base', files }, { revision: 'head', files });
    const idx = new WorkspaceIndex(views);
    const state = {
        ...initialWorkspaceState(idx),
        filter: { family: 'crates', tests: true, generated: true, changesOnly: false },
    };
    const crates = projectWorkspace(idx, state);
    assert.ok(crates.nodes.some((n) => n.path === 'Cargo.toml' && n.kind !== 'remainder'));
    assert.equal(crates.bundles.length, 1);
    assert.equal(crates.unknownEndpoints.length, 0);
});
