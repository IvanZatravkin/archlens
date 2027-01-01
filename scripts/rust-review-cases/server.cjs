'use strict';
/**
 * The same requests to today's `serve` and to the Rust one, on the same saved review, and what a client gets when
 * the report changes while it is being served.
 */
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const { ROOT, BINARY, commandOf, start, run, used } = require('../rust-review-run.cjs');
const { fail, skipped } = require('../rust-review-compare.cjs');
const { says } = require('../rust-review-commands.cjs');

/** How the transport frames an answer, and when; every other header on either side is compared. */
const FRAMING = ['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length'];
const CHANGED = 'Comparison changed; reload the workspace';

/** The refusals of today's server, as status and body. */
const NOT_FOUND = [404, 'Not found'];
const STALE = [409, CHANGED];
const SELECTION = [400, 'Invalid source selection'];
const UNCAPTURED = [404, 'Source not captured'];
const UNDECLARED = [404, 'Unknown declaration'];
const READ_ONLY = [405, 'Read-only server'];
const HOST = [403, 'Invalid local Host'];
const ORIGIN = [403, 'Cross-origin access rejected'];

/** One request, read to the end. `complete` is false when the connection ended before the answer did. */
function request(port, { method = 'GET', path: target, headers = {} }, onData) {
    return new Promise((resolve) => {
        const chunks = [];
        const call = http.request({ host: '127.0.0.1', port, method, path: target, headers, agent: false }, (res) => {
            const done = () =>
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks),
                    complete: res.complete,
                });
            res.on('data', (chunk) => {
                chunks.push(chunk);
                onData?.(res, chunks.length);
            });
            res.on('end', done);
            res.on('aborted', done);
            res.on('error', done);
        });
        call.setTimeout(30_000, () => call.destroy(new Error('no answer in 30 s')));
        call.on('error', (error) => resolve({ error: error.message, complete: false, body: Buffer.concat(chunks) }));
        call.end();
    });
}

/** Starts a `serve` and waits for the address it prints. */
async function serve(side, report, { cwd, command = commandOf[side]('serve'), env } = {}) {
    const serverEnv = side === 'today' ? { ...env, ARCHLENS_ENGINE: 'typescript' } : env;
    const server = start([...command, '--report', report, '--port', '0'], { cwd, env: serverEnv });
    let ended;
    server.done.then((result) => (ended = result));
    const deadline = Date.now() + 600_000;
    for (;;) {
        const port = /Local workspace: http:\/\/127\.0\.0\.1:(\d+)\//.exec(server.output())?.[1];
        if (port) return { ...server, port: Number(port) };
        if (ended) throw new Error(`${side} serve ended with ${ended.code}: ${ended.stderr.trim()}`);
        if (Date.now() > deadline) {
            server.child.kill('SIGKILL');
            throw new Error(`${side} serve printed no address`);
        }
        await new Promise((r) => setTimeout(r, 20));
    }
}

