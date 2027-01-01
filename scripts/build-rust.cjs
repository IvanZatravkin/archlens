#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// Matches crates/archlens-cli/source_hash.rs HASHED_PATHS.
const HASHED_PATHS = ['Cargo.toml', 'Cargo.lock', 'crates', 'src/pictures/LiberationSans-Regular.ttf'];

// Matches crates/archlens-cli/build.rs FILES.
const EMBEDDED_VIEWER_PATHS = [
    'dist/review-viewer/bundle.js',
    'dist/review-viewer/style.css',
    'dist/review-viewer/shell.html',
    'node_modules/elkjs/lib/elk.bundled.js',
];

function collectFiles(target, out) {
    if (!fs.statSync(target).isDirectory()) {
        out.push(target);
        return;
    }
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'target') continue;
        collectFiles(path.join(target, entry.name), out);
    }
}

function computeRustSourceHash(root = ROOT) {
    const files = [];
    for (const rel of HASHED_PATHS) {
        collectFiles(path.join(root, rel), files);
    }
    const named = files
        .map((file) => ({
            name: path.relative(root, file).split(path.sep).join('/'),
            file,
        }))
        .sort((a, b) => Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')));

    const hash = crypto.createHash('sha256');
    for (const { name, file } of named) {
        const bytes = fs.readFileSync(file);
        hash.update(`${name}\0${bytes.length}\0`, 'utf8');
        hash.update(bytes);
    }
    return hash.digest('hex');
}

function hostGlibcVersion() {
    if (process.platform !== 'linux') return '';
    return process.report?.getReport()?.header?.glibcVersionRuntime ?? '';
}

function readRustToolchainFile(root) {
    const file = path.join(root, 'rust-toolchain.toml');
    return fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file) : null;
}

function computeBinaryCacheKey(
    root = ROOT,
    {
        target = `${process.platform}-${process.arch}-release`,
        glibc = hostGlibcVersion(),
        rustupToolchain = process.env.RUSTUP_TOOLCHAIN ?? '',
    } = {},
) {
    const sourceHash = computeRustSourceHash(root);
    const hash = crypto.createHash('sha256');
    hash.update(`source\0${sourceHash}\0`, 'utf8');
    hash.update(`target\0${target}\0`, 'utf8');
    const toolchain = readRustToolchainFile(root);
    if (toolchain) {
        hash.update(`toolchain\0${toolchain.length}\0`, 'utf8');
        hash.update(toolchain);
    } else {
        hash.update('toolchain-missing\0', 'utf8');
    }
    if (rustupToolchain) hash.update(`rustup-toolchain\0${rustupToolchain}\0`, 'utf8');
    if (glibc) hash.update(`glibc\0${glibc}\0`, 'utf8');
    for (const rel of EMBEDDED_VIEWER_PATHS) {
        const full = path.join(root, rel);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            const bytes = fs.readFileSync(full);
            hash.update(`asset\0${rel}\0${bytes.length}\0`, 'utf8');
            hash.update(bytes);
        } else {
            hash.update(`asset-missing\0${rel}\0`, 'utf8');
        }
    }
    return { sourceHash, cacheKey: hash.digest('hex') };
}

function resolveCacheDir(env = process.env) {
    if (env.ARCHLENS_RUST_CACHE_DIR && env.ARCHLENS_RUST_CACHE_DIR.trim() !== '') {
        return path.resolve(env.ARCHLENS_RUST_CACHE_DIR.trim());
    }
    const base =
        env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim() !== '' ? env.XDG_CACHE_HOME : path.join(os.homedir(), '.cache');
    return path.join(base, 'arch-lens', 'rust-binaries');
}

function validateTargetDir(env = process.env, root = ROOT) {
    const raw = env.CARGO_TARGET_DIR;
    if (!raw || raw.trim() === '') {
        throw new Error('CARGO_TARGET_DIR must be set to a dedicated per-worktree build folder before building Rust.');
    }
    const resolved = path.resolve(root, raw.trim());
    if (path.basename(resolved) === '.cargo-target') {
        throw new Error(`CARGO_TARGET_DIR must not point at the shared root directory: ${resolved}`);
    }
    return resolved;
}

function binaryFileName(name) {
    return process.platform === 'win32' ? `${name}.exe` : name;
}

function copyAtomic(from, to, mode = 0o755) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const tmp = `${to}.${process.pid}.tmp`;
    fs.copyFileSync(from, tmp);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, to);
}

