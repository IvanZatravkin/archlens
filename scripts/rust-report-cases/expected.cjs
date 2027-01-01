'use strict';
/**
 * Computes the TypeScript answer for every recorded case in a directory, from the recorded inputs
 * alone, and notes which report modules each case ran (V8 function coverage).
 *
 *   node expected.cjs <recording dir>
 *
 * Cases listed in the recording's skip.json are left unanswered.
 *
 * Cases run in child processes, a few at a time on the same data, so memory is returned between them.
 * On large data a process takes one report and its --strict twin. A case that already has its answer
 * is kept. Cases of a large process that runs out of memory are listed as missing and the rest go on.
 */
const fs = require('node:fs');
const path = require('node:path');
const inspector = require('node:inspector/promises');
const v8 = require('node:v8');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { peakMb } = require('../rust-report-recorder.cjs');

const ROOT = path.resolve(__dirname, '../..');
const dist = (name) => require(path.join(ROOT, 'dist', name));
const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 20);
const json = (value) => JSON.parse(JSON.stringify(value));
const LARGE_DATA_BYTES = 100_000_000;
const CASES_PER_PROCESS = 25;
const TWINS = 2;

async function checkOptions(encoded) {
    const { parsers, ...options } = encoded;
    const { rust, wgsl, tree_sitter: treeSitter, unavailable } = parsers;
    options.cache = false;
    if (Object.keys(unavailable).length) options.unavailableLanguages = unavailable;
    if (rust) options.rustParser = await dist('rust/modules').getRustParser();
    if (wgsl) options.wgslParser = (await dist('cli/wgsl-loader').getWgslParser()).parser;
    if (treeSitter.length) {
        const loaded = await dist('cli/tree-sitter-loader').preloadTreeSitterRuntimes(treeSitter);
        options.treeSitter = loaded.treeSitter;
    }
    return options;
}

const errorOf = (error) => ({ error: { name: error.constructor.name, message: error.message } });

const reader =
    (dir) =>
    (...parts) =>
        fs.readFileSync(path.join(dir, ...parts), 'utf8');
const rowsIn = (dir, file) =>
    fs.existsSync(path.join(dir, file))
        ? reader(dir)(file)
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line))
        : [];

function originsOf(dir) {
    const origins = new Map();
    for (const { id, origin, live } of rowsIn(dir, 'origins.ndjson')) {
        const entry = origins.get(id) ?? { origins: new Set(), live: [] };
        entry.origins.add(origin);
        if (live) entry.live.push(live);
        origins.set(id, entry);
    }
    return origins;
}

/** Answers the named cases, appending one row per case to answered.ndjson. */
async function answerCases(dir, ids) {
    const read = reader(dir);
    const origins = originsOf(dir);
    fs.mkdirSync(path.join(dir, 'expected'), { recursive: true });

    const session = new inspector.Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true });
    const modulePrefix = `file://${path.join(ROOT, 'dist', 'report')}/`;
    /** Report modules that ran since the last call, under their Rust names. */
    const modulesRun = async () => {
        const { result } = await session.post('Profiler.takePreciseCoverage');
        return (
            result
                .filter((script) => script.url.startsWith(modulePrefix))
                // the first function is the module body, which runs on load and not on use
                .filter((script) => script.functions.slice(1).some((fn) => fn.ranges[0].count > 0))
                .map((script) => script.url.slice(modulePrefix.length).replace(/\.js$/, '').replaceAll('-', '_'))
                .sort()
        );
    };

    let blobName, blobValue;
    const data = (name) => {
        if (name !== blobName) {
            const copy = path.join(dir, 'blobs', `${name}.v8`);
            blobValue = fs.existsSync(copy) ? v8.deserialize(fs.readFileSync(copy)) : JSON.parse(read('blobs', name));
            blobName = name;
        }
        // a copy keeps one case's changes from the next; large data, taken in twins, is not copied
        return ids.length > TWINS ? structuredClone(blobValue) : blobValue;
    };

    for (const id of ids) {
        const item = JSON.parse(read('cases', `${id}.json`));
        let expected;
        let modules;
        try {
            if (item.seam === 'resolve') {
                const options = await checkOptions(item.options);
                const input = data(item.data);
                await modulesRun();
                const doc = dist('report/file').parseReportFile(item.yaml);
                const result = dist('report/resolve').resolveReport(doc, input, options);
                modules = await modulesRun();
                expected = json(result);
                let diverged;
                for (const { kind, digest } of origins.get(item.id)?.live ?? []) {
                    const replayed = kind === 'resolveReport' ? expected : expected.findings;
                    if (sha(JSON.stringify(replayed)) !== digest) {
                        diverged = kind;
                        break;
                    }
                }
                if (diverged) append(dir, 'diverged.ndjson', { id, kind: diverged });
                // every model the checker produced is also a case for the renderers
                if (expected.model) {
                    const derived = `render-${sha(JSON.stringify({ model: expected.model }))}`;
                    fs.writeFileSync(
                        path.join(dir, 'cases', `${derived}.json`),
                        JSON.stringify({ id: derived, seam: 'render', model: expected.model }),
                    );
                    for (const origin of origins.get(id)?.origins ?? []) {
                        append(dir, 'origins.ndjson', { id: derived, origin });
                    }
                }
            } else if (item.seam === 'render') {
                await modulesRun();
                const { page, diffs } = await dist('report/html').renderReportPages(structuredClone(item.model));
                const txt = dist('report/text').renderReportText(structuredClone(item.model));
                modules = await modulesRun();
                expected = { txt, page, diffs };
            } else {
                const input = data(item.data);
                await modulesRun();
                const facts = dist('report/facts');
                const text = facts.renderFactsText(facts.reportFacts(input), { project: item.project });
                modules = await modulesRun();
                expected = { text };
            }
        } catch (error) {
            expected = errorOf(error);
            modules = await modulesRun();
        }
        fs.writeFileSync(path.join(dir, 'expected', `${id}.json`), JSON.stringify(expected));
        append(dir, 'answered.ndjson', { id, seam: item.seam, modules });
        console.log(`answered ${id} (peak ${peakMb()} MB)`);
    }
}

