/**
 * Preload for the existing tests that writes down each call of a function with a Rust counterpart, with today's
 * answer, to `$ARCHLENS_CALLS/calls.jsonl`. It changes no test and no result. A function that reads a file or a
 * repository the test made is answered by Rust at once, while that still exists.
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { steadyName } = require('./rust-review-unread.cjs');

const DIST = path.resolve(__dirname, '../dist');

const text = (value) => (Buffer.isBuffer(value) ? value.toString('utf8') : value);
/** What today's page code reads from its process rather than from its arguments. */
const pageProcess = () => ({
    viewer: path.join(DIST, 'review-viewer'),
    elk: require.resolve('elkjs/lib/elk.bundled.js', { paths: [DIST] }),
    uncompressed: process.env.ARCHLENS_UNCOMPRESSED === '1',
});
const pageArgs = ([first, second, options]) => [first, second, options ?? {}, pageProcess()];
/**
 * The review-tree test's history is `{ events: [{ sha }] }`, which Rust does not read. This is `data` with the two
 * fields it lacks, `schemaVersion` and each event's `files`, or nothing when the history is not that stub.
 */
function completed(data) {
    const stub = data?.history;
    if (!stub || stub.schemaVersion !== undefined || !stub.events?.every((event) => event.files === undefined)) return;
    const events = stub.events.map((event) => ({ ...event, files: [] }));
    return { ...data, history: { schemaVersion: 1, ...stub, events } };
}
/**
 * Each ported export: the module, the path its answer is compared at (rust-review-compare.cjs), and what of the
 * arguments Rust needs. `now` marks the ones that read something temporary; `matcher` the one that returns a
 * function, each of whose calls is recorded with the arguments that made it.
 */
const PORTED = {
    'review/tree.partitionReview': {
        at: 'partition',
        answer: ({ repository, folders }) => ({ repository, folders: [...folders] }),
        complete: ([data]) => completed(data) && [completed(data)],
    },
    'review/stored.writeReviewReport': {
        at: 'written',
        args: (args) => [args[1]],
        answer: ({ digest, jsonChars }) => ({ digest, jsonChars }),
    },
    'review/stored.writeReviewHtml': {
        at: 'page',
        now: true,
        args: pageArgs,
        // It writes a page, so the second run of today's function gets a folder of its own.
        complete: ([, stored, ...rest], folder) =>
            completed(stored.data) && [folder, { ...stored, data: completed(stored.data) }, ...rest],
    },
    'core/html-export.safeJson': { at: 'text' },
    'core/html-export.renderReportHtml': { at: 'html', args: pageArgs },
    'core/util.globSet': { at: 'flag', matcher: true },
    'decision/evaluate.bindCall': { at: 'values' },
    'decision/evaluate.evaluate': { at: 'value' },
    'decision/evaluate.truth': { at: 'truth' },
    'review/change-view.routeNodeIds': { at: 'ids' },
    'review/metadata.configurationPath': { at: 'flag' },
    'review/queries.preferredSite': { at: 'site' },
    'review/small-edit.foldedFiles': { at: 'folded' },
    'connectors/flows.parseAuthoredFlows': { at: 'flows', args: ([raw, source]) => [text(raw), source] },
    'connectors/host.readLocalFlowsFile': { at: 'flows', now: true },
    'connectors/host.readLocalLinksConnectors': { at: 'links', now: true },
    'connectors/git-history.parseNameStatus': { at: 'history' },
    'connectors/git-history.parseNumstat': { at: 'history' },
    'connectors/git-history.readHistory': { at: 'history', now: true },
    'connectors/git-history.readGitHistoryConnector': { at: 'history', now: true },
    'diagram/mermaid.readMermaid': { at: 'mermaid' },
    'diagram/resolve.resolveDiagrams': { at: 'repository.diagrams' },
};
/** The test files whose calls are recorded. */
const TESTS = ['history', 'review-tree', 'diagram', 'change-view', 'small-edit', 'decision', 'connectors', 'flows'];
/** Test files that call no ported function, with the reason; their tests are listed by name on every run. */
const NOT_APPLICABLE = {
    'u10-capture': 'the conversion to an engine snapshot, which arch-engine owns',
    'u10-cache': 'JavaScript-only cache identities',
};
/** Longer than this, a call is left out; its name has to be on the closed list (rust-review-unread.cjs). */
const LIMIT = 8 * 1024 * 1024;

