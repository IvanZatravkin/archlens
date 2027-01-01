'use strict';
/**
 * Whether two written reviews say the same thing: today's (`today`) and the Rust one (`rust`).
 *
 * Accepted differences are counted in the tally and nothing else passes:
 *   - key order inside an object: rust-review-cases/key-order.json names, for a path, the pairs of keys that
 *     TypeScript itself writes both ways round for that type of object; any other pair has TypeScript's only order
 *   - signature texts, as scripts/rust-signature-check.cjs reads them, only at SIGNATURE_PATHS
 *   - the value of metrics.elapsedMs, a whole number on both sides
 *   - digests between the programs, each checked against its own files by today's reader
 *   - with `openDefects`, for two programs' reviews of one input: the values of semantic fingerprints, which each
 *     engine computes its own way. Which of them are equal has to agree over the whole review, both sides together,
 *     in both directions; the only exceptions are the listed violations, and each of those has to occur.
 * With `strict`, for a review and its rewrite by the same writer, the files must be identical.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { compareEngineSignatures, writtenOutPattern, KINDS } = require('./rust-signature-check.cjs');

const KEY_ORDER = new Map(
    Object.entries(require('./rust-review-cases/key-order.json')).map(([at, pairs]) => [
        at,
        new Set(pairs.flatMap(([a, b]) => [`${a},${b}`, `${b},${a}`])),
    ]),
);
const SIGNATURE_PATHS = [
    /^node(\.before|\.after)?\.signature$/,
    /^fileDelta\.(before|after)\.exports\.\*$/,
    /^repository\.changeFlows\.observations\..*\.(beforeSignature|afterSignature)$/,
    /^repository\.changeFlows\..*\.symbol\.signature$/,
];
/** Not `review.fingerprint`, which both programs take from the sources and the configuration. */
const HASH_PATHS = [
    /^node(\.before|\.after)?\.fingerprint$/,
    /^edge(\.before|\.after)?\.occurrences\[\]\.fingerprint$/,
    /^fileDelta(\.before|\.after)?\.semanticHash$/,
];
const HASH = /^[0-9a-f]+$/;
/** The SHA-256 of the empty text. */
const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ELAPSED = /^repository\.review\.(base|head)\.metrics\.elapsedMs$/;
/** Objects keyed by a name, whose keys are data and so are one `*` in a path. */
const MAPS = /(\.exports|\.fields|\.functions|\.sources\.(base|head))$/;
const SAMPLES = 3;
const SHOWN = 30;

/** Paths of the composed review, as its page embeds it, to the paths of the stored records. */
const RECORDS = [
    [/^repository\.review\.(node|edge)s\[\]$/, (m) => m[1]],
    [/^repository\.review\.files\[\]$/, () => 'fileDelta'],
    [/^repository\.review\.findings\[\]$/, () => 'finding'],
    [/^repository\.review\.unknowns\.(base|head)\[\]$/, () => 'unknown'],
    [/^repository\.artifacts\[\]$/, () => 'artifact'],
    [/^repository\.decisions\.(base|head)\.functions\.\*$/, () => 'decisionFunction'],
    [/^repository\.decisions\.(base|head)\.calls\[\]$/, () => 'decisionCall'],
    [/^repository\.execution\.(base|head)\.(\w+)\[\]$/, (m) => `execution.${m[2]}`],
    [/^repository\.rust\.(base|head)\.(crate|edge|module|use)s\[\]$/, (m) => `rust.${m[2]}`],
    [/^repository\.history$/, () => 'history'],
];
function child(at, key, inArray) {
    // folder.json is compared from the empty path, so that its `repository` has the paths of the page's.
    const next = inArray ? `${at}[]` : MAPS.test(at) ? `${at}.*` : at ? `${at}.${key}` : key;
    for (const [pattern, name] of RECORDS) {
        const found = pattern.exec(next);
        if (found) return name(found);
    }
    return next;
}
const PARTITIONED = 'partition.folders[][][]';
/** An expression nests to any depth; its place on the list is the outermost one. */
const listed = (at) => at.replace(/(\.operands\[\]|\.fields\.\*)+/g, '');

