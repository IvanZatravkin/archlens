const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { PageTooLargeError, renderReportHtml, safeJson } = require('../dist/core/html-export');
const { folderOf, partitionReview, reviewComposer } = require('../dist/review/tree');
const { readReviewReport, writeReviewHtml, writeReviewReport } = require('../dist/review/stored');

const before = {
    'index.html': '<script type="module" src="./src/app/main.ts"></script>',
    'src/app/main.ts': `import {work} from '../lib/shared'; import 'missing-package'; const w=new Worker(new URL('../work/task.worker.ts',import.meta.url)); work(1); w.postMessage({n:1}); w.onmessage=(e)=>{work(e.data);};`,
    'src/work/task.worker.ts': `import {work} from '../lib/shared'; self.onmessage=(e)=>{ self.postMessage(work(e.data.n)); };`,
    'src/lib/shared.ts': `export function work(n:number){ if (n > 1) { return n+1; } return n; }`,
    'docs/notes.md': '# Notes <script>',
};
const after = {
    ...before,
    'src/lib/shared.ts': `export function work(n:number){ if (n > 2) { return n+2; } return n; } export function extra(){ return 1; }`,
    'src/lib/deep/more.ts': `import {extra} from '../shared'; export const more = extra();`,
    'src/app/view.ts': `import {extra} from '../lib/shared'; export const view = extra();`,
};
function fixture() {
    const data = buildViews(snapshotFromText(before, 'Before'), snapshotFromText(after, 'After'), {
        rules: [{ name: 'app stays off lib', from: 'src/app/**', to: 'src/lib/**' }],
    });
    data.review.head.diagnostics = ['fixture diagnostic'];
    data.history = { events: [{ sha: 'a' }] };
    return data;
}
// Every item container of today's review, named independently of the partition's own table.
const FAMILIES = [
    ['review', 'nodes'],
    ['review', 'edges'],
    ['review', 'files'],
    ['review', 'findings'],
    ...['base', 'head'].flatMap((s) => [
        ['review', 'unknowns', s],
        ['review', 'sources', s],
        ['review', s, 'inventory'],
        ['review', s, 'diagnostics'],
        ['decisions', s, 'functions'],
        ['decisions', s, 'calls'],
        ...['contexts', 'procedures', 'reachable', 'bindings', 'events', 'messages', 'gaps'].map((a) => [
            'execution',
            s,
            a,
        ]),
    ]),
    ['artifacts'],
];
// What the single-file review.json held: JSON drops undefined-valued keys.
const today = (data) => JSON.parse(JSON.stringify(data));
const at = (value, keys) => keys.reduce((v, k) => v?.[k], value);
const size = (value) => (Array.isArray(value) ? value.length : Object.keys(value ?? {}).length);
const tmp = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-tree-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const parts = (dir) =>
    fs
        .readdirSync(path.join(dir, 'report'), { recursive: true })
        .filter((f) => path.basename(f) === 'items.ndjson')
        .map((f) => path.join(dir, 'report', f));

test('the folder tree stores every item once and composes back to the same review, family by family', (t) => {
    const data = fixture(),
        dir = path.join(tmp(t), 'out');
    for (const keys of [
        ['review', 'nodes'],
        ['review', 'edges'],
        ['decisions', 'head', 'functions'],
        ['execution', 'head', 'messages'],
        ['review', 'findings'],
        ['review', 'unknowns', 'head'],
    ])
        assert.ok(size(at(data, keys)) > 0, `fixture must exercise ${keys.join('.')}`);
    const written = writeReviewReport(dir, data);
    const read = readReviewReport(dir);
    const expected = today(data);
    for (const keys of FAMILIES) assert.deepStrictEqual(at(read.data, keys), at(expected, keys), keys.join('.'));
    assert.deepStrictEqual(read.data, expected);
    const lines = parts(dir).flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean));
    assert.equal(
        lines.length,
        FAMILIES.reduce((n, keys) => n + size(at(data, keys)), 0),
    );
    assert.ok(fs.existsSync(path.join(dir, 'report/src/lib/deep/items.ndjson')));
    // A cross-folder edge is stored once, in the folder of its source declaration.
    const edge = data.review.edges.find(
        (e) => e.source.startsWith('src/lib/deep/') && e.target.startsWith('src/lib/shared'),
    );
    assert.ok(edge);
    const holders = parts(dir).filter((f) => fs.readFileSync(f, 'utf8').includes(JSON.stringify(edge.id)));
    assert.deepEqual(
        holders.map((f) => path.relative(dir, f)),
        ['report/src/lib/deep/items.ndjson'],
    );
    assert.equal(read.digest, written.digest);
    assert.equal(read.jsonChars, written.jsonChars);
    assert.ok(written.jsonChars >= safeJson(data).length, 'the fit measure bounds the embedded JSON');
    const again = path.join(path.dirname(dir), 'again');
    assert.equal(writeReviewReport(again, data).digest, written.digest);
});

