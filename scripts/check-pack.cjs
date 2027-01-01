'use strict';

const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { PNG } = require('pngjs');
const { packLinuxPackages } = require('./pack-linux-x64.cjs');
const { QUERY_CLIENT_FILES, runQueryCheck } = require('./check-pack-query.cjs');
const { createRegistry, installedPackages } = require('./check-pack-registry.cjs');
const { verifyRelease } = require('./verify-release.cjs');

const lensRoot = path.resolve(__dirname, '..');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const run = (cwd, command, ...args) => execFileSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 });
const platformFiles = ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'bin/archlens', 'package.json'];

// Compare the root package with tracked inputs independently of npm's files globs.
function expectedFiles(root) {
    const common = ['package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'];
    const tracked = (...paths) =>
        run(root, 'git', 'ls-files', '-z', '--', ...paths)
            .split('\0')
            .filter(Boolean);
    return [
        ...common,
        ...QUERY_CLIENT_FILES,
        'src/pictures/LiberationSans-Regular.ttf',
        'src/pictures/LiberationSans-LICENSE.txt',
        ...tracked('src/*.ts').flatMap((file) => {
            const base = 'dist/' + file.slice(4, -3);
            return [base + '.js', base + '.d.ts'];
        }),
        ...['viewer', 'atlas-viewer', 'review-viewer'].flatMap((dir) =>
            ['bundle.js', 'shell.html', 'style.css'].map((asset) => `dist/${dir}/${asset}`),
        ),
    ];
}

function unpack(tmp, packed, expected) {
    const unpacked = fs.mkdtempSync(path.join(tmp, 'unpacked-'));
    run(unpacked, 'tar', '-xzf', packed.tarball);
    const base = path.join(unpacked, 'package');
    verifyRelease({ base });
    const members = packed.files.map((file) => file.path).sort();
    assert.deepEqual(members, expected.sort());
    const released = readJson(path.join(base, 'package.json'));
    assert.equal(released.private, undefined);
    console.log(
        `${packed.filename}: ${members.length} files, ${packed.size} packed bytes, ${packed.unpackedSize} installed bytes`,
    );
    return { ...packed, released };
}

function packEngine(tmp, root) {
    run(root, 'pnpm', 'run', 'build');
    const copy = path.join(tmp, 'arch-engine');
    const [preview] = JSON.parse(run(root, 'npm', 'pack', '--dry-run', '--json'));
    for (const file of preview.files) {
        const target = path.join(copy, file.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.cpSync(path.join(root, file.path), target);
    }
    const manifest = path.join(copy, 'package.json');
    const pkg = readJson(manifest);
    pkg.npmName = pkg.npmName.replace('@SCOPE/', '@pack-check/');
    fs.writeFileSync(manifest, JSON.stringify(pkg));
    run(copy, process.execPath, path.join(root, 'scripts', 'prepare-npm.mjs'));
    const [packed] = JSON.parse(run(copy, 'npm', 'pack', '--json', '--pack-destination', tmp));
    const engine = unpack(tmp, { ...packed, tarball: path.join(tmp, packed.filename) }, expectedEngineFiles(root));
    assert.equal(engine.released.name, '@pack-check/arch-engine');
    return engine;
}

function expectedEngineFiles(root) {
    const tracked = (...paths) =>
        run(root, 'git', 'ls-files', '-z', '--', ...paths)
            .split('\0')
            .filter(Boolean);
    return [
        'package.json',
        'README.md',
        'LICENSE',
        'THIRD_PARTY_NOTICES.md',
        ...tracked('dist', 'skills', 'examples', 'docs/reference.md'),
    ].sort();
}

async function installPair(tmp, engine, lens, platform, repo) {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
        throw new Error('check:pack for the Rust platform package requires Linux x64');
    }
    const { name, version } = engine.released;
    const scope = name.split('/')[0];
    const platformName = `${scope}/archlens-linux-x64-gnu`;
    assert.equal(name, `${scope}/arch-engine`);
    assert.equal(lens.released.name, `${scope}/archlens`);
    assert.equal(platform.released.name, platformName);
    assert.equal(lens.released.engines.node, engine.released.engines.node);
    assert.equal(lens.released.dependencies['arch-engine'], `npm:${name}@${version}`);
    assert.equal(lens.released.optionalDependencies[platformName], lens.released.version);
    assert.equal(platform.released.version, lens.released.version);
    assert.deepEqual(platform.released.os, ['linux']);
    assert.deepEqual(platform.released.cpu, ['x64']);
    assert.deepEqual(platform.released.libc, ['glibc']);
    assert.equal(platform.released.scripts, undefined);

    const server = http.createServer();
    const packages = new Map();
    const addLocal = (pkg) => {
        const versions = packages.get(pkg.released.name) ?? new Map();
        versions.set(pkg.released.version, {
            manifest: pkg.released,
            tarball: pkg.tarball,
            integrity: pkg.integrity,
        });
        packages.set(pkg.released.name, versions);
    };
    addLocal(engine);
    addLocal(platform);
    createRegistry(tmp, server, packages, installedPackages(lensRoot, readJson), run);

    const config = path.join(tmp, 'npmrc');
    const env = {
        ...process.env,
        ARCHLENS_ENGINE: 'rust',
        npm_config_cache: path.join(tmp, 'npm-cache'),
        npm_config_userconfig: config,
    };
    server.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        env.npm_config_registry = `http://127.0.0.1:${server.address().port}/`;
        fs.writeFileSync(config, `registry=${env.npm_config_registry}\n`);
        const consumer = path.join(tmp, 'consumer');
        const npmRun = (command, ...args) =>
            promisify(execFile)(command, args, { cwd: consumer, env, timeout: 240_000 });
        await npmRun('npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund', engine.tarball, lens.tarball);
        const facts = await npmRun(
            'npx',
            '--yes',
            `--package=${lens.tarball}`,
            'archlens-report',
            'facts',
            '--repo',
            repo,
            '--base',
            'HEAD~1',
            '--head',
            'HEAD',
        );
        assert.ok(facts.stdout.trim(), 'npx did not run archlens-report through the installed Rust binary');
    } finally {
        server.close();
    }
    return path.join(tmp, 'consumer');
}