function newTally() {
    const [keyOrder, fieldOrder, signatures] = [new Map(), new Map(), new Map()];
    return {
        keyOrder,
        fieldOrder,
        signatures,
        elapsedMs: 0,
        hashValues: 0,
        openDefects: 0,
        commentRows: 0,
        padded: 0,
        namedOut: 0,
        failures: [],
        failed: 0,
        records: 0,
        compared: 0,
        refused: 0,
        notCompared: [],
    };
}
function fail(tally, message) {
    tally.failed++;
    if (tally.failures.length < SHOWN || message.startsWith('list ')) tally.failures.push(message);
}
function count(map, key, sample) {
    let entry = map.get(key);
    if (!entry) map.set(key, (entry = { count: 0, samples: [] }));
    entry.count++;
    if (entry.samples.length < SAMPLES) entry.samples.push(sample);
}
const short = (value) => String(JSON.stringify(value)).slice(0, 160);
const written = (value) => Buffer.byteLength(JSON.stringify(value));
const isObject = (value) => value !== null && typeof value === 'object';

/** Whether every pair of keys that the two objects hold in opposite order may be either way round at this place. */
function turnable(ours, theirs, at) {
    const pairs = KEY_ORDER.get(at);
    const place = new Map(theirs.map((key, i) => [key, i]));
    return ours.every((a, i) => ours.slice(i + 1).every((b) => place.get(a) < place.get(b) || pairs?.has(`${a},${b}`)));
}

/** For each program, each hash: the hashes the other one has in its place, and the rows where. */
const newHashes = (commentRows) => ({
    today: new Map(),
    rust: new Map(),
    comment: new Map(commentRows.map((row) => [row, false])),
});
function pairHashes(hashes, today, rust, row) {
    for (const [side, mine, other] of [
        ['today', today, rust],
        ['rust', rust, today],
    ]) {
        let others = hashes[side].get(mine);
        if (!others) hashes[side].set(mine, (others = new Map()));
        let rows = others.get(other);
        if (!rows) others.set(other, (rows = new Set()));
        rows.add(row);
    }
}

/**
 * Fails every hash with two counterparts, unless `openDefects` lists its rows: one hash of today's that is several in
 * Rust, over exactly those rows. A listed violation that does not occur fails too, and so does a listed comment row
 * that does not.
 *
 * A comment row is one that stands on a type inside a comment: today hashes it as the empty text, Rust hashes the
 * text. Such a row takes no part in the pairing.
 */
function judgeHashes(hashes, openDefects, tally) {
    const open = new Set(openDefects.map((rows) => JSON.stringify([...rows].sort())));
    for (const [side, one, two] of [
        ['today', 'today', 'Rust'],
        ['rust', 'Rust', 'today'],
    ])
        for (const [hash, others] of hashes[side]) {
            if (others.size < 2) continue;
            const rows = [...new Set([...others.values()].flatMap((set) => [...set]))].sort();
            if (side === 'today' && open.delete(JSON.stringify(rows))) tally.openDefects++;
            else fail(tally, `hash ${hash} of ${one} is ${others.size} hashes in ${two}: ${JSON.stringify(rows)}`);
        }
    for (const rows of open) fail(tally, `listed open defect no longer occurs: ${rows}`);
    for (const [row, seen] of hashes.comment)
        if (seen) tally.commentRows++;
        else fail(tally, `listed comment row is missing: ${JSON.stringify(row)}`);
}

/**
 * `where` names the place for a person. `context.strict` accepts nothing; `context.delta` collects by how many bytes
 * the accepted differences make the Rust text longer.
 */
