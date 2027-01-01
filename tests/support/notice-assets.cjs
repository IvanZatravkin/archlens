'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const {
    fdlibmRow,
    fontRow,
    generate,
    portedNoticeRows,
    rustInventory,
    rustStdRow,
    ts7LibsRow,
} = require('../../scripts/generate-third-party-notices.cjs');
const { fixture } = require('./notice-fixture.cjs');

function populateRustAssets(root) {
    const libsDir = path.join(root, 'crates/archlens-tsrs/libs');
    const ts7RsDir = path.join(root, 'crates/archlens-tsrs/src');
    const ts7FilesDir = path.join(ts7RsDir, 'ts7_libs');
    fs.mkdirSync(libsDir, { recursive: true });
    fs.mkdirSync(ts7RsDir, { recursive: true });
    fs.mkdirSync(ts7FilesDir, { recursive: true });
    fs.writeFileSync(path.join(libsDir, 'lib.es5.d.ts.txt'), '// lib es5\n');
    fs.writeFileSync(path.join(libsDir, 'LICENSE'), 'Apache License Version 2.0');
    fs.writeFileSync(path.join(libsDir, 'NOTICE.txt'), 'Microsoft third-party notice');
    fs.writeFileSync(path.join(ts7RsDir, 'ts7_libs.rs'), 'mod files;\npub const TS7_LIB_VERSION: &str = "7.1.2";\n');
    fs.writeFileSync(path.join(ts7FilesDir, 'files.rs'), 'include_str!("../../libs/lib.es5.d.ts.txt")\n');
    const logDir = path.join(root, 'crates/archlens-core/src/js');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
        path.join(logDir, 'log.rs'),
        "// The two functions below follow fdlibm's e_log.c and s_log1p.c.\n// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.\npub fn math_log(x: f64) -> f64 { x }\n",
    );
    const hlDir = path.join(root, 'crates/archlens-report-render/src/highlight');
    fs.mkdirSync(hlDir, { recursive: true });
    fs.writeFileSync(
        path.join(hlDir, 'grammar.rs'),
        '//! The 12 compiled grammars, as written by `generate.cjs` from highlight.js 11.10.0.\n',
    );
    fs.writeFileSync(path.join(hlDir, 'grammars.json'), '{"languages":{}}');
    const globDir = path.join(root, 'crates/archlens-core/src/glob_set');
    fs.mkdirSync(globDir, { recursive: true });
    fs.writeFileSync(path.join(globDir, 'mod.rs'), '"minimatch/10.2.6;nonegate"');
    const yamlDir = path.join(root, 'crates/archlens-lang-yaml/src/graph');
    fs.mkdirSync(yamlDir, { recursive: true });
    fs.writeFileSync(path.join(yamlDir, 'yaml.rs'), '//! Positions follow yaml 2.9.1 ranges');

    const upstreamDir = path.join(root, 'third-party-licenses');
    fs.mkdirSync(path.join(upstreamDir, 'ported'), { recursive: true });
    const hlLic = 'BSD-3-Clause highlight.js license';
    const hlSha = crypto.createHash('sha256').update(hlLic).digest('hex');
    fs.writeFileSync(path.join(upstreamDir, 'ported/highlight.js-LICENSE'), hlLic);
    const mmLic = 'Blue Oak Model License 1.0.0';
    const mmSha = crypto.createHash('sha256').update(mmLic).digest('hex');
    fs.writeFileSync(path.join(upstreamDir, 'ported/minimatch-LICENSE.md'), mmLic);
    const yamlLic = 'ISC License';
    const yamlSha = crypto.createHash('sha256').update(yamlLic).digest('hex');
    fs.writeFileSync(path.join(upstreamDir, 'ported/yaml-LICENSE'), yamlLic);
    fs.writeFileSync(
        path.join(upstreamDir, 'manifest.json'),
        JSON.stringify({
            entries: [],
            ported: [
                {
                    name: 'highlight.js',
                    version: '11.10.0',
                    license: 'BSD-3-Clause',
                    source: 'https://github.com/highlightjs/highlight.js',
                    files: [{ name: 'LICENSE', path: 'ported/highlight.js-LICENSE', sha256: hlSha }],
                },
                {
                    name: 'minimatch',
                    version: '10.2.6',
                    license: 'BlueOak-1.0.0',
                    source: 'https://github.com/isaacs/minimatch',
                    files: [{ name: 'LICENSE.md', path: 'ported/minimatch-LICENSE.md', sha256: mmSha }],
                },
                {
                    name: 'yaml',
                    version: '2.9.1',
                    license: 'ISC',
                    source: 'https://github.com/eemeli/yaml',
                    files: [{ name: 'LICENSE', path: 'ported/yaml-LICENSE', sha256: yamlSha }],
                },
            ],
        }),
    );

    const sysroot = path.join(root, 'fake-rust-sysroot');
    const docDir = path.join(sysroot, 'share/doc/rust');
    const licDir = path.join(docDir, 'licenses');
    fs.mkdirSync(licDir, { recursive: true });
    fs.writeFileSync(
        path.join(docDir, 'COPYRIGHT-library.html'),
        [
            '<h2 id="in-tree-files">In-tree files</h2>',
            '<div style="border:1px solid black;"><p><b>File/Directory:</b> <code>.</code></p><p><b>License:</b> Apache-2.0 OR MIT</p><p><b>Copyright:</b> The Rust Project Developers</p><p><b>Exceptions:</b></p>',
            '<div style="border:1px solid black;"><p><b>File/Directory:</b> <code>library/backtrace</code></p><p><b>License:</b> Apache-2.0 OR MIT</p><p><b>Copyright:</b> 2014 Alex Crichton</p><p><b>Copyright:</b> The Rust Project Developers</p></div>',
            '</div>',
            '<h2 id="out-of-tree-dependencies">Out-of-tree dependencies</h2>',
            '<h3>📦 gimli-0.34.0</h3><p><b>License:</b> MIT OR Apache-2.0</p><details><summary><code>LICENSE-MIT</code></summary><pre>Copyright (c) 2016 Shared Text</pre></details>',
            '<h3>📦 addr-dup-1.0.0</h3><p><b>License:</b> MIT</p><details><summary><code>LICENSE</code></summary><pre>Copyright (c) 2016 Shared Text</pre></details>',
        ].join('\n'),
    );
    for (const fileName of [
        'Apache-2.0.txt',
        'BSD-2-Clause.txt',
        'ISC.txt',
        'LLVM-exception.txt',
        'MIT.txt',
        'Unicode-3.0.txt',
    ]) {
        fs.writeFileSync(path.join(licDir, fileName), `${fileName} body`);
    }
    return { rustVersion: 'rustc 1.100.1 (20ddd0171 2026-11-25)', rustSysroot: sysroot };
}

