/**
 * Preload (`node --require`) that writes down what today's TypeScript build answers, for scripts/rust-pictures-parity.cjs.
 * It changes no test and no result. It wraps dist exports and records each call, keeps a copy of every review the tests
 * write and of every pictures, summaries or diagram command they run.
 *
 * ARCHLENS_PARITY_OUT  directory for cases, blobs, review copies and command copies
 * ARCHLENS_PARITY_SVG  file that receives the SVG of the picture a command draws
 */
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');

const DIST = path.resolve(__dirname, '../dist');
const OUT = process.env.ARCHLENS_PARITY_OUT;
const SVG = process.env.ARCHLENS_PARITY_SVG;
const BLOB_CHARS = 8192;
/** Above this, encoding a value again on every call costs more than the calls under test. */
const REMEMBER_CHARS = 256 * 1024;
const COPY_LIMIT = 256 * 1024 * 1024;

/** Modules of the ported files. Every function they export is a seam unless EXCLUDED names it. */
const PORTED = [
    'pictures/facts',
    'pictures/encode',
    'pictures/font',
    'pictures/render',
    'pictures/verify',
    'summaries/facts',
    'summaries/encode',
    'diagram/config',
    'diagram/encode',
    'diagram/links',
    'runtime/validate',
    'runtime/facts',
    'runtime/delta',
    'runtime/join',
    'workspace/folders',
    'workspace/history',
    'connectors/registry',
    'connectors/checks',
    'connectors/validate',
    'connectors/istanbul-coverage',
    'connectors/git-history',
    'connectors/runtime',
    'connectors/authored-diagrams',
];
const NOT_PORTED = 'no caller in the three commands';
const BUILDS_HISTORY = 'reads Git to build a history, which stays in TypeScript';
/** Exports that are not replayed one by one, with the reason printed beside them. */
const EXCLUDED = {
    'pictures/render.describeViewEntry': NOT_PORTED,
    'pictures/render.registerTechnique': NOT_PORTED,
    'pictures/render.validateViewRegistryDescriptor': NOT_PORTED,
    'connectors/git-history.parseNameStatus': BUILDS_HISTORY,
    'connectors/git-history.parseNumstat': BUILDS_HISTORY,
    'connectors/git-history.readHistory': BUILDS_HISTORY,
    'connectors/git-history.readGitHistoryConnector': BUILDS_HISTORY,
    'pictures/facts.folderOf': 'the same function as workspace/folders.folderOf, passed on; compared there',
    'workspace/history.selectedEvents': 'viewer only',
    'workspace/history.selectedPaths': 'viewer only',
    'workspace/history.activityForPaths': 'viewer only',
    'workspace/history.hypergeometricTail': 'viewer only',
    'workspace/history.coChanges': 'viewer only',
    'workspace/history.changePartners': 'viewer only',
    'workspace/history.intervalChurn': 'viewer only',
    'workspace/history.chanceText': 'used by workspace/partner-text, which only the browser viewer imports',
};
/** Object exports whose methods are part of the interface. */
const OBJECTS = { 'diagram/encode': ['compactText'] };
/** These change their first argument, so its state after the call is part of the answer. */
const MUTATES = new Set(['runtime/join.attachRuntime']);

/** The history of the two test reviews approved by name, as the digest of its JSON; it lacks only `schemaVersion`. */
const APPROVED_HISTORY = 'af5de618d4fa3eb2e1501431fe2bcb75bbbe66f6af8159a715147605761e514b';
const GRAPH = 'runtime/facts.buildRuntimeGraphContext';
const SUMMARIES_OF_REVIEW = 'summaries/facts.fromReview';

/** Why the history of a report passed to the summaries may be completed, if it may at all. */
function historyRule(data) {
    const history = data?.history && JSON.stringify(data.history);
    if (!history) return undefined;
    if (sha(history) === APPROVED_HISTORY) return 'approved review history';
    // Written by hand in tests/review-tree.test.cjs; it reaches the summaries through the reviews that test saves.
    if (history === '{"events":[{"sha":"a"}]}') return 'review-tree history';
}