function compareValues(today, rust, at, where, context) {
    const { tally, strict } = context;
    if (!isObject(today) || !isObject(rust)) {
        if (!strict && ELAPSED.test(at) && [today, rust].every((n) => Number.isSafeInteger(n) && n >= 0)) {
            if (today !== rust) tally.elapsedMs++;
            context.delta += written(rust) - written(today);
        } else if (today !== rust) {
            const signature =
                !strict &&
                !context.pairsOnly &&
                typeof today === 'string' &&
                typeof rust === 'string' &&
                SIGNATURE_PATHS.some((p) => p.test(at));
            const verdict = signature ? compareEngineSignatures(today, rust, context.writtenOut) : {};
            const undeclared = verdict.kind?.startsWith(KINDS.padded) && !context.padded;
            if (verdict.kind && !undeclared) {
                if (verdict.kind.startsWith(KINDS.padded)) tally.padded++;
                if (verdict.kind.endsWith(' written out')) tally.namedOut++;
                count(tally.signatures, `${at}: ${verdict.kind}`, `${short(today)} / ${short(rust)}`);
                context.delta += written(rust) - written(today);
            } else {
                const why = undeclared
                    ? ` (${verdict.kind}, which the case does not declare)`
                    : verdict.difference
                      ? ` (${verdict.difference})`
                      : '';
                fail(tally, `${where}: today ${short(today)}, Rust ${short(rust)}${why}`);
            }
        }
        return;
    }
    if (Array.isArray(today) !== Array.isArray(rust)) {
        fail(tally, `${where}: today ${short(today)}, Rust ${short(rust)}`);
        return;
    }
    if (Array.isArray(today)) {
        if (today.length !== rust.length) fail(tally, `${where}: today ${today.length} items, Rust ${rust.length}`);
        for (let i = 0; i < Math.min(today.length, rust.length); i++)
            compareValues(today[i], rust[i], child(at, i, true), `${where}[${i}]`, context);
        return;
    }
    // A record of `partitionReview` is the stored record, and takes the pairs of the family it names itself.
    if (at === PARTITIONED && typeof today.f === 'string' && today.f === rust.f) {
        const shell = (record) => ({ ...record, v: null });
        compareValues(shell(today), shell(rust), `${at}.record`, where, context);
        if (Object.keys(today).join() !== Object.keys(rust).join())
            fail(tally, `${where}: record keys today ${Object.keys(today).join()}, Rust ${Object.keys(rust).join()}`);
        compareValues(today.v, rust.v, today.f, `${where}.v`, { ...context, pairsOnly: true });
        return;
    }
    const [ours, theirs] = [Object.keys(today), Object.keys(rust)];
    const missing = ours.filter((k) => !Object.hasOwn(rust, k));
    const added = theirs.filter((k) => !Object.hasOwn(today, k));
    if (missing.length || added.length)
        fail(tally, `${where}: Rust misses [${missing.join()}] and adds [${added.join()}]`);
    else if (ours.some((k, i) => k !== theirs[i])) {
        const sample = `${ours.join()} / ${theirs.join()}`;
        if (!strict && !MAPS.test(at) && turnable(ours, theirs, listed(at))) count(tally.keyOrder, listed(at), sample);
        else if (MAPS.test(at)) fail(tally, `${where}: order of the names at ${listed(at)}: today / Rust ${sample}`);
        else {
            // Counted by path, so that the report names every type whose fields have to move, not only the first.
            count(tally.fieldOrder, listed(at), sample);
            tally.failed++;
        }
    }
    // The row a hash belongs to: the nearest object that says which node, edge or file it is.
    const outer = context.row;
    context.row = today.id ?? today.path ?? outer;
    for (const key of ours) {
        if (!Object.hasOwn(rust, key)) continue;
        const [a, b, next] = [today[key], rust[key], child(at, key, false)];
        const hashes = context.hashes && HASH_PATHS.some((p) => p.test(next));
        const strings = typeof a === 'string' && typeof b === 'string';
        if (hashes && strings && HASH.test(a) && HASH.test(b) && a.length === b.length) {
            const comment = context.hashes.comment.get(context.row);
            if (comment === undefined) {
                pairHashes(context.hashes, a, b, context.row);
                if (a !== b) tally.hashValues++;
            } else if (a === EMPTY_HASH && b !== EMPTY_HASH) context.hashes.comment.set(context.row, true);
            else
                fail(
                    tally,
                    `${where}.${key}: listed comment row ${JSON.stringify(context.row)}: today ${a}, Rust ${b}`,
                );
        } else compareValues(a, b, next, `${where}.${key}`, context);
    }
    context.row = outer;
}

/** The lines of a file of any size; `complete` is false for a last line without its newline. */
function* lines(file) {
    const fd = fs.openSync(file, 'r');
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(1 << 22);
    let rest = '';
    try {
        for (let n = fs.readSync(fd, buffer); n > 0; n = fs.readSync(fd, buffer)) {
            const parts = (rest + decoder.write(buffer.subarray(0, n))).split('\n');
            rest = parts.pop();
            for (const text of parts) yield { text, complete: true };
        }
    } finally {
        fs.closeSync(fd);
    }
    rest += decoder.end();
    if (rest) yield { text: rest, complete: false };
}

