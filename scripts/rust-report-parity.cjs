#!/usr/bin/env node
'use strict';
/**
 * Exact comparison of the Rust report against the TypeScript command.
 *
 *   node scripts/rust-report-parity.cjs [--seam resolve|render|facts|cli] [--module call_check]
 *   node scripts/rust-report-parity.cjs --record-only
 *   node scripts/rust-report-parity.cjs --large <ref>,<base>:<rule>   also record these
 *   node scripts/rust-report-parity.cjs --candidate <dir>   compare <dir>/<case id>.json instead of running Rust
 *   node scripts/rust-report-parity.cjs --from <case id>   finish a run the disk stopped: compare that case of
 *       the selection and all after it, naming each. A part never passes (exit 2, or 1 with failures), does
 *       not check the REFUSED counts, and takes no --large.
 *
 * Builds the TypeScript, records the cases (reused while nothing they depend on changed), runs Rust on
 * each and fails on any difference, unanswered case, panic or empty selection. Equal answers that say
 * nothing do not count as compared: an error or refusal passes only if REFUSED lists it. A case that is not
 * recorded is listed as not compared, and the run does not pass (exit 2).
 *
 * Picture SVGs compare byte for byte. A Cache line may differ only in its store count and size. The
 * cases rust-report-filled.cjs lists are compared on copies of their recorded review with the missing
 * required fields filled in.
 *
 * Two recordings of the same sources differ only in commit hashes (tests create new repositories),
 * temporary paths and elapsedMs timings; mask nothing else when comparing them.
 *
 * Report cases of the large captures are recorded only when --large names their capture, or capture
 * and rule, and are added to the recording one case at a time (a report, then its --strict twin), each in
 * its own process with a 16 GB heap: run it with nothing else heavy. rust-report-no-coverage.cjs takes no
 * coverage there, so those cases have no module list: --module leaves them out and says so. A case waits
 * while the container uses 25 GB or more, and the run stops when less than 30 GiB of disk is free, or
 * 45 GiB with --large. A case once answered is not run again.
 * The module list of a case is a rough guide: a module counts when a case first loads it in a process, so
 * the list depends on which cases ran before in the same process.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');
const cli = require('./rust-report-cases/cli.cjs');
const { filledCases } = require('./rust-report-filled.cjs');

const ROOT = path.resolve(__dirname, '..');
function requireEnv(name) {
    const value = process.env[name];
    if (!value) throw new Error(`Set ${name} before running rust-report-parity.cjs.`);
    return value;
}
function validateReportManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('ARCHLENS_REPORT_MANIFEST must be a JSON object.');
    }
    const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
    if (
        !Array.isArray(manifest.captures) ||
        manifest.captures.length !== 10 ||
        manifest.captures.some(
            (pair) => !Array.isArray(pair) || pair.length < 1 || pair.length > 2 || !pair.every(isNonEmptyStr),
        )
    ) {
        throw new Error('ARCHLENS_REPORT_MANIFEST must list exactly 10 captures (array of 1- or 2-ref arrays).');
    }
    if (!Array.isArray(manifest.large) || !manifest.large.length || !manifest.large.every(isNonEmptyStr)) {
        throw new Error('ARCHLENS_REPORT_MANIFEST is missing non-empty large.');
    }
    return manifest;
}

if (require.main === module && process.argv.includes('--self-test')) {
    const assert = require('node:assert/strict');
    const valid = {
        captures: Array.from({ length: 10 }, (_, i) => [`h${i}`, `b${i}`]),
        large: ['h0-b0'],
    };
    assert.equal(validateReportManifest(valid).captures.length, 10);
    for (const [label, bad, needle] of [
        ['empty captures', { ...valid, captures: [] }, 'exactly 10 captures'],
        ['nine captures', { ...valid, captures: valid.captures.slice(0, 9) }, 'exactly 10 captures'],
        ['missing captures', { large: ['h0-b0'] }, 'exactly 10 captures'],
        ['empty ref', { ...valid, captures: [['a', ''], ...valid.captures.slice(1)] }, 'exactly 10 captures'],
        ['empty large', { ...valid, large: [] }, 'non-empty large'],
    ]) {
        assert.throws(
            () => validateReportManifest(bad),
            (err) => err.message.includes(needle),
            label,
        );
    }
    console.log('rust-report-parity.cjs --self-test: PASS');
    process.exit(0);
}

const NOTES = requireEnv('ARCHLENS_SLICE2_NOTES');
const INPUTS = process.env.ARCHLENS_CAPTURE_INPUTS || path.join(requireEnv('ARCHLENS_SLICE1_NOTES'), 'inputs');
const ORACLE = path.join(NOTES, 'report-oracle');
const WORKTREE = path.basename(ROOT);
const RECORDER = path.join(__dirname, 'rust-report-recorder.cjs');
const CASES = path.join(__dirname, 'rust-report-cases');
const REPORT_MANIFEST_PATH = requireEnv('ARCHLENS_REPORT_MANIFEST');
const REPORT_MANIFEST = validateReportManifest(JSON.parse(fs.readFileSync(REPORT_MANIFEST_PATH, 'utf8')));
/** Head ref, then the base ref of the adjacent pair. */
const CAPTURES = REPORT_MANIFEST.captures;
/** Captures whose report data needs more memory than a shared machine gives by default. */
const LARGE = new Set(REPORT_MANIFEST.large ?? []);
const LARGE_REASON = "about 16 GB and 200 to 300 s per case in today's TypeScript version";
/** A large case starts only below this much anonymous memory in the container, all projects together. */
const LARGE_ANON_LIMIT_GB = 25;
const LARGE_DISK_FREE_GIB = 30;
/** With --large the run also records, so it keeps what builds on the machine need. */
const LARGE_RECORD_DISK_FREE_GIB = 45;
/** As in rust-report-cases/expected.cjs: data this big is answered apart from the rest. */
const LARGE_DATA_BYTES = 100_000_000;
/** The comparison says where it is this often, and after every large case. */
const PROGRESS_EVERY = 50;
const LARGE_HEAP = '--max-old-space-size=16000';
/** Preloaded for large answers only: no coverage, which made them several times slower. */
const NO_COVERAGE = path.join(__dirname, 'rust-report-no-coverage.cjs');
const SEAMS = ['resolve', 'render', 'facts', 'cli'];
const SHOWN = 40;
/** How often Rust renders each case: the bytes must not change between runs. */
const RENDERS = 3;
const { values: args } = parseArgs({
    // other scripts import the comparison; their own arguments are not this script's
    args: require.main === module ? process.argv.slice(2) : [],
    options: {
        seam: { type: 'string' },
        module: { type: 'string' },
        'record-only': { type: 'boolean' },
        candidate: { type: 'string' },
        large: { type: 'string' },
        from: { type: 'string' },
    },
});
if (args.seam && !SEAMS.includes(args.seam)) throw new Error(`--seam is one of ${SEAMS.join(', ')}`);
if (args.from !== undefined && args.large !== undefined) throw new Error('--from takes no --large');