/**
 * The one difference allowed between TypeScript's two answers on a graph context: the report had no `review.sources`,
 * and the one that was added shows up as `sourcesHead`.
 */
function onlyAddedSources(original, completed, passed, second, added) {
    const given = second[0].review?.sources?.[passed[3] === 'base' ? 'base' : 'head'];
    return (
        passed[0].review?.sources === undefined &&
        original.sourcesHead === undefined &&
        given !== undefined &&
        isDeepStrictEqual(completed.sourcesHead, given) &&
        sameButAdded({ ...original, sourcesHead: null }, { ...completed, sourcesHead: null }, added)
    );
}

module.exports = { PORTED, EXCLUDED, OBJECTS, historyRule, onlyAddedSources, contentDigest, keepReview };

// Every process of a comparison run leaves its peak memory, so the largest can be reported.
const MEMORY = process.env.ARCHLENS_PARITY_MEMORY;
if (MEMORY)
    process.on('exit', () =>
        fs.appendFileSync(
            MEMORY,
            `${process.resourceUsage().maxRSS}\t${process.argv.slice(1).join(' ').slice(0, 200)}\n`,
        ),
    );

const sha = (text) => createHash('sha256').update(text).digest('hex');
/** Objects read from a saved review that the Rust side can read itself. */
const savedReviews = new WeakMap();
/**
 * Text of large values by identity, for arguments and for answers (which leave out functions). A value changed between
 * two calls keeps its first text, so its replay reports a difference.
 */
const encodedOnce = [new WeakMap(), new WeakMap()];
const isPlain = (v) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return true;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
};