/**
 * The lists of edges and links, whose items come from different sources and are stored apart by folder. Only the
 * record index `i` says their order, so it is restored across the whole review.
 */
const LINK_LISTS = new Set(['edge', 'rust.edge']);
function place(lists, { f, s, i, v }, side) {
    if (!LINK_LISTS.has(f)) return;
    const name = s ? `${f} (${s})` : f;
    if (!lists.has(name)) lists.set(name, [[], []]);
    lists.get(name)[side][i] = JSON.stringify([v.id, v.source, v.target, v.from, v.to, v.kind, v.anchor]);
}
function compareLists(lists, tally) {
    for (const [name, [today, rust]] of lists) {
        const length = Math.max(today.length, rust.length);
        let i = 0;
        while (i < length && today[i] === rust[i]) i++;
        if (i < length)
            fail(tally, `list ${name}: order first differs at position ${i}: today ${today[i]}, Rust ${rust[i]}`);
    }
}

/** A stored line or one line of `/api/records`. */
function compareRecord(today, rust, where, context) {
    context.tally.records++;
    const [a, b] = [JSON.parse(today), JSON.parse(rust)];
    // The record itself: family, side, key, position. Its order is never accepted.
    if (context.lists) [a, b].forEach((record, side) => place(context.lists, record, side));
    const [head, other] = [a, b].map((r) => JSON.stringify([Object.keys(r), r.f, r.s, r.k, r.i]));
    if (head !== other) fail(context.tally, `${where}: record today ${head}, Rust ${other}`);
    else compareValues(a.v, b.v, a.f, `${where} ${a.f}#${a.i}`, context);
}

