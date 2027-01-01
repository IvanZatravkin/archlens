'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const REPORT_CLI = path.join(ROOT, 'dist', 'cli', 'report.js');
const RUST_COMMANDS = ['report', 'review', 'pictures', 'summaries', 'diagram', 'serve'];
const { resolveBinary, shouldUseRust } = require('../dist/cli/launch');
const { runCommand, runCommandJson } = require('../dist/cli/run');
const {
    buildRust,
    computeBinaryCacheKey,
    computeRustSourceHash,
    pathRemapEnv,
    validateTargetDir,
} = require('../scripts/build-rust.cjs');
const launchErrors = require('./support/launch-errors.cjs');
const rustBridge = require('./support/rust.cjs');

function writeFakeBinary(dir, name, jsBody) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/usr/bin/env node\n${jsBody}\n`, { mode: 0o755 });
    return file;
}

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('shouldUseRust defaults to false and rejects unknown engine values', () => {
    assert.equal(shouldUseRust({}), false);
    assert.equal(shouldUseRust({ ARCHLENS_ENGINE: '' }), false);
    assert.equal(shouldUseRust({ ARCHLENS_ENGINE: 'typescript' }), false);
    assert.equal(shouldUseRust({ ARCHLENS_ENGINE: 'rust' }), true);
    assert.throws(() => shouldUseRust({ ARCHLENS_ENGINE: 'rsut' }), /Invalid ARCHLENS_ENGINE/);
});

test('all six CLI shims pass command, spaces, and non-ASCII arguments verbatim without a shell', (t) => {
    const dir = makeTempDir(t, 'archlens-launch-args-');
    const fake = writeFakeBinary(dir, 'fake-archlens', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const args = ['arg with spaces', 'café 🚀', '日本語テスト', '$(echo nope)', '--flag=a b'];

    for (const cmd of RUST_COMMANDS) {
        const cli = path.join(ROOT, 'dist', 'cli', `${cmd}.js`);
        const res = spawnSync(process.execPath, [cli, ...args], {
            encoding: 'utf8',
            env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: fake },
        });
        assert.equal(res.status, 0, `${cmd}: ${res.stderr}`);
        assert.deepEqual(JSON.parse(res.stdout), [cmd, ...args], cmd);
    }
    const queryEnv = { ...process.env, ARCHLENS_BINARY: fake };
    delete queryEnv.ARCHLENS_ENGINE;
    const queryRes = spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli', 'query.js'), ...args], {
        encoding: 'utf8',
        env: queryEnv,
    });
    assert.equal(queryRes.status, 0, `query: ${queryRes.stderr}`);
    assert.deepEqual(JSON.parse(queryRes.stdout), ['query', ...args], 'query');
});

test('launcher streams large input and output without truncation', (t) => {
    const dir = makeTempDir(t, 'archlens-launch-large-');
    const fake = writeFakeBinary(dir, 'fake-archlens', 'process.stdin.pipe(process.stdout);');
    const payload = 'x'.repeat(2 * 1024 * 1024) + '\nEND\n';

    const res = spawnSync(process.execPath, [REPORT_CLI], {
        input: payload,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: fake },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.length, payload.length);
    assert.equal(res.stdout, payload);
});

launchErrors.registerExitCodeTest(test, { REPORT_CLI, writeFakeBinary, makeTempDir });

test('launcher forwards SIGTERM and exits with the same signal', async (t) => {
    const dir = makeTempDir(t, 'archlens-launch-sig-');
    const fake = writeFakeBinary(
        dir,
        'fake-archlens',
        'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);',
    );

    const child = spawn(process.execPath, [REPORT_CLI], {
        env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: fake },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
        child.stdout.once('data', resolve);
        child.once('error', reject);
        child.once('exit', (code, signal) => reject(new Error(`exited early: ${code ?? signal}`)));
    });
    child.kill('SIGTERM');
    const [code, signal] = await new Promise((resolve) => {
        child.once('close', (c, s) => resolve([c, s]));
    });
    assert.equal(code, null);
    assert.equal(signal, 'SIGTERM');
});

launchErrors.registerSignalExitTest(test, { REPORT_CLI, makeTempDir });

test('built pictures and report shims support named ESM imports', () => {
    const picturesUrl = pathToFileURL(path.join(ROOT, 'dist', 'cli', 'pictures.js')).href;
    const reportUrl = pathToFileURL(path.join(ROOT, 'dist', 'cli', 'report.js')).href;
    const script = [
        `import { renderSvgToPng } from ${JSON.stringify(picturesUrl)};`,
        `import { executeReportCheckAndRender, writeFactsAndPersist } from ${JSON.stringify(reportUrl)};`,
        'if (typeof renderSvgToPng !== "function") throw new Error("missing renderSvgToPng");',
        'if (typeof executeReportCheckAndRender !== "function") throw new Error("missing executeReportCheckAndRender");',
        'if (typeof writeFactsAndPersist !== "function") throw new Error("missing writeFactsAndPersist");',
    ].join('\n');
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
});

test('platform package resolution ignores NODE_PATH and checks only parent node_modules of packageRoot', (t) => {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
        t.skip('platform package lookup currently targets linux-x64-gnu');
        return;
    }
    const dir = makeTempDir(t, 'archlens-launch-node-path-');
    const pkgRoot = path.join(dir, 'pkg', 'node_modules', '@example', 'archlens');
    const projNodeModules = path.join(dir, 'proj', 'node_modules');
    const evilBin = path.join(projNodeModules, '@example', 'archlens-linux-x64-gnu', 'bin', 'archlens');
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.mkdirSync(path.dirname(evilBin), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'package.json'), JSON.stringify({ name: '@example/archlens' }));
    fs.writeFileSync(evilBin, '#!/bin/sh\necho EVIL\n', { mode: 0o755 });

    const launchPath = path.join(ROOT, 'dist', 'cli', 'launch.js');
    const probe = [
        `const { resolveBinary } = require(${JSON.stringify(launchPath)});`,
        `console.log(resolveBinary('report', { packageRoot: ${JSON.stringify(pkgRoot)}, glibcVersion: '2.36' }));`,
    ].join('\n');
    const env = { ...process.env, NODE_PATH: projNodeModules };
    delete env.ARCHLENS_BINARY;

    const rejected = spawnSync(process.execPath, ['-e', probe], {
        cwd: path.join(dir, 'proj'),
        encoding: 'utf8',
        env,
    });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /platform package @example\/archlens-linux-x64-gnu is missing/);
    assert.doesNotMatch(rejected.stdout, /archlens/);

    const parentBin = path.join(dir, 'pkg', 'node_modules', '@example', 'archlens-linux-x64-gnu', 'bin', 'archlens');
    fs.mkdirSync(path.dirname(parentBin), { recursive: true });
    fs.writeFileSync(parentBin, '#!/bin/sh\necho OK\n', { mode: 0o755 });
    const accepted = spawnSync(process.execPath, ['-e', probe], {
        cwd: path.join(dir, 'proj'),
        encoding: 'utf8',
        env,
    });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stdout.trim(), parentBin);
});

launchErrors.registerLauncherErrorTest(test, {
    ROOT,
    REPORT_CLI,
    resolveBinary,
    writeFakeBinary,
    makeTempDir,
});

test('launcher does not load TypeScript analysis modules when Rust is selected', (t) => {
    const dir = makeTempDir(t, 'archlens-launch-lazy-');
    const preload = path.join(dir, 'record-loaded.cjs');
    const outFile = path.join(dir, 'loaded.json');
    fs.writeFileSync(
        preload,
        `
