'use strict';
/**
 * Records the inputs of the three report seams from the unmodified build in dist/, for
 * rust-report-parity.cjs. Active when preloaded with ARCHLENS_ORACLE_DIR set.
 *
 *   resolve: ReviewViewsData + report YAML + options
 *   render:  ReportModel
 *   facts:   ReviewViewsData + project
 *
 * Only inputs are captured here; rust-report-cases/expected.cjs recomputes the TypeScript answer from
 * exactly what was written, and compares it with the live answer noted beside each resolve case.
 */
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const v8 = require('node:v8');
const { createHash } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist') + path.sep;
const OUT = process.env.ARCHLENS_ORACLE_DIR;

const V8_COPY_FROM = 400_000_000;

const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 20);
const liveDigest = (value) => sha(JSON.stringify(value) ?? '');

const parsed = new WeakMap(); // document -> { text, json } as parseReportFile saw it
const factsData = new WeakMap(); // ReportFacts -> ReviewViewsData
const builtIn = new WeakSet(); // parsers and tree-sitter runtimes the shipped loaders returned
const largeBlobs = new WeakMap(); // capture-sized data is not mutated between calls

function origin() {
    const frame = /(?:tests|rust-report-cases)[/\\][^():]+:\d+/.exec(new Error().stack ?? '');
    return frame ? frame[0] : `pid ${process.pid}`;
}
const append = (file, row) => fs.appendFileSync(path.join(OUT, file), JSON.stringify(row) + '\n');

function writeOnce(file, text) {
    if (fs.existsSync(file)) return;
    const partial = `${file}.${process.pid}`;
    fs.writeFileSync(partial, text);
    fs.renameSync(partial, file);
}

/** JSON.stringify(value) in pieces: a large capture's data is longer than one V8 string may be. */
function* jsonPieces(value, depth) {
    if (depth === 0 || value === null || typeof value !== 'object') {
        yield JSON.stringify(value) ?? 'null';
        return;
    }
    const list = Array.isArray(value);
    const entries = list ? value.map((item) => ['', item]) : Object.entries(value).filter(([, v]) => v !== undefined);
    yield list ? '[' : '{';
    for (const [i, [key, child]] of entries.entries()) {
        yield `${i ? ',' : ''}${list ? '' : `${JSON.stringify(key)}:`}`;
        yield* jsonPieces(child, depth - 1);
    }
    yield list ? ']' : '}';
}

/** Writes review data under its content hash and returns the file name. */
function blob(value) {
    const known = largeBlobs.get(value);
    if (known) return known;
    const partial = path.join(OUT, 'blobs', `partial.${process.pid}`);
    const hash = createHash('sha256');
    const file = fs.openSync(partial, 'w');
    let pending = '';
    let length = 0;
    const flush = () => {
        hash.update(pending);
        fs.writeSync(file, pending);
        length += pending.length;
        pending = '';
    };
    try {
        // deep enough to reach each file's text under review.sources.<side>
        for (const piece of jsonPieces(value, 4)) {
            pending += piece;
            if (pending.length > 1 << 20) flush();
        }
        flush();
    } finally {
        fs.closeSync(file);
    }
    const name = `${hash.digest('hex').slice(0, 20)}.json`;
    fs.renameSync(partial, path.join(OUT, 'blobs', name));
    // Node cannot read such a file back as one string; expected.cjs takes this copy instead
    if (length > V8_COPY_FROM) fs.writeFileSync(path.join(OUT, 'blobs', `${name}.v8`), v8.serialize(value));
    if (length > 5_000_000) largeBlobs.set(value, name);
    return name;
}

function addCase(seam, fields, live) {
    const id = `${seam}-${sha(JSON.stringify(fields))}`;
    writeOnce(path.join(OUT, 'cases', `${id}.json`), JSON.stringify({ id, seam, ...fields }));
    append('origins.ndjson', { id, origin: origin(), ...(live ? { live } : {}) });
    return id;
}

class Unserialisable extends Error {}

