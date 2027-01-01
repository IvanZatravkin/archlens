'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
    RUST_SHIPPED_TARGETS,
    evaluateSpdxExpression,
    generate,
    rustInventory,
} = require('../../scripts/generate-third-party-notices.cjs');
const { MIT_BODY, rustFixture } = require('./notice-fixture.cjs');
const { populateRustAssets } = require('./notice-assets.cjs');

test('Rust inventory covers shipped runtime crates, excludes build/dev/replay crates, records OR choice, and stays deterministic', (t) => {
    const { root, cargoMetadata } = rustFixture(t);
    const rustOpts = populateRustAssets(root);
    const first = generate({ root, cargoMetadata, ...rustOpts });
    const second = generate({ root, cargoMetadata, ...rustOpts });
    assert.equal(first, second);
    assert.deepEqual(RUST_SHIPPED_TARGETS, ['x86_64-unknown-linux-gnu']);
    assert.match(first, /@resvg\/resvg-js applies to the TypeScript CLI only/);
    assert.match(first, /^## normal-crate 1\.0\.0 \(cargo\)/m);
    assert.match(first, /License: MIT OR Apache-2\.0 \(selected: MIT\)/);
    assert.doesNotMatch(first, /build-crate/);
    assert.match(first, /^## win-crate 0\.2\.0 \(cargo\)/m);
    assert.match(first, /License: MIT OR Apache-2\.0 OR LGPL-2\.1-or-later \(selected: MIT\)/);
    assert.doesNotMatch(first, /dev-only-crate/);
    assert.doesNotMatch(first, /replay-only-crate/);
    assert.match(first, /### COPYRIGHT/);
    assert.match(first, /### src\/unicode\/LICENSE/);
    assert.doesNotMatch(first, /Test fixture notice should be skipped/);
    assert.match(first, /Artifact: sha256-a{64}/);
    assert.match(
        first,
        /^## Rust standard library \(std, core, alloc, and bundled runtime deps\) 1\.100\.1 \(embedded\)/m,
    );
    assert.match(first, /2014 Alex Crichton/);
    assert.match(first, /`gimli` 0\.34\.0 — MIT OR Apache-2\.0 — LICENSE-MIT -> text-01/);
    assert.match(first, /`addr-dup` 1\.0\.0 — MIT — LICENSE -> text-01/);
    assert.equal(first.match(/Copyright \(c\) 2016 Shared Text/g)?.length, 1);
    assert.match(first, /^## Sun fdlibm \(e_log\.c, s_log1p\.c\) 1993 \(embedded\)/m);
    assert.match(first, /^## highlight\.js \(ported into Rust\) 11\.10\.0 \(embedded\)/m);
    assert.match(first, /^## minimatch \(ported into Rust\) 10\.2\.6 \(embedded\)/m);
    assert.match(first, /^## yaml \(ported into Rust\) 2\.9\.1 \(embedded\)/m);
});

test('Rust SPDX license gate accepts permissive expressions and rejects copyleft or invalid ones', () => {
    for (const okExpr of [
        'MIT',
        'MIT-0',
        'Apache-2.0',
        'Apache-2.0 WITH LLVM-exception',
        'Apache-2.0 WITH LLVM-exception OR BSL-1.0',
        'BSD-2-Clause',
        'BSD-3-Clause',
        '0BSD OR MIT OR Apache-2.0',
        'ISC',
        'Zlib',
        'Unicode-3.0',
        '(MIT OR Apache-2.0) AND Unicode-DFS-2016',
        'CC0-1.0',
        'Unlicense/MIT',
        'MIT/Apache-2.0',
        'MIT AND (Apache-2.0 OR MPL-2.0)',
        'BSL-1.0',
    ]) {
        assert.equal(evaluateSpdxExpression(okExpr).ok, true, `expected permitted: ${okExpr}`);
    }
    const dualWithLgpl = evaluateSpdxExpression('MIT OR Apache-2.0 OR LGPL-2.1-or-later');
    assert.equal(dualWithLgpl.ok, true);
    assert.deepEqual(dualWithLgpl.selected, ['MIT']);
    assert.deepEqual(dualWithLgpl.unpermitted, ['LGPL-2.1-or-later']);
    assert.deepEqual(evaluateSpdxExpression('Apache-2.0 OR BSL-1.0').selected, ['Apache-2.0']);
    assert.deepEqual(evaluateSpdxExpression('0BSD OR MIT OR Apache-2.0').selected, ['MIT']);
    assert.deepEqual(evaluateSpdxExpression('Apache-2.0 WITH LLVM-exception OR BSL-1.0').selected, [
        'Apache-2.0 WITH LLVM-exception',
    ]);
    assert.deepEqual(evaluateSpdxExpression('BSL-1.0').selected, ['BSL-1.0']);

    for (const badExpr of [
        'GPL-3.0-only',
        'AGPL-3.0-only',
        'LGPL-2.1-only',
        'LGPL-2.1-or-later',
        'MPL-2.0',
        'MIT AND GPL-3.0-only',
        'MIT AND (GPL-3.0-only OR MPL-2.0)',
        '',
        'MIT OR (Apache-2.0',
    ]) {
        assert.equal(evaluateSpdxExpression(badExpr).ok, false, `expected rejected: ${badExpr}`);
    }
});

test('upstream Rust license manifest fills missing root texts, attaches additional notices, and rejects version, commit, or hash drift', (t) => {
    const fx = rustFixture(t);
    const normalDir = path.join(fx.registry, 'normal-crate-1.0.0');
    fs.rmSync(path.join(normalDir, 'LICENSE'));
    fs.rmSync(path.join(normalDir, 'COPYRIGHT'));
    fs.writeFileSync(
        path.join(normalDir, '.cargo_vcs_info.json'),
        JSON.stringify({ git: { sha1: '1234567890abcdef1234567890abcdef12345678' } }),
    );
    const upstreamDir = path.join(fx.root, 'third-party-licenses');
    fs.mkdirSync(path.join(upstreamDir, 'normal-crate-1.0.0'), { recursive: true });
    const licPath = path.join(upstreamDir, 'normal-crate-1.0.0', 'LICENSE');
    fs.writeFileSync(licPath, MIT_BODY);
    const sha256 = crypto.createHash('sha256').update(MIT_BODY).digest('hex');
    const winExtra = 'Additional upstream copyright notice';
    const winSha = crypto.createHash('sha256').update(winExtra).digest('hex');
    fs.writeFileSync(path.join(upstreamDir, 'normal-crate-1.0.0', 'EXTRA'), winExtra);
    const manifest = {
        entries: [
            {
                name: 'normal-crate',
                version: '1.0.0',
                commit: '1234567890abcdef1234567890abcdef12345678',
                files: [
                    {
                        name: 'LICENSE',
                        path: 'normal-crate-1.0.0/LICENSE',
                        source: 'https://example.test/normal-crate/1234567890abcdef1234567890abcdef12345678/LICENSE',
                        sha256,
                    },
                ],
            },
            {
                name: 'win-crate',
                version: '0.2.0',
                commit: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
                additional: true,
                files: [
                    {
                        name: 'EXTRA-NOTICE',
                        path: 'normal-crate-1.0.0/EXTRA',
                        source: 'https://example.test/upstream/abcdefabcdefabcdefabcdefabcdefabcdefabcd/EXTRA',
                        sha256: winSha,
                    },
                ],
            },
        ],
    };
    const manifestPath = path.join(upstreamDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const rows = rustInventory(fx.root, [], { cargoMetadata: fx.cargoMetadata });
    const normalRow = rows.find((r) => r.package === 'normal-crate');
    assert.ok(normalRow.notices.some((n) => n.name.includes('upstream commit 1234567890ab')));
    assert.ok(normalRow.notices.some((n) => n.name === 'src/unicode/LICENSE'));
    assert.match(normalRow.attribution, /Upstream license texts:/);
    const winRow = rows.find((r) => r.package === 'win-crate');
    assert.ok(winRow.notices.some((n) => n.name === 'LICENSE-MIT'));
    assert.ok(winRow.notices.some((n) => n.name.includes('EXTRA-NOTICE')));

    fs.writeFileSync(
        path.join(normalDir, '.cargo_vcs_info.json'),
        JSON.stringify({ git: { sha1: '9999999999999999999999999999999999999999' } }),
    );
    assert.throws(() => rustInventory(fx.root, [], { cargoMetadata: fx.cargoMetadata }), /commit mismatch/);
    fs.writeFileSync(
        path.join(normalDir, '.cargo_vcs_info.json'),
        JSON.stringify({ git: { sha1: '1234567890abcdef1234567890abcdef12345678' } }),
    );

    manifest.entries[0].files[0].sha256 = '0'.repeat(64);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => rustInventory(fx.root, [], { cargoMetadata: fx.cargoMetadata }), /checksum mismatch/);

    manifest.entries[0].files[0].sha256 = sha256;
    manifest.entries[0].version = '9.9.9';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => rustInventory(fx.root, [], { cargoMetadata: fx.cargoMetadata }), /not present in Cargo\.lock/);
});

test('rquickjs-core 0.15.0 uses its pinned upstream MIT license', (t) => {
    const fx = rustFixture(t);
    const projectRoot = path.resolve(__dirname, '../..');
    const sourceManifest = JSON.parse(
        fs.readFileSync(path.join(projectRoot, 'third-party-licenses/manifest.json'), 'utf8'),
    );
    const entry = sourceManifest.entries.find(({ name }) => name === 'rquickjs-core');
    assert.ok(entry);
    assert.equal(entry.version, '0.15.0');
    const license = entry.files.find(({ name }) => name === 'LICENSE');
    assert.ok(license);

    const fixtureLicense = path.join(fx.root, 'third-party-licenses', license.path);
    fs.mkdirSync(path.dirname(fixtureLicense), { recursive: true });
    fs.copyFileSync(path.join(projectRoot, 'third-party-licenses', license.path), fixtureLicense);
    const fixtureManifestPath = path.join(fx.root, 'third-party-licenses/manifest.json');
    fs.writeFileSync(fixtureManifestPath, JSON.stringify({ entries: [entry] }));

    const crateManifest = fx.mkCrate('rquickjs-core', '0.15.0');
    const crateDir = path.dirname(crateManifest);
    fs.writeFileSync(path.join(crateDir, '.cargo_vcs_info.json'), JSON.stringify({ git: { sha1: entry.commit } }));
    fs.appendFileSync(
        path.join(fx.root, 'Cargo.lock'),
        `\n[[package]]\nname = "rquickjs-core"\nversion = "0.15.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${'f'.repeat(64)}"\n`,
    );
    fx.cargoMetadata.packages.push({
        id: 'ext:rquickjs-core',
        name: 'rquickjs-core',
        version: '0.15.0',
        license: 'MIT',
        repository: 'https://github.com/DelSkayn/rquickjs',
        manifest_path: crateManifest,
    });
    fx.cargoMetadata.resolve.nodes[0].deps.push({
        pkg: 'ext:rquickjs-core',
        dep_kinds: [{ kind: null, target: null }],
    });
    fx.cargoMetadata.resolve.nodes.push({ id: 'ext:rquickjs-core', deps: [] });

    const row = rustInventory(fx.root, [], { cargoMetadata: fx.cargoMetadata }).find(
        (item) => item.package === 'rquickjs-core',
    );
    assert.equal(row?.version, '0.15.0');
    assert.match(row?.attribution ?? '', /Upstream license texts:/);
    const licenseNotice = row?.notices.find((notice) => notice.name.includes('upstream commit 65683b3eb73a'));
    assert.match(licenseNotice?.content ?? '', /^MIT License/m);
});

test('rustInventory rejects incomplete license texts, COPYRIGHT/NOTICE alone, and keeps LICENSES/ files', (t) => {
    const mkSingle = (name, version, license, files) => {
        const fx = rustFixture(t);
        const dir = fx.mkCrate(name, version, files);
        fs.writeFileSync(
            path.join(fx.root, 'Cargo.lock'),
            `version = 4\n\n[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${'f'.repeat(64)}"\n`,
        );
        const meta = {
            workspace_members: ['ws:archlens-cli'],
            packages: [
                { id: 'ws:archlens-cli', name: 'archlens-cli', version: '0.1.0', manifest_path: '/ws/cli/Cargo.toml' },
                { id: 'ext:one', name, version, license, repository: 'https://example.test/one', manifest_path: dir },
            ],
            resolve: {
                nodes: [
                    { id: 'ws:archlens-cli', deps: [{ pkg: 'ext:one', dep_kinds: [{ kind: null, target: null }] }] },
                    { id: 'ext:one', deps: [] },
                ],
            },
        };
        return { root: fx.root, meta };
    };

    const andMissingUnicode = mkSingle('c1', '1.0.0', 'MIT AND Unicode-3.0', { 'LICENSE-MIT': MIT_BODY });
    assert.throws(
        () => rustInventory(andMissingUnicode.root, [], { cargoMetadata: andMissingUnicode.meta }),
        /missing text for Unicode-3\.0/,
    );

    const orMissingSelected = mkSingle('c2', '1.0.0', 'MIT OR Apache-2.0', {
        'LICENSE-APACHE': 'Apache License Version 2.0',
    });
    assert.throws(
        () => rustInventory(orMissingSelected.root, [], { cargoMetadata: orMissingSelected.meta }),
        /missing text for MIT/,
    );

    const copyrightOnly = mkSingle('c3', '1.0.0', 'MIT', { COPYRIGHT: 'Copyright (c) 2026 Someone' });
    assert.throws(
        () => rustInventory(copyrightOnly.root, [], { cargoMetadata: copyrightOnly.meta }),
        /missing text for MIT/,
    );

    const noticeOnly = mkSingle('c4', '1.0.0', 'Apache-2.0', { NOTICE: 'Third-party notice only' });
    assert.throws(
        () => rustInventory(noticeOnly.root, [], { cargoMetadata: noticeOnly.meta }),
        /missing text for Apache-2\.0/,
    );

    const licensesDir = mkSingle('c5', '1.0.0', 'MIT AND BSD-3-Clause', {
        LICENSE: MIT_BODY,
        'LICENSES/BSD-3-Clause.txt': 'Redistribution and use in source and binary forms',
    });
    const rows = rustInventory(licensesDir.root, [], { cargoMetadata: licensesDir.meta });
    assert.equal(rows.length, 1);
    assert.ok(rows[0].notices.some((n) => n.name === 'LICENSES/BSD-3-Clause.txt'));
});

test('Rust inventory fails on disallowed license, missing root license text, and missing Cargo.lock checksum', (t) => {
    const disallowed = rustFixture(t);
    disallowed.cargoMetadata.packages.find((pkg) => pkg.name === 'normal-crate').license = 'MPL-2.0';
    assert.throws(
        () => rustInventory(disallowed.root, [], { cargoMetadata: disallowed.cargoMetadata }),
        /Disallowed Rust crate licenses: normal-crate@1\.0\.0/,
    );

    const nestedOnly = rustFixture(t);
    const normalDir = path.join(nestedOnly.registry, 'normal-crate-1.0.0');
    fs.rmSync(path.join(normalDir, 'LICENSE'));
    fs.rmSync(path.join(normalDir, 'COPYRIGHT'));
    assert.throws(
        () => rustInventory(nestedOnly.root, [], { cargoMetadata: nestedOnly.cargoMetadata }),
        /Missing Rust crate license text: normal-crate@1\.0\.0 \(missing text for MIT\)/,
    );

    const badLock = rustFixture(t);
    fs.writeFileSync(path.join(badLock.root, 'Cargo.lock'), 'version = 4\n');
    assert.throws(
        () => rustInventory(badLock.root, [], { cargoMetadata: badLock.cargoMetadata }),
        /Cargo lockfile errors: .*missing Cargo\.lock checksum/,
    );
});