/** `[capture, rule?]` as named by --large. */
const WANTED = (args.large ?? '')
    .split(',')
    .filter(Boolean)
    .map((part) => part.split(':'));
for (const [capture] of WANTED) {
    if (!LARGE.has(capture)) throw new Error(`--large names one of ${[...LARGE].join(', ')}, not ${capture}`);
}
/** All projects share this machine: a recording process stays near 6 GB; large cases are answered apart. */
const HEAP_MB = 5500;
const HEAP = `--max-old-space-size=${HEAP_MB}`;
const OUT_OF_MEMORY = `today's TypeScript version needs more than a ${HEAP_MB} MB heap`;

const selected = (capture, rule) => WANTED.some(([name, only]) => name === capture && (!only || only === rule));

const rows = (recording, file) =>
    fs.existsSync(path.join(recording, file))
        ? fs
              .readFileSync(path.join(recording, file), 'utf8')
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line))
        : [];

/** The plan of every capture built so far, with the report cases that have no answer yet. */
function plans(recording) {
    const answered = new Set(rows(recording, 'answered.ndjson').map((row) => row.id));
    return CAPTURES.map((refs) => refs.join('-'))
        .filter((capture) => fs.existsSync(path.join(recording, `plan-${capture}.json`)))
        .map((capture) => {
            const plan = JSON.parse(fs.readFileSync(path.join(recording, `plan-${capture}.json`), 'utf8'));
            const open = plan.cases.filter((c) => !answered.has(c.id));
            return { capture, ...plan, open };
        });
}

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code !== 'ESRCH';
    }
}

/** A run that was killed leaves its claim behind; give it back so its finished steps are kept. */
function reclaim(dir) {
    if (!fs.existsSync(ORACLE)) return;
    for (const name of fs.readdirSync(ORACLE)) {
        const claim = new RegExp(`^${path.basename(dir)}\\.partial-(\\d+)$`).exec(name);
        if (!claim || fs.existsSync(`${dir}.partial`) || alive(Number(claim[1]))) continue;
        fs.renameSync(path.join(ORACLE, name), `${dir}.partial`);
    }
}

const GB = 1e9;
/** The disk stop counts as `df` does. */
const GIB = 2 ** 30;

/** Holds the next large case back until the container has the memory, and stops when the disk has not. */
function waitForRoom(folder) {
    const { bavail, bsize } = fs.statfsSync(folder);
    const needed = WANTED.length ? LARGE_RECORD_DISK_FREE_GIB : LARGE_DISK_FREE_GIB;
    if (bavail * bsize < needed * GIB) {
        const free = ((bavail * bsize) / GIB).toFixed(1);
        throw new Error(`Large pass stopped: ${free} GiB of disk free, it needs ${needed} GiB.`);
    }
    for (;;) {
        // `free` would show the whole host; the limit that matters is the container's
        const anon = Number(/^anon (\d+)$/m.exec(fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8'))[1]);
        if (anon < LARGE_ANON_LIMIT_GB * GB) return;
        console.log(
            `waiting: the container uses ${(anon / GB).toFixed(1)} GB, a large case starts below ${LARGE_ANON_LIMIT_GB}`,
        );
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    }
}

function step(label, command, argv, env) {
    console.log(`=== ${label}`);
    const result = spawnSync(command, argv, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } });
    if (result.status === 0) return;
    const error = new Error(`${label} failed (${result.status ?? result.signal ?? result.error})`);
    // V8 aborts when its heap is full
    error.outOfMemory = result.signal === 'SIGABRT' || result.signal === 'SIGKILL';
    throw error;
}

