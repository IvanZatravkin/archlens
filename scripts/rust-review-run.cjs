'use strict';
/** Running today's commands and the Rust binary the same way, measured, and only from current builds. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const NOTES = process.env.ARCHLENS_REVIEW_NOTES;
const TARGET = process.env.CARGO_TARGET_DIR;
const built = (name) => (TARGET ? path.join(TARGET, 'release', name) : undefined);
const BINARY = process.env.ARCHLENS_RUST_BIN ?? built('archlens');
const REPLAY = process.env.ARCHLENS_REPLAY_BIN ?? built('archlens-replay');

/** The value of an environment variable a run cannot do without; `what` says what it is to hold. */
function required(name, what) {
    const value = process.env[name];
    if (!value) throw new Error(`Not run: set ${name} to ${what}.`);
    return value;
}

/** Peak memory and CPU time of one child, read by its parent when it ends; signals are passed on to it. */
const MEASURE = `
import json, os, signal, sys, time
started = time.time()
pid = os.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
for s in (signal.SIGINT, signal.SIGTERM):
    signal.signal(s, lambda n, frame: os.kill(pid, n))
_, status, used = os.wait4(pid, 0)
with open(sys.argv[1], 'w') as out:
    json.dump({'wall': time.time() - started, 'cpu': used.ru_utime + used.ru_stime, 'rssKib': used.ru_maxrss}, out)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
`;

let runs = 0;
/** Starts `command` under measurement. `done` resolves with its exit code, output, times and peak memory. */
function start(command, { cwd = ROOT, env } = {}) {
    const file = path.join(os.tmpdir(), `rust-review-measure-${process.pid}-${runs++}.json`);
    const child = spawn('python3', ['-I', '-c', MEASURE, file, ...command], {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    const done = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => {
            let used;
            try {
                used = JSON.parse(fs.readFileSync(file, 'utf8'));
                fs.rmSync(file);
            } catch (error) {
                reject(new Error(`No measurement for ${command.join(' ')}: ${error.message}\n${stderr}`));
                return;
            }
            resolve({ code, stdout, stderr, ...used });
        });
    });
    return { child, done, output: () => stdout };
}

const run = async (command, options = {}) => {
    const started = start(command, options);
    const timer = setTimeout(() => started.child.kill('SIGTERM'), options.timeout ?? 600_000);
    try {
        return await started.done;
    } finally {
        clearTimeout(timer);
    }
};

const commandOf = {
    today: (name) => [process.execPath, path.join(ROOT, `dist/cli/${name}.js`)],
    rust: (name) => [BINARY, name],
};

const used = (r) => `${r.wall.toFixed(2)} s, CPU ${r.cpu.toFixed(2)} s, peak ${(r.rssKib / 1024).toFixed(0)} MB`;

/** The newest modification time among the files under `entry`. */
function newest(entry) {
    const stat = fs.statSync(entry);
    if (!stat.isDirectory()) return stat.mtimeMs;
    return Math.max(0, ...fs.readdirSync(entry).map((name) => newest(path.join(entry, name))));
}

function sources(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const at = path.join(dir, e.name);
        return e.isDirectory() ? sources(at) : /(?<!\.d)\.ts$/.test(e.name) ? [at] : [];
    });
}

/** Why `dist` is not the build of `src`, if it is not. */
function staleDist(root = ROOT) {
    const dist = path.join(root, 'dist');
    if (!fs.existsSync(dist)) return 'dist is missing; run pnpm run build';
    if (fs.lstatSync(dist).isSymbolicLink()) return 'dist is a link, so it may be the build of other sources';
    const src = path.join(root, 'src');
    for (const source of sources(src)) {
        const built = path.join(dist, path.relative(src, source).replace(/\.ts$/, '.js'));
        if (!fs.existsSync(built) || fs.statSync(built).mtimeMs < fs.statSync(source).mtimeMs)
            return `dist is older than src: ${path.relative(root, source)}`;
    }
    const viewer = path.join(dist, 'review-viewer/bundle.js');
    if (!fs.existsSync(viewer) || fs.statSync(viewer).mtimeMs < newest(src))
        return 'the review viewer bundle is older than src';
}

/** Why the binary is not the build of the crates, if it is not. A binary that is absent is not stale. */
function staleBinary(binary = BINARY, root = ROOT) {
    if (!fs.existsSync(binary)) return undefined;
    const inputs = ['crates', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'dist/review-viewer/bundle.js']
        .map((name) => path.join(root, name))
        .filter((file) => fs.existsSync(file));
    if (fs.statSync(binary).mtimeMs < Math.max(...inputs.map(newest)))
        return `${binary} is older than the crates; build it again`;
}

/** Fails a run before anything is compared with a build that is not the current one. */
function refuseStale() {
    const why = staleDist() ?? staleBinary() ?? staleBinary(REPLAY);
    if (why) throw new Error(`Not run: ${why}.`);
}

module.exports = {
    ROOT,
    NOTES,
    BINARY,
    REPLAY,
    required,
    commandOf,
    start,
    run,
    used,
    refuseStale,
    staleDist,
    staleBinary,
};