// Remaps build-machine paths for release packaging. Setting CARGO_ENCODED_RUSTFLAGS overrides
// rustflags from Cargo config files and CARGO_BUILD_RUSTFLAGS; env flags are preserved.
function pathRemapEnv(root = ROOT, env = process.env) {
    const home = os.homedir();
    const cargoHome =
        env.CARGO_HOME && env.CARGO_HOME.trim() !== ''
            ? path.resolve(env.CARGO_HOME.trim())
            : path.join(home, '.cargo');
    const targetDir =
        env.CARGO_TARGET_DIR && env.CARGO_TARGET_DIR.trim() !== ''
            ? path.resolve(root, env.CARGO_TARGET_DIR.trim())
            : null;
    const mappings = [
        [home, '/home'],
        [cargoHome, '/cargo'],
        [path.resolve(root), '/archlens'],
        ...(targetDir ? [[targetDir, '/target']] : []),
    ].filter(([from], index, list) => from && list.findIndex(([other]) => other === from) === index);

    if (process.platform !== 'win32') {
        for (const [from] of mappings) {
            if (/\s/.test(from)) {
                throw new Error(
                    `Neutral-path release builds require paths without whitespace for C compiler prefix mapping: "${from}". Move the checkout or set HOME/CARGO_HOME to a path without spaces.`,
                );
            }
        }
    }

    const existingRustflags =
        env.CARGO_ENCODED_RUSTFLAGS !== undefined
            ? env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean)
            : (env.RUSTFLAGS ?? '').split(/\s+/).filter(Boolean);
    // rustc applies the last matching --remap-path-prefix; broader prefixes go first.
    const rustflags = [...existingRustflags, ...mappings.map(([from, to]) => `--remap-path-prefix=${from}=${to}`)];

    const out = { CARGO_ENCODED_RUSTFLAGS: rustflags.join('\x1f') };
    // gcc applies the last matching -ffile-prefix-map (matching rustc); broader prefixes go first.
    if (process.platform !== 'win32') {
        const cPrefixFlags = mappings.map(([from, to]) => `-ffile-prefix-map=${from}=${to}`);
        out.CFLAGS = [env.CFLAGS, ...cPrefixFlags].filter(Boolean).join(' ');
    }
    return out;
}

function buildRust({
    root = ROOT,
    env = process.env,
    replay = false,
    neutralPaths = false,
    checkCacheOnly = false,
    log = console.log,
    runCargo = (cargoArgs, cargoEnv) =>
        execFileSync('cargo', cargoArgs, { cwd: root, stdio: 'inherit', env: cargoEnv }),
} = {}) {
    const { sourceHash, cacheKey } = computeBinaryCacheKey(root);
    const cacheRoot = resolveCacheDir(env);
    const cacheSuffix = neutralPaths ? '-neutral-paths' : '';
    const cacheDir = path.join(cacheRoot, `${cacheKey}${cacheSuffix}`);
    const replayCacheDir = path.join(cacheRoot, `${cacheKey}-replay-all-features${cacheSuffix}`);
    const outDir = path.join(root, 'dist', 'bin');
    const targets = [
        {
            name: 'archlens',
            dir: cacheDir,
            cargoArgs: ['build', '--release', '--offline', '-p', 'archlens-cli', '--bin', 'archlens'],
        },
        ...(replay
            ? [
                  {
                      name: 'archlens-replay',
                      dir: replayCacheDir,
                      cargoArgs: [
                          'build',
                          '--release',
                          '--offline',
                          '-p',
                          'archlens-replay',
                          '--bin',
                          'archlens-replay',
                          '--all-features',
                      ],
                  },
              ]
            : []),
    ];

    const missing = targets.filter((t) => !fs.existsSync(path.join(t.dir, binaryFileName(t.name))));
    const allCached = missing.length === 0;
    if (checkCacheOnly) {
        log(`${allCached ? 'hit' : 'miss'} ${cacheKey.slice(0, 16)} (source ${sourceHash.slice(0, 16)})`);
        return { hit: allCached, sourceHash, cacheKey, cacheDir };
    }

    if (missing.length > 0) {
        const targetDir = validateTargetDir(env, root);
        const cargoEnv = {
            ...env,
            ...(neutralPaths ? pathRemapEnv(root, { ...env, CARGO_TARGET_DIR: targetDir }) : {}),
            CARGO_TARGET_DIR: targetDir,
            CARGO_BUILD_JOBS: '3',
            CARGO_INCREMENTAL: '0',
            CARGO_PROFILE_RELEASE_DEBUG: '0',
        };
        if (neutralPaths) {
            delete cargoEnv.RUSTFLAGS;
            log(
                'note: --neutral-paths sets CARGO_ENCODED_RUSTFLAGS, so rustflags from Cargo config files and CARGO_BUILD_RUSTFLAGS are ignored for this build',
            );
        }
        // Separate invocations keep archlens-replay's --all-features from affecting archlens-cli.
        for (const t of missing) {
            runCargo(t.cargoArgs, cargoEnv);
            const file = binaryFileName(t.name);
            const built = path.join(targetDir, 'release', file);
            if (!fs.existsSync(built)) {
                throw new Error(`Expected built binary not found: ${built}`);
            }
            copyAtomic(built, path.join(t.dir, file));
        }
    }

    for (const t of targets) {
        const file = binaryFileName(t.name);
        copyAtomic(path.join(t.dir, file), path.join(outDir, file));
    }
    log(`${allCached ? 'reused cached' : 'built and cached'} Rust binaries (${cacheKey.slice(0, 16)}) -> ${outDir}`);
    return { hit: allCached, sourceHash, cacheKey, cacheDir, outDir };
}

module.exports = {
    EMBEDDED_VIEWER_PATHS,
    HASHED_PATHS,
    binaryFileName,
    buildRust,
    computeBinaryCacheKey,
    computeRustSourceHash,
    pathRemapEnv,
    resolveCacheDir,
    validateTargetDir,
};

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.includes('--hash')) {
        const { sourceHash, cacheKey } = computeBinaryCacheKey(ROOT);
        console.log(JSON.stringify({ sourceHash, cacheKey }));
    } else {
        const replay = args.includes('--replay');
        const neutralPaths = args.includes('--neutral-paths');
        const checkCacheOnly = args.includes('--check-cache');
        const result = buildRust({ replay, neutralPaths, checkCacheOnly });
        if (checkCacheOnly && !result.hit) process.exitCode = 1;
    }
}
