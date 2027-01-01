'use strict';
/** Whole-command cases: the same `archlens-review` run by both programs, and the writer check on what Rust wrote. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, NOTES, BINARY, REPLAY, commandOf, run, used } = require('./rust-review-run.cjs');
const { compareReviews, newTally, fail, skipped, tree } = require('./rust-review-compare.cjs');

/** A Rust total this much above today's is for the lead to judge. */
const LARGER = 1.05;
const NODE_NOISE = /^\(node:\d+\)|^\(Use `node |ExperimentalWarning/;

function directoryBytes(entry) {
    const stat = fs.statSync(entry);
    if (!stat.isDirectory()) return stat.size;
    return fs.readdirSync(entry).reduce((n, name) => n + directoryBytes(path.join(entry, name)), 0);
}

/**
 * The text a program printed with only what may differ taken out. Each `Written sizes:` figure has to be the size
 * of that program's own file before it is taken out; `faults` receives those that are not.
 */
function normalise(text, dirs, faults) {
    let out = text;
    for (const [dir, name] of dirs) out = out.replaceAll(dir, name);
    return out
        .split('\n')
        .filter((line) => !NODE_NOISE.test(line))
        .map((line) => {
            if (line.startsWith('Cache: ')) return line.replace(/\d+( stores, \d+ bundles, )[\d.]+( MB)/, '#$1#$2');
            if (line.startsWith('Peak RSS: ')) return 'Peak RSS: # MB';
            if (/^[^\t]+\t\d+$/.test(line)) return line.replace(/\d+$/, '#');
            if (!line.startsWith('Written sizes: ')) return line;
            return line.replace(/([\w.]+): (\d+) bytes \(([\d.]+) MB\)/g, (all, name, bytes, mb) => {
                const out = dirs.find(([, placeholder]) => placeholder.startsWith('{out'))?.[0];
                const file = out && path.join(out, name);
                const size = file && fs.existsSync(file) ? directoryBytes(file) : undefined;
                if (size !== Number(bytes) || (size / 1024 / 1024).toFixed(2) !== mb)
                    faults.push(`Written sizes: says ${all}, on disk ${size}`);
                return `${name}: # bytes (# MB)`;
            });
        })
        .join('\n');
}

/** Exit code, stdout and stderr of one step. `today` and `rust` are `{ result, dirs }`. */
function compareOutput(label, today, rust, tally) {
    if (today.result.code !== rust.result.code)
        fail(tally, `${label}: exit code today ${today.result.code}, Rust ${rust.result.code}`);
    for (const stream of ['stdout', 'stderr']) {
        const faults = [];
        const [a, b] = [today, rust].map((side) => normalise(side.result[stream], side.dirs, faults));
        for (const fault of faults) fail(tally, `${label}: ${fault}`);
        if (a !== b) {
            const [ours, theirs] = [a.split('\n'), b.split('\n')];
            const i = ours.findIndex((line, at) => line !== theirs[at]);
            const at = i < 0 ? ours.length : i;
            fail(
                tally,
                `${label}: ${stream} line ${at + 1}: today ${JSON.stringify(ours[at])}, Rust ${JSON.stringify(theirs[at])}`,
            );
        }
    }
}

/** Whether a refusal says what the case is about; an error for any other reason is not the case's refusal. */
const says = (text, expected) => (typeof expected === 'string' ? text.includes(expected) : expected.test(text));

/**
 * One run that is meant to be refused with `expected`. It counts as refused only when today's program said so and
 * Rust's exit code and output equal today's; `rust` is undefined when there is no Rust side.
 */
function judgeRefusal(label, expected, today, rust, tally) {
    const { code, stderr } = today.result;
    if (code === 0) fail(tally, `${label}: today's command did not refuse`);
    else if (!says(stderr, expected))
        fail(tally, `${label}: today's command refused for another reason than ${expected}: ${stderr.trim()}`);
    if (!rust) return skipped(tally, label, 'no Rust binary');
    const before = tally.failed;
    compareOutput(label, today, rust, tally);
    if (tally.failed === before && code !== 0 && says(stderr, expected)) tally.refused++;
}

/**
 * What each program wrote for one step, if it wrote anything. `reviewDue` for a case that should write a review, where
 * nothing written on both sides is not equal.
 */
function compareWritten(label, today, rust, tally, reviewDue, spec = {}) {
    const [a, b] = [today, rust].map((dir) => fs.existsSync(path.join(dir, 'report/folder.json')));
    if (reviewDue && !a) fail(tally, `${label}: today wrote no review at ${today}`);
    if (a || b) {
        const { openDefects = [], commentRows, writtenOut, padded } = spec;
        const found = compareReviews(today, rust, {
            tally: newTally(),
            openDefects,
            commentRows,
            writtenOut,
            padded,
        });
        merge(tally, found, label);
        if (b) writerCheck(rust, tally, label);
        return;
    }
    const [ours, theirs] = [today, rust].map((dir) => (fs.existsSync(dir) ? tree(dir).join(' ') : 'nothing'));
    if (ours !== theirs) fail(tally, `${label}: today wrote ${ours}, Rust ${theirs}`);
}