test('reachability is stored with its procedure and a message with its send event, not where it is reached', () => {
    const data = fixture();
    let elsewhere = 0;
    for (const [folder, records] of partitionReview(data).folders)
        for (const r of records) {
            const side = data.execution[r.s];
            if (r.f === 'execution.reachable') {
                const procedure = side.procedures.find((p) => p.id === r.v.procedureId);
                assert.equal(folder, folderOf(procedure.file), r.v.id);
                if (folderOf(r.v.location.file) !== folder) elsewhere++;
            }
            if (r.f === 'execution.messages') {
                const send = side.events.find((e) => e.id === r.v.sendId);
                assert.equal(folder, folderOf(send.location.file), r.v.id);
            }
        }
    assert.ok(elsewhere > 0, 'fixture must reach a procedure from another folder');
});

test('a report is read from its report/ folder too, and a folder inside it is named as one', (t) => {
    const dir = path.join(tmp(t), 'out'),
        data = fixture();
    const { digest } = writeReviewReport(dir, data);
    const read = readReviewReport(path.join(dir, 'report'));
    assert.equal(read.digest, digest);
    assert.deepStrictEqual(read.data, today(data));
    assert.throws(
        () => readReviewReport(path.join(dir, 'report/src')),
        /report\/src is one folder of a review report; pass the directory archlens-review wrote/,
    );
});

test('composition refuses an item stored twice or missing', () => {
    const { repository, folders } = partitionReview(fixture());
    const records = [...folders.values()].flat();
    const node = records.find((r) => r.f === 'node' && r.i === 0);
    const twice = reviewComposer(structuredClone(repository));
    for (const r of [...records, node]) twice.add(r);
    assert.throws(() => twice.finish(), /review\.nodes item 1 is missing or stored twice/);
    const missing = reviewComposer(structuredClone(repository));
    for (const r of records) if (r !== node) missing.add(r);
    assert.throws(() => missing.finish(), /review\.nodes item 0 is missing or stored twice/);
});

test('reading refuses a changed, shortened or missing part instead of showing part of the review', (t) => {
    const root = tmp(t);
    const cases = {
        changed: (part) => fs.writeFileSync(part, fs.readFileSync(part, 'utf8').replace('"i":0', '"i":0 ')),
        duplicated: (part) => fs.appendFileSync(part, fs.readFileSync(part, 'utf8').split('\n')[0] + '\n'),
        dropped: (part) => fs.writeFileSync(part, fs.readFileSync(part, 'utf8').split('\n').slice(1).join('\n')),
    };
    for (const [name, damage] of Object.entries(cases)) {
        const dir = path.join(root, name);
        writeReviewReport(dir, fixture());
        damage(path.join(dir, 'report/src/lib/items.ndjson'));
        assert.throws(() => readReviewReport(dir), /folder "src\/lib" .* does not match its digest/, name);
    }
    const dir = path.join(root, 'missing');
    writeReviewReport(dir, fixture());
    fs.rmSync(path.join(dir, 'report/src/lib/deep'), { recursive: true });
    assert.throws(() => readReviewReport(dir), /src\/lib\/deep\/folder\.json/);
});

test('review.html is not written when the review exceeds one browser string, and the tree still is', (t) => {
    const dir = path.join(tmp(t), 'out');
    const data = fixture();
    const result = writeReviewReport(dir, data, { stringLimit: 1000 });
    assert.match(
        result.htmlRefused,
        /^review\.html not written: this review is 1 MB of data, .*archlens-serve --report /,
    );
    assert.equal(fs.existsSync(path.join(dir, 'review.html')), false);
    assert.deepStrictEqual(readReviewReport(dir).data, today(data));
});

test('review.html is refused, not crashed, when the JSON fits one string but the whole page does not', (t) => {
    const root = tmp(t);
    const out = path.join(root, 'tree');
    const stored = writeReviewReport(out, fixture(), { stringLimit: 0 });
    const old = process.env.ARCHLENS_UNCOMPRESSED;
    process.env.ARCHLENS_UNCOMPRESSED = '1';
    try {
        assert.match(
            writeReviewHtml(out, stored, { stringLimit: stored.jsonChars + 1000 }),
            /^review\.html not written/,
        );
        assert.equal(fs.existsSync(path.join(out, 'review.html')), false);
        assert.equal(writeReviewHtml(out, stored, { stringLimit: stored.jsonChars + 16 * 2 ** 20 }), undefined);
        assert.ok(fs.existsSync(path.join(out, 'review.html')));
    } finally {
        if (old === undefined) delete process.env.ARCHLENS_UNCOMPRESSED;
        else process.env.ARCHLENS_UNCOMPRESSED = old;
    }
    // A compressed page is measured once compressed; random text barely shrinks.
    const data = { noise: crypto.randomBytes(10 * 2 ** 20).toString('base64') };
    const noise = { data, digest: 'noise', jsonChars: safeJson(data).length };
    const dir = path.join(root, 'noise');
    fs.mkdirSync(dir);
    assert.match(writeReviewHtml(dir, noise, { stringLimit: noise.jsonChars + 2 ** 20 }), /^review\.html not written/);
    assert.equal(fs.existsSync(path.join(dir, 'review.html')), false);
    // The compressed size is predicted before the base64 string is built; the prediction is the page's exact length.
    const page = renderReportHtml('review', data, { modelDigest: 'noise' });
    assert.throws(
        () => renderReportHtml('review', data, { modelDigest: 'noise', stringLimit: page.length }),
        PageTooLargeError,
    );
    assert.equal(
        renderReportHtml('review', data, { modelDigest: 'noise', stringLimit: page.length + 1 }).length,
        page.length,
    );
});