function replacer(key, value) {
    const raw = this[key];
    if (raw !== null && typeof raw === 'object') {
        if (ArrayBuffer.isView(raw))
            return { $bytes: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64') };
        if (savedReviews.has(raw)) return { $review: savedReviews.get(raw) };
        if (raw instanceof Set) return [...raw];
        if (raw instanceof Map) return Object.fromEntries(raw);
        if (!isPlain(raw)) throw new Error(`a ${raw.constructor?.name} instance`);
        return value;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return { $num: String(value) };
    if (typeof value === 'function') throw new Error('a function below the recorded depth');
    return value;
}

/**
 * JSON text of a value; `null` stands for undefined. Large values go to a content-addressed blob. `changed` says the
 * value may differ from what it was, so its remembered text is dropped.
 */
function encode(value, answer = false, changed = false) {
    const object = value !== null && typeof value === 'object';
    const memory = encodedOnce[answer ? 1 : 0];
    if (object && changed) for (const map of encodedOnce) map.delete(value);
    else if (object && memory.has(value)) return memory.get(value);
    const written = answer
        ? function (key, v) {
              return typeof v === 'function' ? undefined : replacer.call(this, key, v);
          }
        : replacer;
    let text = JSON.stringify(value, written) ?? 'null';
    const length = text.length;
    if (length > BLOB_CHARS) {
        const name = sha(text);
        const file = path.join(OUT, 'blobs', `${name}.json`);
        if (!fs.existsSync(file)) fs.writeFileSync(file, text);
        text = `{"$blob":"${name}"}`;
    }
    if (object && !changed && length > REMEMBER_CHARS) memory.set(value, text);
    return text;
}

/**
 * Replaces each function in an argument (at most two objects deep) with one that notes what it was asked and what it
 * answered, so the Rust side can be handed the same answers.
 */
function tap(value, tables, depth = 0) {
    if (typeof value === 'function') {
        const table = new Map();
        const tapped = (...args) => {
            const answer = value(...args);
            table.set(encode(args), encode(answer, true));
            return answer;
        };
        tables.set(tapped, table);
        return tapped;
    }
    if (depth > 2 || value === null || typeof value !== 'object' || Array.isArray(value) || !isPlain(value))
        return value;
    let copy;
    for (const [key, child] of Object.entries(value)) {
        const next = tap(child, tables, depth + 1);
        if (next !== child) (copy ??= { ...value })[key] = next;
    }
    return copy ?? value;
}

function encodeArg(value, tables, changed, depth = 0) {
    if (typeof value === 'function') {
        const rows = [...tables.get(value)].map(([a, r]) => `[${a},${r}]`);
        return `{"$fn":[${rows.join(',')}]}`;
    }
    if (
        depth <= 2 &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        isPlain(value) &&
        !savedReviews.has(value)
    ) {
        const holdsFunction = (v, d) =>
            typeof v === 'function' ||
            (d < 2 &&
                v !== null &&
                typeof v === 'object' &&
                isPlain(v) &&
                !Array.isArray(v) &&
                Object.values(v).some((c) => holdsFunction(c, d + 1)));
        if (holdsFunction(value, depth)) {
            const fields = Object.entries(value)
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => `${JSON.stringify(k)}:${encodeArg(v, tables, changed, depth + 1)}`);
            return `{${fields.join(',')}}`;
        }
    }
    return encode(value, false, changed);
}

const seen = new Set();
const source = () => path.basename(process.argv.find((a) => /\.(test\.cjs|js)$/.test(a)) ?? 'script');
const casesFile = () => path.join(OUT, 'cases', `raw-${process.pid}.jsonl`);
function write(seam, args, out, after, folders, note = '') {
    const id = sha(`${seam}\0${args}\0${out}`).slice(0, 16);
    if (seen.has(id)) return;
    seen.add(id);
    const tail =
        (after === undefined ? '' : `,"after":${after}`) +
        note +
        (folders ? `,"folders":${JSON.stringify(folders)}` : '');
    fs.appendFileSync(
        casesFile(),
        `{"id":"${id}","seam":"${seam}","source":${JSON.stringify(source())},"args":${args},"out":${out}${tail}}\n`,
    );
}
function unwritable(seam, reason) {
    fs.appendFileSync(path.join(OUT, 'cases', `unwritable-${process.pid}.tsv`), `${seam}\t${reason}\n`);
}

/** folderOf remembers labels per report, so its calls are replayed per report as one sequence. */
const sequences = new Map();
function folderCall(data, file, depth, result, folderOf) {
    let sequence = sequences.get(data);
    if (!sequence) {
        const plan = completion('workspace/folders.folderOf', [file, data, depth]);
        sequence = {
            id: `${process.pid}-${sequences.size}`,
            data: encode(plan ? plan.args[1] : data),
            copy: plan?.args[1],
            calls: [],
            last: new Map(),
        };
        sequences.set(data, sequence);
    }
    const key = `${file}\0${depth}`;
    if (sequence.last.get(key) === result) return;
    sequence.last.set(key, result);
    if (sequence.copy && ask(() => folderOf(file, sequence.copy, depth)).ok !== result) sequence.changed = true;
    sequence.calls.push([file, depth ?? null, result]);
}

// ---- completing inputs ----

/**
 * Tests build reports with only the fields a function reads; the Rust types want every field TypeScript declares.
 * The absent required ones are added, shaped as scripts/rust-pictures-parity.cjs read them from those types, and
 * TypeScript is asked again with the result: the case is only usable when the answer stays the same.
 */
const SHAPES = process.env.ARCHLENS_PARITY_SHAPES
    ? JSON.parse(fs.readFileSync(process.env.ARCHLENS_PARITY_SHAPES, 'utf8'))
    : { seams: {}, nodes: [] };
/** Set while TypeScript is asked a second time, so that call is not recorded. */
let shadow = false;

/** The smallest value of a type. */
function blank(id, open = new Set()) {
    const node = SHAPES.nodes[id];
    if ('value' in node) return node.value;
    if (node.k === 'string') return '';
    if (node.k === 'number') return 0;
    if (node.k === 'boolean') return false;
    if (node.k === 'array') return [];
    if (node.k === 'union') return blank(node.of[0], open);
    if (node.k !== 'object') return null;
    if (open.has(id)) throw new Error('a required field that contains itself');
    open.add(id);
    const made = Object.fromEntries(
        Object.entries(node.props)
            .filter(([, [required]]) => required)
            .map(([name, [, child]]) => [name, blank(child, open)]),
    );
    open.delete(id);
    return made;
}

/** The variant of a union a present value is meant as, if only one fits. */
function variant(node, value) {
    const fits = node.of.filter((id) => {
        const v = SHAPES.nodes[id];
        if (Array.isArray(value)) return v.k === 'array';
        if (v.k !== 'object') return false;
        return Object.entries(v.props).every(([name, [, child]]) => {
            const literal = SHAPES.nodes[child];
            return !('value' in literal) || value[name] === undefined || value[name] === literal.value;
        });
    });
    return fits.length === 1 ? fits[0] : undefined;
}

/** `value` with the absent required fields added; the same object when none is. Present fields are never touched. */
function complete(value, id, added, done = new Map()) {
    if (value === null || typeof value !== 'object') return value;
    const node = SHAPES.nodes[id];
    if (node.k === 'union') {
        const chosen = variant(node, value);
        return chosen === undefined ? value : complete(value, chosen, added, done);
    }
    const memo = done.get(value);
    if (memo?.has(id)) return memo.get(id);
    let copy;
    const put = (key, child) => ((copy ??= Array.isArray(value) ? [...value] : { ...value })[key] = child);
    if (Array.isArray(value)) {
        if (node.k === 'array')
            value.forEach((item, i) => {
                const next = complete(item, node.of, added, done);
                if (next !== item) put(i, next);
            });
    } else if (node.k === 'object' && isPlain(value)) {
        for (const [name, [required, child]] of Object.entries(node.props)) {
            if (value[name] !== undefined) {
                const next = complete(value[name], child, added, done);
                if (next !== value[name]) put(name, next);
            } else if (required && !(name in value && SHAPES.nodes[child].k === 'undefined')) {
                const made = blank(child);
                added.add(`${name}\0${JSON.stringify(made)}`);
                put(name, made);
            }
        }
        if (node.values !== undefined)
            for (const [key, item] of Object.entries(value)) {
                if (node.props[key]) continue;
                const next = complete(item, node.values, added, done);
                if (next !== item) put(key, next);
            }
    }
    const result = copy ?? value;
    done.set(value, (memo ?? new Map()).set(id, result));
    return result;
}

/** Whether `completed` says what `original` says, apart from fields that were added to the input. */
function sameButAdded(original, completed, added, seen = new Set()) {
    if (Object.is(original, completed)) return true;
    if (typeof original === 'function' && typeof completed === 'function') return true;
    if (original === null || completed === null || typeof original !== 'object' || typeof completed !== 'object')
        return false;
    if (original instanceof Set || original instanceof Map)
        return sameButAdded([...original], [...completed], added, seen);
    if (Array.isArray(original))
        return (
            Array.isArray(completed) &&
            original.length === completed.length &&
            original.every((v, i) => sameButAdded(v, completed[i], added, seen))
        );
    if (seen.has(completed)) return true;
    seen.add(completed);
    const keys = new Set([...Object.keys(original), ...Object.keys(completed)]);
    return [...keys].every((key) => {
        if (original[key] === undefined && completed[key] !== undefined)
            return added.has(`${key}\0${JSON.stringify(completed[key])}`);
        return sameButAdded(original[key], completed[key], added, seen);
    });
}

/** The arguments of a call with their absent fields added, or undefined when the types ask for none. */
function completion(seam, args) {
    const paths = SHAPES.seams[seam];
    // Most partial reports given to the summaries are left as they are, for Rust to answer for.
    if (!paths || (seam === SUMMARIES_OF_REVIEW && !historyRule(args[0]))) return undefined;
    const added = new Set();
    const completed = [...args];
    for (const { arg, keys, node } of paths) {
        // Rust reads a saved review from its folder, so what it lacks is for Rust to cope with.
        if (savedReviews.has(completed[arg])) continue;
        const next = completeAt(completed[arg], keys, node, added);
        if (next !== completed[arg]) completed[arg] = next;
    }
    return added.size ? { args: completed, added } : undefined;
}

/** `complete` applied to the property of `value` that `keys` leads to, copying only the objects on the way. */
function completeAt(value, keys, node, added) {
    if (!keys.length) return complete(value, node, added);
    const [key, ...rest] = keys;
    if (value?.[key] === undefined) return value;
    const next = completeAt(value[key], rest, node, added);
    return next === value[key] ? value : { ...value, [key]: next };
}

/** Asks TypeScript again without recording; a thrown message is an answer like any other. */
function ask(call) {
    shadow = true;
    try {
        return { ok: call() };
    } catch (error) {
        return { err: error.message };
    } finally {
        shadow = false;
    }
}

/** The unwrapped folderOf, to give a completed report the labels its original was given. */
let labelOf;

function record(seam, fn) {
    if (seam === 'workspace/folders.folderOf') labelOf = fn;
    return function (...args) {
        if (shadow) return fn.apply(this, args);
        if (seam === 'workspace/folders.folderOf') {
            const result = fn.apply(this, args);
            try {
                folderCall(args[1], args[0], args[2], result, fn);
            } catch (error) {
                unwritable(seam, error.message);
            }
            return result;
        }
        // An iterator can be read once: it is listed here, and the function gets a new one over the same items.
        const lists = args.map((a) => (typeof a?.next === 'function' && a[Symbol.iterator] ? [...a] : undefined));
        const given = args.map((a, i) => (lists[i] ? lists[i].values() : a));
        let passed = given;
        let encoded;
        let problem;
        const tables = new Map();
        const mutates = MUTATES.has(seam);
        let plan;
        let second;
        try {
            passed = given.map((a, i) => (lists[i] ? a : tap(a, tables)));
            plan = completion(seam, passed);
            // A function that changes its input changes a copy made before the first call.
            if (plan) second = plan.args.map((a, i) => (mutates && i === 0 ? structuredClone(a) : a));
            // Before the call, unless a callback's answers are only known after it.
            if (!tables.size && !plan)
                encoded = `[${passed.map((a, i) => encode(lists[i] ?? a, false, mutates)).join(',')}]`;
        } catch (error) {
            problem = error.message;
        }
        // The labels already given for this report decide what a later call answers.
        const report = (list) => list.find((a) => a?.review && a?.artifacts) ?? list[0]?.report;
        const sequence = sequences.get(report(args));
        const folders = sequence?.calls.length ? [sequence.id, sequence.calls.length] : undefined;
        let result;
        let thrown;
        try {
            result = fn.apply(this, passed);
        } catch (error) {
            thrown = error;
        }
        if (mutates) savedReviews.delete(args[0]);
        try {
            if (problem) throw new Error(problem);
            let note = '';
            let answer = result;
            let changedByCall = passed[0];
            let ruled;
            if (plan && thrown) note = ',"refuses":true';
            else if (plan) {
                if (seam === SUMMARIES_OF_REVIEW) ruled = historyRule(passed[0]);
                encoded = `[${second.map((a, i) => encodeArg(lists[i] ?? a, tables, mutates)).join(',')}]`;
                const other = ask(() => {
                    const copy = report(second);
                    for (const [file, depth] of sequence?.calls ?? []) labelOf(file, copy, depth ?? undefined);
                    return fn.apply(this, second);
                });
                const same =
                    !('err' in other) &&
                    sameButAdded(result, other.ok, plan.added) &&
                    (!mutates || sameButAdded(passed[0], second[0], plan.added));
                if (!same) {
                    const sources =
                        seam === GRAPH &&
                        !('err' in other) &&
                        onlyAddedSources(result, other.ok, passed, second, plan.added);
                    if (!sources) throw new Error('the answer changes when the required fields are added');
                    ruled = 'graph context';
                }
                note = ',"completed":1';
                answer = other.ok;
                changedByCall = second[0];
            }
            encoded ??= `[${passed.map((a, i) => encodeArg(lists[i] ?? a, tables, mutates)).join(',')}]`;
            if (typeof result?.then === 'function') throw new Error('an asynchronous result');
            const out = thrown ? `{"err":${JSON.stringify(thrown.message)}}` : `{"ok":${encode(answer, true)}}`;
            write(seam, encoded, out, mutates ? encode(changedByCall, false, true) : undefined, folders, note);
            // Every such call is counted, a repeated one too: the rulings that allow them name a number.
            if (ruled)
                fs.appendFileSync(
                    path.join(OUT, 'cases', `allowed-${process.pid}.tsv`),
                    `${ruled}\t${source()} ${sha(encoded).slice(0, 16)}\n`,
                );
        } catch (error) {
            unwritable(seam, `${error.message}`.split('\n')[0]);
        }
        if (thrown) throw thrown;
        return result;
    };
}

function replace(object, key, value) {
    const own = Object.getOwnPropertyDescriptor(object, key);
    // Re-exports are getters; the defining module is wrapped instead.
    if (own?.writable) object[key] = value;
}

function directorySize(dir) {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true }))
        if (entry.isFile()) total += fs.statSync(path.join(entry.parentPath, entry.name)).size;
    return total;
}

