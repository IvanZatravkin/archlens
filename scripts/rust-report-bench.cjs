#!/usr/bin/env node
/**
 * Wall time, CPU time and peak memory of the report command itself, TypeScript (dist/cli/report.js)
 * and Rust (`archlens report`, release), against the targets in docs/rust-port.md. rust-bench.sh
 * measures the replay tool, which does other work.
 *
 *   CARGO_TARGET_DIR=<build folder> node scripts/rust-report-bench.cjs [--one-side|--two-sides] [--facts] [--runs=N]
 *
 * Each side runs `facts`, `check` and `render` three times (`--runs` changes that), TypeScript and Rust
 * in turn; every value and the median are shown, and CPU time beside wall time because the machine is
 * shared. `--facts` stops after `facts`. A standard output that differs between the two is shown line by
 * line and fails the run. TypeScript's `check`
 * and `render` abort with Node's default heap on this capture and get a larger one. `--phases`
 * measures Rust alone on one side, `facts` and `check`, with the command's own phase timings and, to
 * separate what the compiler costs, a `check` of the same report anchored in a document.
 *
 * Needs a built dist, except with `--phases`. The captures' text files become two commits of a
 * temporary repository outside the tree (data only: no hooks, nothing from it is run, installed or
 * built), removed afterwards. Binary and other unembedded files are not in it. Each command starts
 * with an empty cache; `facts` runs again on the cache it filled. Commands run one at a time.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
function requireEnv(name) {
    const value = process.env[name];
    if (!value) {
        console.error(`Set ${name} before running rust-report-bench.cjs.`);
        process.exit(2);
    }
    return value;
}
const INPUTS = process.env.ARCHLENS_BENCH_INPUTS || path.join(requireEnv('ARCHLENS_SLICE1_NOTES'), 'inputs');
const BASE = requireEnv('ARCHLENS_BENCH_BASE');
const HEAD = requireEnv('ARCHLENS_BENCH_HEAD');
/** A command starts only below this much anonymous memory in the container, all projects together. */
const ANON_LIMIT_GB = 25;
const POLL_MS = 20;
const TARGETS = {
    'one side': '12 s, 1.2 GB',
    'two sides': '20 s',
    warm: '0.5 s',
};
const PHASES_ONLY = process.argv.includes('--phases');
const HEAP_MB = 16_000;
const NEEDS_HEAP = ['check', 'render'];
const FACTS_ONLY = process.argv.includes('--facts');
const RUNS = Number(process.argv.find((arg) => arg.startsWith('--runs='))?.slice(7) ?? 3);
const SHOWN_DIFFERENCES = 3;

const CALLER = JSON.parse(requireEnv('ARCHLENS_BENCH_CALLER'));
const CALLEE = JSON.parse(requireEnv('ARCHLENS_BENCH_CALLEE'));
/** One lane, two boxes and one call arrow, anchored in files of the head capture. */
const report = (revisions, fingerprint, caller = CALLER, callee = CALLEE) => ({
    format: 'archlens-report/1',
    ...revisions,
    fingerprint,
    title: 'Capture',
    lanes: [{ id: 'code', label: 'Code', anchor: caller }],
    pictures: [
        {
            id: 'captured',
            side: 'head',
            title: 'Captured',
            boxes: [
                {
                    id: 'caller',
                    title: 'caller',
                    lane: 'code',
                    row: 0,
                    anchors: [caller],
                },
                {
                    id: 'callee',
                    title: 'callee',
                    lane: 'code',
                    row: 1,
                    anchors: [callee],
                },
            ],
            arrows: [
                {
                    id: 'wire',
                    from: 'caller',
                    to: 'callee',
                    kind: 'call',
                    anchors: [caller],
                },
            ],
        },
    ],
});

const capture = (name) => JSON.parse(fs.readFileSync(path.join(INPUTS, `${name}.json`), 'utf8'));

/** Git with nothing of this machine's configuration and no hooks. */
function git(repo, ...args) {
    const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_NOSYSTEM: '1',
    };
    const settings = [
        'core.hooksPath=/dev/null',
        'core.autocrlf=false',
        'user.name=bench',
        'user.email=bench@localhost',
    ];
    const argv = [...settings.flatMap((setting) => ['-c', setting]), ...args];
    const done = spawnSync('git', argv, { cwd: repo, env, encoding: 'utf8' });
    if (done.status !== 0) throw new Error(`git ${args[0]} failed: ${done.stderr || done.error}`);
    return done.stdout.trim();
}