/** ReportCheckOptions as data; a live object the Rust side cannot be handed makes the call unserialisable. */
function encodeOptions(options = {}) {
    // `parsers` is the Rust side's EnabledParsers: which languages are on, not the live objects
    const parsers = { rust: false, wgsl: false, tree_sitter: [], unavailable: {} };
    const out = { parsers };
    for (const [key, value] of Object.entries(options)) {
        if (value === undefined) continue;
        switch (key) {
            case 'strict':
            case 'previewOnFault':
            case 'tsconfig':
            case 'includeTypeScript':
            case 'wgslConfig':
            case 'channels':
                out[key] = value;
                break;
            case 'unavailableLanguages':
                parsers.unavailable = value;
                break;
            case 'rustParser':
            case 'wgslParser':
                if (!builtIn.has(value)) throw new Unserialisable(`stub ${key}`);
                parsers[key === 'rustParser' ? 'rust' : 'wgsl'] = true;
                break;
            case 'treeSitter':
                for (const [language, runtime] of Object.entries(value)) {
                    if (!builtIn.has(runtime)) throw new Unserialisable(`stub tree-sitter runtime ${language}`);
                }
                parsers.tree_sitter = Object.keys(value);
                break;
            case 'engines':
                // handled by resolveInputs: a live engine cannot be handed over
                break;
            case 'cache':
            case 'cacheDirectory':
            case 'cacheRepositoryRoot':
            case 'rustParserKey':
            case 'wgslParserKey':
                break;
            default:
                throw new Unserialisable(`option ${key}`);
        }
    }
    return out;
}

function documentYaml(doc) {
    const json = JSON.stringify(doc);
    const source = parsed.get(doc);
    // An untouched parsed document keeps its authored text, so the Rust YAML reader is exercised.
    // A built or mutated one is written as JSON, which the same reader accepts.
    return source && source.json === json ? source.text : json;
}

function unrecorded(seam, error) {
    append('unserialisable.ndjson', { seam, origin: origin(), why: error.message });
}

let depth = 0;
/** Records the outermost seam call only; `record` returns the thunk to run once the live result is known. */
function seamCall(seam, fn, record) {
    return function (...args) {
        if (depth > 0) return fn.apply(this, args);
        let save;
        try {
            save = record(...args);
        } catch (error) {
            unrecorded(seam, error);
        }
        const finish = (live) => {
            try {
                save?.(live);
            } catch (error) {
                unrecorded(seam, error);
            }
        };
        let result;
        depth++;
        try {
            result = fn.apply(this, args);
        } catch (error) {
            finish({ threw: error.message });
            throw error;
        } finally {
            depth--;
        }
        finish({ result });
        return result;
    };
}

function resolveInputs(doc, data, options) {
    const fields = { yaml: documentYaml(doc), options: encodeOptions(options) };
    if (options?.engines) {
        // The case still covers the document's rules, with the engines the command would open itself.
        const files = Object.keys({ ...data.review.sources.base, ...data.review.sources.head });
        fields.options.parsers.rust = files.some((file) => file.endsWith('.rs'));
        fields.options.parsers.wgsl = files.some((file) => file.endsWith('.wgsl'));
        unrecorded('resolve', new Unserialisable("injected engines: recorded with the command's own instead"));
    }
    return { ...fields, data: blob(data) };
}

const resolveCase = (kind, fields) => (live) => {
    const value = live.threw !== undefined ? { threw: live.threw } : live.result;
    const digest =
        kind === 'resolveReport' || live.threw !== undefined
            ? liveDigest(value)
            : liveDigest(kind === 'checkReport' ? value.findings : null);
    addCase('resolve', fields, kind === 'checkReportContracts' ? undefined : { kind, digest });
};

const dataOf = (facts) => {
    const data = factsData.get(facts);
    if (!data) throw new Unserialisable('facts not produced by reportFacts');
    return data;
};

const renderCase = (model) => {
    addCase('render', { model: JSON.parse(JSON.stringify(model)) });
};

const remember = (fn, note) =>
    async function (...args) {
        const result = await fn.apply(this, args);
        note(result);
        return result;
    };