function createFixture(cwd) {
    const repo = path.join(cwd, 'fixture');
    const git = (...args) =>
        run(repo, 'git', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args);
    fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'app'));
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'core/value.ts'), 'export const value = 1;\n');
    const entry = path.join(repo, 'app/main.ts');
    fs.writeFileSync(entry, 'export const main = 1;\n');
    fs.writeFileSync(
        path.join(repo, 'architecture.md'),
        '# Fixture layers\n\n```mermaid\ngraph LR\n    App --> Core\n```\n',
    );
    fs.writeFileSync(
        path.join(repo, 'arch.links.yaml'),
        'diagram: architecture.md\nboxes:\n    App: { files: [app/main.ts] }\n    Core: { files: [core/value.ts] }\narrows:\n    App -> Core: uses\n',
    );
    git('add', 'app', 'core', 'architecture.md', 'arch.links.yaml');
    git('commit', '-qm', 'Base');
    fs.writeFileSync(entry, "import { value } from '../core/value';\nexport const main = value;\n");
    git('commit', '-qam', 'Use core');
    return repo;
}

function runRust(cwd, command, ...args) {
    return execFileSync(path.join(cwd, 'node_modules', '.bin', `archlens-${command}`), args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ARCHLENS_ENGINE: 'rust' },
        timeout: 120_000,
    });
}

async function runCommands(cwd, repo) {
    const review = path.join(cwd, 'review');
    runRust(
        cwd,
        'review',
        '--repo',
        repo,
        '--base',
        'HEAD~1',
        '--head',
        'HEAD',
        '--links',
        path.join(repo, 'arch.links.yaml'),
        '--out',
        review,
    );
    assert.ok(fs.existsSync(path.join(review, 'report', 'folder.json')));

    runRust(
        cwd,
        'pictures',
        '--report',
        review,
        '--view',
        'link-changes',
        '--mode',
        'picture',
        '--out',
        path.join(cwd, 'picture'),
    );
    const png = PNG.sync.read(fs.readFileSync(path.join(cwd, 'picture', 'overview.png')));
    assert.ok(png.width > 0 && png.height > 0);

    runRust(cwd, 'summaries', '--report', review, '--out', path.join(cwd, 'summaries'));
    assert.ok(fs.readdirSync(path.join(cwd, 'summaries')).length > 0);

    const diagram = runRust(cwd, 'diagram', '--report', review);
    assert.match(diagram, /architecture\.md/);

    const server = spawn(
        path.join(cwd, 'node_modules', '.bin', 'archlens-serve'),
        ['--report', review, '--port', '0'],
        {
            cwd,
            env: { ...process.env, ARCHLENS_ENGINE: 'rust' },
            stdio: ['ignore', 'pipe', 'pipe'],
        },
    );
    let output = '';
    let errors = '';
    let readyResolve;
    let readyReject;
    const ready = new Promise((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
    });
    const timeout = setTimeout(() => readyReject(new Error(`archlens-serve timed out: ${errors}`)), 15_000);
    server.stdout.on('data', (chunk) => {
        output = (output + chunk.toString()).slice(-8192);
        const address = /http:\/\/127\.0\.0\.1:\d+\//.exec(output)?.[0];
        if (address) readyResolve(address);
    });
    server.stderr.on('data', (chunk) => {
        errors = (errors + chunk.toString()).slice(-8192);
    });
    server.once('error', readyReject);
    server.once('close', (code, signal) =>
        readyReject(new Error(`archlens-serve exited (${code ?? signal}): ${errors}`)),
    );
    try {
        const address = await ready;
        const response = await fetch(address, { signal: AbortSignal.timeout(5_000) });
        assert.equal(response.status, 200);
        assert.ok((await response.text()).length > 0);
    } finally {
        clearTimeout(timeout);
        if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
        await Promise.race([once(server, 'close'), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    }
}

async function main() {
    const args = process.argv.slice(2);
    const [engineRoot, ...extra] = args[0] === '--' ? args.slice(1) : args;
    if (!engineRoot?.trim() || extra.length) throw new Error('Usage: pnpm run check:pack <arch-engine checkout>');
    if (!process.env.ARCHLENS_PRIVATE_WORDLIST)
        throw new Error('Set ARCHLENS_PRIVATE_WORDLIST to the release wordlist');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-pack-'));
    try {
        const engine = packEngine(tmp, path.resolve(engineRoot));
        const [mainPackage, platformPackage] = packLinuxPackages({
            outputDir: path.join(tmp, 'npm-packages'),
            scope: '@pack-check',
        });
        const lens = unpack(tmp, mainPackage, expectedFiles(lensRoot));
        const platform = unpack(tmp, platformPackage, platformFiles);
        assert.equal(lens.released.name, '@pack-check/archlens');
        assert.equal(lens.released.optionalDependencies[platform.released.name], lens.released.version);
        const cwd = path.join(tmp, 'consumer');
        fs.mkdirSync(cwd);
        const repo = createFixture(cwd);
        await installPair(tmp, engine, lens, platform, repo);
        await runCommands(cwd, repo);
        runQueryCheck(cwd, repo);
        console.log(
            'Installed local packages passed all six Rust CLI commands and archlens-query on the fixture repository.',
        );
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