function walk(dir) {
    return fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
        .sort();
}

/** Everything a recording is computed from. */
function stamp() {
    const hash = createHash('sha256').update(process.version);
    const sources = ['dist', 'tests', 'examples/authoring', 'examples/authoring-loop']
        .flatMap((dir) => walk(path.join(ROOT, dir)))
        .concat(walk(CASES), RECORDER, path.join(ROOT, 'pnpm-lock.yaml'));
    for (const file of sources) hash.update(`${path.relative(ROOT, file)}\0`).update(fs.readFileSync(file));
    hash.update('manifest\0').update(fs.readFileSync(REPORT_MANIFEST_PATH));
    for (const file of walk(INPUTS)) hash.update(`${file}\0${fs.statSync(file).size}\0${fs.statSync(file).mtimeMs}`);
    return hash.digest('hex').slice(0, 16);
}

function peaks(recording) {
    return rows(recording, 'peaks.ndjson').map((row) => row.mb);
}

/** The test files that reach the report command: the ones that are recorded. */
const reportTests = () =>
    walk(path.join(ROOT, 'tests')).filter(
        (file) =>
            file.endsWith('.test.cjs') &&
            /dist\/(?:report\/|cli\/report)|fixtures\/report|'report\.js'/.test(fs.readFileSync(file, 'utf8')),
    );

/** Test files that rightly give no case: they call no entry point the recorder wraps. */
const NO_CASES = {
    'tests/report-gpu-flow.test.cjs': 'calls the GPU flow check directly',
    'tests/report-ts-assignability.test.cjs': 'calls the compiler type checks directly',
    'tests/report-ts-session.test.cjs': 'calls the engine session and compiler checks directly',
    'tests/review-tree.test.cjs': 'renders review pages, not reports',
};

/**
 * How many of the cases differ in more than the time their capture took. Repeats of one spawned
 * command are recorded once or twice as their timings happen to coincide, so the count of cases varies
 * between recordings of the same sources and this one does not.
 */
function distinctInputs(recording, cases) {
    const key = ({ id, seam }) => {
        if (seam !== 'resolve' && seam !== 'facts') return id;
        const item = JSON.parse(fs.readFileSync(path.join(recording, 'cases', `${id}.json`), 'utf8'));
        const data = fs.readFileSync(path.join(recording, 'blobs', item.data), 'utf8');
        const untimed = data.replace(/"elapsedMs":[\d.]+/g, '"elapsedMs":0');
        return createHash('sha256')
            .update(JSON.stringify({ ...item, id: '', data: '' }))
            .update(untimed)
            .digest('hex');
    };
    return new Set(cases.map(key)).size;
}

/**
 * Prints the cases by seam and by source, and fails when a test file gave none: the recorder's hook
 * matches module paths, so a moved or linked `dist` would otherwise shrink the recording in silence.
 */
function checkRecorded(recording, cases) {
    const count = (list) => SEAMS.map((seam) => `${seam} ${list.filter((c) => c.seam === seam).length}`).join(', ');
    const from = (list, start) => list.filter((c) => c.origins.some((origin) => origin.startsWith(start)));
    const tests = from(cases, 'tests/');
    const captures = from(cases, 'rust-report-cases/captures.cjs');
    const others = cases.filter((c) => !tests.includes(c) && !captures.includes(c));
    console.log(`${cases.length} cases: ${count(cases)}`);
    console.log(`from tests: ${tests.length} (${count(tests)})`);
    console.log(`from captures: ${captures.length} (${count(captures)})`);
    const distinct = distinctInputs(recording, others);
    console.log(
        `from the command line and spawned commands only: ${others.length} (${count(others)}), ` +
            `${distinct} distinct inputs`,
    );
    const silent = reportTests()
        .map((file) => path.relative(ROOT, file))
        .filter((name) => !NO_CASES[name] && !from(cases, `${name}:`).length);
    if (!silent.length) return;
    for (const name of silent) console.log(`NO CASE from ${name}`);
    throw new Error(
        `${silent.length} report test files gave no case. Delete ${recording} to record again, ` +
            'or list a file in NO_CASES with its reason.',
    );
}

