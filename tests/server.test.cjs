const test = require('node:test'),
    assert = require('node:assert/strict'),
    http = require('node:http'),
    fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { slimReport, flowSlice, serveReview } = require('../dist/server/review');
const { analysisCache } = require('../dist/workspace/cache');
function sample() {
    return buildViews(
        snapshotFromText(
            {
                'a.ts': 'export function leaf(x:number){return x;} export function main(){return leaf(1);}',
                'README.md': '# Base\n',
            },
            'base',
        ),
        snapshotFromText(
            {
                'a.ts': 'export function leaf(x:number){if(x<1)return 0; return x+1;} export function main(){return leaf(2);}',
                'README.md': '# Head\nsecret-source-sentinel\n',
            },
            'head',
        ),
    );
}
function request(url, opts = {}, digest = 'fixture') {
    return new Promise((resolve, reject) => {
        const headers = digest === undefined ? opts.headers : { 'X-ArchLens-Review-Digest': digest, ...opts.headers };
        const r = http.request(url, { ...opts, headers }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (s) => (body += s));
            res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
        });
        r.on('error', reject);
        r.end();
    });
}
test('local server serves metadata separately and only captured read-only evidence', async () => {
    const d = sample(),
        { server, url } = await serveReview({ data: d, digest: 'fixture' });
    try {
        const root = await request(url);
        assert.equal(root.status, 200);
        assert.ok(!root.body.includes('secret-source-sentinel'));
        assert.ok(root.body.includes('connect-src &#39;self&#39;') || root.body.includes("connect-src 'self'"));
        const fingerprint = encodeURIComponent(d.review.fingerprint),
            source = url + 'api/source?side=head&file=README.md&fingerprint=' + fingerprint;
        const result = await request(source);
        assert.equal(result.status, 200);
        assert.equal(JSON.parse(result.body).text, d.review.sources.head['README.md']);
        assert.equal(result.headers['cache-control'], 'no-store');
        assert.equal((await request(source, { method: 'HEAD' })).body, '');
        assert.equal((await request(source, { method: 'POST' })).status, 405);
        assert.equal((await request(source, { headers: { host: 'attacker.example' } })).status, 403);
        assert.equal((await request(source, { headers: { origin: 'http://other.example' } })).status, 403);
        assert.equal((await request(source, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
        assert.equal((await request(source.replace(fingerprint, 'stale'))).status, 409);
        assert.equal((await request(source.replace('README.md', '..%2F..%2Fetc%2Fpasswd'))).status, 404);
        assert.equal((await request(url + 'api/flow?id=unknown&fingerprint=' + fingerprint)).status, 404);
        assert.equal((await request(url + 'arbitrary.txt')).status, 404);
        const n = d.review.nodes.find((n) => n.qualifiedName === 'leaf'),
            flow = await request(url + 'api/flow?id=' + encodeURIComponent(n.id) + '&fingerprint=' + fingerprint);
        assert.equal(flow.status, 200);
        assert.ok(JSON.parse(flow.body).head.functions[n.id].operations.length);
        assert.equal(server.address().address, '127.0.0.1');
    } finally {
        await new Promise((r) => server.close(r));
    }
});
test('a served page embeds only repository-level data and the viewer composes the rest from the record stream', async () => {
    const d = sample(),
        { server, url } = await serveReview({ data: d, digest: 'fixture' });
    const oldFetch = global.fetch,
        oldLocation = global.location,
        oldDocument = global.document;
    try {
        const page = (await request(url)).body.match(/id="review-data" data-encoding="json">(.*?)<\/script>/s)[1];
        const embedded = JSON.parse(page);
        assert.deepEqual([embedded.review.nodes, embedded.review.edges, embedded.artifacts], [[], [], []]);
        assert.ok(d.review.nodes.length && d.review.edges.length && d.artifacts.length);
        global.location = { hostname: '127.0.0.1' };
        global.fetch = (u, options) => oldFetch(new URL(u, url), options);
        const identity = (await request(url)).body.match(/id="report-identity">(.*?)<\/script>/s)[1];
        const elements = {
            'review-data': { textContent: page },
            'report-identity': { textContent: identity },
            workspace: {},
        };
        global.document = { getElementById: (id) => elements[id] };
        const { openReview, openedReview } = require('../dist/review-viewer/lazy');
        await openReview();
        assert.deepEqual(openedReview(), JSON.parse(JSON.stringify(slimReport(d))));
    } finally {
        global.fetch = oldFetch;
        global.location = oldLocation;
        global.document = oldDocument;
        await new Promise((r) => server.close(r));
    }
});
test('a restarted server rejects stale page evidence by stored review digest', async () => {
    const base = snapshotFromText({ 'math.ts': 'export function one() { return 1; }\n' }, 'base', 'repository');
    const review = (filename, label) => {
        const head = snapshotFromText({ 'math.ts': 'export function one() { return 1; }\n' }, label, 'repository');
        head.entries.push({ path: filename, availability: 'binary', mode: '100644', oid: 'a'.repeat(40), size: 1 });
        head.inventory.push(filename);
        const data = buildViews(base, head);
        const digest = require('node:crypto').createHash('sha256').update(JSON.stringify(data)).digest('hex');
        return { data, digest };
    };
    const previous = review('first.png', 'first'),
        current = review('second.png', 'second');
    assert.equal(previous.data.review.fingerprint, current.data.review.fingerprint);
    assert.notEqual(previous.digest, current.digest);

    const first = await serveReview(previous),
        url = first.url,
        port = first.server.address().port;
    const noReuse = { headers: { connection: 'close' } };
    let staleData, staleIdentity;
    try {
        const page = (await request(url, noReuse)).body;
        const extract = (name) => page.match(new RegExp('id="' + name + '"[^>]*>(.*?)</script>', 's'))[1];
        staleData = extract('review-data');
        staleIdentity = extract('report-identity');
    } finally {
        await new Promise((resolve) => first.server.close(resolve));
    }

    const second = await serveReview(current, port);
    const oldFetch = global.fetch,
        oldLocation = global.location,
        oldDocument = global.document;
    try {
        const freshPage = (await request(url, noReuse)).body;
        const freshData = freshPage.match(/id="review-data"[^>]*>(.*?)<\/script>/s)[1];
        const freshIdentity = freshPage.match(/id="report-identity"[^>]*>(.*?)<\/script>/s)[1];
        const elements = {
            'review-data': { textContent: staleData },
            'report-identity': { textContent: staleIdentity },
            workspace: {},
        };
        global.location = { hostname: '127.0.0.1' };
        global.document = { getElementById: (id) => elements[id] };
        let staleRecordsStatus;
        global.fetch = async (u, options) => {
            const target = new URL(u, url);
            const response = await oldFetch(target, {
                ...options,
                headers: { ...options.headers, connection: 'close' },
            });
            if (target.pathname === '/api/records') staleRecordsStatus = response.status;
            return response;
        };
        const { openReview, openedReview } = require('../dist/review-viewer/lazy');
        await assert.rejects(openReview(), /reload this page/i);
        assert.equal(staleRecordsStatus, 409);
        assert.throws(() => openedReview(), /before its review was read/i);
        const fingerprint = encodeURIComponent(previous.data.review.fingerprint);
        const staleEvidence = `fingerprint=${fingerprint}`;
        assert.equal(
            (await request(`${url}api/source?side=head&file=math.ts&${staleEvidence}`, noReuse, previous.digest))
                .status,
            409,
        );
        const id = previous.data.review.nodes.find((n) => n.qualifiedName === 'one').id;
        assert.equal(
            (await request(`${url}api/flow?id=${encodeURIComponent(id)}&${staleEvidence}`, noReuse, previous.digest))
                .status,
            409,
        );
        for (const route of [
            `api/records?digest=${current.digest}&${staleEvidence}`,
            `api/source?side=head&file=math.ts&digest=${current.digest}&${staleEvidence}`,
            `api/flow?id=${encodeURIComponent(id)}&digest=${current.digest}&${staleEvidence}`,
        ]) {
            assert.equal((await request(`${url}${route}`, noReuse, undefined)).status, 409);
        }

        elements['review-data'].textContent = freshData;
        elements['report-identity'].textContent = freshIdentity;
        await openReview();
        assert.deepEqual(
            openedReview().artifacts.map((a) => a.path),
            ['math.ts', 'second.png'],
        );
    } finally {
        global.fetch = oldFetch;
        global.location = oldLocation;
        global.document = oldDocument;
        await new Promise((resolve) => second.server.close(resolve));
    }
});
test('lazy source and flow requests fit the URL cap when the saved digest is sent in a header', async () => {
    const d = sample(),
        digest = 'd'.repeat(64),
        file = '界'.repeat(898),
        node = d.review.nodes.find((n) => n.qualifiedName === 'leaf'),
        flowId = 'x'.repeat(8100);
    d.workspace = { lazy: true };
    d.review.sources.head[file] = 'captured';
    const previousId = node.id;
    node.id = flowId;
    for (const side of ['base', 'head']) {
        d.decisions[side].functions[flowId] = d.decisions[side].functions[previousId];
        delete d.decisions[side].functions[previousId];
    }
    const client = slimReport(d);
    const sourceParams = { side: 'head', file, fingerprint: d.review.fingerprint },
        flowParams = { id: flowId, fingerprint: d.review.fingerprint };
    assert.ok(`/api/source?${new URLSearchParams({ ...sourceParams, digest })}`.length > 8192);
    assert.ok(`/api/flow?${new URLSearchParams({ ...flowParams, digest })}`.length > 8192);

    const { server, url } = await serveReview({ data: d, digest });
    const oldFetch = global.fetch,
        oldLocation = global.location,
        oldDocument = global.document;
    global.location = { hostname: '127.0.0.1' };
    global.document = { getElementById: () => ({ textContent: JSON.stringify({ model: digest }) }) };
    const requests = [];
    global.fetch = (input, options) => {
        const target = new URL(input, url);
        requests.push({ target, headers: options.headers });
        return oldFetch(target, { ...options, headers: { ...options.headers, connection: 'close' } });
    };
    try {
        const { ensureSource, ensureFlow } = require('../dist/review-viewer/lazy');
        assert.equal(Object.hasOwn(client.review.sources.head, file), false);
        await ensureSource(client, 'head', file);
        assert.equal(client.review.sources.head[file], 'captured');
        await ensureFlow(client, flowId);
        assert.ok(client.decisions.head.functions[flowId].operations.length);
        assert.deepEqual(
            requests.map(({ target }) => target.pathname),
            ['/api/source', '/api/flow'],
        );
        for (const { target, headers } of requests) {
            assert.ok(`${target.pathname}${target.search}`.length <= 8192);
            assert.equal(target.searchParams.has('digest'), false);
            assert.equal(headers['X-ArchLens-Review-Digest'], digest);
        }
    } finally {
        global.fetch = oldFetch;
        global.location = oldLocation;
        global.document = oldDocument;
        await new Promise((resolve) => server.close(resolve));
    }
});
test('slim export never mutates portable source and flow slices retain caller contracts', () => {
    const d = sample(),
        small = slimReport(d);
    assert.ok(Object.keys(d.review.sources.head).length);
    assert.deepEqual(small.review.sources.head, {});
    assert.equal(small.workspace.lazy, true);
    assert.equal(small.decisions, undefined);
    assert.ok(small.changeFlows);
    assert.equal(small.changeFlows.observations.callsAndOps.total > 0, true);
    const leaf = d.review.nodes.find((n) => n.qualifiedName === 'leaf'),
        main = d.review.nodes.find((n) => n.qualifiedName === 'main');
    const f = flowSlice(d, leaf.id);
    assert.ok(f.head.functions[leaf.id].operations.length);
    assert.deepEqual(f.head.functions[main.id].operations, []);
    assert.ok(f.head.calls.length);
});
test('hydrating a callee does not erase a previously loaded caller flow', async () => {
    const d = sample(),
        small = slimReport(d),
        leaf = d.review.nodes.find((n) => n.qualifiedName === 'leaf'),
        main = d.review.nodes.find((n) => n.qualifiedName === 'main');
    const oldFetch = global.fetch,
        oldLocation = global.location,
        oldDocument = global.document;
    global.location = { hostname: '127.0.0.1' };
    global.document = { getElementById: () => ({ textContent: '{"model":"fixture"}' }) };
    global.fetch = async (u) => ({
        ok: true,
        json: async () => flowSlice(d, new URL(u, 'http://127.0.0.1').searchParams.get('id')),
    });
    try {
        const { ensureFlow } = require('../dist/review-viewer/lazy');
        await ensureFlow(small, main.id);
        const ops = small.decisions.head.functions[main.id].operations;
        await ensureFlow(small, leaf.id);
        assert.equal(small.decisions.head.functions[main.id].operations, ops);
        assert.ok(ops.length);
        assert.ok(small.decisions.head.functions[leaf.id].operations.length);
    } finally {
        global.fetch = oldFetch;
        global.location = oldLocation;
        global.document = oldDocument;
    }
});
test('cache invalidates across files/config/scope and rejects damaged entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cache-'));
    try {
        const snap = snapshotFromText({ 'a.ts': 'export function a(){return 1;}' }, 'one');
        const c = analysisCache(dir);
        c.analyze(snap);
        c.analyze({ ...snap, label: 'two' });
        assert.deepEqual(c.stats, { hits: 1, misses: 1, invalid: 0 });
        c.analyze({ ...snap, scope: 'subset', scopeNote: 'partial' });
        assert.equal(c.stats.misses, 2);
        c.analyze({ ...snap, files: { ...snap.files, 'b.ts': 'export const b=2' } });
        assert.equal(c.stats.misses, 3);
        c.analyze({ ...snap, inventory: [...snap.inventory, 'uncaptured.ts'] });
        assert.equal(c.stats.misses, 4);
        const other = analysisCache(dir, { tests: ['**/*.spec.ts'] });
        other.analyze(snap);
        assert.equal(other.stats.misses, 1);
        for (const f of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, f), 'broken');
        c.analyze(snap);
        assert.equal(c.stats.invalid, 1);
        assert.equal(c.stats.misses, 5);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
test('cache keys distinguish incompatible native compiler identities', () => {
    const contract = require('../dist/core/engine-contract');
    const identity = contract.compilerIdentity;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-native-cache-'));
    try {
        const snap = snapshotFromText({ 'a.ts': 'export const a=1;' }, 'one');
        const cache = analysisCache(dir);
        cache.analyze(snap);
        contract.compilerIdentity = () => 'incompatible-compiler';
        cache.analyze(snap);
        assert.deepEqual(cache.stats, { hits: 0, misses: 2, invalid: 0 });
        cache.analyze({ ...snap, label: 'renamed', revision: 'new' });
        assert.equal(cache.stats.hits, 1);
    } finally {
        contract.compilerIdentity = identity;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
test('cache keys follow caller changes to analysis options', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-options-cache-'));
    try {
        const snap = snapshotFromText({ 'a.ts': 'export const a=1;' }, 'one');
        const config = { tests: ['**/*.test.ts'] };
        const cache = analysisCache(dir, config);
        assert(!cache.analyze(snap).nodes.find((n) => n.id === 'a.ts#file').test);
        config.tests = ['a.ts'];
        assert(cache.analyze(snap).nodes.find((n) => n.id === 'a.ts#file').test);
        assert.deepEqual(cache.stats, { hits: 0, misses: 2, invalid: 0 });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
test('cache publication failures release temporary files and propagate the error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cache-failure-'));
    const rename = fs.renameSync;
    try {
        const cache = analysisCache(dir);
        fs.renameSync = () => {
            throw new Error('publication failed');
        };
        assert.throws(
            () => cache.analyze(snapshotFromText({ 'a.ts': 'export const a=1;' }, 'one')),
            /publication failed/,
        );
        assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
        fs.renameSync = rename;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
