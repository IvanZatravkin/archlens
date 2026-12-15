const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const YAML = require('yaml');
const { assertFresh, fontRow, generate, inventory, parseLock } = require('../scripts/generate-third-party-notices.cjs');

const MIT_BODY = [
    'MIT License',
    '',
    'Copyright (c) 2026 ArchLens contributors',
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

function independentClosurePackages(lock) {
    // pnpm writes an alias as `alias: { version: 'name@version' }` and a rename as `npm:name@version`.
    const refOf = (name, entry) => {
        const target = typeof entry === 'string' ? entry : entry.version;
        if (target.startsWith('link:')) return null;
        const head = target.split('(', 1)[0];
        return head.lastIndexOf('@') > 0 ? target.replace(/^npm:/, '') : `${name}@${target}`;
    };
    const importer = lock.importers['.'];
    const pending = [
        ...Object.entries(importer.dependencies ?? {}),
        ...Object.entries(importer.optionalDependencies ?? {}),
    ]
        .map(([name, entry]) => refOf(name, entry))
        .filter(Boolean);
    const seen = new Set();
    const names = new Set();
    while (pending.length) {
        const ref = pending.pop();
        if (seen.has(ref)) continue;
        seen.add(ref);
        const bare = ref.split('(', 1)[0];
        const pkgRecord = lock.packages[bare] ?? lock.packages[`/${bare}`];
        assert.ok(pkgRecord, `missing lock package for ${ref}`);
        const pkgName = bare.slice(0, bare.lastIndexOf('@'));
        names.add(pkgName);
        const snap = lock.snapshots[ref] ?? lock.snapshots[`/${ref}`] ?? {};
        for (const [dep, entry] of Object.entries({ ...snap.dependencies, ...snap.optionalDependencies })) {
            const child = refOf(dep, entry);
            if (child) pending.push(child);
        }
    }
    return [...names].sort();
}

test('generation follows production closure and includes absent GNU and musl payloads', (t) => {
    const { root, store } = fixture(t);
    const lock = parseLock(path.join(root, 'pnpm-lock.yaml'));
    const expectedClosure = independentClosurePackages(lock);
    const actualPackages = inventory(lock, store, root)
        .filter((row) => row.package !== 'Liberation Sans')
        .map((row) => row.package)
        .sort();
    assert.deepEqual(actualPackages, expectedClosure);
    assert.ok(!actualPackages.includes('check-only'));
    assert.ok(!actualPackages.includes('pnpm'));

    const result = spawnSync(
        process.execPath,
        [path.resolve(__dirname, '../scripts/generate-third-party-notices.cjs'), root, store],
        { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const rows = result.stdout
        .split(/^## /m)
        .slice(1)
        .map((section) => {
            const [heading, ...body] = section.split('\n');
            return {
                heading,
                license: body.find((line) => line.startsWith('License:')),
                source: body.find((line) => line.startsWith('Source:')),
                artifact: body.find((line) => line.startsWith('Artifact:')),
                notices: [...section.matchAll(/^### ([^\n]+)\n\n([\s\S]*?)(?=\n### |(?![\s\S]))/gm)].map((match) => [
                    match[1],
                    match[2].trim(),
                ]),
            };
        });
    const expected = [
        [
            '@resvg/resvg-js 2.6.2 (all)',
            'MIT',
            'https://example.test/resvg',
            'sha512-YidGjPfe/aYcH/e8/voJSjjZ0+F0JX4hfpTVL5mt8Cf4C7PJDiUYjk+jTYk2hUBNfoEepHFc2Ju+TJtSNWqJMg==',
            [['LICENSE', 'resvg license']],
        ],
        [
            '@resvg/resvg-js-linux-x64-gnu 2.6.2 (linux-x64-glibc)',
            'MIT',
            'https://example.test/resvg',
            'sha512-sXpJMSS1ob03MbYicxCJuVCNuq+TQ4PG27qjPe+0BXq6bEy7wD3aCJbIKqZzuguVc+i0C2ZS0LkXk+wpI1QYPA==',
            [['LICENSE', 'gnu license']],
        ],
        [
            '@resvg/resvg-js-linux-x64-musl 2.6.2 (linux-x64-musl)',
            'MIT',
            'https://example.test/resvg',
            'sha512-pLwsbm1MD0npqwsNJAfXj7uEMbwV3Kx+++fhWrsbr+tfrwrB4A19jDgRpM4y+77nLVPgRKkGOrPuqqZdtKOxOA==',
            [['LICENSE', 'musl license']],
        ],
        [
            '@typescript/typescript-linux-x64 7.1.0-beta (linux-x64)',
            'Apache-2.0',
            'https://github.com/microsoft/TypeScript',
            'sha512-Gt5d+7NCa58aqxC8krd/H7dhtt/qRPuopjlAJcFz8HE2dQpMHhrhENoYZy24PG35ox5pQm9xGJVds+ZN5e3z9g==',
            [['LICENSE.txt (shared from typescript)', 'TypeScript license']],
        ],
        [
            'Liberation Sans 1.07.4 (all)',
            'GPL-2.0-only WITH Font-exception-2.0',
            'https://pagure.io/liberation-fonts/',
            'sha256-b2a71303e9849fb4d8b4fcff632b9f67522df36805318ae1276dbd162457c592',
            [
                [
                    'LiberationSans-LICENSE.txt',
                    [
                        'Downloaded from https://pagure.io/liberation-fonts/',
                        'GNU General Public License v.2 with a special exception.',
                        'GPL-2.0-only WITH Font-exception-2.0',
                    ].join('\n'),
                ],
            ],
        ],
        [
            'root-lib 1.0.0 (all)',
            'Apache-2.0 OR MIT',
            'https://example.test/root-lib',
            'sha512-ma3CMbBFMx5RSlFrS3aA9YjjgjITq+kBc4vDrWey9vyzxk77k9GAAliNPMwaSe+64c4gy0PfNrOGUfEfp1Z46A==',
            [
                ['LICENSE', 'license body'],
                ['THIRD-PARTY-NOTICES.txt', 'third party body'],
            ],
        ],
        [
            'transitive 2.0.0 (all)',
            'BSD-3-Clause',
            'github:example/transitive',
            'sha512-2q0K0HMxGYdRKud6zMWfHeDtjkHs6m8Vi5IcSNjzZCK29Rq+02/jrvR54hU242kknvOKy9MP2BrJ/z2jXY56PQ==',
            [['COPYING', 'transitive license']],
        ],
        [
            'typescript 7.1.0-beta (all)',
            'Apache-2.0',
            'https://github.com/microsoft/TypeScript',
            'sha512-nKRw+mH0XgZ7iRLENCo0AO8KcrpAzCPCwLMo/iITvh8UXDVoUlL2FLcIAi3vbIY4C2awdobPNt0zLKro2EkTbw==',
            [['LICENSE.txt', 'TypeScript license']],
        ],
    ];
    assert.deepEqual(
        rows,
        expected.map(([heading, license, source, artifact, notices]) => ({
            heading,
            license: `License: ${license}`,
            source: `Source: ${source}`,
            artifact: `Artifact: ${artifact}`,
            notices,
        })),
    );
});

test('freshness rejects deleted transitive and shipped platform rows', (t) => {
    const { root } = fixture(t);
    const notices = path.join(root, 'THIRD_PARTY_NOTICES.md');
    const generated = generate({ root });
    fs.writeFileSync(notices, generated);
    assert.doesNotThrow(() => assertFresh({ root }));

    const withoutTransitive = generated.replace(/\n## transitive 2\.0\.0 \(all\)[\s\S]*?(?=\n## |$)/, '');
    fs.writeFileSync(notices, withoutTransitive);
    assert.throws(() => assertFresh({ root }), /stale/);

    const withoutPlatform = generated.replace(
        /\n## @resvg\/resvg-js-linux-x64-gnu 2\.6\.2 \(linux-x64-glibc\)[\s\S]*?(?=\n## |$)/,
        '',
    );
    fs.writeFileSync(notices, withoutPlatform);
    assert.throws(() => assertFresh({ root }), /stale/);

    const cliCheck = spawnSync(
        process.execPath,
        [path.resolve(__dirname, '../scripts/generate-third-party-notices.cjs'), '--check', '--root', root],
        { encoding: 'utf8' },
    );
    assert.notEqual(cliCheck.status, 0);
    assert.match(cliCheck.stderr, /stale/);
});

test('missing, corrupt, and conflicting artifact payloads stop generation', (t) => {
    const missing = fixture(t);
    fs.rmSync(path.join(missing.store, '@resvg+resvg-js-linux-x64-musl@2.6.2'), { recursive: true });
    assert.throws(() => generate({ root: missing.root }), /Missing payload metadata/);

    const conflict = fixture(t);
    conflict.lock.packages['/root-lib@1.0.0'].resolution.integrity = 'sha512-conflicting';
    fs.writeFileSync(path.join(conflict.root, 'pnpm-lock.yaml'), YAML.stringify(conflict.lock));
    assert.throws(() => generate({ root: conflict.root }), /artifact identity conflicts/);

    const corrupt = fixture(t);
    fs.writeFileSync(path.join(corrupt.store, 'lock.yaml'), 'not: [valid');
    assert.throws(
        () => generate({ root: corrupt.root }),
        /Expected|Unexpected|end|flow/i,
        'corrupt installed lock must fail',
    );
});

test('invalid license, blank license, placeholders, stale scope, and missing provenance fail closed', (t) => {
    for (const badLicense of ['UNKNOWN', 'UNLICENSED', '', '   ', 'SEE LICENSE IN LICENSE']) {
        const invalid = fixture(t);
        const manifest = path.join(invalid.store, 'root-lib@1.0.0/node_modules/root-lib/package.json');
        fs.writeFileSync(
            manifest,
            JSON.stringify({
                name: 'root-lib',
                version: '1.0.0',
                license: badLicense,
                repository: 'https://example.test/root-lib',
            }),
        );
        assert.throws(() => generate({ root: invalid.root }), /invalid license metadata/);
    }

    const placeholder = fixture(t);
    fs.writeFileSync(
        path.join(placeholder.store, 'root-lib@1.0.0/node_modules/root-lib/LICENSE'),
        `MIT License\nCopyright (c) 2026 ${['<COPYRIGHT', 'HOLDER>'].join(' ')}`,
    );
    assert.throws(() => generate({ root: placeholder.root }), /Unresolved template placeholder/);

    const stalePkg = fixture(t);
    const staleName = '@synthetic-owner/synthetic-linter';
    const staleId = `/${staleName}@0.2.0`;
    stalePkg.lock.importers['.'].dependencies[staleName] = { version: '0.2.0' };
    stalePkg.lock.packages[staleId] = { version: '0.2.0', resolution: { integrity: 'sha512-stale' } };
    stalePkg.lock.snapshots[staleId] = {};
    stalePkg.pkg(
        staleId,
        staleName,
        '0.2.0',
        { license: 'MIT', repository: 'https://example.test/stale' },
        { LICENSE: MIT_BODY },
    );
    fs.writeFileSync(path.join(stalePkg.root, 'pnpm-lock.yaml'), YAML.stringify(stalePkg.lock));
    fs.writeFileSync(path.join(stalePkg.store, 'lock.yaml'), YAML.stringify(stalePkg.lock));
    assert.throws(
        () => generate({ root: stalePkg.root, staleIdentifiers: ['@synthetic-owner/', 'synthetic-linter'] }),
        /Stale private package reference/,
    );
    const cliStale = spawnSync(
        process.execPath,
        [path.resolve(__dirname, '../scripts/generate-third-party-notices.cjs'), stalePkg.root, stalePkg.store],
        {
            encoding: 'utf8',
            env: { ...process.env, ARCHLENS_STALE_PACKAGES: '@synthetic-owner/,synthetic-linter' },
        },
    );
    assert.notEqual(cliStale.status, 0);
    assert.match(cliStale.stderr, /Stale private package reference/);
    const wordlistFile = path.join(stalePkg.root, 'wordlist.json');
    fs.writeFileSync(
        wordlistFile,
        JSON.stringify({
            ownerScopes: ['@synthetic-owner'],
            authorHandle: 'synthetic-owner',
            rejectedPackageName: 'synthetic-linter',
        }),
    );
    const cliWordlist = spawnSync(
        process.execPath,
        [path.resolve(__dirname, '../scripts/generate-third-party-notices.cjs'), stalePkg.root, stalePkg.store],
        {
            encoding: 'utf8',
            env: { ...process.env, ARCHLENS_PRIVATE_WORDLIST: wordlistFile },
        },
    );
    assert.notEqual(cliWordlist.status, 0);
    assert.match(cliWordlist.stderr, /Stale private package reference/);

    const noSource = fixture(t);
    const noSourceManifest = path.join(noSource.store, 'transitive@2.0.0/node_modules/transitive/package.json');
    fs.writeFileSync(noSourceManifest, JSON.stringify({ name: 'transitive', version: '2.0.0', license: 'MIT' }));
    noSource.lock.packages['/transitive@2.0.0'].resolution = {};
    fs.writeFileSync(path.join(noSource.root, 'pnpm-lock.yaml'), YAML.stringify(noSource.lock));
    fs.writeFileSync(path.join(noSource.store, 'lock.yaml'), YAML.stringify(noSource.lock));
    assert.throws(() => generate({ root: noSource.root }), /Missing source provenance/);

    const noNotice = fixture(t);
    fs.rmSync(path.join(noNotice.store, 'transitive@2.0.0/node_modules/transitive/COPYING'));
    assert.throws(() => generate({ root: noNotice.root }), /Missing license or notice file/);

    const corruptPayload = fixture(t);
    fs.writeFileSync(
        path.join(corruptPayload.store, 'root-lib@1.0.0/node_modules/root-lib/package.json'),
        '{ invalid json',
    );
    assert.throws(() => generate({ root: corruptPayload.root }), /JSON/);

    const invalidFont = fixture(t);
    fs.writeFileSync(path.join(invalidFont.root, 'src/pictures/LiberationSans-Regular.ttf'), 'not a font');
    assert.throws(() => generate({ root: invalidFont.root }), /Cannot identify bundled font identity and version/);

    const mismatchedFontTs = fixture(t);
    fs.writeFileSync(path.join(mismatchedFontTs.root, 'src/pictures/font.ts'), 'export const FONT_FAMILY = "Other";');
    assert.throws(() => generate({ root: mismatchedFontTs.root }), /does not match Liberation Sans license exception/);
});

test('ambiguous peer-hash payload lookup fails instead of choosing a store entry', (t) => {
    const { root, store } = fixture(t);
    const exact = path.join(store, 'root-lib@1.0.0');
    const parent = path.join(store, 'root-lib@1.0.0_peer@');
    fs.cpSync(exact, `${parent}one`, { recursive: true });
    fs.cpSync(exact, `${parent}two`, { recursive: true });
    fs.rmSync(exact, { recursive: true, force: true });
    assert.throws(() => generate({ root }), /Ambiguous payload metadata/);
});

test('same-name and same-version peer artifacts cannot overwrite each other', (t) => {
    const { root, store, lock, snapshots, pkg } = fixture(t);
    const peerId = '/root-lib@1.0.0(peer@alt@1.0.0)';
    lock.packages[peerId] = { version: '1.0.0', resolution: { integrity: 'sha512-different' } };
    snapshots['/transitive@2.0.0'].dependencies = { 'root-lib': '1.0.0(peer@alt@1.0.0)' };
    snapshots[peerId] = {};
    pkg(
        peerId,
        'root-lib',
        '1.0.0',
        { license: 'MIT', repository: 'https://example.test/root-lib' },
        { LICENSE: 'peer license' },
    );
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), YAML.stringify(lock));
    fs.writeFileSync(path.join(store, 'lock.yaml'), YAML.stringify(lock));
    assert.throws(() => generate({ root }), /Conflicting artifacts share root-lib@1\.0\.0/);
});

test('ELKjs keeps its artifact license, source, and Eclipse ELK attribution', (t) => {
    const { root, store, lock, snapshots, pkg } = fixture(t);
    const id = '/elkjs@0.12.0';
    lock.packages[id] = { version: '0.12.0', resolution: { integrity: 'sha512-elkjs' } };
    snapshots['/root-lib@1.0.0'].dependencies.elkjs = '0.12.0';
    snapshots[id] = {};
    pkg(
        id,
        'elkjs',
        '0.12.0',
        {
            license: 'EPL-2.0 OR GPL-3.0-or-later',
            repository: { type: 'git', url: 'https://github.com/kieler/elkjs.git' },
        },
        {
            'LICENSE.md': 'Eclipse Public License text',
            'README.md': 'The [Eclipse Layout Kernel (ELK)](https://www.eclipse.org/elk/) provides layout.',
        },
    );
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), YAML.stringify(lock));
    fs.writeFileSync(path.join(store, 'lock.yaml'), YAML.stringify(lock));
    const output = generate({ root });
    assert.match(output, /License: EPL-2\.0 OR GPL-3\.0-or-later/);
    assert.match(output, /Source: https:\/\/github\.com\/kieler\/elkjs\.git/);
    assert.match(output, /Upstream attribution: Eclipse Layout Kernel \(ELK\) — https:\/\/www\.eclipse\.org\/elk\//);
});

test('packed arch-engine tarball includes real MIT identity, hashed store lookup, and transitive notices', (t) => {
    const { root, store, lock, snapshots, pkg } = fixture(t);
    const tarballRel = '.staging/arch-engine-0.2.0-rust.1.tgz';
    const tarballAbs = path.join(root, tarballRel);
    fs.mkdirSync(path.dirname(tarballAbs), { recursive: true });
    fs.writeFileSync(tarballAbs, 'synthetic-packed-arch-engine-tarball');
    const pkgKey = `arch-engine@file:${tarballRel}`;
    const snapKey = `${pkgKey}(root-lib@1.0.0)`;
    lock.importers['.'].dependencies['arch-engine'] = {
        specifier: `file:${tarballRel}`,
        version: `file:${tarballRel}(root-lib@1.0.0)`,
    };
    lock.packages[pkgKey] = {
        version: '0.2.0-rust.1',
        resolution: { tarball: `file:${tarballRel}` },
    };
    lock.packages['ts-morph@28.0.0'] = {
        version: '28.0.0',
        resolution: { integrity: 'sha512-tsmorph' },
    };
    snapshots[snapKey] = {
        dependencies: { 'ts-morph': '28.0.0' },
        optionalDependencies: { 'root-lib': '1.0.0' },
    };
    snapshots['ts-morph@28.0.0'] = {};
    const hashedDir = path.join(
        store,
        'arch-engine@file+.staging+arch-engine-0.2.0-rust.1.tgz_0123456789abcdef0123456789abcdef',
        'node_modules',
        'arch-engine',
    );
    fs.mkdirSync(hashedDir, { recursive: true });
    fs.writeFileSync(
        path.join(hashedDir, 'package.json'),
        JSON.stringify({ name: 'arch-engine', version: '0.2.0-rust.1', licenses: [{ type: 'MIT' }] }),
    );
    fs.writeFileSync(path.join(hashedDir, 'LICENSE'), MIT_BODY);
    fs.writeFileSync(path.join(hashedDir, 'THIRD_PARTY_NOTICES.md'), '# Engine notices\n\n- `crunchy@0.2.4` — MIT');
    pkg(
        'ts-morph@28.0.0',
        'ts-morph',
        '28.0.0',
        { license: 'MIT', repository: 'https://github.com/dsherret/ts-morph' },
        { LICENSE: 'ts-morph MIT' },
    );
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), YAML.stringify(lock));
    fs.writeFileSync(path.join(store, 'lock.yaml'), YAML.stringify(lock));

    const output = generate({ root });
    assert.match(output, /^## arch-engine 0\.2\.0-rust\.1 \(all\)/m);
    assert.match(output, /License: MIT/);
    assert.match(output, /Source: file:\.staging\/arch-engine-0\.2\.0-rust\.1\.tgz/);
    assert.match(output, /Copyright \(c\) 2026 ArchLens contributors/);
    assert.match(output, /Permission is hereby granted, free of charge/);
    assert.match(output, /### THIRD_PARTY_NOTICES\.md[\s\S]*crunchy@0\.2\.4/);
    assert.match(output, /^## ts-morph 28\.0\.0 \(all\)/m);
});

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

    const output = generate({ root });
    assert.match(output, /^## @resvg\/resvg-js-darwin-arm64 2\.6\.2 \(darwin-arm64\)/m);
    assert.match(output, /### LICENSE \(shared from @resvg\/resvg-js\)/);

    lock.packages[darwinKey].resolution.integrity = 'sha512-drifted';
    fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), YAML.stringify(lock));
    fs.writeFileSync(path.join(store, 'lock.yaml'), YAML.stringify(lock));
    assert.throws(() => generate({ root }), /Missing payload metadata/);
});

test('repository Liberation Sans font and license metadata validate cleanly', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const row = fontRow(repoRoot);
    assert.equal(row.package, 'Liberation Sans');
    assert.deepEqual(row.license, ['GPL-2.0-only WITH Font-exception-2.0']);
    assert.equal(row.source, 'https://pagure.io/liberation-fonts/');
    assert.match(row.artifact, /^sha256-[0-9a-f]{64}$/);
    assert.equal(row.notices[0].name, 'LiberationSans-LICENSE.txt');
    assert.match(row.notices[0].content, /Red Hat/);
});