/** A review's top folder file, which holds the digests of all the others, without how long its sides took to analyse. */
function contentDigest(text) {
    const top = JSON.parse(text);
    for (const side of ['base', 'head']) delete top.repository?.review?.[side]?.metrics?.elapsedMs;
    return sha(JSON.stringify(top));
}

let kept = 0;
/**
 * Keeps a test-written review after the test deletes its temporary directory, once for each content: copies that differ
 * only in how long the analysis took would be driven and counted again. Test processes may write at once, so a copy is
 * made aside and renamed into place whole; the first one stays.
 */
function keepReview(out, into, label) {
    const digest = contentDigest(fs.readFileSync(path.join(out, 'report', 'folder.json'), 'utf8'));
    const aside = path.join(into, `keeping-${process.pid}-${kept++}`);
    for (const name of ['report', 'history.json'])
        if (fs.existsSync(path.join(out, name)))
            fs.cpSync(path.join(out, name), path.join(aside, name), { recursive: true });
    fs.mkdirSync(path.join(into, 'reviews'), { recursive: true });
    try {
        fs.renameSync(aside, path.join(into, 'reviews', `${label}-${digest.slice(0, 12)}`));
    } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
        fs.rmSync(aside, { recursive: true });
        // Each dropped copy is noted, so that a sudden rise in them shows.
        fs.appendFileSync(path.join(into, 'dropped-reviews'), `${label}-${digest.slice(0, 12)}\n`);
    }
}