/** Replaces the work tree with a capture's files and commits them; returns the commit. */
function commit(repo, { snapshot }) {
    for (const name of fs.readdirSync(repo)) {
        if (name !== '.git') fs.rmSync(path.join(repo, name), { recursive: true, force: true });
    }
    const executable = new Set(snapshot.entries.filter((e) => e.mode === '100755').map((e) => e.path));
    for (const [file, text] of Object.entries(snapshot.files)) {
        const parts = file.split('/');
        if (path.isAbsolute(file) || parts.includes('..') || parts.includes('.git')) {
            throw new Error(`Unsafe path in the capture: ${file}`);
        }
        const target = path.join(repo, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text, {
            mode: executable.has(file) ? 0o755 : 0o644,
        });
    }
    // forced: a captured .gitignore would otherwise leave captured files out
    git(repo, 'add', '--all', '--force');
    git(repo, 'commit', '--quiet', '--allow-empty', '--message', snapshot.label);
    return git(repo, 'rev-parse', 'HEAD');
}

/** `free` would show the whole host; the limit that matters is the container's. */
function waitForMemory() {
    for (;;) {
        const anon = Number(/^anon (\d+)$/m.exec(fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8'))[1]);
        if (anon < ANON_LIMIT_GB * 1e9) return;
        console.log(`waiting: the container uses ${(anon / 1e9).toFixed(1)} GB`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    }
}

/** Notes the peak resident size of a process and of every process below it. */
function sample(pid, peaks) {
    try {
        const peak = /^VmHWM:\s+(\d+) kB$/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
        if (peak) peaks.set(pid, Number(peak[1]) * 1024);
        for (const thread of fs.readdirSync(`/proc/${pid}/task`)) {
            const children = fs.readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8');
            for (const child of children.split(' ').filter(Boolean)) sample(child, peaks);
        }
    } catch {
        // the process ended between two reads
    }
}

/** Runs the command and then writes the shell's CPU times, its children's included, to fd 3. */
const TIMED = '"$@"; status=$?; times >&3; exit $status';

/** User and system seconds of the children: the second line `times` prints. */
function cpuSeconds(times) {
    const fields =
        times
            .trim()
            .split('\n')[1]
            ?.match(/\d+m[\d.]+s/g) ?? [];
    const [user, system] = fields.map((field) => {
        const [minutes, seconds] = field.split('m');
        return Number(minutes) * 60 + Number.parseFloat(seconds);
    });
    return { user, system };
}

/** A shell reports a child that a signal ended as 128 and the signal's number. */
function exitName(code) {
    const signal = Object.entries(os.constants.signals).find(([, number]) => number === code - 128);
    return signal ? signal[0] : code;
}

function measure(command, cwd, env = process.env) {
    waitForMemory();
    return new Promise((resolve, reject) => {
        const peaks = new Map();
        const output = { 1: [], 2: [], 3: [] };
        const started = process.hrtime.bigint();
        const child = spawn('bash', ['-c', TIMED, 'bash', ...command], {
            cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        });
        const poll = setInterval(() => sample(child.pid, peaks), POLL_MS);
        for (const [fd, chunks] of Object.entries(output)) child.stdio[fd].on('data', (chunk) => chunks.push(chunk));
        child.on('error', (error) => {
            clearInterval(poll);
            reject(error);
        });
        child.on('close', (code, signal) => {
            clearInterval(poll);
            // the shell that takes the times is not part of the command
            peaks.delete(child.pid);
            const text = (fd) => Buffer.concat(output[fd]).toString();
            resolve({
                seconds: Number(process.hrtime.bigint() - started) / 1e9,
                cpu: cpuSeconds(text(3)),
                // the sum of each process's own peak: at least what they ever held together
                bytes: [...peaks.values()].reduce((sum, peak) => sum + peak, 0),
                code: signal ?? exitName(code),
                stdout: text(1),
                stderr: text(2),
            });
        });
    });
}

function rustBinary(work) {
    const target = process.env.CARGO_TARGET_DIR;
    if (!target || path.basename(path.resolve(target)) === '.cargo-target') {
        throw new Error("Set CARGO_TARGET_DIR to this worktree's own build folder.");
    }
    const build = ['build', '--release', '--offline', '-p', 'archlens-cli'];
    if (spawnSync('cargo', build, { cwd: ROOT, stdio: 'inherit' }).status !== 0) throw new Error('cargo build failed');
    // this run's own copy: a later build may replace the one in the build folder
    const own = path.join(work, 'archlens');
    fs.copyFileSync(path.join(target, 'release', 'archlens'), own);
    fs.chmodSync(own, 0o755);
    return own;
}

/** The last lines of a failed run, and before them what it said about its heap. */
function failureLines(run) {
    const lines = run.stderr.trim().split('\n');
    const heap = lines.slice(0, -4).filter((line) => /heap/i.test(line));
    return [...heap.slice(-2), ...lines.slice(-4)].join('\n');
}

const gigabytes = (bytes) => `${(bytes / 1e9).toFixed(2)} GB`;
/** Printed as soon as a command ends, so that a later abort loses nothing. */
const ended = ({ seconds, cpu, bytes, code }) =>
    `${seconds.toFixed(1)} s, CPU ${cpu.user?.toFixed(1)} user + ${cpu.system?.toFixed(1)} system, ` +
    `peak ${gigabytes(bytes)}, exit ${code}`;

/** The first lines two standard outputs differ in, by their number. */
function differingLines(typescript, rust) {
    const sides = [typescript, rust].map((text) => text.split('\n'));
    const found = [];
    for (let at = 0; at < Math.max(...sides.map((lines) => lines.length)); at++) {
        if (sides[0][at] === sides[1][at]) continue;
        const [a, b] = sides.map((lines) => (lines[at] === undefined ? '(no line)' : JSON.stringify(lines[at])));
        found.push(`line ${at + 1}\n  TypeScript: ${a.slice(0, 300)}\n  Rust:       ${b.slice(0, 300)}`);
        if (found.length === SHOWN_DIFFERENCES) break;
    }
    return found.join('\n');
}

/** Whether both tools did their work, so that their outputs can be held against each other. */
const comparable = (a, b) => [a, b].every((run) => run && (run.code === 0 || run.code === 1));

const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** The same report anchored in a document, which a check answers without the TypeScript compiler. */
function documentReport(revisions, fingerprint, files) {
    const file = Object.keys(files).find((name) => name.endsWith('.md'));
    if (!file) throw new Error('The capture holds no document to anchor in');
    const anchor = { at: 'head', file, lines: '1' };
    return report(revisions, fingerprint, anchor, anchor);
}

async function phases(rust, work, source, revision, files) {
    const run = async (label, argv) => {
        console.log(`=== Rust ${label}, one side`);
        const cache = ['--cache', path.join(work, `phases-${label.replaceAll(' ', '-')}`)];
        const found = await measure([...rust, ...argv, ...source, ...cache, '--timings'], work);
        console.log(ended(found));
        const at = found.stderr.indexOf('Phase timings');
        console.log(at < 0 ? failureLines(found) : found.stderr.slice(at).trim());
        if (found.code !== 0 && found.code !== 1) process.exitCode = 1;
        fs.rmSync(cache[1], { recursive: true, force: true });
        return found;
    };
    const facts = await run('facts', ['facts']);
    const fingerprint = /^fingerprint: (\S+)/m.exec(facts.stdout)?.[1];
    if (!fingerprint) throw new Error('facts printed no fingerprint');
    const revisions = { revision };
    for (const [label, authored] of [
        ['check', report(revisions, fingerprint)],
        ['check without the compiler', documentReport(revisions, fingerprint, files)],
    ]) {
        const file = path.join(work, `${label.replaceAll(' ', '-')}.yaml`);
        fs.writeFileSync(file, JSON.stringify(authored));
        await run(label, ['check', '--report', file]);
    }
}

async function main() {
    const script = path.join(ROOT, 'dist/cli/report.js');
    if (!PHASES_ONLY && !fs.existsSync(script)) throw new Error('Build dist first: pnpm run build');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-report-bench-'));
    process.once('exit', () => fs.rmSync(work, { recursive: true, force: true }));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(1));
    const commands = {
        TypeScript: [process.execPath, script],
        Rust: [rustBinary(work), 'report'],
    };

    const repo = path.join(work, 'repository');
    fs.mkdirSync(repo);
    git(repo, 'init', '--quiet');
    const head = capture(HEAD);
    const base = commit(repo, capture(BASE));
    const tip = commit(repo, head);
    const config = path.join(work, 'config.json');
    fs.writeFileSync(config, JSON.stringify(head.config));

    if (PHASES_ONLY) {
        await phases(
            commands.Rust,
            work,
            ['--repo', repo, '--head', tip, '--config', config],
            tip,
            head.snapshot.files,
        );
        return;
    }

    const chosen = ['one side', 'two sides'].filter((sides) => process.argv.includes(`--${sides.replace(' ', '-')}`));
    const rows = [];
    let failed = false;
    for (const sides of chosen.length ? chosen : ['one side', 'two sides']) {
        const two = sides === 'two sides';
        const source = ['--repo', repo, ...(two ? ['--base', base] : []), '--head', tip, '--config', config];
        const revisions = two ? { baseRevision: base, headRevision: tip } : { revision: tip };
        const reports = {};
        const results = new Map();
        const folder = (name, part) => path.join(work, `${name}-${two ? 2 : 1}-${part}`);
        /** One run of `label` by one tool, noted in its row. */
        const run = async (name, label, round, argv) => {
            console.log(`=== ${name} ${label}, ${sides}, run ${round}`);
            const large = name === 'TypeScript' && NEEDS_HEAP.includes(label);
            const [program, ...rest] = commands[name];
            const heap = large ? [`--max-old-space-size=${HEAP_MB}`] : [];
            const env = name === 'TypeScript' ? { ...process.env, ARCHLENS_ENGINE: 'typescript' } : process.env;
            const found = await measure([program, ...heap, ...rest, ...argv], work, env);
            console.log(ended(found));
            // 1 is a failing report; anything else means the command did not do its work
            if (found.code !== 0 && found.code !== 1) {
                failed = true;
                console.log(failureLines(found));
            }
            const key = `${label} | ${sides} | ${round}`;
            results.set(key, { ...results.get(key), label, sides, [name]: found });
            return found;
        };
        for (let round = 1; round <= RUNS; round++) {
            for (const name of Object.keys(commands)) {
                const cache = folder(name, 'facts');
                const argv = ['facts', ...source, '--cache', cache];
                const facts = await run(name, 'facts', round, argv);
                await run(name, 'facts, warm', round, argv);
                fs.rmSync(cache, { recursive: true, force: true });
                const fingerprint = /^fingerprint: (\S+)/m.exec(facts.stdout)?.[1];
                if (!fingerprint) {
                    failed = true;
                    console.log(`${name}: facts printed no fingerprint`);
                    console.log(failureLines(facts));
                    continue;
                }
                reports[name] = folder(name, 'report.yaml');
                fs.writeFileSync(reports[name], JSON.stringify(report(revisions, fingerprint)));
            }
        }
        for (const label of FACTS_ONLY ? [] : NEEDS_HEAP) {
            for (let round = 1; round <= RUNS; round++) {
                for (const [name, file] of Object.entries(reports)) {
                    const cache = folder(name, label);
                    const out = folder(name, 'pages');
                    const extra = label === 'render' ? ['--out', out] : [];
                    await run(name, label, round, [label, '--report', file, ...source, '--cache', cache, ...extra]);
                    for (const used of [cache, out]) fs.rmSync(used, { recursive: true, force: true });
                }
            }
        }
        rows.push(...results);
    }

    const show = (seconds, cpu, bytes) => `${seconds.toFixed(1)} s, CPU ${cpu.toFixed(1)} s, ${gigabytes(bytes)}`;
    const total = (run) => run.cpu.user + run.cpu.system;
    const cell = (run) => (run ? `${show(run.seconds, total(run), run.bytes)}, exit ${run.code}` : '-');
    const target = ({ label, sides }) => ({ facts: TARGETS[sides], 'facts, warm': TARGETS.warm })[label] ?? '-';
    const output = ({ TypeScript: a, Rust: b }) => {
        if (!comparable(a, b)) return '-';
        return a.stdout === b.stdout ? 'same' : 'differs';
    };
    const columns = ['command', 'sides', 'run', 'TypeScript', 'Rust', 'target (facts)', 'stdout'];
    console.log(`\n${columns.join(' | ')}`);
    for (const [key, row] of rows) {
        console.log([key, cell(row.TypeScript), cell(row.Rust), target(row), output(row)].join(' | '));
    }
    const groups = Map.groupBy(rows, ([, row]) => `${row.label} | ${row.sides}`);
    for (const [group, found] of groups) {
        const middle = (name) => {
            const runs = found.map(([, row]) => row[name]).filter(Boolean);
            if (!runs.length) return '-';
            const of = (value) => median(runs.map(value));
            return show(
                of((run) => run.seconds),
                of(total),
                of((run) => run.bytes),
            );
        };
        console.log([group, 'median', middle('TypeScript'), middle('Rust'), target(found[0][1]), ''].join(' | '));
    }
    console.log('CPU: user plus system, child processes included.');
    console.log(
        'Memory: VmHWM of each process, summed over the command and those it started; 0 = too short to sample.',
    );
    console.log(`TypeScript check and render: node --max-old-space-size=${HEAP_MB}. Everything else: defaults.`);
    // once per command and side: the runs of one tool print the same text
    for (const [group, found] of groups) {
        const row = found.map(([, one]) => one).find((one) => output(one) === 'differs');
        if (!row) continue;
        failed = true;
        console.log(`\n${group}: stdout differs\n${differingLines(row.TypeScript.stdout, row.Rust.stdout)}`);
    }
    if (failed) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