function compareLines(todayFile, rustFile, where, context) {
    const [ours, theirs] = [lines(todayFile), lines(rustFile)];
    for (let number = 1; ; number++) {
        const [a, b] = [ours.next(), theirs.next()];
        if (a.done && b.done) return;
        if (a.done || b.done) {
            fail(context.tally, `${where}: ${a.done ? 'today' : 'Rust'} ends before line ${number}`);
            return;
        }
        if (a.value.complete !== b.value.complete) fail(context.tally, `${where}:${number}: final newline differs`);
        compareRecord(a.value.text, b.value.text, `${where}:${number}`, context);
    }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** `folder.json`; its digests depend on the program's own bytes, and only their presence is compared. */
function compareManifest(todayFile, rustFile, where, context) {
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    const [a, b] = [read(todayFile), read(rustFile)];
    if (!context.strict)
        for (const manifest of [a, b]) {
            for (const key of ['digest', 'history']) if (typeof manifest[key] === 'string') manifest[key] = 'digest';
            for (const c of manifest.children ?? []) c.digest = 'digest';
        }
    compareValues(a, b, '', where, context);
}

/** Every file and folder under `dir`, as sorted relative paths; folders end in `/`. */
function tree(dir, prefix = '') {
    return fs
        .readdirSync(path.join(dir, prefix), { withFileTypes: true })
        .flatMap((e) =>
            e.isDirectory()
                ? [`${prefix}${e.name}/`, ...tree(dir, `${prefix}${e.name}/`)]
                : [e.isFile() ? prefix + e.name : `${prefix}${e.name} (not a file)`],
        )
        .sort();
}

const DATA_OPEN = '<script type="application/json" id="review-data" data-encoding="';
const DATA_CLOSE = '</script><script type="application/json" id="report-identity">';
const UNESCAPED = /[<>&\u2028\u2029]/;

function splitPage(file) {
    const html = fs.readFileSync(file, 'utf8');
    const open = html.indexOf(DATA_OPEN);
    const start = html.indexOf('">', open + DATA_OPEN.length) + 2;
    // The last one: data that fails to escape a closing tag must stay inside the data.
    const end = html.lastIndexOf(DATA_CLOSE);
    if (open < 0 || end < start) throw new Error(`${file} is not a review page`);
    return {
        before: html.slice(0, start),
        encoding: html.slice(open + DATA_OPEN.length, start - 2),
        data: html.slice(start, end),
        after: html.slice(end),
    };
}

/** The page: the same text around the data, the same data, and its own digest in the identity. */
function comparePage(todayDir, rustDir, context) {
    const { tally } = context;
    const pages = [todayDir, rustDir].map((dir, side) => {
        const who = ['today', 'Rust'][side];
        const page = splitPage(path.join(dir, 'review.html'));
        const identity = /("report-identity">\{"model":")([0-9a-f]*)(")/.exec(page.after);
        const own = sha256(fs.readFileSync(path.join(dir, 'report/folder.json')));
        if (identity?.[2] !== own)
            fail(tally, `review.html (${who}): model ${identity?.[2]} is not its report's digest ${own}`);
        page.after = page.after.replace(/("report-identity">\{"model":")[0-9a-f]*(")/, '$1MODEL$2');
        if (UNESCAPED.test(page.data)) fail(tally, `review.html (${who}): unescaped character in the embedded data`);
        let json = page.data;
        if (page.encoding === 'gzip') {
            json = zlib.gunzipSync(Buffer.from(JSON.parse(json), 'base64')).toString('utf8');
            if (UNESCAPED.test(json)) fail(tally, `review.html (${who}): unescaped character in the compressed data`);
        }
        return { ...page, json };
    });
    const [a, b] = pages;
    for (const part of ['before', 'encoding', 'after'])
        if (a[part] !== b[part]) {
            let i = 0;
            while (a[part][i] === b[part][i]) i++;
            const near = (text) => JSON.stringify(text.slice(Math.max(0, i - 40), i + 80));
            fail(tally, `review.html ${part}: today ${near(a[part])}, Rust ${near(b[part])}`);
        }
    // The page repeats the records' differences; they are checked again but counted once.
    const again = {
        tally: newTally(),
        strict: context.strict,
        delta: 0,
        hashes: context.hashes,
        writtenOut: context.writtenOut,
        padded: context.padded,
    };
    compareValues(JSON.parse(a.json), JSON.parse(b.json), 'repository', 'review.html data', again);
    tally.failed += again.tally.failed;
    for (const [at, entry] of again.tally.fieldOrder) if (!tally.fieldOrder.has(at)) tally.fieldOrder.set(at, entry);
    tally.failures.push(...again.tally.failures.slice(0, SHOWN - tally.failures.length));
}

/**
 * Compare two `--out` directories into `tally`, and return it.
 *
 * `openDefects` and `commentRows` are for two programs' reviews of one input (`judgeHashes`). `writtenOut` names a
 * type alias that Rust may write out, and `padded` says that the input has destructured parameters whose types
 * Rust pads. Both are differences to be met: a review with none of a named one fails.
 */
function compareReviews(today, rust, options = {}) {
    const { tally = newTally(), strict = false, openDefects, commentRows = [] } = options;
    const hashes = openDefects && !strict ? newHashes(commentRows) : undefined;
    for (const [who, dir] of [
        ['today', today],
        ['Rust', rust],
    ])
        if (!fs.existsSync(path.join(dir, 'report/folder.json'))) {
            fail(tally, `${who} review is missing: ${dir} holds no report/folder.json`);
            return tally;
        }
    const [ours, theirs] = [tree(today), tree(rust)];
    const [mine, yours] = [new Set(ours), new Set(theirs)];
    for (const name of ours) if (!yours.has(name)) fail(tally, `Rust did not write ${name}`);
    for (const name of theirs) if (!mine.has(name)) fail(tally, `Rust wrote ${name}, today's does not`);
    const writtenOut = options.writtenOut && declared(today, options.writtenOut);
    if (options.writtenOut && !writtenOut) fail(tally, `today's review has no declaration of ${options.writtenOut}`);
    const { padded, namedOut } = tally;
    const lists = new Map();
    for (const name of ours.filter((n) => yours.has(n) && !n.endsWith('/'))) {
        const [a, b] = [path.join(today, name), path.join(rust, name)];
        const context = { tally, strict, lists, hashes, writtenOut, padded: options.padded, delta: 0 };
        if (name === 'review.html') {
            comparePage(today, rust, context);
            continue;
        }
        const before = tally.failed;
        if (name.endsWith('/items.ndjson')) compareLines(a, b, name, context);
        else if (name.endsWith('/folder.json')) compareManifest(a, b, name, context);
        else if (name === 'history.json')
            compareValues(
                JSON.parse(fs.readFileSync(a, 'utf8')),
                JSON.parse(fs.readFileSync(b, 'utf8')),
                'history',
                name,
                context,
            );
        else fail(tally, `Unexpected file ${name}: nothing compares it`);
        // What value equality hides, such as another spelling of a number or an escape, changes the length.
        const [size, other] = [fs.statSync(a).size, fs.statSync(b).size];
        if (tally.failed === before && other - size !== context.delta)
            fail(tally, `${name}: Rust is ${other} bytes, expected ${size + context.delta} (today ${size})`);
        if (strict && tally.failed === before && !fs.readFileSync(a).equals(fs.readFileSync(b)))
            fail(tally, `${name}: not identical`);
    }
    if (hashes) judgeHashes(hashes, openDefects, tally);
    if (options.padded && tally.padded === padded) fail(tally, `no ${KINDS.padded} were met`);
    if (writtenOut && tally.namedOut === namedOut)
        fail(tally, `no signature with ${options.writtenOut} written out was met`);
    if (!strict) readBack(today, rust, tally);
    // First in the report: a swap also fails line by line, which does not name the list.
    const found = tally.failures.length;
    compareLists(lists, tally);
    tally.failures.unshift(...tally.failures.splice(found));
    return tally;
}

/** The pattern of the type alias `name`, from the declaration that today's review records. */
function declared(today, name) {
    const marker = `"signature":"export type ${name} = `;
    for (const file of tree(today).filter((n) => n.endsWith('/items.ndjson')))
        for (const { text } of lines(path.join(today, file)))
            if (text.includes(marker)) {
                const { v } = JSON.parse(text);
                const found = writtenOutPattern(name, v.signature ?? v.after?.signature);
                if (found) return found;
            }
    return undefined;
}

/** Every digest is masked above, so today's reader has to take each folder, which checks each against its files. */
function readBack(today, rust, tally) {
    const { readReviewReport } = require(path.join(__dirname, '../dist/review/stored'));
    for (const [who, dir] of [
        ['today', today],
        ['Rust', rust],
    ])
        try {
            readReviewReport(dir);
        } catch (error) {
            fail(tally, `${who} review: today's reader refuses it: ${error.message}`);
        }
}

/** Every accepted class is printed, also with a count of zero, so a run says what it let through. */
/** Something asked for that no comparison covered, named with the reason. */
function skipped(tally, name, why) {
    tally.notCompared.push(`${name}: ${why}`);
}

function printTally(tally, say = console.log) {
    for (const [name, map] of [
        ['key order', tally.keyOrder],
        ['signature text', tally.signatures],
    ]) {
        const total = [...map.values()].reduce((n, e) => n + e.count, 0);
        say(`accepted, ${name}: ${total}`);
        for (const [key, entry] of [...map].sort(([a], [b]) => (a < b ? -1 : 1))) {
            say(`  ${entry.count}  ${key}`);
            for (const sample of entry.samples) say(`      e.g. today / Rust: ${sample}`);
        }
    }
    say(`accepted, elapsedMs values: ${tally.elapsedMs}`);
    say(`accepted, hash values: ${tally.hashValues}; listed open defects seen: ${tally.openDefects}`);
    say(`accepted, listed comment rows: ${tally.commentRows}`);
    say(`field order differs from TypeScript's only order: ${tally.fieldOrder.size} paths`);
    for (const [at, entry] of [...tally.fieldOrder].sort(([a], [b]) => (a < b ? -1 : 1)))
        say(`  FAIL ${at} (${entry.count} objects): today / Rust: ${entry.samples[0]}`);
    say(`records compared: ${tally.records}`);
    say(`compared with real output: ${tally.compared}`);
    say(`refused as intended: ${tally.refused}`);
    say(`not compared: ${tally.notCompared.length}`);
    const reasons = new Map();
    for (const line of tally.notCompared) reasons.set(line, (reasons.get(line) ?? 0) + 1);
    for (const [line, n] of reasons) say(`  ${n > 1 ? `${n} times, ` : ''}${line}`);
    say(tally.failed ? `FAIL: ${tally.failed} differences` : 'PASS');
    for (const failure of tally.failures) say(`  ${failure}`);
    if (tally.failed > tally.failures.length) say(`  … and ${tally.failed - tally.failures.length} more`);
}

module.exports = {
    compareReviews,
    compareRecord,
    compareValues,
    printTally,
    newTally,
    fail,
    skipped,
    tree,
    child,
    listed,
    MAPS,
};