function record() {
    const dir = path.join(ORACLE, stamp());
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
    reclaim(dir);
    // released whole when this run stops short, for the next one to take over
    const release = () => {
        if (fs.existsSync(partial) && !fs.existsSync(`${dir}.partial`)) fs.renameSync(partial, `${dir}.partial`);
    };
    // A failed recording is kept as `<stamp>.partial`: the stamp covers every input, so the next run
    // takes it over and skips the steps already done. Renaming claims it for one run at a time.
    const partial = `${dir}.partial-${process.pid}`;
    if (fs.existsSync(`${dir}.partial`)) fs.renameSync(`${dir}.partial`, partial);
    fs.mkdirSync(path.join(partial, 'cli'), { recursive: true });
    fs.mkdirSync(path.join(partial, 'done'), { recursive: true });
    const once = (id, label, command, argv, env) => {
        const marker = path.join(partial, 'done', id);
        if (fs.existsSync(marker)) return console.log(`=== ${label}: kept from the previous run`);
        step(label, command, argv, env);
        fs.writeFileSync(marker, '');
    };
    process.once('exit', release);
    // NODE_OPTIONS reaches the test runner's child processes and the commands the tests spawn
    const env = {
        ARCHLENS_ORACLE_DIR: partial,
        NODE_OPTIONS: `--require=${RECORDER} ${HEAP}`,
    };
    const tests = reportTests();
    if (!tests.length) throw new Error('No report tests found');
    // one process at a time: the machine has run out of memory on parallel runs
    for (const file of tests) {
        const name = path.relative(ROOT, file);
        const argv = ['--test', '--test-concurrency=1', '--test-reporter=dot', name];
        once(path.basename(file), `record ${name}`, process.execPath, argv, env);
    }
    for (const refs of CAPTURES) {
        const capture = refs.join('-');
        const label = `record capture ${refs.join(' <- ')} and write its report cases`;
        const plan = path.join(partial, `plan-${capture}.json`);
        const argv = [HEAP, path.join(CASES, 'captures.cjs'), plan, ...refs];
        const before = peaks(partial).length;
        once(`${capture}-build`, label, process.execPath, argv, env);
        const used = peaks(partial).slice(before);
        if (used.length) console.log(`${label}: peak ${Math.max(...used)} MB`);
    }
    const skip = plans(partial).flatMap((p) => (LARGE.has(p.capture) ? p.open.map((c) => c.id) : []));
    fs.writeFileSync(path.join(partial, 'skip.json'), JSON.stringify(skip));
    // recorded too, so that the pictures of the repository's report files are render cases
    console.log('=== command-line cases');
    fs.rmSync(path.join(partial, 'cli'), { recursive: true, force: true });
    for (const folder of ['cli', 'expected']) fs.mkdirSync(path.join(partial, folder), { recursive: true });
    const list = cli.prepare(path.join(partial, 'cli'));
    for (const { id, args: argv } of list) {
        const answer = cli.run(
            [process.execPath, path.join(ROOT, 'dist/cli/report.js')],
            argv,
            path.join(partial, 'cli', `${id}.out`),
            { ...env, ARCHLENS_ENGINE: 'typescript' },
        );
        fs.writeFileSync(path.join(partial, 'expected', `${id}.json`), JSON.stringify(answer));
    }
    step('TypeScript answers', process.execPath, [HEAP, path.join(CASES, 'expected.cjs'), partial]);
    const answers = JSON.parse(fs.readFileSync(path.join(partial, 'manifest.json'), 'utf8'));
    const missing = notCompared(partial, new Set(answers.missing.map((m) => m.name)));
    console.log(`largest recording process: ${Math.max(0, ...peaks(partial))} MB`);
    const manifest = { ...answers, missing };
    for (const { id } of list) {
        manifest.cases.push({ id, seam: 'cli', modules: [], origins: ['rust-report-cases/cli.cjs'] });
    }
    // the review directory the arguments point at moves with the recording
    fs.writeFileSync(
        path.join(partial, 'cli', 'cases.json'),
        JSON.stringify(list).replaceAll(JSON.stringify(partial).slice(1, -1), '{recording}'),
    );
    fs.writeFileSync(path.join(partial, 'manifest.json'), JSON.stringify(manifest, null, 1));
    try {
        fs.renameSync(partial, dir);
    } catch (error) {
        if (!fs.existsSync(path.join(dir, 'manifest.json'))) throw error;
        fs.rmSync(partial, { recursive: true, force: true }); // another run recorded the same inputs first
    }
    return dir;
}

/** What the recording does not answer, by name. */
function notCompared(recording, died) {
    const missing = [];
    for (const plan of plans(recording)) {
        for (const { id, name } of plan.open) {
            missing.push({ name, why: died.delete(id) ? OUT_OF_MEMORY : LARGE_REASON });
        }
    }
    return [...missing, ...[...died].map((name) => ({ name, why: OUT_OF_MEMORY }))];
}

/** Adds the selected large cases to a finished recording, which stays readable meanwhile. */
function recordLarge(recording) {
    const all = plans(recording);
    for (const [capture, rule] of WANTED) {
        const plan = all.find((p) => p.capture === capture);
        const rules = [...plan.absent, ...plan.cases.map((c) => c.rule)];
        if (rule && !rules.includes(rule)) throw new Error(`--large ${capture}:${rule}: no such rule`);
    }
    const lock = path.join(recording, 'large.lock');
    // a run that was killed leaves its lock behind
    if (fs.existsSync(lock) && !alive(Number(fs.readFileSync(lock, 'utf8')))) fs.rmSync(lock);
    fs.writeFileSync(lock, `${process.pid}`, { flag: 'wx' });
    process.once('exit', () => fs.rmSync(lock, { force: true }));
    const previous = JSON.parse(fs.readFileSync(path.join(recording, 'manifest.json'), 'utf8'));
    const expected = path.join(CASES, 'expected.cjs');
    const died = new Set();
    for (const { capture, open } of all) {
        // `open` keeps the plan's order: a report, then its twin
        const ids = open.filter((c) => selected(capture, c.rule)).map((c) => c.id);
        // one case per process: each needs about 16 GB by itself
        for (const [i, id] of ids.entries()) {
            waitForRoom(recording);
            unpack(recording, id);
            const label = `large ${capture} case ${i + 1} of ${ids.length}, answered without coverage: no module list`;
            try {
                step(label, process.execPath, [`--require=${NO_COVERAGE}`, LARGE_HEAP, expected, recording, id]);
            } catch (error) {
                if (!error.outOfMemory) throw error;
                if (!rows(recording, 'answered.ndjson').some((row) => row.id === id)) died.add(id);
            }
        }
    }
    // answers the render cases the large ones produced, and writes the manifest anew
    const skip = plans(recording).flatMap((p) => p.open.map((c) => c.id));
    fs.writeFileSync(path.join(recording, 'skip.json'), JSON.stringify(skip));
    step('TypeScript answers', process.execPath, [HEAP, expected, recording]);
    const answers = JSON.parse(fs.readFileSync(path.join(recording, 'manifest.json'), 'utf8'));
    const manifest = {
        ...answers,
        cases: [...answers.cases, ...previous.cases.filter((c) => c.seam === 'cli')],
        missing: notCompared(recording, died),
    };
    fs.writeFileSync(path.join(recording, 'manifest.json'), JSON.stringify(manifest, null, 1));
}

