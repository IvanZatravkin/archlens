'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const MIT_BODY = [
    'MIT License',
    '',
    'Copyright (c) 2026 Ivan Zatravkin',
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
    'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
    'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    'SOFTWARE.',
].join('\n');

function writeFixturePackages(pkg) {
    const licenseFiles = { LICENSE: 'license body', 'THIRD-PARTY-NOTICES.txt': 'third party body' };
    pkg(
        'root-lib@1.0.0',
        'root-lib',
        '1.0.0',
        { license: ['MIT', { type: 'Apache-2.0' }], repository: { type: 'git', url: 'https://example.test/root-lib' } },
        licenseFiles,
    );
    pkg(
        'transitive@2.0.0',
        'transitive',
        '2.0.0',
        { license: 'BSD-3-Clause', repository: 'github:example/transitive' },
        { COPYING: 'transitive license' },
    );
    pkg(
        '@resvg+resvg-js@2.6.2',
        '@resvg/resvg-js',
        '2.6.2',
        { license: 'MIT', repository: 'https://example.test/resvg' },
        { LICENSE: 'resvg license' },
    );
    pkg(
        '@resvg+resvg-js-linux-x64-gnu@2.6.2',
        '@resvg/resvg-js-linux-x64-gnu',
        '2.6.2',
        { license: 'MIT', repository: 'https://example.test/resvg' },
        { LICENSE: 'gnu license' },
    );
    pkg(
        '@resvg+resvg-js-linux-x64-musl@2.6.2',
        '@resvg/resvg-js-linux-x64-musl',
        '2.6.2',
        { license: 'MIT', repository: 'https://example.test/resvg' },
        { LICENSE: 'musl license' },
    );
    pkg(
        'typescript@7.1.0-beta',
        'typescript',
        '7.1.0-beta',
        { license: 'Apache-2.0', repository: { url: 'https://github.com/microsoft/TypeScript' } },
        { 'LICENSE.txt': 'TypeScript license' },
    );
    pkg(
        '@typescript+typescript-linux-x64@7.1.0-beta',
        '@typescript/typescript-linux-x64',
        '7.1.0-beta',
        { license: 'Apache-2.0', repository: 'https://github.com/microsoft/TypeScript' },
        { 'README.md': 'TypeScript platform archive' },
    );
}

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-notices-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = path.join(root, 'node_modules/.pnpm');
    fs.mkdirSync(store, { recursive: true });
    const pkg = (id, name, version, manifest, files = {}) => {
        const directory = path.join(
            store,
            id.replace(/^\//, '').replaceAll('/', '+').replaceAll('(', '_').replaceAll(')', ''),
            'node_modules',
            name,
        );
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version, ...manifest }));
        for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(directory, file), body);
        return directory;
    };
    const integrity = (text) => `sha512-${crypto.createHash('sha512').update(text).digest('base64')}`;
    const records = {
        '/root-lib@1.0.0': { version: '1.0.0', resolution: { integrity: integrity('root') } },
        '/transitive@2.0.0': { version: '2.0.0', resolution: { integrity: integrity('transitive') } },
        '/@resvg/resvg-js@2.6.2': {
            version: '2.6.2',
            resolution: { integrity: integrity('resvg') },
            optionalDependencies: {
                '@resvg/resvg-js-linux-x64-gnu': '2.6.2',
                '@resvg/resvg-js-linux-x64-musl': '2.6.2',
            },
        },
        '/@resvg/resvg-js-linux-x64-gnu@2.6.2': {
            version: '2.6.2',
            resolution: { integrity: integrity('gnu') },
            os: ['linux'],
            cpu: ['x64'],
            libc: ['glibc'],
        },
        '/@resvg/resvg-js-linux-x64-musl@2.6.2': {
            version: '2.6.2',
            resolution: { integrity: integrity('musl') },
            os: ['linux'],
            cpu: ['x64'],
            libc: ['musl'],
        },
        '/typescript@7.1.0-beta': {
            version: '7.1.0-beta',
            resolution: { integrity: integrity('typescript') },
        },
        '/@typescript/typescript-linux-x64@7.1.0-beta': {
            version: '7.1.0-beta',
            resolution: { integrity: integrity('ts-linux') },
            os: ['linux'],
            cpu: ['x64'],
        },
    };
    const snapshots = {
        '/root-lib@1.0.0': { dependencies: { transitive: '2.0.0' } },
        '/transitive@2.0.0': {},
        '/@resvg/resvg-js@2.6.2': { optionalDependencies: records['/@resvg/resvg-js@2.6.2'].optionalDependencies },
        '/@resvg/resvg-js-linux-x64-gnu@2.6.2': {},
        '/@resvg/resvg-js-linux-x64-musl@2.6.2': {},
        '/typescript@7.1.0-beta': {
            optionalDependencies: { '@typescript/typescript-linux-x64': '7.1.0-beta' },
        },
        '/@typescript/typescript-linux-x64@7.1.0-beta': {},
    };
    writeFixturePackages(pkg);
    const lock = {
        lockfileVersion: '9.0',
        importers: {
            '.': {
                dependencies: {
                    'root-lib': { version: '1.0.0' },
                    renamed: { version: 'npm:root-lib@1.0.0' },
                    legacy: { version: 'root-lib@1.0.0' },
                    localLink: { version: 'link:../local-link' },
                    '@resvg/resvg-js': { version: '2.6.2' },
                    typescript: { version: '7.1.0-beta' },
                },
                devDependencies: { 'check-only': { version: '9.9.9' } },
                packageManagerDependencies: { pnpm: { version: '12.15.0' } },
            },
        },
        packages: records,
        snapshots,
    };
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), YAML.stringify(lock));
    fs.writeFileSync(path.join(store, 'lock.yaml'), YAML.stringify(lock));
    fs.mkdirSync(path.join(root, 'src/pictures'), { recursive: true });
    fs.writeFileSync(
        path.join(root, 'src/pictures/LiberationSans-Regular.ttf'),
        'fixture Liberation Sans Version 1.07.4 font',
    );
    fs.writeFileSync(
        path.join(root, 'src/pictures/LiberationSans-LICENSE.txt'),
        [
            'Downloaded from https://pagure.io/liberation-fonts/',
            'GNU General Public License v.2 with a special exception.',
            'GPL-2.0-only WITH Font-exception-2.0',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(root, 'src/pictures/font.ts'),
        [
            "export const FONT_FAMILY = 'Liberation Sans';",
            "export const FONT_LICENCE = 'GPL-2.0-only WITH Font-exception-2.0 (Red Hat Liberation Fonts)';",
        ].join('\n'),
    );
    return { root, store, lock, records, snapshots, pkg };
}