function patch(key, exports) {
    if (key === 'review/stored') {
        const write_ = exports.writeReviewReport;
        replace(exports, 'writeReviewReport', (out, ...rest) => {
            const stored = write_(out, ...rest);
            if (OUT) keepReview(out, OUT, source().replace('.test.cjs', ''));
            return stored;
        });
        const read = exports.readReviewReport;
        replace(exports, 'readReviewReport', (given) => {
            const stored = read(given);
            const dir = path.resolve(given);
            if (OUT && dir.startsWith(path.join(path.dirname(OUT), 'reviews') + path.sep))
                savedReviews.set(stored.data, dir);
            return stored;
        });
    }
    if (SVG && key === 'pictures/render') {
        const draw = exports.renderViewPicture;
        replace(exports, 'renderViewPicture', (...args) => {
            const picture = draw(...args);
            fs.writeFileSync(SVG, picture.svg);
            return picture;
        });
    }
    if (!OUT || !PORTED.includes(key)) return;
    for (const name of Object.keys(exports)) {
        const value = exports[name];
        const seam = `${key}.${name}`;
        if (EXCLUDED[seam] || typeof value !== 'function' || /^class\b/.test(Function.prototype.toString.call(value)))
            continue;
        replace(exports, name, record(seam, value));
    }
    for (const name of OBJECTS[key] ?? []) {
        const object = exports[name];
        for (const [method, value] of Object.entries(object))
            if (typeof value === 'function') replace(object, method, record(`${key}.${name}.${method}`, value));
            // A constant has no call to wrap: the value it holds is the whole case.
            else write(`${key}.${name}.${method}`, '[]', `{"ok":${JSON.stringify(value)}}`);
    }
}