const stop = async (server, signal = 'SIGINT') => {
    server.child.kill(signal);
    const result = await server.done;
    return { ...result, stdout: result.stdout.replace(/:\d+\//, ':{port}/') };
};

/** The requests, given the facts of the saved review they are about; `refuses` is how today turns one down. */
function requests({ digest, fingerprint, ids, nodes, files, port }) {
    const host = `127.0.0.1:${port}`;
    const auth = { 'x-archlens-review-digest': digest };
    const bound = `fingerprint=${encodeURIComponent(fingerprint)}`;
    const api = (target, extra = {}) => ({ path: target, headers: auth, ...extra });
    const no = (refuses, request) => ({ ...request, refuses });
    const source = (side, file) => `/api/source?side=${side}&file=${file}&${bound}`;
    // A flow is answered for a declaration among the review's nodes only.
    const flow = (id, extra) => {
        const request = api(`/api/flow?id=${encodeURIComponent(id)}&${bound}`, extra);
        return nodes.has(id) ? request : no(UNDECLARED, request);
    };
    const list = [
        { path: '/' },
        { path: '/', method: 'HEAD' },
        no(NOT_FOUND, { path: '/?x=1' }),
        { path: '/?' },
        no(NOT_FOUND, { path: '/arbitrary.txt' }),
        no([414, 'URL too long'], { path: `/${'a'.repeat(8192)}` }),
        no([400, 'Malformed URL'], { path: '//[' }),
        no(NOT_FOUND, api('//host/api')),
        no(NOT_FOUND, api(`/api/nothing?${bound}`)),
        api(`/api/records?${bound}`),
        api(`/api/records?${bound}`, { method: 'HEAD' }),
        no(STALE, api('/api/records?fingerprint=stale')),
        no(STALE, { path: `/api/records?${bound}` }),
        no(STALE, { path: `/api/records?${bound}`, headers: { 'x-archlens-review-digest': 'stale' } }),
        no(SELECTION, api(source('other', 'a.ts'))),
        no(SELECTION, api(`/api/source?side=head&${bound}`)),
        no(UNCAPTURED, api(source('head', 'not-captured'))),
        no(UNCAPTURED, api(source('head', '..%2F..%2Fetc%2Fpasswd'))),
        no(UNCAPTURED, api(source('head', '%'))),
        no(UNCAPTURED, api(source('head', '%C3%A9+%E2%9C%93'))),
        no(UNDECLARED, api(`/api/flow?${bound}`)),
        no(UNDECLARED, api(`/api/flow?id=unknown&${bound}`)),
        ...files.flatMap(([side, file]) => [
            api(source(side, encodeURIComponent(file))),
            api(source(side, encodeURIComponent(file)), { method: 'HEAD' }),
        ]),
        ...ids.flatMap((id) => [flow(id), flow(id, { method: 'HEAD' })]),
        ...['POST', 'PUT', 'DELETE', 'OPTIONS'].map((method) => no(READ_ONLY, { path: '/', method })),
        no(HOST, { path: '/', headers: { host: 'attacker.example' } }),
        no(HOST, { path: '/', method: 'POST', headers: { host: 'attacker.example' } }),
        no(ORIGIN, { path: '/', headers: { origin: 'http://other.example' } }),
        { path: '/', headers: { origin: `http://${host}` } },
        // Node joins the two, so the own origin in front admits nothing.
        no(ORIGIN, { path: '/', headers: { origin: [`http://${host}`, 'http://other.example'] } }),
        no(ORIGIN, { path: '/', headers: { 'sec-fetch-site': 'cross-site' } }),
        { path: '/', headers: { 'sec-fetch-site': 'same-origin' } },
    ];
    return list.map((r) => ({ ...r, headers: { host, ...r.headers } }));
}

/** What the saved review holds, read without either program. */
function facts(report) {
    const top = fs.readFileSync(path.join(report, 'report/folder.json'));
    const fingerprint = JSON.parse(top).repository.review.fingerprint;
    const ids = [];
    const nodes = new Set();
    const files = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.isDirectory()) walk(path.join(dir, e.name));
            else if (e.name === 'items.ndjson')
                for (const line of fs.readFileSync(path.join(dir, e.name), 'utf8').split('\n').filter(Boolean)) {
                    const { f, s, k, v } = JSON.parse(line);
                    if (f === 'decisionFunction') ids.push(k);
                    else if (f === 'node') nodes.add(v.id);
                    else if (f === 'source') files.push([s, k]);
                }
        }
    };
    walk(path.join(report, 'report'));
    return {
        digest: createHash('sha256').update(top).digest('hex'),
        fingerprint,
        nodes,
        ids: ids.sort(),
        files: files.sort(),
    };
}