function writeRustFixtureLock(root) {
    const lockBlocks = [
        ['normal-crate', '1.0.0', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
        ['build-crate', '0.5.0', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        ['win-crate', '0.2.0', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'],
        ['dev-only-crate', '0.1.0', 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'],
        ['replay-only-crate', '0.1.0', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'],
    ];
    fs.writeFileSync(
        path.join(root, 'Cargo.lock'),
        `version = 4\n\n${lockBlocks
            .map(
                ([name, version, checksum]) =>
                    `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${checksum}"\n`,
            )
            .join('\n')}`,
    );
}

function rustFixture(t) {
    const base = fixture(t);
    const registry = path.join(base.root, 'cargo-registry');
    const mkCrate = (name, version, files = {}) => {
        const dir = path.join(registry, `${name}-${version}`);
        fs.mkdirSync(dir, { recursive: true });
        const manifest = path.join(dir, 'Cargo.toml');
        fs.writeFileSync(manifest, `[package]\nname = "${name}"\nversion = "${version}"\n`);
        for (const [rel, body] of Object.entries(files)) {
            const full = path.join(dir, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, body);
        }
        return manifest;
    };
    writeRustFixtureLock(base.root);
    const normalManifest = mkCrate('normal-crate', '1.0.0', {
        LICENSE: MIT_BODY,
        COPYRIGHT: 'Copyright 2026 Normal Crate',
        'src/unicode/LICENSE': 'Vendored Unicode notice',
        'tests/LICENSE': 'Test fixture notice should be skipped',
    });
    const buildManifest = mkCrate('build-crate', '0.5.0', {
        'LICENSE-APACHE': 'Apache-2.0 text for build-crate',
    });
    const winManifest = mkCrate('win-crate', '0.2.0', {
        'LICENSE-MIT': 'MIT text for win-crate',
    });
    const devManifest = mkCrate('dev-only-crate', '0.1.0', { LICENSE: 'dev notice' });
    const replayManifest = mkCrate('replay-only-crate', '0.1.0', { LICENSE: 'replay notice' });
    const cargoMetadata = {
        workspace_members: ['ws:archlens-cli', 'ws:archlens-replay'],
        packages: [
            { id: 'ws:archlens-cli', name: 'archlens-cli', version: '0.1.0', manifest_path: '/ws/cli/Cargo.toml' },
            {
                id: 'ws:archlens-replay',
                name: 'archlens-replay',
                version: '0.1.0',
                manifest_path: '/ws/replay/Cargo.toml',
            },
            {
                id: 'ext:normal',
                name: 'normal-crate',
                version: '1.0.0',
                license: 'MIT OR Apache-2.0',
                repository: 'https://example.test/normal-crate',
                manifest_path: normalManifest,
            },
            {
                id: 'ext:build',
                name: 'build-crate',
                version: '0.5.0',
                license: 'Apache-2.0',
                repository: 'https://example.test/build-crate',
                manifest_path: buildManifest,
            },
            {
                id: 'ext:win',
                name: 'win-crate',
                version: '0.2.0',
                license: 'MIT OR Apache-2.0 OR LGPL-2.1-or-later',
                repository: 'https://example.test/win-crate',
                manifest_path: winManifest,
            },
            {
                id: 'ext:dev',
                name: 'dev-only-crate',
                version: '0.1.0',
                license: 'MIT',
                repository: 'https://example.test/dev-only',
                manifest_path: devManifest,
            },
            {
                id: 'ext:replay',
                name: 'replay-only-crate',
                version: '0.1.0',
                license: 'MIT',
                repository: 'https://example.test/replay-only',
                manifest_path: replayManifest,
            },
        ],
        resolve: {
            nodes: [
                {
                    id: 'ws:archlens-cli',
                    deps: [
                        { pkg: 'ext:normal', dep_kinds: [{ kind: null, target: null }] },
                        { pkg: 'ext:build', dep_kinds: [{ kind: 'build', target: null }] },
                        { pkg: 'ext:win', dep_kinds: [{ kind: null, target: 'cfg(windows)' }] },
                        { pkg: 'ext:dev', dep_kinds: [{ kind: 'dev', target: null }] },
                    ],
                },
                {
                    id: 'ws:archlens-replay',
                    deps: [{ pkg: 'ext:replay', dep_kinds: [{ kind: null, target: null }] }],
                },
                { id: 'ext:normal', deps: [] },
                { id: 'ext:build', deps: [] },
                { id: 'ext:win', deps: [] },
                { id: 'ext:dev', deps: [] },
                { id: 'ext:replay', deps: [] },
            ],
        },
    };
    return { ...base, registry, mkCrate, cargoMetadata };
}

module.exports = { fixture, MIT_BODY, rustFixture };