/** Restores a blob copy that was compressed to save disk. */
function unpack(recording, id) {
    const { data } = JSON.parse(fs.readFileSync(path.join(recording, 'cases', `${id}.json`), 'utf8'));
    const copy = path.join(recording, 'blobs', `${data}.v8`);
    if (!fs.existsSync(copy) && fs.existsSync(`${copy}.gz`)) step('unpack the data copy', 'gunzip', [`${copy}.gz`]);
}

/** This worktree's own build folder; the shared root would hand it another branch's binary. */
function buildFolder() {
    const target = process.env.CARGO_TARGET_DIR;
    if (!target) throw new Error("Set CARGO_TARGET_DIR to this worktree's own build folder.");
    if (path.basename(path.resolve(target)) === '.cargo-target') {
        throw new Error('CARGO_TARGET_DIR is the shared root: use a folder inside it, one per worktree.');
    }
    return target;
}

function buildRust(target) {
    step('cargo build', 'cargo', ['build', '--release', '--offline', '-p', 'archlens-replay', '-p', 'archlens-cli'], {
        CARGO_TARGET_DIR: target,
    });
    // the build folder is shared with other branches: run our own copy
    const bin = path.join(NOTES, 'bin', `${WORKTREE}-${process.pid}`);
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['archlens-replay', 'archlens']) {
        fs.copyFileSync(path.join(target, 'release', name), path.join(bin, name));
    }
    return bin;
}

/** Runs the Rust side of one case; returns its answer, or `{ failed }` when it gave none. */
function rustAnswer(item, recording, bin, out, cliArgs) {
    if (item.seam === 'cli') {
        const argv = cliArgs.get(item.id);
        return cli.run([path.join(bin, 'archlens'), 'report'], argv, path.join(out, `${item.id}.out`));
    }
    const answer = path.join(out, `${item.id}.json`);
    let first;
    for (let i = 0; i < (item.seam === 'render' ? RENDERS : 1); i++) {
        const failed = replay(item, recording, bin, answer);
        if (failed) return { failed };
        const bytes = fs.readFileSync(answer);
        if (first && !bytes.equals(first)) return { failed: 'unstable: the same input gave different bytes' };
        first = bytes;
    }
    return JSON.parse(first);
}

/** One run of the Rust case runner; returns why it gave no answer, or nothing. */
function replay(item, recording, bin, answer) {
    fs.rmSync(answer, { force: true });
    const result = spawnSync(
        path.join(bin, 'archlens-replay'),
        [
            'report-cases',
            '--case',
            path.join(recording, 'cases', `${item.id}.json`),
            '--blobs',
            path.join(recording, 'blobs'),
            '--out',
            answer,
        ],
        { encoding: 'utf8', timeout: 300_000, maxBuffer: 1 << 26 },
    );
    if (result.status !== 0 || !fs.existsSync(answer)) {
        const why = (result.stderr || String(result.error)).trim().split('\n').slice(0, 3).join(' | ');
        const kind = /panicked at/.test(why) ? 'panic' : `exit ${result.status ?? result.signal}`;
        return `${kind}: ${why.slice(0, 400)}`;
    }
}

/** A case whose review is large enough to need gigabytes to answer. */
function isLarge(item, recording) {
    if (item.seam !== 'resolve' && item.seam !== 'facts') return false;
    const { data } = JSON.parse(fs.readFileSync(path.join(recording, 'cases', `${item.id}.json`), 'utf8'));
    return fs.statSync(path.join(recording, 'blobs', data)).size > LARGE_DATA_BYTES;
}

const clip = (value) => {
    const text = JSON.stringify(value) ?? 'undefined';
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
};

const isObject = (value) => value !== null && typeof value === 'object';