test('absent platform optionals resolve via integrity-pinned metadata and reject integrity drift', (t) => {
    const { root, store, lock, snapshots, pkg } = fixture(t);
    pkg(
        '@resvg+resvg-js@2.6.2',
        '@resvg/resvg-js',
        '2.6.2',
        { license: 'MPL-2.0', repository: 'git@github.com:yisibl/resvg-js.git' },
        { LICENSE: 'MPL-2.0 text' },
    );
    const darwinKey = '/@resvg/resvg-js-darwin-arm64@2.6.2';
    const pinnedIntegrity =
        'sha512-nmok2LnAd6nLUKI16aEB9ydMC6Lidiiq2m1nEBDR1LaaP7FGs4AJ90qDraxX+CWlVuRlvNjyYJTNv8qFjtL9+A==';
    lock.packages[darwinKey] = {
        version: '2.6.2',
        resolution: { integrity: pinnedIntegrity },
        os: ['darwin'],
        cpu: ['arm64'],
    };
    snapshots['/@resvg/resvg-js@2.6.2'].optionalDependencies['@resvg/resvg-js-darwin-arm64'] = '2.6.2';
    snapshots[darwinKey] = {};
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), YAML.stringify(lock));
    fs.writeFileSync(path.join(store, 'lock.yaml'), YAML.stringify(lock));

    const output = generate({ root, includeRust: false });
    assert.match(output, /^## @resvg\/resvg-js-darwin-arm64 2\.6\.2 \(darwin-arm64\)/m);
    assert.match(output, /### LICENSE \(shared from @resvg\/resvg-js\)/);

    lock.packages[darwinKey].resolution.integrity = 'sha512-drifted';
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), YAML.stringify(lock));
    fs.writeFileSync(path.join(store, 'lock.yaml'), YAML.stringify(lock));
    assert.throws(() => generate({ root, includeRust: false }), /Missing payload metadata/);
});

test('repository Liberation Sans font and license metadata validate cleanly', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const row = fontRow(repoRoot);
    assert.equal(row.package, 'Liberation Sans');
    assert.deepEqual(row.license, ['GPL-2.0-only WITH Font-exception-2.0']);
    assert.equal(row.source, 'https://pagure.io/liberation-fonts/');
    assert.match(row.artifact, /^sha256-[0-9a-f]{64}$/);
    assert.equal(row.notices[0].name, 'LiberationSans-LICENSE.txt');
    assert.match(row.notices[0].content, /Red Hat/);
});

function registerMissingAssets(test) {
    test('missing Cargo.toml, embedded libs, grammars, fdlibm, or std docs fail instead of skipping', (t) => {
        const { root } = fixture(t);
        assert.throws(() => generate({ root }), /Missing embedded TypeScript 7 library files/);
        assert.throws(() => ts7LibsRow(root), /Missing embedded TypeScript 7 library files/);
        assert.throws(() => fdlibmRow(root), /Missing fdlibm source file/);
        assert.throws(() => portedNoticeRows(root), /Missing upstream license manifest/);
        assert.throws(() => rustInventory(root), /Missing Cargo\.toml/);
        assert.throws(
            () => rustStdRow([], { rustVersion: 'rustc 1.100.1', rustSysroot: root }),
            /Missing Rust standard library/,
        );

        populateRustAssets(root);
        const badStdSysroot = path.join(root, 'fake-rust-sysroot');
        fs.writeFileSync(
            path.join(badStdSysroot, 'share/doc/rust/COPYRIGHT-library.html'),
            [
                '<h2 id="in-tree-files">In-tree files</h2>',
                '<div style="border:1px solid black;"><p><b>File/Directory:</b> <code>.</code></p><p><b>License:</b> MIT</p><p><b>Copyright:</b> The Rust Project Developers</p></div>',
                '<h2 id="out-of-tree-dependencies">Out-of-tree dependencies</h2>',
                '<h3>📦 missing-notice-1.2.3</h3><p><b>License:</b> MIT</p>',
            ].join('\n'),
        );
        assert.throws(
            () => rustStdRow([], { rustVersion: 'rustc 1.100.1', rustSysroot: badStdSysroot }),
            /libraries without a license text: missing-notice-1\.2\.3 \(MIT\)/,
        );
        fs.writeFileSync(path.join(root, 'crates/archlens-tsrs/libs/lib.extra.d.ts.txt'), '// unlisted\n');
        assert.throws(() => ts7LibsRow(root), /does not match/);
        fs.rmSync(path.join(root, 'crates/archlens-report-render/src/highlight/grammars.json'));
        assert.throws(() => portedNoticeRows(root), /Missing embedded highlight\.js grammar files/);
    });
}

module.exports = { populateRustAssets, registerMissingAssets };