/** Adds what one comparison found to the run's tally. */
function merge(tally, found, label) {
    for (const kind of ['keyOrder', 'fieldOrder', 'signatures'])
        for (const [key, entry] of found[kind]) {
            const total = tally[kind].get(key) ?? { count: 0, samples: [] };
            total.count += entry.count;
            total.samples.push(...entry.samples.slice(0, 3 - total.samples.length));
            tally[kind].set(key, total);
        }
    for (const kind of ['elapsedMs', 'hashValues', 'openDefects', 'commentRows', 'padded', 'namedOut'])
        tally[kind] += found[kind];
    tally.records += found.records;
    const before = tally.failed;
    for (const message of found.failures) fail(tally, `${label}: ${message}`);
    tally.failed = before + found.failed;
}

/** TypeScript reads a review Rust wrote and writes it again with its own writer: every file has to be the same. */
function writerCheck(rust, tally, label = 'writer') {
    const { readReviewReport, writeReviewReport } = require(path.join(ROOT, 'dist/review/stored'));
    const again = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-review-writer-'));
    try {
        const { data } = readReviewReport(rust);
        writeReviewReport(again, data, { skipHtml: !fs.existsSync(path.join(rust, 'review.html')) });
        merge(tally, compareReviews(again, rust, { tally: newTally(), strict: true }), `${label} (rewritten)`);
    } catch (error) {
        fail(tally, `${label}: today's reader refuses Rust's review: ${error.message}`);
    } finally {
        fs.rmSync(again, { recursive: true, force: true });
    }
}

/** S0: Rust reads a review today's TypeScript saved and writes it again. */
async function rewriteSaved(saved, tally, say = console.log) {
    const label = `S0 ${path.basename(saved)}`;
    const missing = (why) => {
        fail(tally, `${label}: ${why}`);
        skipped(tally, label, why);
    };
    if (!fs.existsSync(path.join(saved, 'report/folder.json'))) return missing(`the saved review is missing: ${saved}`);
    if (!fs.existsSync(REPLAY)) return missing(`Rust side missing: no binary at ${REPLAY}`);
    const out = path.join(NOTES, 'work', label.replace(' ', '-'));
    fs.rmSync(out, { recursive: true, force: true });
    const viewer = [path.join(ROOT, 'dist/review-viewer'), require.resolve('elkjs/lib/elk.bundled.js')];
    const result = await run([REPLAY, 'review', 'rewrite', saved, out, ...viewer]);
    say(`${label}: Rust ${used(result)}`);
    if (result.code !== 0) return missing(`Rust failed: ${result.stderr.trim()}`);
    // The saved page is that of an older viewer, so today's side writes the saved review again too.
    const { readReviewReport, writeReviewReport } = require(path.join(ROOT, 'dist/review/stored'));
    const today = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-review-saved-'));
    try {
        writeReviewReport(today, readReviewReport(saved).data);
        merge(tally, compareReviews(today, out, { tally: newTally() }), label);
        writerCheck(out, tally, label);
        tally.compared++;
    } finally {
        fs.rmSync(today, { recursive: true, force: true });
    }
}

/** Which of the two reviews lack an edge from a source that holds `from` to the target that ends in `to`. */
function edgeFaults([from, to], today, rust) {
    const holds = (dir) =>
        fs.existsSync(path.join(dir, 'report')) &&
        tree(dir)
            .filter((name) => name.endsWith('items.ndjson'))
            .some((name) =>
                fs
                    .readFileSync(path.join(dir, name), 'utf8')
                    .split('\n')
                    .some((line) => {
                        if (!line.includes(from)) return false;
                        const { f, v } = JSON.parse(line);
                        return f === 'edge' && v.source.includes(from) && v.target.endsWith(to);
                    }),
            );
    return [
        ['today', today],
        ['Rust', rust],
    ]
        .filter(([, dir]) => !holds(dir))
        .map(([who]) => `${who} has no edge from ${from} to ${to}`);
}

/**
 * The memory a program can still take on this Linux machine, in bytes. File cache counts, because it is given back on
 * demand: `process.availableMemory()` subtracts it from a container's limit.
 */