/**
 * Copies a test's command with everything it reads, so the same command can be run later against both builds. An input
 * the test never had is named in `absent`; any other missing one is a fault of the copy.
 */
function keepCommand(command, argv) {
    const files = [];
    const args = [];
    const absent = [];
    const readsFrom = {
        '--repo': 'dir',
        '--report': 'dir',
        '--inputs': 'file',
        '--inputs-base': 'file',
        '--config': 'file',
    };
    for (let i = 0; i < argv.length; i++) {
        const [flag, inline] = argv[i].startsWith('--') ? argv[i].split(/=(.*)/s) : [argv[i]];
        const value = inline ?? argv[i + 1];
        // Each build keeps its own cache, at a path both are given.
        if (flag === '--cache' && value !== undefined && !value.startsWith('--')) {
            if (inline === undefined) i++;
            args.push(flag, 'CACHE');
            continue;
        }
        const kind = readsFrom[flag] ?? (flag === '--out' ? 'out' : undefined);
        if (!kind || value === undefined || value.startsWith('--')) {
            args.push(argv[i]);
            continue;
        }
        if (inline === undefined) i++;
        const absolute = path.resolve(value);
        const slot = `${files.length}`;
        // A manifest names its inputs relative to itself, so its whole directory goes along.
        const root = kind === 'file' ? path.dirname(absolute) : absolute;
        const name = kind === 'file' ? path.basename(absolute) : '';
        files.push({ slot, root, kind });
        const given = `{${slot}}${name ? `/${name}` : ''}`;
        if (kind !== 'out' && !fs.existsSync(absolute)) absent.push(given);
        args.push(flag, given);
    }
    const id = sha(JSON.stringify([command, argv])).slice(0, 12);
    const target = path.join(OUT, 'commands', `${command}-${id}`);
    fs.mkdirSync(target, { recursive: true });
    for (const { slot, root } of files) {
        if (!fs.existsSync(root)) continue;
        const stat = fs.statSync(root);
        if (stat.isDirectory() && directorySize(root) > COPY_LIMIT)
            return unwritable(`command ${command}`, `${root} is over 32 MiB`);
        // A repository's links are copied as they are, not rewritten to where they pointed.
        fs.cpSync(root, path.join(target, slot), { recursive: true, verbatimSymlinks: true });
    }
    const out = files.find((f) => f.kind === 'out');
    const spec = { command, args, outSlot: out?.slot, files: files.map((f) => f.slot), absent };
    const save = () => fs.writeFileSync(path.join(target, 'command.json'), JSON.stringify(spec, null, 2));
    save();
    // How the test saw it end says whether both programs are meant to refuse it.
    process.on('exit', (code) => {
        spec.exit = code;
        save();
    });
}

