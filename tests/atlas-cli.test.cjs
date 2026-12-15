const { test } = require('node:test'),
    assert = require('node:assert/strict'),
    fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path'),
    { spawnSync, execFileSync } = require('node:child_process');
const cli = path.resolve(__dirname, '../dist/cli/atlas.js');
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (p, s) => {
        const dest = path.join(root, p);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, s);
    };
    const git = (...args) =>
        execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30000 });
    return { root, write, git, run };
}
test('atlas CLI reads a complete committed source snapshot, not dirty worktree', (t) => {
    const { root, write, git, run } = fixture(t);
    git('init', '-b', 'main');
    git('config', 'user.name', 'Atlas Test');
    git('config', 'user.email', 'test@localhost');
    write('src/lib/api.ts', 'export function api(n:number){return n}');
    write('src/app/main.ts', 'import {api} from "../lib/api"; export function caller(){return api(2)}');
    git('add', '.');
    git('commit', '-m', 'base');
    const sha = git('rev-parse', 'HEAD');
    write('src/app/main.ts', 'throw new Error("do not execute")');
    const out = path.join(root, 'out');
    const r = run('--repo', root, '--out', out);
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(fs.readFileSync(path.join(out, 'atlas.json')));
    assert.equal(data.review.head.scope, 'repository');
    assert.equal(data.review.head.revision, sha);
    assert.equal(data.review.head.metrics.files, 2);
    assert(data.review.edges.some((e) => e.kind === 'call'));
    assert(fs.readFileSync(path.join(root, 'src/app/main.ts'), 'utf8').startsWith('throw'));
    assert(fs.existsSync(path.join(out, 'atlas.html')));
    assert.equal(run('--repo', root, '--out', out).status, 1);
});
test('atlas CLI comparison and no-source remove call snippets as well as source files', (t) => {
    const { root, write, run } = fixture(t);
    for (const side of ['before', 'after']) {
        write(side + '/src/api.ts', 'export function api(n:string){return n.length}');
        write(
            side + '/src/main.ts',
            'import {api} from "./api"; export function caller(){return api("CONFIDENTIAL_CALL_ARGUMENT_832")' +
                (side === 'after' ? '+api("CONFIDENTIAL_CALL_ARGUMENT_832")' : '') +
                '}',
        );
    }
    const out = path.join(root, 'out'),
        r = run(
            '--base-dir',
            path.join(root, 'before'),
            '--head-dir',
            path.join(root, 'after'),
            '--no-source',
            '--out',
            out,
        );
    assert.equal(r.status, 0, r.stderr);
    const text = fs.readFileSync(path.join(out, 'atlas.json'), 'utf8'),
        data = JSON.parse(text);
    assert(!text.includes('CONFIDENTIAL_CALL_ARGUMENT_832'));
    assert.equal(data.sourcePolicy, 'omitted');
    assert(data.review.edges.some((e) => e.changes.usage));
    assert.deepEqual(data.review.sources, { base: {}, head: {} });
});
test('atlas CLI rejects ambiguous sources, partial pairs and ignored Git options', (t) => {
    const { root, run } = fixture(t);
    for (const args of [
        [],
        ['--directory', root, '--repo', root],
        ['--base-dir', root],
        ['--directory', root, '--base', 'main'],
        ['--repo', root, '--merge-base'],
    ]) {
        const r = run(...args);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /Choose exactly|require|Both/);
    }
});
test('atlas CLI help has no project or provider requirement', () => {
    const r = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /No account, LLM/);
    assert.match(r.stdout, /--merge-base/);
});
test('atlas loopback preview serves only selected report and denies symlink files', async (t) => {
    const { root, write } = fixture(t);
    write('atlas.html', '<!doctype html><title>Atlas local</title>');
    write('review.html', 'must not expose legacy');
    write('secret.txt', 'private');
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(root, 'atlas.json'));
    const net = require('node:net'),
        http = require('node:http'),
        { spawn } = require('node:child_process');
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));
    const child = spawn(
        process.execPath,
        [
            path.resolve(__dirname, '../scripts/serve.cjs'),
            '--dir',
            root,
            '--file',
            'atlas.html',
            '--port',
            String(port),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    t.after(() => child.kill());
    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Startup timeout')), 5000);
        child.stdout.once('data', () => {
            clearTimeout(timeout);
            resolve();
        });
        child.once('exit', (code) => {
            clearTimeout(timeout);
            reject(new Error('Exited ' + code));
        });
    });
    const get = (url, host = `127.0.0.1:${port}`) =>
        new Promise((resolve, reject) => {
            const req = http.get({ hostname: '127.0.0.1', port, path: url, headers: { host } }, (res) => {
                res.resume();
                resolve(res.statusCode);
            });
            req.on('error', reject);
        });
    assert.equal(await get('/'), 200);
    assert.equal(await get('/atlas.html'), 200);
    assert.equal(await get('/atlas.json'), 404);
    assert.equal(await get('/review.html'), 404);
    assert.equal(await get('/secret.txt'), 404);
    assert.equal(await get('/', 'evil.invalid'), 403);
});
