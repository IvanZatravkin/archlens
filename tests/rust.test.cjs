const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { crateSvg } = require('../dist/report/crate-picture');
const { renderFactsText, reportFacts } = require('../dist/report/facts');
const { parseReportFile } = require('../dist/report/file');
const { renderReportPages } = require('../dist/report/html');
const { advance } = require('../dist/report/picture');
const { resolveReport } = require('../dist/report/resolve');
const { renderReportText } = require('../dist/report/text');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');
const { readReviewDirectory } = require('../dist/review/snapshot');
const { buildRustGraph, buildRustGraphInWorker, buildRustSide } = require('../dist/rust/cargo');
const rustModules = require('../dist/rust/modules');

test('Cargo parser handles inheritance, cfg tables, optional features, renames, globs and limits', async () => {
    const baseFiles = {
        'Cargo.toml': `[workspace]
members = [".", "crates/*"]
exclude = ["crates/ignored"]

[package]
name = "root-app"
version = "0.1.0"

[workspace.dependencies]
core-math = { path = "crates/core-math" }
gfx-api = { path = "crates/gfx-api", package = "real-gfx" }
gfx_alias = { path = "crates/real-gfx", package = "real-gfx" }
serde = "1.0"

[dependencies]
core-math.workspace = true
`,
        'crates/core-math/Cargo.toml': `[package]
name = "core-math"
version = "0.1.0"
`,
        'crates/real-gfx/Cargo.toml': `[package]
name = "real-gfx"
version = "0.1.0"

[dependencies]
core-math = { workspace = true }
`,
        'crates/ignored/Cargo.toml': `[package]
name = "ignored"
version = "0.1.0"
`,
        'crates/ignored-extra/Cargo.toml': `[package]
name = "ignored-extra"
version = "0.1.0"

[features]
render = ["dep:gfx"]
weak = ["gfx?/extra"]

[dependencies]
gfx = { package = "real-gfx", path = "../real-gfx", optional = true }
serde.workspace = true

[dev-dependencies]
core-math.workspace = true

[build-dependencies]
missing-ws.workspace = true

[target.'cfg(target_arch = "wasm32")'.dependencies]
gfx_alias.workspace = true
`,
    };
    const headFiles = {
        ...baseFiles,
        'Cargo.toml': '\n' + baseFiles['Cargo.toml'],
        'crates/ignored-extra/Cargo.toml': baseFiles['crates/ignored-extra/Cargo.toml'].replace(
            'render = ["dep:gfx"]',
            'render = ["dep:gfx"]\npreview = ["gfx/extra"]',
        ),
    };

    const graph = await buildRustGraph(
        { revision: 'base111', files: baseFiles },
        { revision: 'head222', files: headFiles },
    );
    assert.ok(graph && graph.base && graph.head);

    const crateIds = graph.base.crates.map((c) => c.id).sort();
    assert.deepEqual(crateIds, ['core-math', 'ignored-extra', 'real-gfx', 'root-app']);

    // Inherited workspace = true anchors at the member's own line, not workspace root.
    const rootToMathBase = graph.base.edges.find((e) => e.from === 'root-app' && e.to === 'core-math');
    const rootToMathHead = graph.head.edges.find((e) => e.from === 'root-app' && e.to === 'core-math');
    assert.equal(rootToMathBase.anchor.file, 'Cargo.toml');
    assert.equal(rootToMathBase.anchor.line + 1, rootToMathHead.anchor.line);
    // Line move only -> not in changes.
    assert.equal(
        graph.changes.some((c) => c.key === 'root-app > core-math > crate-dependency > normal > '),
        false,
    );

    // Renamed dependency targets package name "real-gfx", keeps optional enabling features (ignores weak "gfx?/extra").
    const optEdge = graph.head.edges.find((e) => e.from === 'ignored-extra' && e.to === 'real-gfx' && !e.platform);
    assert.ok(optEdge);
    assert.deepEqual(optEdge.optional.features.sort(), ['preview', 'render']);
    const optChange = graph.changes.find((c) => c.key === 'ignored-extra > real-gfx > crate-dependency > normal > ');
    assert.equal(optChange.change, 'modified');

    // Platform cfg table is preserved verbatim and targets real-gfx via workspace.dependencies rename/path.
    const wasmEdge = graph.base.edges.find(
        (e) => e.from === 'ignored-extra' && e.to === 'real-gfx' && e.platform === 'cfg(target_arch = "wasm32")',
    );
    assert.ok(wasmEdge);
    assert.equal(wasmEdge.anchor.file, 'crates/ignored-extra/Cargo.toml');

    // External dependency counted on ignored-extra (serde).
    const extraCrate = graph.base.crates.find((c) => c.id === 'ignored-extra');
    assert.equal(extraCrate.external, 1);

    // Dev dependency captured.
    assert.ok(graph.base.edges.some((e) => e.from === 'ignored-extra' && e.dependencyKind === 'dev'));

    // Unsupported workspace key limit (missing-ws in [workspace.dependencies]) is never dropped.
    assert.ok(
        graph.base.limits.some((l) => l.kind === 'unsupported-key' && l.file === 'crates/ignored-extra/Cargo.toml'),
    );

    // Uncaptured or unparseable manifests never drop their limits even when no workspace root parses.
    const badSide = await buildRustSide({
        revision: 'bad000',
        files: { 'Cargo.toml': '[workspace\nbroken' },
        inventory: ['Cargo.toml', 'crates/missing/Cargo.toml'],
    });
    assert.ok(badSide);
    assert.equal(badSide.limits[0].kind, 'manifest-unparsed');
    assert.equal(badSide.limits[1].kind, 'manifest-uncaptured');
    assert.equal(badSide.limits[0].file, 'Cargo.toml');
    assert.equal(badSide.limits[0].detail.includes('Cargo.toml'), false);
    assert.equal(badSide.limits[1].detail, 'Cargo manifest text was not captured in the snapshot');
});