test('every report reader refuses a single-file review.json with the regenerate message', (t) => {
    const root = tmp(t);
    const legacy = path.join(root, 'review.json');
    fs.writeFileSync(legacy, JSON.stringify(fixture()));
    const message = (p) =>
        `${p} is a single-file ArchLens review, the format before folder-tree reports. Run archlens-review again to regenerate it.`;
    assert.throws(() => readReviewReport(legacy), { message: message(legacy) });
    assert.throws(() => readReviewReport(root), { message: message(root) });
    const cli = (name) => path.resolve(__dirname, '../dist/cli', name);
    const out = path.join(root, 'out');
    for (const args of [
        [cli('pictures.js'), '--report', legacy],
        [cli('summaries.js'), '--report', legacy, '--out', out],
        [cli('diagram.js'), '--report', legacy],
        [cli('report.js'), 'facts', '--review', legacy],
        [cli('serve.js'), '--report', legacy],
    ]) {
        const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30000 });
        assert.equal(run.status, 1, `${path.basename(args[0])}: ${run.stderr}`);
        assert.ok(run.stderr.includes(message(legacy)), `${path.basename(args[0])}: ${run.stderr}`);
        assert.equal(run.stdout, '');
    }
    assert.equal(fs.existsSync(out), false);
});

test('rust modules and uses partition by source folder and recompose losslessly', (t) => {
    const dir = path.join(tmp(t), 'out');
    const data = fixture();
    data.rust = {
        head: {
            revision: 'head1',
            workspaces: [{ manifest: 'Cargo.toml', members: ['crates/app'] }],
            crates: [{ id: 'app', manifest: 'crates/app/Cargo.toml', line: 1, external: 0 }],
            edges: [
                {
                    from: 'app',
                    to: 'app',
                    kind: 'crate-dependency',
                    dependencyKind: 'dev',
                    anchor: { file: 'crates/app/Cargo.toml', line: 7 },
                },
            ],
            modules: [
                {
                    id: 'app',
                    crate: 'app',
                    target: 'lib',
                    path: [],
                    kind: 'root',
                    file: 'crates/app/src/lib.rs',
                    anchor: { file: 'crates/app/src/lib.rs', line: 1 },
                },
                {
                    id: 'app::util',
                    crate: 'app',
                    target: 'lib',
                    path: ['util'],
                    kind: 'file',
                    parent: 'app',
                    file: 'crates/app/src/util/mod.rs',
                    anchor: { file: 'crates/app/src/lib.rs', line: 1 },
                },
            ],
            uses: [
                {
                    from: 'app',
                    fromCrate: 'app',
                    to: 'app::util',
                    toCrate: 'app',
                    path: 'crate::util::Run',
                    anchor: { file: 'crates/app/src/lib.rs', line: 2 },
                },
            ],
            limits: [],
        },
        changes: [],
        moduleChanges: [],
        useChanges: [],
    };
    const { repository, folders } = partitionReview(data);
    assert.deepEqual(repository.rust.head.crates, []);
    assert.deepEqual(repository.rust.head.edges, []);
    assert.deepEqual(repository.rust.head.modules, []);
    assert.deepEqual(repository.rust.head.uses, []);
    assert.ok(folders.get('crates/app').some((r) => r.f === 'rust.crate' && r.s === 'head'));
    assert.ok(folders.get('crates/app').some((r) => r.f === 'rust.edge' && r.s === 'head'));
    assert.ok(folders.get('crates/app/src').some((r) => r.f === 'rust.module' && r.s === 'head'));
    assert.ok(folders.get('crates/app/src').some((r) => r.f === 'rust.use' && r.s === 'head'));
    assert.ok(folders.get('crates/app/src/util').some((r) => r.f === 'rust.module' && r.s === 'head'));
    writeReviewReport(dir, data);
    const read = readReviewReport(dir);
    assert.deepStrictEqual(read.data, today(data));
});