/** The page's embedded data may be compressed, and two encoders write different bytes. */
function body(answer) {
    const text = answer.body.toString('utf8');
    return text.replace(/(id="review-data" data-encoding="gzip">")([A-Za-z0-9+/=]+)"/, (_, open, data) => {
        return `${open}${zlib.gunzipSync(Buffer.from(data, 'base64')).toString('utf8')}"`;
    });
}

const LONGEST_TEXT = require('node:buffer').constants.MAX_STRING_LENGTH;

/** Why the two answers differ, if they do. */
function differs(today, rust) {
    if (today.error || rust.error) return `today ${today.error ?? 'answered'}, Rust ${rust.error ?? 'answered'}`;
    if (today.status !== rust.status) return `status ${today.status} / ${rust.status}`;
    for (const name of new Set([...Object.keys(today.headers), ...Object.keys(rust.headers)]))
        if (!FRAMING.includes(name) && String(today.headers[name]) !== String(rust.headers[name]))
            return `${name}: ${today.headers[name]} / ${rust.headers[name]}`;
    if (today.complete !== rust.complete) return `complete: ${today.complete} / ${rust.complete}`;
    if (today.body.equals(rust.body)) return undefined;
    // The records of a large review are longer than a string can be.
    if (Math.max(today.body.length, rust.body.length) >= LONGEST_TEXT) {
        let i = 0;
        while (today.body[i] === rust.body[i]) i++;
        const near = (answer) => JSON.stringify(answer.body.subarray(Math.max(0, i - 60), i + 100).toString('utf8'));
        return `body (${today.body.length} / ${rust.body.length} bytes) from ${i}: ${near(today)} / ${near(rust)}`;
    }
    const [a, b] = [body(today), body(rust)];
    if (a === b) return undefined;
    let i = 0;
    while (a[i] === b[i]) i++;
    const near = (text) => JSON.stringify(text.slice(Math.max(0, i - 60), i + 100));
    return `body (${a.length} / ${b.length} characters) from ${i}: ${near(a)} / ${near(b)}`;
}

/**
 * The request list against both servers, one saved review. The port is each program's own, and is all that differs
 * between the two lists.
 */
async function compareServers(report, tally, say = console.log, how = {}) {
    const known = facts(path.resolve(how.cwd ?? ROOT, report));
    const started = (side) => serve(side, report, how[side] && { cwd: how.cwd, ...how[side] });
    const servers = {};
    try {
        for (const side of ['today', 'rust']) servers[side] = await started(side);
        const [ours, theirs] = ['today', 'rust'].map((side) => requests({ ...known, port: servers[side].port }));
        const framing = new Set();
        for (let i = 0; i < ours.length; i++) {
            const a = await request(servers.today.port, ours[i]);
            const b = await request(servers.rust.port, theirs[i]);
            const label = `server ${ours[i].method ?? 'GET'} ${ours[i].path.slice(0, 100)}`;
            const [status, text] = ours[i].refuses ?? [200];
            const meant = a.status === status && (!text || ours[i].method === 'HEAD' || a.body.toString() === text);
            if (!meant) fail(tally, `${label}: today answered ${a.status}, the case expects ${status} ${text ?? ''}`);
            const why = differs(a, b);
            if (why) fail(tally, `${label}: ${why}`);
            else if (meant) tally[ours[i].refuses ? 'refused' : 'compared']++;
            for (const headers of [a.headers, b.headers])
                for (const name of Object.keys(headers ?? {})) if (FRAMING.includes(name)) framing.add(name);
        }
        say(`server requests compared: ${ours.length}; headers not compared: ${[...framing].sort().join(', ')}`);
    } catch (error) {
        fail(tally, `server: ${error.message}`);
        skipped(tally, 'server requests', 'a server did not answer');
    } finally {
        for (const [side, server] of Object.entries(servers)) {
            const result = await stop(server);
            say(`  serve ${side === 'today' ? 'today' : 'Rust '}: ${used(result)}`);
            if (result.code !== 0) fail(tally, `${side} serve exit code after SIGINT: ${result.code}`);
        }
    }
    try {
        const ends = [];
        for (const side of ['today', 'rust']) {
            const server = await started(side);
            // Today's `serve` prints its address before it listens for signals: an answer shows that it now does.
            const { status, error } = await request(server.port, { path: '/' });
            if (status !== 200) fail(tally, `${side} serve before SIGTERM: ${error ?? status}`);
            ends.push(await stop(server, 'SIGTERM'));
        }
        for (const key of ['code', 'stdout', 'stderr'])
            if (ends[0][key] !== ends[1][key])
                fail(tally, `serve SIGTERM ${key}: today ${ends[0][key]}, Rust ${ends[1][key]}`);
    } catch (error) {
        fail(tally, `server SIGTERM: ${error.message}`);
    }
}

const READS_A_REVIEW = 600_000;

/**
 * Command lines that `serve` refuses or answers without serving, one of them on a port already taken. Returns what
 * today's command said on stderr; without the Rust binary only today's side runs.
 */
async function compareRefusals(report, missing, tally, say = console.log) {
    const holder = net.createServer();
    await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
    // Each with the text today's command refuses it with; `--help` is answered, not refused.
    const range = 'port must be 0..65535';
    const lines = [
        [['--help']],
        [[], '--report is required'],
        ...['-1', '65536', '1.5', 'abc'].map((port) => [['--report', report, `--port=${port}`], range]),
        [['--report', report, '--port', String(holder.address().port)], 'EADDRINUSE'],
        [['--report', missing], /ENOENT: .*no-review/],
        [['--report'], "Option '--report <value>' argument missing"],
        [['--nope'], "Unknown option '--nope'"],
        [['extra'], "Unexpected argument 'extra'."],
    ];
    const said = [];
    const both = fs.existsSync(BINARY);
    for (const [args, refuses] of lines) {
        const label = `serve ${args.join(' ')}`;
        // Today's command reads the whole review before it looks at the port.
        const today = await run([...commandOf.today('serve'), ...args], {
            timeout: READS_A_REVIEW,
            env: { ARCHLENS_ENGINE: 'typescript' },
        });
        said.push(today.stderr);
        const rust = both ? await run([...commandOf.rust('serve'), ...args], { timeout: READS_A_REVIEW }) : undefined;
        if (refuses === undefined && today.code !== 0) fail(tally, `${label}: today's command failed: ${today.stderr}`);
        else if (refuses !== undefined && (today.code === 0 || !says(today.stderr, refuses)))
            fail(tally, `${label}: today's command did not refuse with ${refuses}: ${today.stderr.trim()}`);
        if (!rust) {
            skipped(tally, label, 'no Rust binary');
            continue;
        }
        const before = tally.failed;
        for (const key of ['code', 'stdout', 'stderr']) {
            if (today[key] !== rust[key]) fail(tally, `${label}: ${key} today ${today[key]}, Rust ${rust[key]}`);
        }
        const meant = refuses === undefined ? today.code === 0 : today.code !== 0 && says(today.stderr, refuses);
        if (meant && tally.failed === before) tally[refuses === undefined ? 'compared' : 'refused']++;
    }
    holder.close();
    say(`serve command lines compared: ${both ? lines.length : 0} of ${lines.length}`);
    return said;
}

/**
 * One saved review, served by both programs from each place a person may name it from: the same requests, and the
 * same printed text and exit code, also for a folder that is not there.
 */
async function compareLocations(saved, dir, tally, say = console.log) {
    const review = path.join(dir, 'review');
    const sub = path.join(dir, 'sub');
    fs.cpSync(saved, review, { recursive: true });
    fs.mkdirSync(sub);
    if (!fs.existsSync(BINARY)) {
        fail(tally, `server locations: Rust side missing: no binary at ${BINARY}`);
        return skipped(tally, 'server locations', 'no Rust binary');
    }
    const places = [
        ['--report .', '.', review],
        ['--report ./review', './review', dir],
        ['an absolute --report', review, dir],
        ['--report from a subfolder', '../review', sub],
    ];
    for (const [label, report, cwd] of places) {
        say(`server, ${label}:`);
        const before = tally.failures.length;
        await compareServers(report, tally, say, { cwd, today: {}, rust: {} });
        const args = ['--report', `${report}/absent`];
        const today = await run([...commandOf.today('serve'), ...args], {
            cwd,
            timeout: 30_000,
            env: { ARCHLENS_ENGINE: 'typescript' },
        });
        const ours = await run([...commandOf.rust('serve'), ...args], { cwd, timeout: 30_000 });
        if (today.code === 0 || !today.stderr.includes('ENOENT'))
            fail(tally, `absent folder: today's command did not refuse it: ${today.stderr.trim()}`);
        const differing = ['code', 'stdout', 'stderr'].filter((key) => today[key] !== ours[key]);
        for (const key of differing) fail(tally, `absent folder, ${key}: today ${today[key]}, Rust ${ours[key]}`);
        if (!differing.length) tally.refused++;
        for (let i = before; i < tally.failures.length; i++) tally.failures[i] = `${label}: ${tally.failures[i]}`;
    }
}

/** `GET /` for a review whose page holds over 12 MiB of JSON, so that both servers send the page with its data compressed. */
async function compareLargePage(report, tally, say = console.log) {
    const label = `server, the compressed page of ${path.basename(report)}`;
    const answers = [];
    try {
        for (const side of ['today', 'rust']) {
            const server = await serve(side, report);
            answers.push(await request(server.port, { path: '/' }));
            const result = await stop(server);
            say(`  serve ${side === 'today' ? 'today' : 'Rust '}: ${used(result)}`);
        }
        const [a, b] = answers;
        if (!a.body.includes('id="review-data" data-encoding="gzip"'))
            fail(tally, `${label}: today's page is not compressed: status ${a.status} ${a.error ?? ''}`);
        const why = differs(a, b);
        if (why) fail(tally, `${label}: ${why}`);
        else tally.compared++;
        say(`${label}: ${a.body.length} bytes from today, ${b.body.length} from Rust`);
    } catch (error) {
        fail(tally, `${label}: ${error.message}`);
        skipped(tally, label, 'a server did not answer');
    }
}

/** A copy of `report` whose root records fill many socket buffers and whose last folder is small. */
function padded(report, out) {
    const { readReviewReport, writeReviewReport } = require(path.join(ROOT, 'dist/review/stored'));
    const { data } = readReviewReport(report);
    const detail = 'x'.repeat(4000);
    for (let i = 0; i < 12_000; i++) data.review.unknowns.head.push({ file: 'root', line: i, kind: 'pad', detail });
    data.review.unknowns.head.push({ file: 'zz/last', line: 1, kind: 'pad', detail });
    writeReviewReport(out, data, { skipHtml: true });
}

/** How a report changes under the server. */
const CHANGES = {
    replaced: (file) => {
        fs.copyFileSync(file, `${file}.new`);
        fs.renameSync(`${file}.new`, file);
    },
    shortened: (file) => fs.truncateSync(file, fs.statSync(file).size - 10),
    deleted: (file) => fs.rmSync(file),
};

/**
 * What is wrong with what a client got after the report changed: `during` is the answer that was streaming,
 * `after` a later request. A clean end is right only with every byte of the review as it was.
 */
function changeFaults(original, during, after) {
    const faults = [];
    if (during.complete && !during.body.equals(original))
        faults.push(`the stream ended cleanly with ${during.body.length} of ${original.length} bytes`);
    if (during.complete)
        faults.push('the change came before the last file was read, yet the stream was not broken off');
    if (after.status !== 409 || after.body.toString('utf8') !== CHANGED)
        faults.push(`a later request answered ${after.status}, not 409 ${CHANGED}`);
    return faults;
}

/** A file changes halfway through `/api/records`. Today's server holds the review in memory and keeps serving it. */
async function changeWhileServed(report, dir, tally, say = console.log) {
    const base = path.join(dir, 'padded');
    padded(report, base);
    for (const [name, change] of Object.entries(CHANGES)) {
        const copy = path.join(dir, `changed-${name}`);
        fs.cpSync(base, copy, { recursive: true });
        const known = facts(copy);
        let server;
        try {
            server = await serve('rust', copy);
            const records = {
                path: `/api/records?fingerprint=${encodeURIComponent(known.fingerprint)}`,
                headers: { host: `127.0.0.1:${server.port}`, 'x-archlens-review-digest': known.digest },
            };
            const original = await request(server.port, records);
            if (original.status !== 200 || !original.complete)
                throw new Error(`/api/records answered ${original.status} before any change`);
            const during = await request(server.port, records, (res, count) => {
                if (count !== 1) return;
                res.pause();
                change(path.join(copy, 'report/zz/items.ndjson'));
                setTimeout(() => res.resume(), 200);
            });
            const after = await request(server.port, records);
            for (const fault of changeFaults(original.body, during, after))
                fail(tally, `${name} while served: ${fault}`);
        } catch (error) {
            fail(tally, `${name} while served: ${error.message}`);
        } finally {
            if (server) await stop(server);
        }
    }
    say(`changes while served: ${Object.keys(CHANGES).join(', ')}`);
}

module.exports = {
    compareServers,
    compareLocations,
    compareLargePage,
    compareRefusals,
    changeWhileServed,
    changeFaults,
    differs,
};