const append = (dir, file, row) => fs.appendFileSync(path.join(dir, file), `${JSON.stringify(row)}\n`);

/** Splits the unanswered cases of one kind into child processes. */
function inChildren(dir, wanted) {
    const done = new Set(rowsIn(dir, 'answered.ndjson').map((row) => row.id));
    const groups = new Map();
    for (const name of fs.readdirSync(path.join(dir, 'cases')).sort()) {
        const id = name.replace(/\.json$/, '');
        if (id === name || done.has(id) || !wanted(id)) continue;
        const { data = '', yaml } = id.startsWith('render-') ? {} : JSON.parse(reader(dir)('cases', name));
        // the twin of a report differs only in `strict`, so this puts them side by side
        // facts cases are kept apart so they cannot split a pair
        const key = `${data} ${id.split('-')[0]}`;
        groups.set(key, [...(groups.get(key) ?? []), { id, report: yaml ?? id }]);
    }
    for (const [key, cases] of groups) {
        const [data] = key.split(' ');
        const ids = cases.sort((a, b) => a.report.localeCompare(b.report)).map((c) => c.id);
        const large = data && fs.statSync(path.join(dir, 'blobs', data)).size > LARGE_DATA_BYTES;
        const size = large ? TWINS : CASES_PER_PROCESS;
        for (let i = 0; i < ids.length; i += size) {
            const result = spawnSync(
                process.execPath,
                [...process.execArgv, __filename, dir, ...ids.slice(i, i + size)],
                { stdio: 'inherit' },
            );
            if (result.status === 0) continue;
            // V8 aborts when its heap is full
            const outOfMemory = result.signal === 'SIGABRT' || result.signal === 'SIGKILL';
            if (!large || !outOfMemory) {
                throw new Error(`answering ${ids[i]} failed (${result.status ?? result.signal})`);
            }
            // the twin may have answered before its process died
            const answered = new Set(rowsIn(dir, 'answered.ndjson').map((row) => row.id));
            for (const id of ids.slice(i, i + size).filter((id) => !answered.has(id))) {
                append(dir, 'missing.ndjson', { name: id, why: 'the TypeScript answer ran out of memory' });
            }
        }
    }
}

function answerAll(dir) {
    const skip = new Set(JSON.parse(reader(dir)('skip.json')));
    fs.rmSync(path.join(dir, 'missing.ndjson'), { force: true }); // an earlier attempt's, retried now
    inChildren(dir, (id) => !id.startsWith('render-') && !skip.has(id));
    inChildren(dir, (id) => id.startsWith('render-'));
    const origins = originsOf(dir);
    const unique = (rows) => [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()];
    const originList = (id) => [...(origins.get(id)?.origins ?? [])].sort();
    const manifest = {
        cases: unique(rowsIn(dir, 'answered.ndjson')).map((row) => ({ ...row, origins: originList(row.id) })),
        unserialisable: unique(rowsIn(dir, 'unserialisable.ndjson')),
        missing: rowsIn(dir, 'missing.ndjson'),
        diverged: unique(rowsIn(dir, 'diverged.ndjson')).map((row) => ({ ...row, origins: originList(row.id) })),
    };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
}

const [recording, ...ids] = process.argv.slice(2);
(async () => (ids.length ? answerCases(path.resolve(recording), ids) : answerAll(path.resolve(recording))))().catch(
    (error) => {
        console.error(error);
        process.exitCode = 1;
    },
);