const encode = (value) =>
    JSON.stringify(value, (_, v) => {
        if (v instanceof Set) return [...v];
        if (v instanceof Map) return Object.fromEntries(v);
        if (typeof v === 'function') throw new Error('a function argument cannot be recorded');
        return v;
    }) ?? 'null';

/** The review-tree test fills a review with random bytes: the same ones each time, so its calls keep their names. */
function fixRandomBytes() {
    const crypto = require('node:crypto');
    const random = crypto.randomBytes;
    const cipher = () => crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32), Buffer.alloc(16));
    crypto.randomBytes = (size, done) => (done ? random(size, done) : cipher().update(Buffer.alloc(size)));
}

function record(out) {
    const seen = new Set();
    /** By name, the calls that were written before and are not written again. */
    const repeats = new Map();
    process.on('exit', () => {
        for (const [repeat, times] of repeats)
            fs.appendFileSync(path.join(out, 'calls.jsonl'), `${JSON.stringify({ repeat, times })}\n`);
    });
    if (process.env.ARCHLENS_TEST === 'review-tree') fixRandomBytes();
    let count = 0;
    let rerunning = false;
    for (const [name, spec] of Object.entries(PORTED)) {
        const [module, fn] = name.split('.');
        let exports;
        try {
            exports = require(path.join(DIST, module));
        } catch {
            continue;
        }
        const original = exports[fn];
        if (typeof original !== 'function') continue;
        exports[fn] = function (...args) {
            let outcome;
            try {
                const result = original.apply(this, args);
                outcome = { result };
                if (!spec.matcher) return result;
                return (...more) => {
                    const answer = result(...more);
                    write(name, spec, [...args, ...more], { result: answer });
                    return answer;
                };
            } catch (error) {
                outcome = { error };
                throw error;
            } finally {
                if (!rerunning && (!spec.matcher || outcome.error)) write(name, spec, args, outcome, original);
            }
        };
    }
    /** The arguments with the history completed, if today's function answers them as it answered `args`. */
    function sameWhenComplete(spec, original, args, ok) {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-review-complete-'));
        rerunning = true;
        try {
            const full = spec.complete?.(args, folder);
            if (!full) return args;
            const result = original(...full);
            const answer = encode(spec.answer ? spec.answer(result) : result).replaceAll(folder, args[0]);
            if (answer !== encode(ok)) return args;
            return full[0] === folder ? [args[0], ...full.slice(1)] : full;
        } finally {
            rerunning = false;
            fs.rmSync(folder, { recursive: true, force: true });
        }
    }
    function write(name, spec, args, outcome, original) {
        const id = `${process.pid}-${count++}`;
        const call = { id, fn: name, test: process.env.ARCHLENS_TEST, cwd: process.cwd() };
        try {
            let asked = args;
            if (outcome.error) call.error = String(outcome.error.message ?? outcome.error);
            else {
                const ok = spec.answer ? spec.answer(outcome.result) : outcome.result;
                call.ok = JSON.parse(encode(ok));
                if (spec.complete) asked = sameWhenComplete(spec, original, args, ok);
            }
            call.args = JSON.parse(encode(spec.args ? spec.args(asked) : asked));
            call.name = steadyName(name, call.args);
        } catch (error) {
            call.unrecorded = error.message;
        }
        let line = JSON.stringify(call);
        if (line.length > LIMIT)
            line = JSON.stringify({ id, fn: name, name: call.name, test: call.test, tooLarge: line.length });
        else if (seen.has(line.slice(line.indexOf('"fn"')))) {
            repeats.set(call.name, (repeats.get(call.name) ?? 0) + 1);
            return;
        }
        seen.add(line.slice(line.indexOf('"fn"')));
        const replay = process.env.ARCHLENS_REPLAY_BIN;
        if (spec.now && replay && fs.existsSync(replay)) {
            const one = path.join(out, `${id}.jsonl`);
            fs.writeFileSync(one, `${line}\n`);
            const run = spawnSync(replay, ['review', 'calls', one, `${one}.answer`], { timeout: 120_000 });
            if (run.status === 0)
                line = JSON.stringify({ ...JSON.parse(line), rust: fs.readFileSync(`${one}.answer`, 'utf8') });
        }
        fs.appendFileSync(path.join(out, 'calls.jsonl'), `${line}\n`);
    }
}

if (process.env.ARCHLENS_CALLS) record(process.env.ARCHLENS_CALLS);

module.exports = { PORTED, TESTS, NOT_APPLICABLE };