if (OUT || SVG) {
    if (OUT)
        for (const dir of ['cases', 'blobs', 'reviews', 'commands'])
            fs.mkdirSync(path.join(OUT, dir), { recursive: true });
    const load = Module._load;
    const patched = new WeakSet();
    Module._load = function (request, parent, isMain) {
        const exports = load.apply(this, arguments);
        if (!request.startsWith('.') && !path.isAbsolute(request)) return exports;
        const file = Module._resolveFilename(request, parent, isMain);
        if (!file.startsWith(DIST + path.sep) || !Module._cache[file]?.loaded || patched.has(exports)) return exports;
        patched.add(exports);
        patch(path.relative(DIST, file).replace(/\.js$/, '').split(path.sep).join('/'), exports);
        return exports;
    };
    const command = /[\\/]dist[\\/]cli[\\/](pictures|summaries|diagram)\.js$/.exec(process.argv[1] ?? '')?.[1];
    if (OUT && command) keepCommand(command, process.argv.slice(2));
    process.on('exit', () => {
        for (const { id, data, calls, copy, changed } of sequences.values()) {
            const asked = calls.map(([file, depth]) => [file, depth]);
            fs.appendFileSync(
                path.join(OUT, 'cases', `folders-${process.pid}.jsonl`),
                `${JSON.stringify({ id, calls: asked })}\n`,
            );
            if (changed) {
                unwritable('workspace/folders.folderOf', 'the answer changes when the required fields are added');
                continue;
            }
            write(
                'workspace/folders.folderOf',
                `[${data},${encode(asked)}]`,
                `{"ok":${encode(calls.map((c) => c[2]))}}`,
                undefined,
                undefined,
                copy ? `,"completed":${calls.length}` : '',
            );
        }
    });
}