/** The first difference as `position: expected … got …`, or undefined. Key order is keyOrder's concern. */
function difference(expected, actual, at = '$') {
    if (expected === actual) return;
    if (typeof expected === 'string' && typeof actual === 'string') {
        const a = Buffer.from(expected);
        const b = Buffer.from(actual);
        if (a.equals(b)) return;
        let i = 0;
        while (a[i] === b[i]) i++;
        const around = (buffer) => JSON.stringify(buffer.subarray(Math.max(0, i - 60), i + 60).toString());
        return `${at} byte ${i} (${a.length} vs ${b.length}): expected ${around(a)} got ${around(b)}`;
    }
    if (!isObject(expected) || !isObject(actual) || Array.isArray(expected) !== Array.isArray(actual)) {
        return `${at}: expected ${clip(expected)} got ${clip(actual)}`;
    }
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        if (!Object.hasOwn(expected, key)) return `${at}.${key}: expected no key got ${clip(actual[key])}`;
        if (!Object.hasOwn(actual, key)) return `${at}.${key}: expected ${clip(expected[key])} got no key`;
        const found = difference(expected[key], actual[key], `${at}.${key}`);
        if (found) return found;
    }
}

/** The first object whose keys are the same but ordered differently, between two otherwise equal values. */
function keyOrder(expected, actual, at = '$') {
    if (!isObject(expected)) return;
    const keys = Object.keys(expected);
    const others = Object.keys(actual);
    const moved = keys.findIndex((key, i) => others[i] !== key);
    if (moved >= 0) return `${at}: key ${moved} expected ${clip(keys[moved])} got ${clip(others[moved])}`;
    for (const key of keys) {
        const found = keyOrder(expected[key], actual[key], `${at}.${key}`);
        if (found) return found;
    }
}

const CACHE_LINE = /^(Cache: \{cache\} \()\d+ stores(, \d+ bundles, )[\d.]+ MB((?:, pruned \d+)?\))$/;

/** A command-line answer with the store count and size of its Cache line blanked: the one accepted difference. */
const withoutStores = (answer) => ({
    ...answer,
    stderr: answer.stderr?.map((line) => line.replace(CACHE_LINE, '$1- stores$2- MB$3')),
});

/** The cases both versions refuse on purpose, by the test line (command-line cases: by id) they come from. */
const REFUSED = [
    { from: 'tests/report.test.cjs:32', cases: 2, why: 'the report is bound to another revision or fingerprint' },
    { from: 'tests/report.test.cjs:70', cases: 1, why: 'the report names no fingerprint' },
    { from: 'tests/report-contract-ports.test.cjs:54', cases: 1, why: 'the report is bound to another review' },
    { from: 'tests/single-revision.test.cjs:208', cases: 1, why: 'a single-revision report on a comparison' },
    { from: 'tests/report-disclosure.test.cjs:1395', cases: 1, why: 'the renderer refuses a page that omits evidence' },
    { from: 'cli-demo-out-inside-repository', cases: 1, why: 'the store cache may not be inside the repository' },
];
const sourceOf = (item) => (item.seam === 'cli' ? item.id : item.origins[0]);

/** Whether an answer is only an error or a refusal, judged by what it holds. */
function refuses(seam, answer) {
    if (answer.error) return true;
    if (seam === 'resolve') return !answer.ok && !answer.model && (answer.findings?.length ?? 0) <= 1;
    if (seam === 'render') return !answer.page;
    if (seam === 'facts') return !answer.text;
    return !answer.stdout?.trim() && !Object.keys(answer.files ?? {}).length;
}

/**
 * What the two answers of a case had to compare: `real` output, an intended refusal (`refused`), or
 * `{ nothing }` with the reason.
 */
function substance(item, expected, actual, large, refusals = REFUSED) {
    if (actual.failed) return { nothing: 'Rust gave no answer' };
    const answers = [expected, actual];
    const refused = answers.map((answer) => refuses(item.seam, answer));
    if (large) {
        // a large capture's report always has several things to say: less means its input was not there
        const full = (answer) => item.seam !== 'resolve' || answer.findings?.length > 1;
        if (refused.some(Boolean) || !answers.every(full)) {
            return { nothing: 'a large case without several findings on both sides' };
        }
        return 'real';
    }
    if (!refused.some(Boolean)) return 'real';
    if (refused.every(Boolean) && refusals.some((entry) => entry.from === sourceOf(item))) return 'refused';
    return { nothing: `only an error or a refusal, and not listed in REFUSED (${sourceOf(item)})` };
}

/** `{ kind, detail }` of a case that does not match: a `difference`, or `key-order` when only that differs. */
function compare(seam, expected, actual) {
    const differs = (detail) => detail && { kind: 'difference', detail };
    if (actual.failed) return differs(actual.failed);
    if (expected.error || actual.error) {
        if (!expected.error || !actual.error) {
            return differs(`error: expected ${clip(expected.error)} got ${clip(actual.error)}`);
        }
        // V8's own wording of a TypeError is not ArchLens's and cannot be matched, so nothing was compared
        return expected.error.name === 'Error'
            ? differs(difference(expected.error.message, actual.error.message))
            : differs(`TypeScript failed with ${expected.error.name}: ${clip(expected.error.message)}`);
    }
    // the resolve result's own key order reaches no output, so only its members are compared
    const parts = seam === 'resolve' ? ['ok', 'findings', 'strictArrowCounts', 'model'] : [undefined];
    const pairs = parts.map((key) => (key ? [expected[key], actual[key], `$.${key}`] : [expected, actual, '$']));
    for (const pair of pairs) {
        const found = differs(difference(...pair));
        if (found) return found;
    }
    for (const pair of pairs) {
        const detail = keyOrder(...pair);
        if (detail) return { kind: 'key-order', detail };
    }
}

