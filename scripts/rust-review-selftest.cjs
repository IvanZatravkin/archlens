'use strict';
/** One planted fault for every check of the comparison, each of which has to go red with its own message. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, staleDist, staleBinary } = require('./rust-review-run.cjs');
const { compareReviews, compareValues, newTally } = require('./rust-review-compare.cjs');
const { compareOutput, compareWritten, judgeRefusal } = require('./rust-review-commands.cjs');
const { compareEngineSignatures, writtenOutPattern } = require('./rust-signature-check.cjs');
const { changeFaults, differs } = require('./rust-review-cases/server.cjs');
const { validateReviewManifest } = require('./rust-review-cases/cases.cjs');
const { replaced } = require('./rust-review-shim.cjs');
const { steadyName } = require('./rust-review-unread.cjs');
const { createHash } = require('node:crypto');

/** Makes every digest of an edited review fit its files again, as a program that wrote it that way would. */
function rehash(dir) {
    const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const visit = (folder) => {
        const file = path.join(folder, 'folder.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        manifest.digest = sha256(path.join(folder, 'items.ndjson'));
        for (const child of manifest.children) child.digest = visit(path.join(folder, child.name));
        fs.writeFileSync(file, JSON.stringify(manifest));
        return sha256(file);
    };
    const model = visit(path.join(dir, 'report'));
    if (fs.existsSync(path.join(dir, 'review.html')))
        edit(
            path.join(dir, 'review.html'),
            /("report-identity">\{"model":")[0-9a-f]+/,
            `"report-identity">{"model":"${model}`,
        );
}

/** A small review with a history, a page, two exports in one file and edges from two sources. */
function writeFixture(dir) {
    const { buildViews, snapshotFromText } = require(path.join(ROOT, 'dist/review/build'));
    const { writeReviewReport } = require(path.join(ROOT, 'dist/review/stored'));
    const side = (value) =>
        snapshotFromText(
            {
                'lib.ts': `export function one(x: number) { return x + ${value}; }\nexport const two = '</script>';\n`,
                'a/main.ts': "import { one } from '../lib';\nexport function first() { return one(1); }\n",
                'b/other.ts': "import { two } from '../lib';\nexport function second() { return two; }\n",
            },
            `side ${value}`,
        );
    const data = buildViews(side(1), side(2));
    data.history = { events: [] };
    writeReviewReport(dir, data);
}

const storedFiles = (dir) =>
    fs
        .readdirSync(path.join(dir, 'report'), { recursive: true })
        .filter((name) => name.endsWith('items.ndjson'))
        .map((name) => path.join(dir, 'report', name));

/** Rewrites the stored records; `change` edits them in place, seen across all folders. */
function records(dir, change) {
    const files = storedFiles(dir).map((file) => ({
        file,
        items: fs
            .readFileSync(file, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line)),
    }));
    change(files.flatMap((f) => f.items));
    for (const { file, items } of files)
        fs.writeFileSync(file, items.map((item) => `${JSON.stringify(item)}\n`).join(''));
}

const reversed = (object) => Object.fromEntries(Object.entries(object).reverse());
function edit(file, from, to) {
    const text = fs.readFileSync(file, 'utf8');
    if (typeof from === 'string' ? !text.includes(from) : !from.test(text))
        throw new Error(`Self-test: ${from} is not in ${file}`);
    fs.writeFileSync(
        file,
        text.replace(from, () => to),
    );
}
function need(value, what) {
    if (!value) throw new Error(`Self-test: the fixture has no ${what}`);
    return value;
}

/** Renames the hash of every record field that holds one. */
function rename(value, to) {
    if (value === null || typeof value !== 'object') return;
    for (const [key, held] of Object.entries(value))
        if (key === 'fingerprint' || key === 'semanticHash') value[key] = to(held, value);
        else rename(held, to);
}

/** The check of two engines' hashes, on a review without a page, whose two equal files have equal hashes. */
function hashChecks(dir, { expect, red }) {
    const { buildViews, snapshotFromText } = require(path.join(ROOT, 'dist/review/build'));
    const { writeReviewReport } = require(path.join(ROOT, 'dist/review/stored'));
    const same = 'export function same() { return 1; }\n';
    const side = (value) =>
        snapshotFromText(
            {
                'a/x.ts': same,
                'b/y.ts': same,
                'c.ts': `export const c = ${value};\n`,
            },
            `side ${value}`,
        );
    const today = path.join(dir, 'hashed');
    writeReviewReport(today, buildViews(side(1), side(2)), { skipHtml: true });
    const planted = (name, change, openDefects = []) => {
        const rust = path.join(dir, name);
        fs.cpSync(today, rust, { recursive: true });
        records(rust, (all) => change(all));
        rehash(rust);
        return compareReviews(today, rust, { tally: newTally(), openDefects });
    };
    const other = (value) => createHash('sha256').update(value).digest('hex');
    const renamed = planted('hashes-renamed', (all) => rename(all, other));
    expect(
        'other hashes that agree on what is equal pass',
        !renamed.failed && renamed.hashValues > 0,
        renamed.failures[0],
    );

    const fileOf = (all, file) =>
        need(
            all.find((r) => r.f === 'node' && r.v.id === `${file}#file`),
            `${file}#file`,
        ).v;
    const parted = (all) => (fileOf(all, 'b/y.ts').fingerprint = other('parted'));
    const split = planted('hash-parted', parted);
    red('a hash equal today and different in Rust', split.failures, 'of today is 2 hashes');
    red(
        'a hash different today and equal in Rust',
        planted('hash-joined', (all) => (fileOf(all, 'c.ts').fingerprint = fileOf(all, 'a/x.ts').fingerprint)).failures,
        'of Rust is 2 hashes',
    );
    const message = need(
        split.failures.find((m) => m.includes('of today is 2 hashes')),
        'split hash',
    );
    const known = planted('hash-listed', parted, [JSON.parse(message.slice(message.indexOf('[')))]);
    expect(
        'a listed violation is counted and is no failure',
        !known.failed && known.openDefects === 1,
        known.failures[0],
    );
    red(
        'a listed violation that does not occur',
        planted('hash-gone', () => {}, [['nowhere']]).failures,
        'no longer occurs',
    );
    const outer = planted('review-fingerprint', () => {
        const manifest = path.join(dir, 'review-fingerprint/report/folder.json');
        edit(manifest, /("fingerprint":")[0-9a-f]{4}/, '"fingerprint":"0000');
    });
    red('another review fingerprint', outer.failures, 'fingerprint');

    // A row on a comment's type: today hashes it as the empty text.
    const empty = createHash('sha256').update('').digest('hex');
    const commented = path.join(dir, 'commented');
    fs.cpSync(today, commented, { recursive: true });
    const onRow = (hash) => (all) => all.filter((r) => r.v.id === 'c.ts#file').forEach((r) => rename(r.v, () => hash));
    records(commented, onRow(empty));
    rehash(commented);
    const hashed = (name, hash, commentRows) => {
        const rust = path.join(dir, name);
        fs.cpSync(commented, rust, { recursive: true });
        records(rust, onRow(hash));
        rehash(rust);
        return compareReviews(commented, rust, { tally: newTally(), openDefects: [], commentRows });
    };
    const listed = hashed('comment-listed', other('text'), ['c.ts#file']);
    expect('a listed comment row passes', !listed.failed && listed.commentRows === 1, listed.failures[0]);
    red(
        'a listed comment row hashed as empty by both',
        hashed('comment-same', empty, ['c.ts#file']).failures,
        'comment row',
    );
    red('a listed comment row that today does not hash as empty', renamedRows(['a/x.ts#file']).failures, 'comment row');
    red('a listed comment row that is missing', hashed('comment-gone', empty, ['nowhere']).failures, 'row is missing');

    function renamedRows(commentRows) {
        return compareReviews(today, path.join(dir, 'hashes-renamed'), {
            tally: newTally(),
            openDefects: [],
            commentRows,
        });
    }
}

/** The two differences of the engine that a signature may have, and what is next to each and still fails. */
function engineSignatureChecks({ expect }) {
    const passes = (name, today, rust, writtenOut) => {
        const verdict = compareEngineSignatures(today, rust, writtenOut);
        expect(`${name} passes`, Boolean(verdict.kind), verdict.difference);
    };
    const fails = (name, today, rust, writtenOut) =>
        expect(`${name} goes red`, Boolean(compareEngineSignatures(today, rust, writtenOut).difference));

    const padded = '({ a, b }?: { a?: any; b?: any; }) => void';
    passes('a padded destructured type', '({ a, b, }?: {\n    a?: any;\n}) => void', padded);
    passes('a padded empty type', '({ a }?: {}) => void', '({ a }?: { a?: any; }) => void');
    const written = '({ a, b }?: { a?: any; }) => void';
    fails('an added property that is required', written, '({ a, b }?: { a?: any; b: any; }) => void');
    fails('an added property that the parameter does not bind', written, '({ a, b }?: { a?: any; c?: any; }) => void');
    fails(
        'an added property that another parameter binds',
        '({ a }?: { a?: any; }, { b }?: {}) => void',
        '({ a }?: { a?: any; b?: any; }, { b }?: {}) => void',
    );
    fails(
        'an added property of a parameter without a default',
        '({ a, b }: { a: any; }) => void',
        '({ a, b }: { a: any; b?: any; }) => void',
    );
    fails(
        'a wrong type added to a parameter without a default',
        '({ a, b }: { a: number; }) => void',
        '({ a, b }: { a: number; b?: CompletelyWrongType; }) => void',
    );
    fails('an added property whose type is not any', written, '({ a, b }?: { a?: any; b?: string; }) => void');
    fails('a padded type beside another difference', written, padded.replace('void', 'number'));
    fails('a property that Rust leaves out', padded, written);

    const members = 'items: import("m").Entity; notes: readonly import("m").Entity[];';
    const alias = writtenOutPattern('ExampleView', `export type ExampleView = Readonly<{ ${members} }>;`);
    const named = '(items: readonly import("m").ExampleView[]) => void';
    const spread = `(items: readonly Readonly<{ ${members} }>[]) => void`;
    passes('a named type written out', named, spread, alias);
    fails('a named type written out on another capture', named, spread);
    fails('another structure in place of the name', named, spread.replace('notes', 'context'), alias);
    fails('the name where today writes the structure out', spread, named, alias);
}

/** `[name, fault planted in the Rust copy, what a failure message has to say]` */
const FAULTS = [
    ['a missing file', (dir) => fs.rmSync(path.join(dir, 'history.json')), 'did not write history.json'],
    ['an extra folder', (dir) => fs.mkdirSync(path.join(dir, 'report/extra')), 'wrote report/extra/'],
    [
        'a changed list order',
        (dir) =>
            records(dir, (all) => {
                const inventory = all.filter((r) => r.f === 'inventory' && r.s === 'head');
                const [a, b] = need(inventory.length > 1 && inventory, 'two inventory records');
                [a.v, b.v] = [b.v, a.v];
            }),
        'inventory#',
    ],
    [
        'two edges from different sources swapped',
        (dir) =>
            records(dir, (all) => {
                const edges = all.filter((r) => r.f === 'edge').sort((a, b) => a.i - b.i);
                const other = need(
                    edges.find((e) => e.v.source !== edges[0].v.source),
                    'second edge source',
                );
                [edges[0].v, other.v] = [other.v, edges[0].v];
            }),
        'list edge: order first differs at position 0',
    ],
    [
        'a changed key order in a name-keyed map',
        (dir) =>
            records(dir, (all) => {
                const file = need(
                    all.find((r) => r.f === 'fileDelta' && Object.keys(r.v.after?.exports ?? {}).length > 1),
                    'file with two exports',
                );
                file.v.after.exports = reversed(file.v.after.exports);
            }),
        'order of the names at fileDelta.after.exports',
    ],
    [
        'a field order TypeScript never writes',
        (dir) =>
            records(dir, (all) => {
                const file = need(
                    all.find((r) => r.f === 'fileDelta' && r.v.before),
                    'changed file',
                );
                file.v.before = reversed(file.v.before);
            }),
        'field order at fileDelta.before',
    ],
    [
        'a changed value',
        (dir) => records(dir, (all) => (all.find((r) => r.f === 'node').v.signature += ' changed')),
        'signature',
    ],
    [
        'another spelling of a number',
        (dir) =>
            edit(
                need(
                    storedFiles(dir).find((f) => fs.readFileSync(f, 'utf8').includes('"line":1,')),
                    'line',
                ),
                '"line":1,',
                '"line":1.0,',
            ),
        'bytes, expected',
    ],
    [
        'an unescaped </script> in the page',
        (dir) => edit(path.join(dir, 'review.html'), '\\u003c/script\\u003e', '</script>'),
        'unescaped character',
    ],
    [
        'a wrong digest in the page',
        (dir) =>
            edit(
                path.join(dir, 'review.html'),
                /("report-identity">\{"model":")[0-9a-f]{4}/,
                '"report-identity">{"model":"0000',
            ),
        'is not its report',
    ],
    [
        'changed text around the data',
        (dir) => edit(path.join(dir, 'review.html'), '<title>', '<title>Other '),
        'review.html before',
    ],
    ['no Rust review', (dir) => fs.rmSync(path.join(dir, 'report'), { recursive: true }), 'Rust review is missing'],
];

function selfTest({ uncovered, shimFault, judgeCalls }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-review-selftest-'));
    let checks = 0;
    let broken = 0;
    const expect = (name, right, detail = '') => {
        checks++;
        if (!right) broken++;
        console.log(`${right ? 'ok  ' : 'FAIL'} ${name}${right ? '' : ` ${detail}`}`);
    };
    const red = (name, messages, wanted) =>
        expect(
            `${name} goes red`,
            messages.some((m) => m.includes(wanted)),
            JSON.stringify(messages.slice(0, 4)),
        );
    try {
        const today = path.join(dir, 'today');
        writeFixture(today);
        const copy = (name) => {
            const to = path.join(dir, name);
            fs.cpSync(today, to, { recursive: true });
            return to;
        };
        const same = compareReviews(today, copy('same'));
        expect('an identical review passes', !same.failed, same.failures.join('; '));
        const validManifest = {
            L1First: { pair: ['a', 'b'] },
            L1Second: { pair: ['c', 'd'] },
            L2: { pair: ['e', 'f'], commentRows: ['file.js#row'] },
            L3: { pair: ['g', 'h'], commentRows: ['file.js#row'] },
        };
        const manifestErr = (bad) => {
            try {
                validateReviewManifest(bad);
                return '';
            } catch (err) {
                return err.message;
            }
        };
        expect('a complete review manifest passes', !manifestErr(validManifest));
        expect(
            'a review manifest missing L2 fails',
            manifestErr({ ...validManifest, L2: undefined }).includes('L2.pair'),
        );
        expect(
            'a review manifest missing commentRows fails',
            manifestErr({ ...validManifest, L2: { pair: ['e', 'f'] } }).includes('commentRows for L2'),
        );
        expect('an identical rewrite passes strictly', !compareReviews(today, copy('strict'), { strict: true }).failed);
        const listed = copy('listed');
        records(listed, (all) => {
            const node = all.find((r) => r.f === 'node' && Object.keys(r.v.location ?? {})[1] === 'start');
            // The other order TypeScript writes a location in; a pair it never turns round would rightly fail.
            const order = ['file', 'line', 'endLine', 'column', 'endColumn', 'start', 'end'];
            node.v.location = Object.fromEntries(
                order.filter((key) => key in node.v.location).map((key) => [key, node.v.location[key]]),
            );
        });
        rehash(listed);
        const accepted = compareReviews(today, listed);
        expect(
            'a listed key order passes and is counted',
            !accepted.failed && accepted.keyOrder.size,
            accepted.failures[0],
        );
        const strictly = compareReviews(today, listed, { strict: true });
        expect('a listed key order in a rewrite goes red', strictly.fieldOrder.has('node.location') && strictly.failed);
        FAULTS.forEach(([name, plant, wanted], i) => {
            const rust = copy(`fault-${i}`);
            plant(rust);
            const tally = compareReviews(today, rust, { tally: newTally() });
            red(name, [...tally.failures, ...[...tally.fieldOrder.keys()].map((at) => `field order at ${at}`)], wanted);
        });

        hashChecks(dir, { expect, red });
        engineSignatureChecks({ expect });
        const unmet = (name, options, wanted) =>
            red(name, compareReviews(today, copy(name), { tally: newTally(), ...options }).failures, wanted);
        unmet('no padded type where one is meant to be', { padded: true }, 'were met');
        unmet('a type alias that the review does not declare', { writtenOut: 'ExampleView' }, 'no declaration');
        const aliased = copy('aliased');
        records(aliased, (all) => {
            const alias = 'export type ExampleView = Readonly<{ items: import("m").Entity; }>;';
            all.find((r) => r.f === 'node').v.signature = alias;
        });
        rehash(aliased);
        const kept = path.join(dir, 'aliased-kept');
        fs.cpSync(aliased, kept, { recursive: true });
        const unused = compareReviews(aliased, kept, { tally: newTally(), writtenOut: 'ExampleView' });
        red('a type alias that no signature has written out', unused.failures, 'was met');

        const signed = (name, signature) => {
            const to = copy(name);
            records(to, (all) => {
                all.find((r) => r.f === 'node').v.signature = signature;
            });
            rehash(to);
            return to;
        };
        const unpadded = signed('unpadded', '({ a }?: {}) => void');
        const paddedOne = signed('padded', '({ a }?: { a?: any; }) => void');
        const undeclared = compareReviews(unpadded, paddedOne, { tally: newTally() });
        red('padding in a case that does not declare it', undeclared.failures, 'does not declare');
        const declaredOne = compareReviews(unpadded, paddedOne, { tally: newTally(), padded: true });
        expect('padding in a case that declares it passes', !declaredOne.failed, declaredOne.failures[0]);
        // A program writes the signature into the page's data too, which is compared apart from the records.
        const paged = (name, signature) => {
            const to = signed(name, signature);
            const inPage = JSON.stringify(signature).replaceAll('>', '\\u003e');
            edit(path.join(to, 'review.html'), /"signature":"(?:[^"\\]|\\.)*"/, `"signature":${inPage}`);
            return to;
        };
        const pages = [
            paged('page-unpadded', '({ a }?: {}) => void'),
            paged('page-padded', '({ a }?: { a?: any; }) => void'),
        ];
        const inPages = (options) =>
            compareReviews(...pages, { tally: newTally(), ...options }).failures.filter((m) =>
                m.includes('review.html data'),
            );
        red('padding in a page whose case does not declare it', inPages({}), 'does not declare');
        const declaredPage = compareReviews(...pages, { tally: newTally(), padded: true });
        expect('padding in a page whose case declares it passes', !declaredPage.failed, declaredPage.failures[0]);

        const planted = (name, plant) => {
            const rust = copy(name);
            plant(rust);
            return compareReviews(today, rust, { tally: newTally() });
        };
        const manifest = (dir) => path.join(dir, 'report/folder.json');
        const child = planted('child-digest', (rust) => {
            edit(
                manifest(rust),
                /"children":\[\{"name":"[^"]+","digest":"[0-9a-f]{64}/,
                '"children":[{"name":"a","digest":"' + '0'.repeat(64),
            );
            const model = createHash('sha256')
                .update(fs.readFileSync(manifest(rust)))
                .digest('hex');
            edit(
                path.join(rust, 'review.html'),
                /("report-identity">\{"model":")[0-9a-f]+/,
                `"report-identity">{"model":"${model}`,
            );
        });
        red('a wrong child digest', child.failures, "today's reader refuses it");
        const inManifest = planted('manifest', (rust) => edit(manifest(rust), '"label":"side 2"', '"label":"side 3"'));
        red('a change inside folder.json', inManifest.failures, 'report/folder.json');
        const inHistory = planted('history', (rust) => edit(path.join(rust, 'history.json'), '[]', '[1]'));
        red('a change inside history.json', inHistory.failures, 'history.json.events');
        const inPage = planted('page-data', (rust) => edit(path.join(rust, 'review.html'), 'side 2', 'side 3'));
        red('a change inside the page data only', inPage.failures, 'review.html data');
        const slower = planted('elapsed', (rust) => {
            edit(manifest(rust), /"elapsedMs":\d+/, '"elapsedMs":987654');
            rehash(rust);
        });
        expect(
            'another elapsedMs in folder.json is counted',
            !slower.failures.some((m) => m.includes('folder.json')) && slower.elapsedMs > 0,
            slower.failures[0],
        );

        const values = (today, rust, at) => {
            const tally = newTally();
            compareValues(today, rust, at, 'value', { tally, delta: 0 });
            return tally;
        };
        const elapsed = 'repository.review.base.metrics.elapsedMs';
        expect('another elapsedMs passes at its path', !values(1, 2, elapsed).failed);
        expect('the same elapsedMs is not counted as another', values(1, 1, elapsed).elapsedMs === 0);
        expect('it fails at another path', values(1, 2, 'repository.review.base.elapsedMs').failed === 1);
        expect('a fraction fails at its path', values(1, 2.5, elapsed).failed === 1);
        const [type, wrapped] = ['{ a: 1; }', '{\n    a: 1;\n}'];
        expect('a signature text passes at its path', !values(type, wrapped, 'node.signature').failed);
        expect('it fails at another path', values(type, wrapped, 'node.title').failed === 1);
        const location = { file: 'a.ts', start: 0, end: 1, line: 1, column: 1, endLine: 1, endColumn: 2 };
        const unlisted = values(location, reversed(location), 'node.location');
        expect('an unlisted order at a listed path fails', unlisted.fieldOrder.has('node.location') && unlisted.failed);

        const nothing = newTally();
        compareWritten('case', path.join(dir, 'none'), path.join(dir, 'none-either'), nothing, true);
        red('nothing written on both sides', nothing.failures, 'today wrote no review');

        const output = (result, faults = []) => {
            const tally = newTally();
            const base = { result: { code: 0, stdout: '', stderr: '' }, dirs: [[today, '{out}']] };
            compareOutput('case', base, { ...base, result: { ...base.result, ...result } }, tally);
            return [...faults, ...tally.failures];
        };
        red('another exit code', output({ code: 1 }), 'exit code');
        red('another message', output({ stderr: 'Error: other' }), 'stderr line 1');
        red('a wrong written size', output({ stderr: 'Written sizes: report: 1 bytes (0.00 MB).' }), 'on disk');

        red('an option no case passes', uncovered([['--repo']], undefined), '--structural-history');
        red('a refusal no case gives', uncovered([], []), 'Git ref options require --repo.');

        const answer = (status, headers, body) => ({ status, headers, body: Buffer.from(body), complete: true });
        const ok = answer(200, { allow: 'GET, HEAD' }, 'abc');
        expect('the same server answer passes', !differs(ok, ok));
        red('another header', [differs(ok, answer(200, {}, 'abc')) ?? ''], 'allow');
        const opened = answer(200, { ...ok.headers, 'access-control-allow-origin': '*' }, 'abc');
        red('a header only one server sends', [differs(ok, opened) ?? ''], 'access-control-allow-origin');
        red('another body', [differs(ok, answer(200, ok.headers, 'abd')) ?? ''], 'body');
        const changed = answer(409, {}, 'Comparison changed; reload the workspace');
        const cut = { status: 200, body: Buffer.from('ab'), complete: false };
        expect('a broken-off stream and a 409 pass', !changeFaults(ok.body, cut, changed).length);
        red(
            'a short stream ended cleanly',
            changeFaults(ok.body, { ...cut, complete: true }, changed),
            'ended cleanly',
        );
        red('old content after a change', changeFaults(ok.body, cut, ok), 'not 409');

        const call = { id: '1', fn: 'review/metadata.configurationPath', ok: true };
        const judged = (answers, functions = [call.fn]) => {
            const tally = newTally();
            judgeCalls([call], new Map(answers), functions, tally);
            return tally.failures;
        };
        expect('a right answer passes', !judged([['1', { ok: true }]]).length);
        red('a wrong answer', judged([['1', { ok: false }]]), 'Rust false');
        red('a missing Rust function', judged([['1', { missing: 'not ported' }]]), 'missing (1 calls)');
        red('a function no test calls', judged([['1', { ok: true }]], ['other']), 'other: no test calls it');

        const ruled = { 'listed 1': ['a-test', 1, 'no Rust answer: not ported', 'why'] };
        const judgedUnread = (name, ran, { missing = 'not ported', repeats = [] } = {}) => {
            const tally = newTally();
            const calls = [{ ...call, name, test: 'a-test' }, { ...call, id: '2' }, ...repeats];
            const answers = new Map([
                ['1', { missing }],
                ['2', { ok: true }],
            ]);
            judgeCalls(calls, answers, [call.fn], tally, { ran, ruled });
            return tally.failures;
        };
        expect('a ruled uncompared call passes', !judgedUnread('listed 1', new Set(['a-test'])).length);
        red(
            'an uncompared call that is not ruled',
            judgedUnread('other 2', new Set()),
            'not ruled: other 2, from tests/a-test.test.cjs: no Rust answer: not ported',
        );
        const other = judgedUnread('listed 1', new Set(), { missing: 'other' });
        red('a ruled call left out for another reason', other, 'ruled for another reason: listed 1');
        const twice = judgedUnread('listed 1', new Set(), { repeats: [{ repeat: 'listed 1', times: 1 }] });
        red('a ruled name with another number of calls', twice, 'ruled for 1 calls, found 2: listed 1');
        const none = newTally();
        judgeCalls([{ ...call, name: 'listed 1' }], new Map(), [call.fn], none, { ruled });
        red('a function without one compared call', none.failures, 'not one of its calls was compared');
        const unfound = newTally();
        judgeCalls([], new Map(), [], unfound, { ran: new Set(['a-test']), ruled });
        red('a ruled name not found although its test ran', unfound.failures, 'ruled but not found: listed 1');
        const notRun = newTally();
        judgeCalls([], new Map(), [], notRun, { ran: new Set(), ruled });
        expect('a ruled name whose test did not run passes', !notRun.failures.length);

        const named = (elapsedMs, stringLimit) => {
            const data = { review: { base: { metrics: { elapsedMs } }, head: { metrics: {} } } };
            return steadyName('f', [data, { stringLimit }, `${os.tmpdir()}/x-${elapsedMs}/tree`]);
        };
        expect('calls that differ in left-out fields share a name', named(1, 5) === named(2, 5));
        expect('calls that differ in a kept field get different names', named(1, 5) !== named(1, 6));
        const long = (last) => steadyName('f', [`${'x'.repeat(2 ** 21)}${last}`]);
        expect('long strings that differ in one character get different names', long('a') !== long('b'));

        const report = 'review/stored.writeReviewReport';
        const digest = (ok, sameFiles) => {
            const tally = newTally();
            const written = { id: '1', fn: report, ok: { digest: 'a', jsonChars: 1 } };
            judgeCalls([written], new Map([['1', { ok }]]), [report], tally, { sameFiles });
            return tally.failures;
        };
        expect('another digest of files that agree passes', !digest({ digest: 'b', jsonChars: 1 }, () => true).length);
        red(
            'another digest of files that differ',
            digest({ digest: 'b', jsonChars: 1 }, () => false),
            '.digest',
        );
        red(
            'another size beside another digest',
            digest({ digest: 'b', jsonChars: 2 }, () => true),
            '.jsonChars',
        );

        const partitioned = (family) => {
            const location = { file: 'a.ts', line: 1, endLine: 1, column: 1, endColumn: 2, start: 0, end: 1 };
            const turned = { file: 'a.ts', start: 0, end: 1, line: 1, column: 1, endLine: 1, endColumn: 2 };
            const record = (at) => ({ folders: [['', [{ f: family, v: { evidence: [at] } }]]] });
            const tally = newTally();
            compareValues(record(location), record(turned), 'partition', 'call', { tally, delta: 0 });
            return tally;
        };
        expect('a listed order in a partition record passes', !partitioned('edge').failed);
        expect('the same order under another family fails', partitioned('artifact').failed > 0);

        // A case whose input is missing is refused by both programs alike, which is not the refusal it names.
        const absent = { result: { code: 1, stdout: '', stderr: "ENOENT: no such file, open 'input'" }, dirs: [] };
        const refusal = newTally();
        judgeRefusal('case', 'maxFiles must be a positive integer', absent, absent, refusal);
        red('a refusal case whose input is missing on both sides', refusal.failures, 'for another reason');
        expect('it is not counted as refused', !refusal.refused);
        const intended = newTally();
        judgeRefusal('case', 'ENOENT', absent, absent, intended);
        expect('the intended refusal is counted', intended.refused === 1 && !intended.failed);

        const counted = newTally();
        judgeCalls([{ fn: call.fn, tooLarge: 9e6 }], new Map(), [call.fn], counted);
        expect('a skipped call is counted as not compared', counted.notCompared.length === 1 && !counted.compared);

        const script = path.join(ROOT, 'dist/cli/review.js');
        expect('the shim replaces the command', replaced(process.execPath, [script], 'bin', () => {})?.[0] === 'bin');
        red(
            'a test file the shim never reached',
            [shimFault('x', 'left on Node\treview\n', 0) ?? ''],
            'no run reached',
        );

        const root = path.join(dir, 'root');
        fs.mkdirSync(path.join(root, 'src'), { recursive: true });
        fs.mkdirSync(path.join(root, 'built'));
        fs.symlinkSync(path.join(root, 'built'), path.join(root, 'dist'));
        red('a dist that is a link', [staleDist(root) ?? ''], 'is a link');
        fs.rmSync(path.join(root, 'dist'));
        fs.mkdirSync(path.join(root, 'dist'));
        fs.writeFileSync(path.join(root, 'dist/a.js'), '');
        fs.utimesSync(path.join(root, 'dist/a.js'), 1, 1);
        fs.writeFileSync(path.join(root, 'src/a.ts'), '');
        red('a dist older than src', [staleDist(root) ?? ''], 'older than src');
        fs.mkdirSync(path.join(root, 'crates'));
        fs.writeFileSync(path.join(root, 'crates/lib.rs'), '');
        red(
            'a binary older than the crates',
            [staleBinary(path.join(root, 'dist/a.js'), root) ?? ''],
            'older than the crates',
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log(`${checks - broken} of ${checks} self-test checks right`);
    return broken ? 1 : 0;
}

module.exports = { selfTest };