function availableBytes() {
    const read = (file) => fs.readFileSync(file, 'utf8');
    const field = (text, pattern) => Number(pattern.exec(text)[1]);
    const machine = field(read('/proc/meminfo'), /^MemAvailable:\s+(\d+) kB$/m) * 1024;
    const limit = fs.existsSync('/sys/fs/cgroup/memory.max') ? read('/sys/fs/cgroup/memory.max').trim() : 'max';
    if (limit === 'max') return machine;
    const stat = read('/sys/fs/cgroup/memory.stat');
    const held = ['anon', 'shmem', 'kernel'].map((name) => field(stat, new RegExp(`^${name} (\\d+)$`, 'm')));
    return Math.min(machine, Number(limit) - held.reduce((sum, n) => sum + n, 0));
}

/** Waits up to an hour until `bytes` of memory are available. */
async function room(bytes, say) {
    const gib = (n) => `${(n / 2 ** 30).toFixed(1)} GiB`;
    let free = availableBytes();
    for (let waited = 0; free < bytes; waited += 15, free = availableBytes()) {
        if (waited >= 3600) throw new Error(`${gib(free)} of memory available, ${gib(bytes)} needed`);
        if (!waited) say(`waiting for ${gib(bytes)} of memory, ${gib(free)} available`);
        await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
    say(`${gib(free)} of memory available, ${gib(bytes)} needed`);
}

/** Runs one case with both programs and compares each step. Returns today's output folders. */
async function runCase(id, spec, tally, say = console.log) {
    const sides = {};
    const env = { ...spec.env, ...(spec.large ? { NODE_OPTIONS: '--max-old-space-size=16000' } : {}) };
    for (const side of ['today', 'rust']) {
        const base = path.join(NOTES, 'work', id, side);
        fs.rmSync(base, { recursive: true, force: true });
        fs.mkdirSync(base, { recursive: true });
        if (side === 'rust' && !fs.existsSync(BINARY)) break;
        sides[side] = [];
        if (side === 'today' && spec.todayNeeds) await room(spec.todayNeeds, say);
        for (const args of spec.steps()) {
            const dirs = [];
            const fill = (arg) =>
                arg.replace(/\{(out\d*|cache)\}/, (_, name) => {
                    const dir = path.join(base, name);
                    dirs.push([dir, `{${name}}`]);
                    return dir;
                });
            const filled = args.map(fill);
            // A case may run in a folder of the program's own and name its output relative to it.
            const cwd = spec.cwd && fill(spec.cwd.replace('{base}', base));
            if (cwd) fs.mkdirSync(cwd, { recursive: true });
            if (spec.writes) dirs.splice(0, dirs.length, [path.resolve(cwd, spec.writes), '{out}']);
            const result = await run([...commandOf[side]('review'), ...filled], {
                cwd,
                env: side === 'today' ? { ...env, ARCHLENS_ENGINE: 'typescript', ...spec.todayEnv } : env,
                timeout: (side === 'today' && spec.todayTimeout) || (spec.large ? 3_600_000 : 600_000),
            });
            sides[side].push({ result, dirs });
            say(`${id} ${side === 'today' ? 'today' : 'Rust '}: exit ${result.code}, ${used(result)}`);
        }
    }
    const written = sides.today.flatMap((step) => step.dirs.filter(([, n]) => n.startsWith('{out')).map(([d]) => d));
    const refusal = spec.refuses !== undefined;
    // A case that today does not end as it is meant to compares something else than what it is named for.
    if (!refusal)
        for (const { result } of sides.today)
            if (result.code !== 0) fail(tally, `${id}: did not run: today's command failed: ${result.stderr.trim()}`);
    if (!sides.rust) fail(tally, `${id}: Rust side missing: no binary at ${BINARY}`);
    sides.today.forEach((today, i) => {
        const rust = sides.rust?.[i];
        const label = sides.today.length > 1 ? `${id} step ${i + 1}` : id;
        if (refusal) judgeRefusal(label, spec.refuses, today, rust, tally);
        else if (!rust) return skipped(tally, label, 'no Rust binary');
        else {
            compareOutput(label, today, rust, tally);
            if (today.result.code === 0) tally.compared++;
            else skipped(tally, label, "today's command failed");
        }
        if (!rust) return;
        for (const [dir, name] of today.dirs.filter(([, n]) => n.startsWith('{out'))) {
            const other = rust.dirs.find(([, n]) => n === name)[0];
            compareWritten(label, dir, other, tally, !refusal, spec);
            if (spec.edge) for (const fault of edgeFaults(spec.edge, dir, other)) fail(tally, `${label}: ${fault}`);
            if (fs.existsSync(dir) && fs.existsSync(other)) {
                const [ours, theirs] = [directoryBytes(dir), directoryBytes(other)];
                const note = theirs > ours * LARGER ? ' — MORE THAN 5% LARGER: report to the lead' : '';
                say(`${id} written: today ${ours} bytes, Rust ${theirs} bytes${note}`);
            }
        }
    });
    return { written, today: sides.today };
}

module.exports = {
    normalise,
    compareOutput,
    compareWritten,
    judgeRefusal,
    says,
    writerCheck,
    rewriteSaved,
    runCase,
};
