'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function registerExitCodeTest(test, { REPORT_CLI, writeFakeBinary, makeTempDir }) {
    test('launcher preserves zero and non-zero exit codes', (t) => {
        const dir = makeTempDir(t, 'archlens-launch-exit-');
        const fake = writeFakeBinary(
            dir,
            'fake-archlens',
            'const code = Number(process.argv[3] ?? 0); process.stderr.write("err:" + code + "\\n"); process.exit(code);',
        );
        for (const code of [0, 1, 42]) {
            const res = spawnSync(process.execPath, [REPORT_CLI, String(code)], {
                encoding: 'utf8',
                env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: fake },
            });
            assert.equal(res.status, code);
            assert.equal(res.stderr, `err:${code}\n`);
        }
    });
}

function registerSignalExitTest(test, { REPORT_CLI, makeTempDir }) {
    test('launcher exits 128 + signal when child dies by a signal that does not end Node', (t) => {
        const dir = makeTempDir(t, 'archlens-launch-sigpipe-');
        const fake = path.join(dir, 'sigpipe-bin');
        fs.writeFileSync(fake, '#!/bin/sh\nkill -PIPE $$\nsleep 1\n', { mode: 0o755 });

        const res = spawnSync(process.execPath, [REPORT_CLI], {
            encoding: 'utf8',
            env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: fake },
        });
        assert.equal(res.status, 128 + os.constants.signals.SIGPIPE, res.stderr);
        assert.equal(res.signal, null);
    });
}

function registerLauncherErrorTest(test, { ROOT, REPORT_CLI, resolveBinary, writeFakeBinary, makeTempDir }) {
    test('launcher fails clearly on missing binary, unsupported platform, old glibc, and relative path', (t) => {
        const dir = makeTempDir(t, 'archlens-launch-err-');
        const missing = path.join(dir, 'does-not-exist');
        const res = spawnSync(process.execPath, [REPORT_CLI, '--help'], {
            encoding: 'utf8',
            env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: missing },
        });
        assert.equal(res.status, 1);
        assert.match(res.stderr, /Rust binary not found/);
        assert.equal(res.stdout, '');

        // Foreign binary placed in cwd must never be found or run via PATH or relative ARCHLENS_BINARY.
        const foreign = writeFakeBinary(dir, 'archlens', 'process.stdout.write("FOREIGN");');
        const relRes = spawnSync(process.execPath, [REPORT_CLI, '--help'], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: 'archlens', PATH: dir },
        });
        assert.equal(relRes.status, 1);
        assert.match(relRes.stderr, /must be an absolute path/);
        assert.doesNotMatch(relRes.stdout, /FOREIGN/);

        const emptyRoot = path.join(dir, 'pkg');
        fs.mkdirSync(emptyRoot);
        fs.writeFileSync(path.join(emptyRoot, 'package.json'), JSON.stringify({ name: '@example/archlens' }));
        // With ARCHLENS_BINARY unset, a foreign binary in cwd or PATH must never be selected.
        assert.throws(
            () =>
                resolveBinary('report', {
                    env: { PATH: dir },
                    platform: 'linux',
                    arch: 'x64',
                    glibcVersion: '2.36',
                    packageRoot: emptyRoot,
                }),
            /platform package @example\/archlens-linux-x64-gnu is missing.*node scripts\/build-rust\.cjs/,
        );
        const localBuilt = path.join(ROOT, 'dist', 'bin', process.platform === 'win32' ? 'archlens.exe' : 'archlens');
        if (!fs.existsSync(localBuilt)) {
            const envWithoutBinary = { ...process.env, ARCHLENS_ENGINE: 'rust', PATH: dir };
            delete envWithoutBinary.ARCHLENS_BINARY;
            const unsetRes = spawnSync(process.execPath, [REPORT_CLI, '--help'], {
                cwd: dir,
                encoding: 'utf8',
                env: envWithoutBinary,
            });
            assert.equal(unsetRes.status, 1);
            assert.match(unsetRes.stderr, /platform package .* is missing/);
            assert.match(unsetRes.stderr, /node scripts\/build-rust\.cjs/);
            assert.doesNotMatch(unsetRes.stdout, /FOREIGN/);
        }
        assert.throws(
            () => resolveBinary('report', { env: {}, platform: 'darwin', arch: 'arm64', packageRoot: emptyRoot }),
            /no build for darwin-arm64 yet/,
        );
        if (process.platform === 'linux') {
            assert.throws(
                () =>
                    resolveBinary('report', {
                        env: {},
                        platform: 'linux',
                        arch: 'arm64',
                        packageRoot: emptyRoot,
                    }),
                /no build for linux-arm64-gnu yet/,
            );
        }
        assert.throws(
            () =>
                resolveBinary('report', {
                    env: {},
                    platform: 'linux',
                    arch: 'x64',
                    glibcVersion: null,
                    packageRoot: emptyRoot,
                }),
            /no build for linux-x64-musl yet/,
        );
        assert.throws(
            () =>
                resolveBinary('report', {
                    env: {},
                    platform: 'linux',
                    arch: 'x64',
                    glibcVersion: '2.31',
                    packageRoot: emptyRoot,
                }),
            /requires glibc 2\.35 or newer \(this system has 2\.31\)/,
        );
        assert.throws(
            () =>
                resolveBinary('report', {
                    env: {},
                    platform: 'linux',
                    arch: 'x64',
                    glibcVersion: '2.36',
                    packageRoot: emptyRoot,
                }),
            /platform package @example\/archlens-linux-x64-gnu is missing/,
        );
        assert.ok(fs.existsSync(foreign));
    });
}

module.exports = { registerExitCodeTest, registerSignalExitTest, registerLauncherErrorTest };