/** Rule wordings with their specifics removed, and proof levels, as TypeScript emitted them. */
function coverage(recording, cases) {
    const rules = new Map();
    const proofs = new Map();
    const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
    const template = (text) =>
        text
            .replace(/"[^"]*"/g, '"…"')
            .replace(/[\w@.-]*[/][\w@./-]*|\b[\w-]+\.(?:tsx?|rs|py|go|rb|wgsl|md|ya?ml|json)\b/g, '<path>')
            .replace(/\d+/g, 'N');
    const visit = (value) => {
        if (!value || typeof value !== 'object') return;
        for (const [key, child] of Object.entries(value)) {
            if (key === 'proof' && typeof child === 'string') count(proofs, child);
            else visit(child);
        }
    };
    for (const item of cases.filter((c) => c.seam === 'resolve')) {
        const expected = JSON.parse(fs.readFileSync(path.join(recording, 'expected', `${item.id}.json`), 'utf8'));
        for (const finding of expected.findings ?? []) count(rules, `${finding.level} ${template(finding.message)}`);
        visit(expected.model);
    }
    return { rules, proofs };
}

/** Which outcomes TypeScript gave each rule on the large captures that are recorded. */
function largeCoverage(recording) {
    const all = plans(recording).filter((p) => LARGE.has(p.capture));
    const rules = new Map();
    for (const { capture, cases, absent, open } of all) {
        const unanswered = new Set(open.map((c) => c.id));
        for (const rule of absent) {
            const entry = rules.get(rule) ?? { outcomes: new Set(), absent: [] };
            entry.absent.push(capture);
            rules.set(rule, entry);
        }
        for (const { id, rule } of cases) {
            const entry = rules.get(rule) ?? { outcomes: new Set(), absent: [] };
            rules.set(rule, entry);
            if (unanswered.has(id)) continue;
            const { findings = [] } = JSON.parse(
                fs.readFileSync(path.join(recording, 'expected', `${id}.json`), 'utf8'),
            );
            entry.outcomes.add(findings.some((f) => f.level === 'fail') ? 'failing' : 'passing');
        }
    }
    for (const [rule, { outcomes, absent }] of rules) {
        const seen = [...outcomes].sort().join(' and ') || 'no outcome recorded';
        const nothing = absent.length ? `; nothing to match in ${absent.join(', ')}` : '';
        console.log(`large captures, ${rule}: ${seen}${nothing}`);
    }
}