test('Cargo parser discovers workspaces and standalone crates and resolves path deps by folder', async () => {
    const side = await buildRustSide({
        revision: 'ws111',
        files: {
            'Cargo.toml': `[workspace]
members = ["crates/*"]
exclude = ["vendor/shared"]
`,
            'crates/app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"

[dependencies]
shared = { path = "../../vendor/shared" }
`,
            'crates/shared/Cargo.toml': `[package]
name = "shared"
version = "0.1.0"
`,
            'vendor/shared/Cargo.toml': `[package]
name = "shared"
version = "0.1.0"
`,
            'tools/bench/Cargo.toml': `[package]
name = "bench"
version = "0.1.0"

[workspace]

[dependencies]
app = { path = "../../crates/app" }
shared = { path = "../../crates/shared" }
`,
            'scratch/orphan/Cargo.toml': `[package]
name = "orphan"
version = "0.1.0"

[dependencies]
app = { path = "../../crates/app" }
`,
        },
    });
    assert.ok(side);
    assert.deepEqual(side.workspaces.map((workspace) => workspace.manifest).sort(), [
        'Cargo.toml',
        'tools/bench/Cargo.toml',
    ]);
    assert.deepEqual(side.crates.map((c) => c.id).sort(), ['app', 'bench', 'orphan', 'shared']);
    assert.deepEqual(side.edges.map((e) => `${e.from} -> ${e.to}`).sort(), [
        'bench -> app',
        'bench -> shared',
        'orphan -> app',
    ]);
    // vendor/shared is excluded from the workspace, so its path dependency remains external.
    assert.equal(side.crates.find((c) => c.id === 'app').external, 1);
    assert.equal('otherWorkspaces' in side, false);
});

test('duplicate package names across Cargo workspaces use directory-qualified crate ids', async () => {
    const side = await buildRustSide({
        revision: 'duplicates1',
        files: {
            'workspace-a/Cargo.toml': '[workspace]\nmembers = ["crates/shared"]\n',
            'workspace-a/crates/shared/Cargo.toml':
                '[package]\nname = "shared"\nversion = "0.1.0"\n\n[dependencies]\nother = { package = "shared", path = "../../../workspace-b/crates/shared" }\n',
            'workspace-b/Cargo.toml': '[workspace]\nmembers = ["crates/shared"]\n',
            'workspace-b/crates/shared/Cargo.toml': '[package]\nname = "shared"\nversion = "0.1.0"\n',
            'standalone/Cargo.toml': '[package]\nname = "standalone"\nversion = "0.1.0"\n',
        },
    });
    assert.ok(side);
    assert.deepEqual(side.crates.map((crate) => crate.id).sort(), [
        'shared@workspace-a/crates/shared',
        'shared@workspace-b/crates/shared',
        'standalone',
    ]);
    assert.deepEqual(
        side.edges.map((edge) => `${edge.from} -> ${edge.to}`),
        ['shared@workspace-a/crates/shared -> shared@workspace-b/crates/shared'],
    );
});

test('readReviewDirectory skips Rust target/ beside Cargo.toml while keeping src/target/', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-rust-dir-'));
    try {
        fs.mkdirSync(path.join(dir, 'rust', 'target', 'debug'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'src', 'target'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'rust', 'Cargo.toml'), '[workspace]\nmembers = []\n');
        fs.writeFileSync(path.join(dir, 'rust', 'target', 'debug', 'artifact.txt'), 'skip me');
        fs.writeFileSync(path.join(dir, 'src', 'target', 'keep.ts'), 'export const x = 1;\n');

        const snap = readReviewDirectory(dir, 'dir');
        assert.equal(snap.files['rust/Cargo.toml'] !== undefined, true);
        assert.equal(snap.files['rust/target/debug/artifact.txt'], undefined);
        assert.equal(snap.files['src/target/keep.ts'] !== undefined, true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('checkReport and renderReportPages enforce crates checks, platform/feature path hops, evidence and missing sides', async () => {
    const baseFiles = {
        'Cargo.toml': `[workspace]
members = ["crates/*"]

[workspace.dependencies]
app = { path = "crates/app" }
mid-a = { path = "crates/mid-a" }
mid-b = { path = "crates/mid-b" }
leaf = { path = "crates/leaf" }
`,
        'crates/app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"

[features]
enable-b = ["dep:mid-b"]

[dependencies]
mid-a = { workspace = true }
mid-b = { workspace = true, optional = true }

[target.'cfg(target_arch = "wasm32")'.dependencies]
mid-a = { workspace = true }
`,
        'crates/app/src/lib.rs': 'pub fn init() {}\n',
        'crates/mid-a/Cargo.toml': `[package]
name = "mid-a"
version = "0.1.0"

[dependencies]
leaf = { workspace = true }
`,
        'crates/mid-b/Cargo.toml': `[package]
name = "mid-b"
version = "0.1.0"

[dependencies]
leaf = { workspace = true }
`,
        'crates/leaf/Cargo.toml': `[package]
name = "leaf"
version = "0.1.0"
`,
    };
    const headFiles = {
        ...baseFiles,
        'crates/app/Cargo.toml': baseFiles['crates/app/Cargo.toml'].replace(
            '[target.\'cfg(target_arch = "wasm32")\'.dependencies]\nmid-a = { workspace = true }',
            '[target.\'cfg(target_arch = "wasm32")\'.dependencies]\nmid-a = { workspace = true }\nleaf = { workspace = true }',
        ),
        'crates/app/src/lib.rs': 'use leaf::Vec2;\npub fn init() { let _ = Vec2; }\n',
    };

    const bundle = await assembleReviewBundle(
        snapshotFromText(baseFiles, 'base'),
        snapshotFromText(headFiles, 'head'),
        {
            title: 'rust-check-fixture',
        },
    );

    const validYaml = `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${bundle.review.fingerprint}
title: app adds direct wasm32 edge to leaf
crates:
  title: app -> leaf
  bands:
    - { label: app layer, members: [app] }
    - { label: shared, members: [mid-a, g-rest] }
  crates:
    - { id: app, focus: true }
    - { id: mid-a }
    - { id: leaf }
  groups:
    - { id: g-rest, label: 1 other crate, members: [mid-b] }
  edges:
    - { from: app, to: leaf, platform: 'cfg(target_arch = "wasm32")', marker: added, evidence: { file: crates/app/src/lib.rs, line: 1 } }
    - { from: app, to: mid-a, platform: 'cfg(target_arch = "wasm32")' }
    - { from: app, to: mid-a }
    - { from: mid-a, to: leaf }
  paths:
    - { side: base, from: app, to: leaf, through: [mid-a], platform: 'cfg(target_arch = "wasm32")', caption: wasm32 path existed via mid-a }
    - { side: base, from: app, to: leaf, through: [g-rest], features: ['app/enable-b'], caption: optional path existed via mid-b when enable-b is enabled }
`;

    const okRes = resolveReport(parseReportFile(validYaml), bundle);
    assert.equal(okRes.ok, true, JSON.stringify(okRes.findings.filter((f) => f.level === 'fail')));
    const pages = await renderReportPages(okRes.model);
    const txt = renderReportText(okRes.model);
    assert.ok(pages.page.includes('class="pic crates-pic"'));
    assert.ok(pages.page.includes('Full crate graph: 4 crates, 6 edges'));
    assert.ok(txt.includes('added app > leaf > crate-dependency > normal > cfg(target_arch = "wasm32")'));
    // SVG marker ids must be unique across the authored picture and the collapsed full graph.
    const svgIds = [...pages.page.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(svgIds.length, new Set(svgIds).size);
    // Token-only check: no raw hex colors outside tokenCss :root definitions.
    const bodyHtml = pages.page.slice(pages.page.indexOf('</style>'));
    assert.equal(/#[0-9a-f]{3,8}\b/i.test(bodyHtml), false);

    // Mixed group edges (required mid-a + optional mid-b) get marked mixed rather than copying keys[0].
    const mixedGroupYaml = validYaml
        .replace('    - { label: shared, members: [mid-a, g-rest] }\n', '    - { label: shared, members: [g-rest] }\n')
        .replace('    - { id: mid-a }\n', '')
        .replace(
            '    - { id: g-rest, label: 1 other crate, members: [mid-b] }',
            '    - { id: g-rest, label: 2 other crates, members: [mid-a, mid-b] }',
        )
        .replace('    - { from: app, to: mid-a, platform: \'cfg(target_arch = "wasm32")\' }\n', '')
        .replace(
            '    - { from: app, to: mid-a }\n    - { from: mid-a, to: leaf }',
            '    - { from: app, to: g-rest }\n    - { from: g-rest, to: leaf }',
        );
    const mixedRes = resolveReport(parseReportFile(mixedGroupYaml), bundle);
    assert.equal(mixedRes.ok, true, JSON.stringify(mixedRes.findings.filter((f) => f.level === 'fail')));
    const mixedPages = await renderReportPages(mixedRes.model);
    assert.ok(mixedPages.page.includes('class="cedge unchanged mixed"'));

    // Missing Cargo workspace at base reports explicit message.
    const headOnlyBundle = await assembleReviewBundle(
        snapshotFromText({ 'README.md': 'no cargo yet\n' }, 'base'),
        snapshotFromText(headFiles, 'head'),
        { title: 'head-only-rust' },
    );
    const headOnlyYaml = `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${headOnlyBundle.review.fingerprint}
crates:
  crates:
    - { id: app, marker: added }
    - { id: mid-a, marker: added }
    - { id: mid-b, marker: added }
    - { id: leaf, marker: added }
  edges:
    - { from: app, to: mid-a, marker: added }
    - { from: app, to: mid-a, platform: 'cfg(target_arch = "wasm32")', marker: added }
    - { from: app, to: mid-b, marker: added }
    - { from: app, to: leaf, platform: 'cfg(target_arch = "wasm32")', marker: added, evidence: { file: crates/app/src/lib.rs, line: 1 } }
    - { from: mid-a, to: leaf, marker: added }
    - { from: mid-b, to: leaf, marker: added }
`;
    const headOnlyRes = resolveReport(parseReportFile(headOnlyYaml), headOnlyBundle);
    assert.equal(headOnlyRes.ok, true, JSON.stringify(headOnlyRes.findings.filter((f) => f.level === 'fail')));
    const headOnlyPages = await renderReportPages(headOnlyRes.model);
    assert.ok(headOnlyPages.page.includes('No Cargo workspace captured at directory (base).'));

    // Broken spec exercising every failure kind:
    // 1. marker disagrees with diff (unchanged instead of added)
    // 2. nonexistent edge
    // 3. group count wrong ("9 other crates" vs 1 member) + group hides changed edge (leaf in group)
    // 4. path claim fails when optional feature or platform is missing
    // 5. bad evidence line (line 2 does not use leaf as `use leaf`) + bad caption file:line
    const brokenYaml = `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${bundle.review.fingerprint}
crates:
  caption: see nonexistent/file.rs:99
  crates:
    - { id: app }
    - { id: mid-a, marker: modified }
  groups:
    - { id: g-rest, label: 9 other crates, members: [mid-b, leaf] }
  edges:
    - { from: app, to: g-rest, marker: unchanged }
    - { from: app, to: mid-a, marker: added, evidence: { file: crates/app/src/lib.rs, line: 2 } }
    - { from: mid-a, to: mid-b, marker: unchanged }
  paths:
    - { side: base, from: app, to: leaf, through: [mid-b], caption: missing optional feature }
    - { side: base, from: app, to: leaf, through: mid-a, caption: non-list through must fail cleanly }
`;
    const badRes = resolveReport(parseReportFile(brokenYaml), bundle);
    assert.equal(badRes.ok, false);
    const msgs = badRes.findings.filter((f) => f.level === 'fail').map((f) => `${f.what}: ${f.message}`);
    assert.ok(
        msgs.some((m) => m.includes('marker must be added/removed/unchanged')),
        msgs.join('\n'),
    );
    assert.ok(
        msgs.some((m) => m.includes('through must list at least one crate or group')),
        msgs.join('\n'),
    );
    assert.ok(
        msgs.some((m) => m.includes('says 9, but the group has 2 members')),
        msgs.join('\n'),
    );
    assert.ok(
        msgs.some((m) => m.includes('is hidden inside group g-rest')),
        msgs.join('\n'),
    );
    assert.ok(
        msgs.some((m) => m.includes('no such dependency exists at either side')),
        msgs.join('\n'),
    );
    assert.ok(
        msgs.some((m) => m.includes('no normal (any platform) non-optional dependency app → mid-b')),
        msgs.join('\n'),
    );
    assert.ok(
        msgs.some((m) => m.includes('does not resolve to a use edge from app to mid-a')),
        msgs.join('\n'),
    );
    assert.ok(
        msgs.some((m) => m.includes('exists at neither revision')),
        msgs.join('\n'),
    );
});

test('Rust module tree and use resolver handle mod.rs, name.rs, inline mods, crate/self/super/renamed deps and limits', async () => {
    const baseFiles = {
        'Cargo.toml': `[workspace]
members = ["crates/*"]

[workspace.dependencies]
gfx_alias = { path = "crates/real-gfx", package = "real-gfx" }
`,
        'crates/real-gfx/Cargo.toml': `[package]
name = "real-gfx"
version = "0.1.0"
`,
        'crates/real-gfx/src/lib.rs': `pub mod shader;
`,
        'crates/real-gfx/src/shader.rs': `pub struct Shader;
`,
        'crates/app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"

[dependencies]
gfx = { package = "real-gfx", path = "../real-gfx" }
gfx_alias.workspace = true
serde = "1.0"
`,
        'crates/app/src/lib.rs': `mod layers;
mod inline_box {
    pub mod sub;
    pub fn helper() {
        use super::layers::base;
        let _ = base::Tag;
    }
}
#[path = "custom.rs"]
mod custom;
#[cfg(test)]
mod tests {
    use super::*;
}
cfg_if!(mod macro_mod;);
use std::collections::BTreeMap;
use serde::Deserialize;
use gfx::shader::Shader;
use nonexistent_crate::Ghost;
`,
        'crates/app/src/inline_box/sub.rs': `pub fn run() {}
`,
        'crates/app/src/layers/mod.rs': `pub mod base;
`,
        'crates/app/src/layers/base.rs': `use self::detail::Inner;
use super::super::inline_box::sub;
use crate::layers::base::detail::Inner as InnerAlias;
use gfx_alias::shader;
pub mod detail {
    pub struct Inner;
}
pub struct Tag;
`,
        'crates/app/tests/parse_err.rs': `fn bad() {
    let raw = "{}";
    let _ = f(&raw);
    let _ = ;
}
use gfx::shader::Shader;
`,
    };
    const headFiles = {
        ...baseFiles,
        // Line move only on layers/mod.rs + add pub mod stream;
        'crates/app/src/layers/mod.rs': `// comment shifts line\npub mod base;\npub mod stream;\n`,
        'crates/app/src/layers/stream/mod.rs': `pub mod draw;\npub use draw::Stream;\n`,
        'crates/app/src/layers/stream/draw.rs': `use crate::layers::base::Tag;\npub struct Stream;\n`,
        'crates/app/src/lib.rs': baseFiles['crates/app/src/lib.rs'] + '\nuse crate::layers::stream::Stream;\n',
    };

    const graph = await buildRustGraph(
        { revision: 'base111', files: baseFiles },
        {
            revision: 'head222',
            files: headFiles,
            inventory: [...Object.keys(headFiles), 'crates/app/src/missing_uncap.rs'],
        },
    );
    assert.ok(graph && graph.base && graph.head);

    const modIds = graph.head.modules.map((m) => m.id);
    assert.ok(modIds.includes('app'));
    assert.ok(modIds.includes('app::inline_box'));
    assert.ok(modIds.includes('app::inline_box::sub'));
    assert.ok(modIds.includes('app::layers'));
    assert.ok(modIds.includes('app::layers::base'));
    assert.ok(modIds.includes('app::layers::base::detail'));
    assert.ok(modIds.includes('app::layers::stream'));
    assert.ok(modIds.includes('app::layers::stream::draw'));

    // `crate::`, `self::`, `super::`, and renamed deps resolve cleanly; external `std`/`serde` are omitted.
    const baseUses = graph.base.uses;
    assert.ok(
        baseUses.some((u) => u.from === 'app' && u.to === 'real-gfx::shader' && u.path === 'gfx::shader::Shader'),
    );
    assert.ok(
        baseUses.some(
            (u) => u.from === 'app::layers::base' && u.to === 'real-gfx::shader' && u.path === 'gfx_alias::shader',
        ),
    );
    assert.ok(
        baseUses.some(
            (u) =>
                u.from === 'app::layers::base' &&
                u.to === 'app::layers::base::detail' &&
                u.path === 'self::detail::Inner',
        ),
    );
    assert.ok(
        baseUses.some(
            (u) =>
                u.from === 'app::layers::base' &&
                u.to === 'app::inline_box::sub' &&
                u.path === 'super::super::inline_box::sub',
        ),
    );
    assert.ok(
        baseUses.some(
            (u) => u.from === 'app::inline_box' && u.to === 'app::layers::base' && u.path === 'super::layers::base',
        ),
    );
    assert.equal(
        baseUses.some((u) => u.path.startsWith('std::') || u.path.startsWith('serde::')),
        false,
    );

    // Line move on `pub mod base;` does NOT appear as a module change; added `stream` and `stream::draw` do.
    assert.equal(
        graph.moduleChanges.some((c) => c.id === 'app::layers::base'),
        false,
    );
    assert.deepEqual(graph.moduleChanges.map((c) => `${c.change}:${c.id}`).sort(), [
        'added:app::layers::stream',
        'added:app::layers::stream::draw',
    ]);
    assert.ok(
        graph.useChanges.some(
            (c) => c.change === 'added' && c.head.from === 'app' && c.head.to === 'app::layers::stream',
        ),
    );
    assert.ok(
        graph.useChanges.some(
            (c) =>
                c.change === 'added' &&
                c.head.from === 'app::layers::stream::draw' &&
                c.head.to === 'app::layers::base',
        ),
    );

    const limitKinds = new Set(graph.base.limits.map((l) => l.kind));
    assert.ok(
        graph.base.limits.some((limit) => limit.kind === 'module-missing' && limit.detail.includes('mod custom')),
    );
    assert.ok(limitKinds.has('cfg-module'));
    assert.ok(limitKinds.has('macro-module'));
    assert.ok(limitKinds.has('use-unresolved'));
    assert.deepEqual(
        graph.base.limits.filter((l) => l.kind === 'rust-parse-error').map(({ file, line }) => ({ file, line })),
        [{ file: 'crates/app/tests/parse_err.rs', line: 4 }],
    );
    assert.ok(
        baseUses.some(
            (u) =>
                u.from === 'app/test:parse_err' &&
                u.to === 'real-gfx::shader' &&
                u.anchor.file === 'crates/app/tests/parse_err.rs',
        ),
    );
});

test('crates check and render verify drawn modules, resolved use evidence, hidden uses, and compound SVG output', async () => {
    const baseFiles = {
        'Cargo.toml': `[workspace]
members = ["crates/*"]
`,
        'crates/core/Cargo.toml': `[package]
name = "core"
version = "0.1.0"
`,
        'crates/core/src/lib.rs': `pub mod old_api;
`,
        'crates/core/src/old_api.rs': `pub fn old() {}
`,
        'crates/app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"

[dependencies]
core = { path = "../core" }
`,
        'crates/app/src/lib.rs': `pub mod ui;
// use core::new_api::added_fn;
`,
        'crates/app/src/ui.rs': `use core::old_api::old;
pub fn render() { old(); }
`,
    };
    const headFiles = {
        ...baseFiles,
        'crates/core/src/lib.rs': `pub mod old_api;\npub mod new_api;\n`,
        'crates/core/src/new_api.rs': `pub fn added_fn() {}\n`,
        'crates/app/src/ui.rs': `use core::old_api::old;\nuse core::new_api::added_fn;\npub fn render() { old(); added_fn(); }\n`,
    };
    const bundle = await assembleReviewBundle(
        snapshotFromText(baseFiles, 'base'),
        snapshotFromText(headFiles, 'head'),
        {
            title: 'rust-slice-2-report',
        },
    );

    const factsTxt = renderFactsText(reportFacts(bundle));
    assert.ok(factsTxt.includes('module changes: 1'));
    assert.ok(factsTxt.includes('added core::new_api [file] crates/core/src/lib.rs:2@head'));
    assert.ok(factsTxt.includes('use edge changes: 1'));
    assert.ok(
        factsTxt.includes('added app::ui -> core::new_api (core::new_api::added_fn) crates/app/src/ui.rs:2@head'),
    );

    const validYaml = `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${bundle.review.fingerprint}
title: app ui uses new core module
crates:
  title: app -> core modules
  crates:
    - { id: app, focus: true }
    - { id: core }
  edges:
    - { from: app, to: core }
  modules:
    - { id: app::ui }
    - { id: core::new_api, marker: added }
  uses:
    - { from: app::ui, to: core::new_api, marker: added, file: crates/app/src/ui.rs, line: 2 }
`;
    const okRes = resolveReport(parseReportFile(validYaml), bundle);
    assert.equal(okRes.ok, true, JSON.stringify(okRes.findings.filter((f) => f.level === 'fail')));
    const pages = await renderReportPages(okRes.model);
    const reportTxt = renderReportText(okRes.model);
    assert.ok(pages.page.includes('class="cmod added"'));
    assert.ok(pages.page.includes('class="cuse added"'));
    assert.ok(reportTxt.includes('module added core::new_api [file] crates/core/src/lib.rs:2@head'));
    assert.ok(
        reportTxt.includes('use added app::ui -> core::new_api (core::new_api::added_fn) crates/app/src/ui.rs:2@head'),
    );
    const bodyHtml = pages.page.slice(pages.page.indexOf('</style>'));
    assert.equal(/#[0-9a-f]{3,8}\b/i.test(bodyHtml), false);

    // Compound crate narrower in children (`lib` = 41px) than crate title (`audio-web-render` = 149px) must still expand under bands + DOWN.
    const wideSvg = await crateSvg(
        {
            bands: [
                { label: 'web', members: ['audio-web-render'] },
                { label: 'render', members: ['audio-render'] },
            ],
            nodes: [
                {
                    id: 'audio-web-render',
                    label: 'audio-web-render',
                    panelId: 'crate-audio-web-render',
                    modules: [{ id: 'mod:audio-web-render', label: 'lib', panelId: 'crate-mod-0' }],
                },
                { id: 'audio-render', label: 'audio-render', panelId: 'crate-audio-render' },
            ],
            edges: [
                {
                    id: 'e0',
                    from: 'audio-web-render',
                    to: 'audio-render',
                    marker: 'unchanged',
                    dependencyKind: 'normal',
                    optional: false,
                    panelId: 'crate-edge-0',
                },
            ],
            uses: [
                {
                    id: 'u0',
                    from: 'mod:audio-web-render',
                    to: 'audio-render',
                    marker: 'added',
                    panelId: 'crate-use-0',
                },
            ],
        },
        'compound min width',
    );
    const compoundRect = /<g class="crate compound"[^>]*><rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/.exec(wideSvg);
    assert.ok(compoundRect, 'expected compound crate rect');
    const compoundX = Number(compoundRect[1]);
    const compoundW = Number(compoundRect[2]);
    const minExpectedW = advance('title', 'audio-web-render') + 24;
    assert.ok(compoundW >= minExpectedW, `compound width ${compoundW} must be >= ${minExpectedW}`);
    const childModRect = /<g class="cmod"[^>]*><rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/.exec(wideSvg);
    assert.ok(childModRect, 'expected child module rect');
    const childX = Number(childModRect[1]);
    const childW = Number(childModRect[2]);
    assert.ok(childX > compoundX && childX + childW < compoundX + compoundW);
    assert.ok(wideSvg.indexOf('<g class="crate-head"') > wideSvg.indexOf('<g class="cuse'));

    // 1. Drawn crate edge `app -> core` without `uses` or `evidence` must fail because changed use edge is hidden.
    const hiddenUseYaml = `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${bundle.review.fingerprint}
crates:
  crates:
    - { id: app }
    - { id: core }
  edges:
    - { from: app, to: core }
`;
    const hiddenRes = resolveReport(parseReportFile(hiddenUseYaml), bundle);
    assert.equal(hiddenRes.ok, false);
    assert.ok(
        hiddenRes.findings.some((f) => f.level === 'fail' && f.message.includes('is hidden behind drawn crate edge')),
    );

    // 2. Comment line matching regex text (`// use core::new_api::added_fn;`), untouched module, and wrong marker must fail.
    const brokenYaml = `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${bundle.review.fingerprint}
crates:
  crates:
    - { id: app }
    - { id: core }
  edges:
    - { from: app, to: core, evidence: { file: crates/app/src/lib.rs, line: 2 } }
  modules:
    - { id: core::old_api }
    - { id: core::new_api, marker: unchanged }
  uses:
    - { from: app::ui, to: core::new_api, marker: added }
`;
    const badRes = resolveReport(parseReportFile(brokenYaml), bundle);
    assert.equal(badRes.ok, false);
    const badMsgs = badRes.findings.filter((f) => f.level === 'fail').map((f) => `${f.what}: ${f.message}`);
    assert.ok(
        badMsgs.some((m) => m.includes('does not resolve to a use edge from app to core')),
        badMsgs.join('\n'),
    );
    assert.ok(
        badMsgs.some((m) => m.includes('is untouched by the change and has no drawn use edge')),
        badMsgs.join('\n'),
    );
    assert.ok(
        badMsgs.some((m) => m.includes('marked unchanged, but the diff says added')),
        badMsgs.join('\n'),
    );
    assert.ok(
        badMsgs.some((m) => m.includes('app::ui is not a drawn module or crate')),
        badMsgs.join('\n'),
    );
});

test('per-target module trees keep separate crate:: roots when lib and bin share a module file', async () => {
    const side = await buildRustSide({
        revision: 'targets1',
        files: {
            'Cargo.toml': `[workspace]
members = ["crates/probe"]
`,
            'crates/probe/Cargo.toml': `[package]
name = "probe"
version = "0.1.0"
`,
            'crates/probe/src/lib.rs': `pub mod common;
`,
            'crates/probe/src/main.rs': `mod common;
use crate::common::f;
fn main() { f(); }
`,
            'crates/probe/src/common.rs': `pub fn f() {}
`,
        },
    });
    assert.ok(side);
    const modIds = side.modules.map((m) => m.id);
    assert.ok(modIds.includes('probe::common'), modIds.join(', '));
    assert.ok(modIds.includes('probe/bin:main::common'), modIds.join(', '));
    assert.ok(
        side.uses.some(
            (u) => u.from === 'probe/bin:main' && u.to === 'probe/bin:main::common' && u.path === 'crate::common::f',
        ),
        JSON.stringify(side.uses),
    );
});

test('literal #[path] modules resolve uses while cfg-limited modules stay unresolved', async () => {
    const side = await buildRustSide({
        revision: 'unmod1',
        files: {
            'Cargo.toml': `[workspace]
members = ["."]

[package]
name = "root-pkg"
version = "0.1.0"
`,
            'src/lib.rs': `#[path = "elsewhere.rs"]
mod platform;
#[cfg(feature = "extra")]
mod opt_only;
use crate::platform;
use crate::platform::Item;
use crate::opt_only::Opt;
`,
            'src/elsewhere.rs': `pub struct Item;
`,
            'tests/integration.rs': `use root_pkg::platform;
`,
        },
    });
    assert.ok(side);
    assert.ok(side.modules.some((m) => m.id === 'root-pkg/test:integration'));
    assert.ok(side.modules.some((module) => module.id === 'root-pkg::platform' && module.file === 'src/elsewhere.rs'));
    assert.deepEqual(side.uses.map((useEdge) => useEdge.path).sort(), [
        'crate::platform',
        'crate::platform::Item',
        'root_pkg::platform',
    ]);
    const unresolved = side.limits.filter((l) => l.kind === 'use-unresolved');
    assert.equal(unresolved.length, 1, JSON.stringify(unresolved));
    assert.ok(unresolved.some((l) => l.detail.includes('crate::opt_only::Opt') && l.detail.includes('cfg-module')));
});

test('module-scope include! and file-including macros emit macro-module limits naming the file without expanding', async () => {
    const side = await buildRustSide({
        revision: 'inc1',
        files: {
            'Cargo.toml': `[workspace]
members = ["."]

[package]
name = "inc-pkg"
version = "0.1.0"
`,
            'src/lib.rs': `include!("parts.rs");
std::include!("extra.rs");
tonic::include_proto!("svc.v1");
pub mod inner {
    include!("inner_part.rs");
}
`,
            'src/parts.rs': `pub mod platform {}
`,
            'src/extra.rs': `pub fn helper() {}
`,
            'src/inner_part.rs': `pub struct Nested;
`,
        },
    });
    assert.ok(side);
    assert.deepEqual(side.modules.map((m) => m.id).sort(), ['inc-pkg', 'inc-pkg::inner']);
    const macroLimits = side.limits.filter((l) => l.kind === 'macro-module');
    assert.equal(macroLimits.length, 4, JSON.stringify(macroLimits));
    for (const needle of ['"parts.rs"', '"extra.rs"', '"svc.v1"', '"inner_part.rs"']) {
        assert.ok(
            macroLimits.some((l) => l.file === 'src/lib.rs' && l.detail.includes(needle)),
            `missing macro-module limit for ${needle}: ${JSON.stringify(macroLimits)}`,
        );
    }
});

test('unknown final use segment stays unresolved instead of promoting to enclosing module', async () => {
    const side = await buildRustSide({
        revision: 'unknown-use1',
        files: {
            'Cargo.toml': `[workspace]
members = ["crates/*"]
`,
            'crates/core/Cargo.toml': `[package]
name = "core-pkg"
version = "0.1.0"

[dependencies]
ext = "1.0"
`,
            'crates/core/src/lib.rs': `include!("parts.rs");
pub use ext::Vec2;
pub mod sub;
use crate::platform as platform_module;
use crate::sub::MissingItem;
`,
            'crates/core/src/parts.rs': `pub mod platform {}
`,
            'crates/core/src/sub.rs': `pub struct Present;
`,
            'crates/app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"

[dependencies]
core-pkg = { path = "../core" }
`,
            'crates/app/src/lib.rs': `use core_pkg::Vec2;
use core_pkg::Absent;
`,
        },
    });
    assert.ok(side);
    assert.deepEqual(
        side.uses.map((u) => `${u.from} -> ${u.to} (${u.path})`),
        ['app -> core-pkg (core_pkg::Vec2)'],
    );
    const unresolved = side.limits.filter((l) => l.kind === 'use-unresolved');
    assert.equal(unresolved.length, 3, JSON.stringify(unresolved));
    assert.ok(
        unresolved.some((l) => l.file === 'crates/core/src/lib.rs' && l.detail.includes('"crate::platform"')),
        JSON.stringify(unresolved),
    );
    assert.ok(
        unresolved.some((l) => l.file === 'crates/core/src/lib.rs' && l.detail.includes('"crate::sub::MissingItem"')),
        JSON.stringify(unresolved),
    );
    assert.ok(
        unresolved.some((l) => l.file === 'crates/app/src/lib.rs' && l.detail.includes('"core_pkg::Absent"')),
        JSON.stringify(unresolved),
    );
});

test('crates report deduplicates identical base and head limits and labels sides', async () => {
    const sharedFiles = {
        'Cargo.toml': `[workspace]
members = ["crates/*"]
`,
        'crates/app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"
`,
        'crates/app/tests/parse_err.rs': `fn bad() {
    let _ = 0;
    let _ = ;
}
`,
    };
    const baseFiles = {
        ...sharedFiles,
        'crates/app/src/lib.rs': `use crate::OnlyBaseMissing;
pub fn keep() {}
`,
    };
    const headFiles = {
        ...sharedFiles,
        'crates/app/src/lib.rs': `use crate::OnlyHeadMissing;
pub fn keep() {}
`,
    };
    const bundle = await assembleReviewBundle(
        snapshotFromText(baseFiles, 'base'),
        snapshotFromText(headFiles, 'head'),
        { title: 'dedupe-limits' },
    );
    const yaml = `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${bundle.review.fingerprint}
title: dedupe limits
crates:
  title: app crates
  crates:
    - { id: app, focus: true }
`;
    const res = resolveReport(parseReportFile(yaml), bundle);
    assert.equal(res.ok, true, JSON.stringify(res.findings.filter((f) => f.level === 'fail')));
    const parseLimits = res.model.crates.limits.filter((l) => l.kind === 'rust-parse-error');
    assert.equal(parseLimits.length, 1, JSON.stringify(parseLimits));
    assert.deepEqual(parseLimits[0].sides, ['base', 'head']);

    const pages = await renderReportPages(res.model);
    const reportTxt = renderReportText(res.model);
    assert.equal(pages.page.split('Limit at base and head: rust-parse-error').length - 1, 1);
    assert.ok(pages.page.includes('Limit at base: use-unresolved'));
    assert.ok(pages.page.includes('Limit at head: use-unresolved'));
    assert.equal(
        reportTxt.split('limit rust-parse-error crates/app/tests/parse_err.rs:3 at base and head:').length - 1,
        1,
    );
    assert.ok(reportTxt.includes('limit use-unresolved crates/app/src/lib.rs:1 at base:'));
    assert.ok(reportTxt.includes('limit use-unresolved crates/app/src/lib.rs:1 at head:'));
});

test('enum variant suffixes resolve known variants and keep missing variants unresolved', async () => {
    const side = await buildRustSide({
        revision: 'enum-suffix1',
        files: {
            'Cargo.toml': `[workspace]
members = ["."]

[package]
name = "enum-pkg"
version = "0.1.0"
`,
            'src/lib.rs': `pub mod modes;
use crate::modes::Mode::{Valid, Missing};
pub use crate::modes::Mode as PublicMode;
use PublicMode::{Valid as AlsoValid, Absent};
`,
            'src/modes.rs': `pub enum Mode {
    Valid,
}
`,
        },
    });
    assert.ok(side);
    assert.deepEqual(
        side.uses.map((u) => `${u.from} -> ${u.to} (${u.path})`),
        [
            'enum-pkg -> enum-pkg::modes (crate::modes::Mode::Valid)',
            'enum-pkg -> enum-pkg::modes (crate::modes::Mode)',
            'enum-pkg -> enum-pkg::modes (PublicMode::Valid)',
        ],
    );
    const unresolved = side.limits.filter((l) => l.kind === 'use-unresolved');
    assert.equal(unresolved.length, 2, JSON.stringify(unresolved));
    assert.ok(
        unresolved.some((l) => l.detail.includes('"crate::modes::Mode::Missing"') && l.detail.includes('Missing')),
        JSON.stringify(unresolved),
    );
    assert.ok(
        unresolved.some((l) => l.detail.includes('"PublicMode::Absent"') && l.detail.includes('Absent')),
        JSON.stringify(unresolved),
    );
});

test('item-defining macros emit one grouped use-unverified limit per target module and certify re-exports', async () => {
    const side = await buildRustSide({
        revision: 'item-macro1',
        files: {
            'Cargo.toml': `[workspace]
members = ["crates/*"]
`,
            'crates/types/Cargo.toml': `[package]
name = "types-pkg"
version = "0.1.0"
`,
            'crates/types/src/lib.rs': `pub mod ids;
pub use ids::{BuildingHandle, LootHandle, TargetHandle, UnitHandle};
`,
            'crates/types/src/ids.rs': `macro_rules! handle_type {
    ($name:ident) => { pub struct $name; };
}
handle_type!(BuildingHandle);
handle_type!(UnitHandle);
handle_type!(LootHandle);
pub enum TargetHandle {
    Unit(UnitHandle),
}
`,
            'crates/app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"

[dependencies]
types-pkg = { path = "../types" }
`,
            'crates/app/src/lib.rs': `use types_pkg::{BuildingHandle, UnitHandle};
use types_pkg::TargetHandle::Unit;
`,
            'crates/app/src/other.rs': `use types_pkg::{BuildingHandle, LootHandle};
`,
        },
    });
    assert.ok(side);
    assert.equal(side.limits.filter((l) => l.kind === 'use-unresolved').length, 0);
    const unverified = side.limits.filter((l) => l.kind === 'use-unverified');
    assert.equal(unverified.length, 1, JSON.stringify(unverified));
    assert.equal(unverified[0].file, 'crates/types/src/ids.rs');
    assert.ok(unverified[0].detail.includes('types-pkg::ids: 3 names not checked: item-making macro'));
    for (const n of ['BuildingHandle', 'LootHandle', 'UnitHandle']) {
        assert.ok(unverified[0].detail.includes(n), unverified[0].detail);
    }
    assert.ok(
        side.uses.some((u) => u.from === 'app' && u.to === 'types-pkg' && u.path === 'types_pkg::BuildingHandle'),
    );
    assert.ok(
        side.uses.some((u) => u.from === 'app' && u.to === 'types-pkg' && u.path === 'types_pkg::TargetHandle::Unit'),
    );
});

test('glob re-export target modules emit one grouped use-unverified limit instead of per-use limits', async () => {
    const side = await buildRustSide({
        revision: 'glob-reexport1',
        files: {
            'Cargo.toml': `[workspace]
members = ["."]

[package]
name = "glob-pkg"
version = "0.1.0"
`,
            'src/lib.rs': `pub mod reexport;
pub mod plain;
mod consumer_a {
    use crate::reexport::{Alpha, Beta};
    use crate::plain::Missing;
}
mod consumer_b {
    use crate::reexport::Alpha;
}
`,
            'src/reexport.rs': `mod hidden;
pub use hidden::*;
`,
            'src/reexport/hidden.rs': `pub struct Alpha;
pub struct Beta;
`,
            'src/plain.rs': `pub struct OnlyHere;
`,
        },
    });
    assert.ok(side);
    const unverified = side.limits.filter((l) => l.kind === 'use-unverified');
    assert.equal(unverified.length, 1, JSON.stringify(unverified));
    assert.equal(unverified[0].file, 'src/reexport.rs');
    assert.ok(unverified[0].detail.includes('glob-pkg::reexport: 2 names not checked: glob re-export'));
    assert.ok(unverified[0].detail.includes('Alpha') && unverified[0].detail.includes('Beta'));
    assert.ok(
        side.uses.some(
            (u) =>
                u.from === 'glob-pkg::consumer_a' &&
                u.to === 'glob-pkg::reexport' &&
                u.path === 'crate::reexport::Alpha',
        ),
    );
    assert.ok(
        side.uses.some(
            (u) =>
                u.from === 'glob-pkg::consumer_b' &&
                u.to === 'glob-pkg::reexport' &&
                u.path === 'crate::reexport::Alpha',
        ),
    );
    const unresolved = side.limits.filter((l) => l.kind === 'use-unresolved');
    assert.equal(unresolved.length, 1, JSON.stringify(unresolved));
    assert.ok(unresolved[0].detail.includes('"crate::plain::Missing"'));
});

test('crates check requires evidence when either side of a changed use is production', async () => {
    const baseFiles = {
        'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
        'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
        'crates/core/src/lib.rs': 'pub mod api;\n',
        'crates/core/src/api.rs': 'pub fn f() {}\n',
        'crates/app/Cargo.toml':
            '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\ncore = { path = "../core" }\n',
        'crates/app/src/lib.rs': 'pub mod ui;\n',
        'crates/app/src/ui.rs': 'pub fn render() {}\n',
    };
    const headFiles = {
        ...baseFiles,
        'crates/app/src/lib.rs': 'pub mod ui;\n#[cfg(test)]\nmod tests {\n    use core::api::f;\n}\n',
        'crates/app/tests/it.rs': 'use core::api::f;\n',
    };
    const productionFiles = {
        ...headFiles,
        'crates/app/src/ui.rs': 'use core::api::f;\npub fn render() { f(); }\n',
    };
    const productionUseFiles = {
        ...baseFiles,
        'crates/app/src/ui.rs': 'use core::api::f;\npub fn render() { f(); }\n',
    };
    const testUseFiles = {
        ...baseFiles,
        'crates/app/src/ui.rs': '#[cfg(test)]\nuse core::api::f;\npub fn render() {}\n',
    };
    const bundleOf = (base, head) =>
        assembleReviewBundle(snapshotFromText(base, 'base'), snapshotFromText(head, 'head'), { title: 't' });
    const yamlOf = (bundle, testUses) => `format: archlens-report/1
baseRevision: directory
headRevision: directory
fingerprint: ${bundle.review.fingerprint}
crates:
${testUses ? '  testUses: true\n' : ''}  crates:
    - { id: app }
    - { id: core }
  edges:
    - { from: app, to: core }
`;
    const failures = (res) => res.findings.filter((f) => f.level === 'fail').map((f) => f.message);
    const hiddenUses = (res) => failures(res).filter((m) => m.includes('is hidden behind drawn crate edge'));
    const resultOf = async (base, head, testUses) => {
        const bundle = await bundleOf(base, head);
        return resolveReport(parseReportFile(yamlOf(bundle, testUses)), bundle);
    };

    const skipped = await resultOf(baseFiles, headFiles);
    assert.equal(skipped.ok, true, failures(skipped).join('\n'));
    assert.ok(
        skipped.findings.some(
            (f) =>
                f.level === 'warn' &&
                f.what === 'edge app → core' &&
                f.message.startsWith('2 changed test-only use edge(s) not checked') &&
                f.message.includes('crates/app/src/lib.rs:4') &&
                f.message.includes('crates/app/tests/it.rs:1'),
        ),
        JSON.stringify(skipped.findings),
    );

    const checked = await resultOf(baseFiles, headFiles, true);
    assert.equal(checked.ok, false);
    assert.equal(hiddenUses(checked).length, 2);

    const production = await resultOf(baseFiles, productionFiles);
    const productionMsgs = hiddenUses(production);
    assert.equal(productionMsgs.length, 1, productionMsgs.join('\n'));
    assert.ok(productionMsgs[0].includes('crates/app/src/ui.rs:1'));

    const productionToTestOnly = await resultOf(productionUseFiles, testUseFiles);
    assert.equal(hiddenUses(productionToTestOnly).length, 1, failures(productionToTestOnly).join('\n'));

    const testOnlyToProduction = await resultOf(testUseFiles, productionUseFiles);
    assert.equal(hiddenUses(testOnlyToProduction).length, 1, failures(testOnlyToProduction).join('\n'));

    const testOnlyModuleFiles = {
        ...productionUseFiles,
        'crates/app/src/lib.rs': '#[cfg(test)]\npub mod ui;\n',
        'crates/app/src/ui.rs': 'pub fn render() {}\n',
    };
    const removedProductionUse = await resultOf(productionUseFiles, testOnlyModuleFiles);
    assert.equal(hiddenUses(removedProductionUse).length, 1, failures(removedProductionUse).join('\n'));
    assert.ok(hiddenUses(removedProductionUse)[0].includes('crates/app/src/ui.rs:1'));
});

test('buildRustGraph reuses identical source across both sides and disposes its cached tree', async () => {
    const originalGetRustParser = rustModules.getRustParser;
    const parser = await originalGetRustParser();
    const parsed = [];
    let disposed = 0;
    rustModules.getRustParser = async () => ({
        parse(source, ...args) {
            parsed.push(source);
            const tree = parser.parse(source, ...args);
            const deleteTree = tree.delete.bind(tree);
            return new Proxy(tree, {
                get(target, key) {
                    if (key === 'delete')
                        return () => {
                            disposed += 1;
                            return deleteTree();
                        };
                    const value = Reflect.get(target, key, target);
                    return typeof value === 'function' ? value.bind(target) : value;
                },
            });
        },
    });

    try {
        const files = {
            'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n',
            'src/lib.rs': 'pub fn work() {}\n',
        };
        const base = { ...snapshotFromText(files, 'base'), revision: 'base' };
        const head = { ...snapshotFromText(files, 'head'), revision: 'head' };
        const graph = await buildRustGraph(base, head);

        assert.ok(graph);
        assert.equal(graph.base.crates.length, 1);
        assert.equal(graph.head.crates.length, 1);
        assert.deepEqual(graph.moduleChanges, []);
        assert.deepEqual(parsed, [files['src/lib.rs']]);
        assert.equal(disposed, 1);

        // Same captured revision (same object and distinct clone) reuses one built side instead of building twice.
        parsed.length = 0;
        disposed = 0;
        const sameRev = { ...snapshotFromText(files, 'same'), revision: 'same-sha' };
        const sameRevClone = {
            ...snapshotFromText({ ...files }, 'same-clone'),
            revision: 'same-sha',
            inventory: [...sameRev.inventory],
        };
        const sameGraph = await buildRustGraph(sameRev, sameRev);
        const cloneGraph = await buildRustGraph(sameRev, sameRevClone);
        assert.equal(sameGraph.base, sameGraph.head);
        assert.equal(cloneGraph.base, cloneGraph.head);
        assert.deepEqual(sameGraph, cloneGraph);
        assert.deepEqual(sameGraph.changes, []);
        assert.deepEqual(sameGraph.moduleChanges, []);
        assert.deepEqual(sameGraph.useChanges, []);
        assert.deepEqual(parsed, [files['src/lib.rs'], files['src/lib.rs']]);
        assert.equal(disposed, 2);
    } finally {
        rustModules.getRustParser = originalGetRustParser;
    }
});

test('buildRustGraphInWorker matches buildRustGraph output and skips non-Cargo inputs', async () => {
    const empty = await buildRustGraphInWorker(
        { revision: 'a', files: { 'README.md': 'no cargo\n' } },
        { revision: 'b', files: { 'README.md': 'no cargo\n' } },
    );
    assert.equal(empty, undefined);

    const baseFiles = {
        'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
        'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
        'crates/core/src/lib.rs': 'pub fn old_api() {}\n',
    };
    const headFiles = {
        ...baseFiles,
        'crates/core/src/lib.rs': 'pub fn old_api() {}\npub fn new_api() {}\n',
    };
    const same = { ...snapshotFromText(baseFiles, 'same'), revision: 'same-sha' };
    const head = { ...snapshotFromText(headFiles, 'head'), revision: 'head-sha' };
    assert.deepEqual(await buildRustGraphInWorker(same, same), await buildRustGraph(same, same));
    assert.deepEqual(await buildRustGraphInWorker(same, head), await buildRustGraph(same, head));
});

test('buildRustGraphInWorker restores null-prototype file dictionaries so prototype keys stay missing', async () => {
    const manifest = '[package]\nname = "app"\nversion = "0.1.0"\n\n[lib]\npath = "constructor"\n';
    const base = {
        revision: 'proto-base',
        files: Object.assign(Object.create(null), { 'Cargo.toml': manifest }),
        inventory: ['Cargo.toml'],
    };
    const head = {
        revision: 'proto-head',
        files: Object.assign(Object.create(null), { 'Cargo.toml': manifest }),
        inventory: ['Cargo.toml'],
    };
    const inProcess = await buildRustGraph(base, head);
    const inWorker = await buildRustGraphInWorker(base, head);
    assert.ok(inWorker?.base?.limits.some((l) => l.kind === 'module-missing' && l.file === 'constructor'));
    assert.ok(inWorker?.head?.limits.some((l) => l.kind === 'module-missing' && l.file === 'constructor'));
    assert.deepEqual(inWorker, inProcess);
});

test('buildRustGraphInWorker preserves thrown Error name and message from buildRustGraph', async () => {
    const rev = {
        revision: 'err1',
        files: Object.assign(Object.create(null), {
            'Cargo.toml': '[workspace]\nmembers = [{ toString = "x" }]\n',
        }),
        inventory: ['Cargo.toml'],
    };
    let inProcessError;
    await assert.rejects(
        () => buildRustGraph(rev, rev),
        (err) => {
            inProcessError = err;
            return true;
        },
    );
    assert.equal(inProcessError.name, 'TypeError');
    await assert.rejects(
        () => buildRustGraphInWorker(rev, rev),
        (err) => {
            assert.ok(err instanceof TypeError);
            assert.equal(err.name, inProcessError.name);
            assert.equal(err.message, inProcessError.message);
            return true;
        },
    );
});