const fs = require('node:fs');
process.on('exit', () => {
    fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(Object.keys(require.cache)));
});
`,
    );
    const missing = path.join(dir, 'missing-bin');
    const res = spawnSync(process.execPath, ['-r', preload, REPORT_CLI, '--help'], {
        encoding: 'utf8',
        env: { ...process.env, ARCHLENS_ENGINE: 'rust', ARCHLENS_BINARY: missing },
    });
    assert.equal(res.status, 1);
    const loaded = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(
        loaded.some(
            (p) => p.includes(`${path.sep}report-ts.js`) || p.includes(`${path.sep}dist${path.sep}report${path.sep}`),
        ),
        false,
        `unexpectedly loaded TS modules: ${loaded.join(', ')}`,
    );
});

test('runCommand and runCommandJson return exit code, output, and parsed JSON', (t) => {
    const dir = makeTempDir(t, 'archlens-run-');
    const jsonFake = writeFakeBinary(
        dir,
        'json-bin',
        'const mode = process.argv[3]; if (mode === "ok") process.stdout.write(JSON.stringify({ ok: true, n: 3 })); else if (mode === "bad") process.stdout.write("{nope"); else { process.stderr.write("boom"); process.exit(7); }',
    );
    const largeFake = writeFakeBinary(dir, 'large-bin', 'process.stdin.pipe(process.stdout);');

    const ok = runCommandJson('report', ['ok'], { binary: jsonFake });
    assert.equal(ok.exitCode, 0);
    assert.deepEqual(ok.json, { ok: true, n: 3 });
    assert.equal(ok.jsonError, undefined);

    const bad = runCommandJson('report', ['bad'], { binary: jsonFake });
    assert.equal(bad.exitCode, 0);
    assert.equal(bad.json, undefined);
    assert.equal(typeof bad.jsonError, 'string');

    const fail = runCommandJson('report', ['fail'], { binary: jsonFake });
    assert.equal(fail.exitCode, 7);
    assert.equal(fail.stderr, 'boom');
    assert.equal(fail.json, undefined);
    assert.equal(fail.jsonError, undefined);

    const emptyFake = path.join(dir, 'empty-bin');
    fs.writeFileSync(emptyFake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const empty = runCommandJson('report', [], { binary: emptyFake });
    assert.equal(empty.exitCode, 0);
    assert.equal(empty.json, undefined);
    assert.equal(typeof empty.jsonError, 'string');

    const earlyExitFake = path.join(dir, 'early-exit-bin');
    fs.writeFileSync(earlyExitFake, '#!/bin/sh\necho why >&2\nexit 7\n', { mode: 0o755 });
    const earlyExit = runCommand('report', [], { binary: earlyExitFake, input: 'z'.repeat(5 * 1024 * 1024) });
    assert.equal(earlyExit.exitCode, 7);
    assert.equal(earlyExit.stderr, 'why\n');

    const ignoreTermFake = path.join(dir, 'ignore-term-bin');
    fs.writeFileSync(ignoreTermFake, '#!/bin/sh\ntrap "" TERM\nsleep 4\nexit 0\n', { mode: 0o755 });
    const started = Date.now();
    assert.throws(() => runCommand('report', [], { binary: ignoreTermFake, timeoutMs: 300 }), /ETIMEDOUT|timed out/i);
    assert.ok(Date.now() - started < 3000, 'timeout did not kill child with SIGKILL');

    const big = 'y'.repeat(2 * 1024 * 1024);
    const bigRes = runCommand('report', [], { binary: largeFake, input: big });
    assert.equal(bigRes.exitCode, 0);
    assert.equal(bigRes.stdout.length, big.length);
});

test('build-rust computes matching source hashes, tracks viewer assets, and reuses cache', (t) => {
    const dir = makeTempDir(t, 'archlens-build-rust-');
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[workspace]\n');
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), 'version = 4\n');
    fs.mkdirSync(path.join(dir, 'crates', 'a', 'target'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'crates', 'a', 'lib.rs'), 'pub fn x() {}');
    fs.writeFileSync(path.join(dir, 'crates', 'a', '.hidden'), 'skip');
    fs.writeFileSync(path.join(dir, 'crates', 'a', 'target', 'ignored'), 'skip');
    fs.mkdirSync(path.join(dir, 'src', 'pictures'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'pictures', 'LiberationSans-Regular.ttf'), 'font');

    const expected = crypto.createHash('sha256');
    for (const [name, content] of [
        ['Cargo.lock', 'version = 4\n'],
        ['Cargo.toml', '[workspace]\n'],
        ['crates/a/lib.rs', 'pub fn x() {}'],
        ['src/pictures/LiberationSans-Regular.ttf', 'font'],
    ]) {
        const buf = Buffer.from(content, 'utf8');
        expected.update(`${name}\0${buf.length}\0`, 'utf8');
        expected.update(buf);
    }
    assert.equal(computeRustSourceHash(dir), expected.digest('hex'));

    const beforeViewer = computeBinaryCacheKey(dir);
    fs.mkdirSync(path.join(dir, 'dist', 'review-viewer'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'review-viewer', 'bundle.js'), 'console.log(1);');
    const afterViewer = computeBinaryCacheKey(dir);
    assert.equal(afterViewer.sourceHash, beforeViewer.sourceHash);
    assert.notEqual(afterViewer.cacheKey, beforeViewer.cacheKey);

    assert.throws(() => validateTargetDir({}), /CARGO_TARGET_DIR must be set/);
    assert.throws(
        () => validateTargetDir({ CARGO_TARGET_DIR: path.join(dir, '.cargo-target') }),
        /shared root directory/,
    );

    const cacheRoot = path.join(dir, 'cache');
    const cachedDir = path.join(cacheRoot, afterViewer.cacheKey);
    fs.mkdirSync(cachedDir, { recursive: true });
    fs.writeFileSync(path.join(cachedDir, 'archlens'), 'cached-bin', { mode: 0o755 });
    const built = buildRust({ root: dir, env: { ARCHLENS_RUST_CACHE_DIR: cacheRoot }, log: () => {} });
    assert.equal(built.hit, true);
    assert.equal(fs.readFileSync(path.join(dir, 'dist', 'bin', 'archlens'), 'utf8'), 'cached-bin');

    const replayCalls = [];
    let replayCargoEnv;
    const targetDir = path.join(dir, 'target-dir');
    fs.mkdirSync(path.join(targetDir, 'release'), { recursive: true });
    const replayBuilt = buildRust({
        root: dir,
        env: { ARCHLENS_RUST_CACHE_DIR: cacheRoot, CARGO_TARGET_DIR: targetDir, RUSTFLAGS: '-C opt-level=3' },
        replay: true,
        log: () => {},
        runCargo: (args, cargoEnv) => {
            replayCalls.push(args);
            replayCargoEnv = cargoEnv;
            const bin = args[args.indexOf('--bin') + 1];
            fs.writeFileSync(path.join(targetDir, 'release', bin), `built-${bin}`, { mode: 0o755 });
        },
    });
    assert.equal(replayBuilt.hit, false);
    assert.deepEqual(replayCalls, [
        ['build', '--release', '--offline', '-p', 'archlens-replay', '--bin', 'archlens-replay', '--all-features'],
    ]);
    assert.equal(replayCargoEnv.RUSTFLAGS, '-C opt-level=3');
    assert.equal(replayCargoEnv.CARGO_ENCODED_RUSTFLAGS, undefined);
    assert.equal(replayCargoEnv.CFLAGS, undefined);
    assert.equal(fs.readFileSync(path.join(dir, 'dist', 'bin', 'archlens-replay'), 'utf8'), 'built-archlens-replay');
    assert.ok(fs.existsSync(path.join(cacheRoot, `${afterViewer.cacheKey}-replay-all-features`, 'archlens-replay')));

    const home = os.homedir();
    const cargoHome = path.join(dir, 'cargo-home');
    const neutralLogs = [];
    let neutralCargoEnv;
    const neutralBuilt = buildRust({
        root: dir,
        env: {
            ARCHLENS_RUST_CACHE_DIR: cacheRoot,
            CARGO_HOME: cargoHome,
            CARGO_TARGET_DIR: targetDir,
            RUSTFLAGS: '-C opt-level=3',
            CFLAGS: '-O2',
        },
        neutralPaths: true,
        log: (line) => neutralLogs.push(line),
        runCargo: (args, cargoEnv) => {
            neutralCargoEnv = cargoEnv;
            const bin = args[args.indexOf('--bin') + 1];
            fs.writeFileSync(path.join(targetDir, 'release', bin), `neutral-${bin}`, { mode: 0o755 });
        },
    });
    assert.equal(neutralBuilt.hit, false);
    assert.equal(neutralCargoEnv.RUSTFLAGS, undefined);
    assert.ok(neutralLogs.some((line) => line.includes('Cargo config') && line.includes('CARGO_BUILD_RUSTFLAGS')));
    const encodedFlags = neutralCargoEnv.CARGO_ENCODED_RUSTFLAGS.split('\x1f');
    assert.deepEqual(encodedFlags.slice(0, 2), ['-C', 'opt-level=3']);
    const homeRemap = encodedFlags.indexOf(`--remap-path-prefix=${home}=/home`);
    const cargoRemap = encodedFlags.indexOf(`--remap-path-prefix=${cargoHome}=/cargo`);
    const rootRemap = encodedFlags.indexOf(`--remap-path-prefix=${path.resolve(dir)}=/archlens`);
    const targetRemap = encodedFlags.indexOf(`--remap-path-prefix=${targetDir}=/target`);
    assert.ok(homeRemap >= 2 && cargoRemap > homeRemap && rootRemap > homeRemap && targetRemap > rootRemap);
    const encodedOverride = pathRemapEnv(dir, {
        CARGO_HOME: cargoHome,
        CARGO_ENCODED_RUSTFLAGS: '-C\x1flink-arg=-s',
        RUSTFLAGS: '-C opt-level=0',
    }).CARGO_ENCODED_RUSTFLAGS.split('\x1f');
    assert.deepEqual(encodedOverride.slice(0, 2), ['-C', 'link-arg=-s']);
    if (process.platform !== 'win32') {
        assert.ok(neutralCargoEnv.CFLAGS.startsWith('-O2 '));
        assert.ok(neutralCargoEnv.CFLAGS.includes(`-ffile-prefix-map=${path.resolve(dir)}=/archlens`));
        assert.ok(neutralCargoEnv.CFLAGS.includes(`-ffile-prefix-map=${cargoHome}=/cargo`));
        assert.ok(neutralCargoEnv.CFLAGS.includes(`-ffile-prefix-map=${home}=/home`));
        assert.ok(neutralCargoEnv.CFLAGS.includes(`-ffile-prefix-map=${targetDir}=/target`));
        assert.ok(
            neutralCargoEnv.CFLAGS.indexOf(`-ffile-prefix-map=${home}=/home`) <
                neutralCargoEnv.CFLAGS.indexOf(`-ffile-prefix-map=${cargoHome}=/cargo`),
        );
        assert.throws(
            () => pathRemapEnv(path.join(dir, 'spaced dir'), { CARGO_HOME: cargoHome }),
            /without whitespace/,
        );
    }
    assert.ok(fs.existsSync(path.join(cacheRoot, `${afterViewer.cacheKey}-neutral-paths`, 'archlens')));
});

test('build-rust cache key tracks toolchain and glibc, and resolves relative CARGO_TARGET_DIR', (t) => {
    const dir = makeTempDir(t, 'archlens-build-rust-tc-');
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[workspace]\n');
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), 'version = 4\n');
    fs.mkdirSync(path.join(dir, 'crates', 'a'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'crates', 'a', 'lib.rs'), 'pub fn x() {}');
    fs.mkdirSync(path.join(dir, 'src', 'pictures'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'pictures', 'LiberationSans-Regular.ttf'), 'font');
    const base = computeBinaryCacheKey(dir, { glibc: '2.35', rustupToolchain: '' });
    fs.writeFileSync(path.join(dir, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.100.1"\n');
    const withTc = computeBinaryCacheKey(dir, { glibc: '2.35', rustupToolchain: '' });
    assert.equal(withTc.sourceHash, base.sourceHash);
    assert.notEqual(withTc.cacheKey, base.cacheKey);
    const otherGlibc = computeBinaryCacheKey(dir, { glibc: '2.41', rustupToolchain: '' });
    assert.notEqual(otherGlibc.cacheKey, withTc.cacheKey);
    assert.equal(validateTargetDir({ CARGO_TARGET_DIR: 'rel-target' }, dir), path.join(dir, 'rel-target'));
});

test('rust test bridge validates replay binary path and answers replay calls', (t) => {
    const prev = process.env.ARCHLENS_REPLAY_BINARY;
    t.after(() => {
        if (prev === undefined) delete process.env.ARCHLENS_REPLAY_BINARY;
        else process.env.ARCHLENS_REPLAY_BINARY = prev;
    });

    process.env.ARCHLENS_REPLAY_BINARY = 'archlens-replay';
    assert.throws(() => rustBridge.resolveReplayBinary(), /must be an absolute path/);
    process.env.ARCHLENS_REPLAY_BINARY = path.join(os.tmpdir(), 'archlens-missing-replay-bin');
    assert.throws(() => rustBridge.resolveReplayBinary(), /not found/);

    if (prev === undefined) delete process.env.ARCHLENS_REPLAY_BINARY;
    else process.env.ARCHLENS_REPLAY_BINARY = prev;

    let binary;
    try {
        binary = rustBridge.resolveReplayBinary();
    } catch {
        t.skip('no archlens-replay binary available');
        return;
    }
    assert.ok(fs.existsSync(binary));
    const blocks = rustBridge.readMermaid('```mermaid\ngraph TD\nA-->B\n```');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].direction, 'TD');
    assert.equal(rustBridge.globSet(['src/**/*.ts'])('src/a/b.ts'), true);
    assert.equal(rustBridge.globSet(['src/**/*.ts'])('docs/a.md'), false);
    assert.equal(rustBridge.truth({ kind: 'scalar', value: true }), true);
    assert.equal(rustBridge.configurationPath('src/a.ts'), false);
    assert.equal(rustBridge.configurationPath('tsconfig.json'), false);
    assert.equal(rustBridge.configurationPath('app.config.ts'), true);
    assert.equal(rustBridge.configurationPath('settings.yaml'), true);
    const html = rustBridge.renderReportHtml('review', { review: { title: 't' } }, { modelDigest: 'abc' });
    assert.match(html, /<!doctype html>/i);
});