function main() {
    const dist = fs.lstatSync(path.join(ROOT, 'dist'), { throwIfNoEntry: false });
    if (dist?.isSymbolicLink()) {
        throw new Error('dist is a symbolic link: the recorder would match no call. Remove the link and build here.');
    }
    // refused before the recording, not after it
    const target = args['record-only'] || args.candidate ? undefined : buildFolder();
    step('build TypeScript', 'pnpm', ['run', 'build']);
    const recording = record();
    if (WANTED.length) recordLarge(recording);
    const manifest = JSON.parse(fs.readFileSync(path.join(recording, 'manifest.json'), 'utf8'));
    console.log(`=== recording ${recording}`);
    checkRecorded(recording, manifest.cases);
    const missed = manifest.missing.map((m) => `NOT COMPARED: ${m.name}: ${m.why}`);
    for (const line of missed) console.log(line);
    for (const item of manifest.unserialisable) {
        console.log(`not recorded (${item.why}): ${item.seam} at ${item.origin}`);
    }
    for (const item of manifest.diverged) {
        console.log(`replay differs from the live test call: ${item.id} ${item.kind} at ${item.origins.join(', ')}`);
    }

    largeCoverage(recording);
    const { rules, proofs } = coverage(recording, manifest.cases);
    const sorted = (map) => [...map].sort((a, b) => a[0].localeCompare(b[0]));
    console.log(`=== coverage: ${proofs.size} proof levels, ${rules.size} rule wordings emitted by TypeScript`);
    for (const [name, n] of sorted(proofs)) console.log(`proof ${name}: ${n}`);
    for (const [name, n] of sorted(rules)) console.log(`rule ${n}× ${name}`);
    if (args['record-only']) return;

    const selected = manifest.cases.filter(
        (c) => (!args.seam || c.seam === args.seam) && (!args.module || c.modules.includes(args.module)),
    );
    // answered without coverage: their empty module list means not recorded, not that no module ran
    const unlisted = (item) => !item.modules.length && isLarge(item, recording);
    if (args.module) {
        const left = manifest.cases.filter((c) => (!args.seam || c.seam === args.seam) && unlisted(c)).length;
        console.log(`--module ${args.module} leaves out ${left} large cases whose module list is not recorded`);
    }
    if (!selected.length) throw new Error('No case matches: nothing was compared.');
    const partial = args.from !== undefined;
    const first = partial ? selected.findIndex((c) => c.id === args.from) : 0;
    if (first < 0) throw new Error(`--from ${args.from} is not in the selection: nothing was compared.`);
    const run = selected.slice(first);
    const part = `PART of a run: cases ${first + 1} to ${selected.length} of ${selected.length}`;

    const bin = target && buildRust(target);
    const out = path.join(ORACLE, 'runs', `${WORKTREE}-${process.pid}`);
    fs.mkdirSync(out, { recursive: true });
    const cliArgs = new Map(
        JSON.parse(
            fs
                .readFileSync(path.join(recording, 'cli', 'cases.json'), 'utf8')
                .replaceAll('{recording}', JSON.stringify(recording).slice(1, -1)),
        ).map((c) => [c.id, c.args]),
    );

    const filled = args.candidate ? new Map() : filledCases(recording, manifest.cases, out);

    const failures = [];
    // printed as found, so a run that stops early still shows what it had
    const fail = (kind, line) => {
        console.log(line);
        failures.push({ kind, line });
    };
    const tally = new Map();
    let cacheLines = 0;
    const compared = { real: 0, refused: 0, nothing: 0 };
    const refusedFrom = new Map();
    for (const [offset, item] of run.entries()) {
        const position = first + offset + 1;
        const large = isLarge(item, recording);
        if (large) waitForRoom(recording);
        const started = Date.now();
        const expected = JSON.parse(fs.readFileSync(path.join(recording, 'expected', `${item.id}.json`), 'utf8'));
        let actual;
        if (args.candidate) {
            const file = path.join(args.candidate, `${item.id}.json`);
            actual = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { failed: 'unanswered' };
        } else {
            actual = rustAnswer(item, filled.get(item.id) ?? recording, bin, out, cliArgs);
        }
        let found = compare(item.seam, expected, actual);
        if (
            found &&
            item.seam === 'cli' &&
            !actual.failed &&
            !compare('cli', withoutStores(expected), withoutStores(actual))
        ) {
            cacheLines++;
            found = undefined;
        }
        const held = substance(item, expected, actual, large);
        if (held.nothing) {
            compared.nothing++;
            found ??= { kind: 'not-compared', detail: held.nothing };
        } else {
            compared[held]++;
            if (held === 'refused') refusedFrom.set(sourceOf(item), (refusedFrom.get(sourceOf(item)) ?? 0) + 1);
        }
        if (found) {
            const line = `${item.id} [${item.seam}] ${found.kind} ${item.origins[0] ?? ''}\n    ${found.detail}`;
            fail(found.kind, line);
        }
        for (const key of [`seam ${item.seam}`, ...item.modules.map((m) => `module ${m}`)]) {
            const entry = tally.get(key) ?? { total: 0, failed: 0 };
            entry.total++;
            if (found) entry.failed++;
            tally.set(key, entry);
        }
        if (partial) console.log(`case ${position} of ${selected.length}: ${item.id}`);
        if (large || position % PROGRESS_EVERY === 0) {
            const took = large ? `, large ${item.id} in ${Math.round((Date.now() - started) / 1000)} s` : '';
            console.log(`compared ${position} of ${selected.length}${took}`);
        }
    }
    // a filtered run does not reach every listed case
    for (const { from, cases } of args.seam || args.module || partial ? [] : REFUSED) {
        const got = refusedFrom.get(from) ?? 0;
        if (got === cases) continue;
        fail('not-compared', `REFUSED lists ${cases} from ${from}, both sides refused ${got}`);
    }
    console.log('=== results');
    for (const [key, { total, failed }] of sorted(tally)) console.log(`${key}: ${total - failed}/${total} same`);
    console.log(`module list not recorded for ${run.filter(unlisted).length} large cases`);
    console.log(`cache line (slight): ${cacheLines} cases differ only in its store count and size`);
    console.log(
        `compared with real output: ${compared.real}; refused by both as intended: ${compared.refused}; ` +
            `not really compared (must be 0): ${compared.nothing}`,
    );
    if (partial) {
        const listed = REFUSED.reduce((sum, { cases }) => sum + cases, 0);
        console.log(`listed refusals seen in this part: ${compared.refused} of ${listed}`);
    }
    if (bin) fs.rmSync(bin, { recursive: true, force: true });
    if (!failures.length) {
        fs.rmSync(out, { recursive: true, force: true });
        if (partial) {
            console.log(`${part}; ${run.length} compared cases match; ${missed.length} not compared`);
            process.exitCode = 2;
            return;
        }
        if (!missed.length) {
            console.log(`PASS: ${selected.length} of ${selected.length} cases match`);
            return;
        }
        console.log(`INCOMPLETE, not a pass: ${selected.length} compared cases match; ${missed.length} not compared`);
        process.exitCode = 2;
        return;
    }
    // ordinary differences first: key-order rows must not crowd them out of what is shown
    const rank = ['difference', 'not-compared', 'key-order'];
    failures.sort((a, b) => rank.indexOf(a.kind) - rank.indexOf(b.kind));
    fs.writeFileSync(path.join(out, 'differences.txt'), `${failures.map((f) => f.line).join('\n')}\n`);
    for (const failure of failures.slice(0, SHOWN)) console.log(failure.line);
    const keyOrderOnly = failures.filter((f) => f.kind === 'key-order').length;
    console.log(
        `FAIL: ${failures.length} failures over ${run.length} cases (${keyOrderOnly} of them key-order only); ` +
            `${missed.length} more not compared; all in ${out}/differences.txt`,
    );
    if (partial) console.log(part);
    process.exitCode = 1;
}

if (require.main === module) main();
module.exports = { compare, substance, REFUSED, validateReportManifest };