const WRAPPERS = {
    'report/file': {
        parseReportFile: (fn) =>
            function (text) {
                const doc = fn.call(this, text);
                parsed.set(doc, { text, json: JSON.stringify(doc) });
                return doc;
            },
    },
    'report/facts': {
        reportFacts: (fn) => {
            const call = seamCall('facts', fn, (data) => {
                const name = blob(data);
                return () => addCase('facts', { data: name });
            });
            return function (data) {
                const facts = call.call(this, data);
                factsData.set(facts, data);
                return facts;
            };
        },
        renderFactsText: (fn) =>
            seamCall('facts', fn, (facts, opts) => {
                const data = blob(dataOf(facts));
                return () => addCase('facts', { data, ...(opts?.project ? { project: opts.project } : {}) });
            }),
    },
    'report/resolve': {
        resolveReport: (fn) =>
            seamCall('resolve', fn, (doc, data, options) =>
                resolveCase('resolveReport', resolveInputs(doc, data, options)),
            ),
    },
    'report/check': {
        checkReport: (fn) =>
            seamCall('resolve', fn, (doc, facts, options) =>
                resolveCase('checkReport', resolveInputs(doc, dataOf(facts), options)),
            ),
    },
    'report/port-check': {
        checkReportContracts: (fn) =>
            seamCall('resolve', fn, (doc, facts, options) =>
                resolveCase('checkReportContracts', resolveInputs(doc, dataOf(facts), options)),
            ),
    },
    'report/html': {
        renderReportPages: (fn) =>
            function (model) {
                if (depth === 0) {
                    try {
                        renderCase(model);
                    } catch (error) {
                        unrecorded('render', error);
                    }
                }
                return fn.call(this, model);
            },
    },
    'report/text': Object.fromEntries(
        ['renderReportText', 'renderReportTextWithLedger'].map((name) => [
            name,
            (fn) =>
                seamCall('render', fn, (model) => {
                    renderCase(model);
                    return undefined;
                }),
        ]),
    ),
    'rust/modules': { getRustParser: (fn) => remember(fn, (parser) => builtIn.add(parser)) },
    'cli/wgsl-loader': { getWgslParser: (fn) => remember(fn, (loaded) => builtIn.add(loaded.parser)) },
    'cli/tree-sitter-loader': {
        preloadTreeSitterRuntimes: (fn) =>
            remember(fn, (loaded) => Object.values(loaded.treeSitter).forEach((runtime) => builtIn.add(runtime))),
    },
};

/**
 * A resolve case written without running it: `options` is the recorded form, with `parsers` naming the
 * languages that are on. Returns the case id.
 */
const addResolveCase = (doc, data, options) =>
    addCase('resolve', { yaml: documentYaml(doc), options, data: blob(data) });

const peakMb = () => Math.round(process.resourceUsage().maxRSS / 1024);

module.exports = { addResolveCase, peakMb };

if (OUT) {
    process.on('exit', () => append('peaks.ndjson', { script: process.argv[1], mb: peakMb() }));
    fs.mkdirSync(path.join(OUT, 'cases'), { recursive: true });
    fs.mkdirSync(path.join(OUT, 'blobs'), { recursive: true });
    const load = Module._load;
    const wrapped = new WeakSet();
    Module._load = function (request, parent, isMain) {
        const exports = load.call(this, request, parent, isMain);
        if (!request.startsWith('.') && !path.isAbsolute(request)) return exports;
        const file = Module._resolveFilename(request, parent, isMain);
        if (!file.startsWith(DIST) || wrapped.has(exports)) return exports;
        const key = file.slice(DIST.length).replace(/\.js$/, '').split(path.sep).join('/');
        const wrappers = WRAPPERS[key];
        if (!wrappers) return exports;
        wrapped.add(exports);
        for (const [name, wrap] of Object.entries(wrappers)) {
            if (typeof exports[name] !== 'function') throw new Error(`Recorder: dist/${key} has no export ${name}`);
            exports[name] = wrap(exports[name]);
        }
        return exports;
    };
}
