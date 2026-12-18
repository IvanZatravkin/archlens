const { test } = require('node:test'),
    assert = require('node:assert/strict'),
    fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path'),
    { execFileSync, spawnSync } = require('node:child_process');
const { readGit, readDirectory, mergeBase, renamedPaths, validateConfig } = require('../dist/core');
const { readReviewReport } = require('../dist/review/stored');
const cli = path.resolve(__dirname, '../dist/cli/main.js');
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...a) =>
        execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'ArchLens Test');
    git('config', 'user.email', 'test@localhost');
    return {
        root,
        git,
        write: (p, s) => {
            const f = path.join(root, p);
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.writeFileSync(f, s);
        },
    };
}
test('Git reads immutable blobs, leaves dirty files untouched and does not execute hooks', (t) => {
    const { root, git, write } = fixture(t);
    write('src/a b.ts', 'export const a=1;');
    write('payload.png', 'not-source');
    git('add', '.');
    git('commit', '-m', 'base');
    const sha = git('rev-parse', 'HEAD');
    write('src/a b.ts', 'throw new Error("dirty worktree must not execute")');
    write('.git/hooks/post-checkout', '#!/bin/sh\ntouch ' + path.join(root, 'HOOK_EXECUTED'));
    fs.chmodSync(path.join(root, '.git/hooks/post-checkout'), 0o755);
    const before = git('status', '--porcelain'),
        s = readGit(root, sha);
    assert.equal(s.files['src/a b.ts'], 'export const a=1;');
    assert(s.inventory.includes('payload.png'));
    assert(!s.files['payload.png']);
    assert.equal(git('status', '--porcelain'), before);
    assert(!fs.existsSync(path.join(root, 'HOOK_EXECUTED')));
});
test('Git merge-base handles divergent branch and rename identity', (t) => {
    const { root, git, write } = fixture(t);
    write('src/old.ts', 'export const a=1;');
    git('add', '.');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'feature');
    git('mv', 'src/old.ts', 'src/new.ts');
    git('commit', '-m', 'rename');
    const head = git('rev-parse', 'HEAD');
    git('checkout', 'main');
    write('extra.ts', 'export const b=2;');
    git('add', '.');
    git('commit', '-m', 'unrelated');
    assert.equal(mergeBase(root, 'main', 'feature'), base);
    assert.deepEqual(renamedPaths(root, base, head), { 'src/new.ts': 'src/old.ts' });
});
test('Git excludes symlink targets and rejects option-like refs and source limits', (t) => {
    const { root, git, write } = fixture(t);
    write('a.ts', 'export const a=1;');
    fs.symlinkSync('/etc/passwd', path.join(root, 'outside.ts'));
    git('add', '.');
    git('commit', '-m', 'base');
    const s = readGit(root, 'HEAD');
    assert(!s.files['outside.ts']);
    assert.throws(() => readGit(root, '--help'), /Invalid Git revision/);
    assert.throws(() => readGit(root, 'HEAD', { maxFileBytes: 3 }), /maxFileBytes/);
});
test('directory snapshots skip symlinks/node_modules and enforce resource budgets', (t) => {
    const { root, write } = fixture(t);
    write('src/a.ts', 'export const a=1;');
    write('node_modules/hidden.ts', 'bad');
    fs.symlinkSync('/etc/passwd', path.join(root, 'outside.ts'));
    const s = readDirectory(root, 'fixture');
    assert.deepEqual(Object.keys(s.files), ['src/a.ts']);
    assert.equal(s.scope, 'subset');
    assert.throws(() => readDirectory(root, 'x', { maxTotalBytes: 1 }), /byte budget/);
    write('src/b.ts', 'const b=2');
    assert.throws(() => readDirectory(root, 'x', { maxFiles: 1 }), /maxFiles/);
});

test('emitted CLIs resolve captured pnpm unbuilt entries and retain excluded imports', (t) => {
    const { root, git, write } = fixture(t);
    const yaml = 'packages:\n  - "packages/*"\n  - "!packages/excluded"\n';
    write('pnpm-workspace.yaml', yaml);
    write('packages/calc/package.json', '{"name":"@local/calc","exports":{".":{"types":"./out/index.d.ts"}}}');
    write('packages/calc/tsconfig.json', '{"compilerOptions":{"rootDir":"src","outDir":"out"}}');
    write('packages/calc/src/index.ts', 'export function calc(){return 7;}');
    write('packages/excluded/package.json', '{"name":"excluded","exports":"./index.ts"}');
    write('packages/excluded/index.ts', 'export const value=2;');
    write(
        'app.ts',
        'import {calc} from "@local/calc"; import {value} from "excluded"; export const result=calc()+value;',
    );
    git('add', '.');
    git('commit', '-m', 'pnpm fixture');
    assert.equal(readGit(root, 'HEAD').files['pnpm-workspace.yaml'], yaml);
    for (const [entry, args, allText] of [
        [cli, ['--repo', root, '--base', 'HEAD'], false],
        [path.resolve(__dirname, '../dist/cli/review.js'), ['--base-dir', root, '--head-dir', root], true],
    ]) {
        const out = allText
            ? (() => {
                  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-review-out-'));
                  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
                  return path.join(dir, 'review');
              })()
            : path.join(root, 'dist/main');
        const run = spawnSync(process.execPath, [entry, ...args, '--out', out], { encoding: 'utf8', timeout: 30000 });
        assert.equal(run.status, 0, run.stderr);
        const model = allText
            ? readReviewReport(out).data.review
            : JSON.parse(fs.readFileSync(path.join(out, 'review.json'), 'utf8'));
        assert.equal(model.sources.head['pnpm-workspace.yaml'], yaml);
        assert(model.edges.some((e) => e.kind === 'call' && e.target === 'packages/calc/src/index.ts#function:calc'));
        assert.deepEqual(
            model.unknowns.head.filter((u) => u.kind === 'unresolved-import').map((u) => u.detail),
            ['excluded'],
        );
    }
});
test('review CLI renders readonly tuple signatures with the shared compiler', (t) => {
    const { root, git, write } = fixture(t);
    write('src/keep.ts', 'export const k = 1;');
    write('src/a.ts', 'export function f(x:readonly []):readonly [] { return x; }');
    write('src/use.ts', 'import {f} from "./a"; f([]);');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    const source = `export function f(x:readonly []) { if(x.length) return x; return x; }
export function inferred() { const t:[]=[]; return t; }
export function overloaded(x:readonly []):readonly [];
export function overloaded(x:readonly []) { return x; }
export class Store {
    constructor(x:readonly []) {}
    broken(x:readonly []) { return x; }
    good() { return 7; }
}
export const declared: readonly [] = [];
export const arrow = (x:readonly []) => x;`;
    write('src/a.ts', source);
    git('add', '.');
    git('commit', '-qm', 'unprintable signatures');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-review-out-'));
    t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
    const out = path.join(outDir, 'capture');
    const run = spawnSync(
        process.execPath,
        [
            path.resolve(__dirname, '../dist/cli/review.js'),
            '--repo',
            root,
            '--base',
            base,
            '--head',
            'HEAD',
            '--out',
            out,
        ],
        { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(run.status, 0, run.stderr);
    const { data } = readReviewReport(out);
    const node = (name) => data.review.nodes.find((n) => n.qualifiedName === name);
    assert.equal(data.review.sources.head['src/a.ts'], source);
    assert.equal(node('k').status, 'unchanged');
    assert.equal(node('k').signature, '1');
    for (const name of ['f', 'inferred', 'overloaded', 'Store', 'Store.broken']) {
        assert(
            node(name).signatureEvidence.every((e) => e.status === 'available'),
            name,
        );
    }
    assert.match(node('f').signature, /readonly \[\]/);
    assert.match(node('inferred').signature, /\(\) => \[\]/);
    assert.equal(node('overloaded').signatureEvidence.length, 2);
    assert.equal(node('Store.constructor').signatureEvidence[0].status, 'available');
    assert.match(node('Store.good').signature, /number/);
    assert.equal(node('declared').signatureEvidence[0].basis, 'declared');
    assert.equal(node('arrow').signatureEvidence[0].basis, 'compiler');
    assert.equal(data.review.unknowns.head.filter((u) => u.kind === 'signature-unavailable').length, 0);
    assert.notEqual(node('f').apiChanged, null);
    const call = data.review.edges.find((e) => e.kind === 'call' && e.target === node('f').id);
    assert.notEqual(call.changes.contract, null);
    assert.equal(call.changes.usage, false);
    assert.notEqual(data.review.files.find((f) => f.path === 'src/a.ts').after.exports.f, null);
    assert(!data.review.files.find((f) => f.path === 'src/a.ts').changedExports.includes('f'));
    assert(!data.review.limitations.some((s) => s.includes('signature-unavailable')));
    const flow = data.decisions.head.functions[node('f').id];
    assert.equal(flow.inputs[0].type, 'readonly []');
    assert.equal(flow.gates[0].condition.text, 'x.length');
    assert(fs.readFileSync(path.join(out, 'review.html'), 'utf8').includes('readonly []'));

    // The fixture lives under os.tmpdir(), outside the repo, so resolve the engine from the repo root.
    const engineQuerying = require.resolve('arch-engine/querying', { paths: [path.resolve(__dirname, '..')] });
    const injector = path.join(root, 'signature-fault.cjs');
    fs.writeFileSync(
        injector,
        `const path = require('node:path');
const entry = require.resolve(${JSON.stringify(engineQuerying)});
const renderer = require(path.join(path.dirname(entry), 'signature-evidence.js'));
const render = renderer.renderSignature;
renderer.renderSignature = (node, checker, file, print) => {
    if (file !== 'src/a.ts' || node.name?.text !== 'f') return render(node, checker, file, print);
    return render(
        node,
        {
            ...checker,
            typeToString: () => {
                throw new RangeError('injected at Engine evidence producer');
            },
            signatureToString: () => {
                throw new RangeError('injected at Engine evidence producer');
            },
        },
        file,
        () => '',
    );
};
`,
    );
    const injectedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-review-out-'));
    t.after(() => fs.rmSync(injectedDir, { recursive: true, force: true }));
    const injectedOut = path.join(injectedDir, 'injected');
    const injectedRun = spawnSync(
        process.execPath,
        [
            '--require',
            injector,
            path.resolve(__dirname, '../dist/cli/review.js'),
            '--repo',
            root,
            '--base',
            base,
            '--head',
            'HEAD',
            '--out',
            injectedOut,
        ],
        { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(injectedRun.status, 0, injectedRun.stderr);
    const injected = readReviewReport(injectedOut).data;
    const injectedNode = injected.review.nodes.find((n) => n.qualifiedName === 'f');
    assert.match(injectedNode.signature, /Signature unavailable; declared source only/);
    assert.equal(injectedNode.signatureEvidence[0].status, 'unavailable');
    const injectedUnknowns = injected.review.unknowns.head.filter((u) => u.kind === 'signature-unavailable');
    assert.equal(injectedUnknowns.length, 1);
    assert(injectedUnknowns.every((u) => u.file === 'src/a.ts' && u.line > 0 && /RangeError/.test(u.detail)));
    assert.equal(injectedNode.apiChanged, null);
    assert.equal(
        injected.review.edges.find((e) => e.kind === 'call' && e.target === injectedNode.id).changes.contract,
        null,
    );
    assert.equal(injected.review.files.find((f) => f.path === 'src/a.ts').after.exports.f, null);
    assert(injected.review.limitations.some((s) => s.includes('signature-unavailable')));
    assert(fs.readFileSync(path.join(injectedOut, 'review.html'), 'utf8').includes('signature-unavailable'));
});
test('configuration schema rejects misspellings and malformed rules', () => {
    for (const value of [
        null,
        [],
        { rulse: [] },
        { exclude: 'src' },
        { maxFiles: -1 },
        { project: '../tsconfig.json' },
        { rules: [{ name: 'x', from: '*', to: '*', severity: 'green' }] },
        { rules: [{ name: 'x', from: '*', to: '*', kinds: ['fake'] }] },
    ])
        assert.throws(() => validateConfig(value));
    assert.deepEqual(validateConfig({ rules: [{ name: 'x', from: 'src/a/**', to: 'src/b/**' }] }), {
        rules: [{ name: 'x', from: 'src/a/**', to: 'src/b/**' }],
    });
});
test('CLI creates offline reports, honors fail-on and refuses overwrite', (t) => {
    const { root, git, write } = fixture(t);
    write('state/a.ts', 'export const a=1;');
    write('engine/b.ts', 'export const b=1;');
    git('add', '.');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    write('state/a.ts', 'import {b} from "../engine/b";export const a=b;');
    git('add', '.');
    git('commit', '-m', 'head');
    write(
        'archlens.json',
        JSON.stringify({ rules: [{ name: 'No rendering in state', from: 'state/**', to: 'engine/**' }] }),
    );
    const out = path.join(root, 'output');
    const args = [
        cli,
        '--repo',
        root,
        '--base',
        base,
        '--head',
        'HEAD',
        '--config',
        path.join(root, 'archlens.json'),
        '--out',
        out,
        '--no-source',
        '--fail-on',
        'error',
    ];
    const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 2, run.stderr);
    assert(fs.existsSync(path.join(out, 'review.html')));
    const data = JSON.parse(fs.readFileSync(path.join(out, 'review.json'), 'utf8'));
    assert.deepEqual(data.sources, { base: {}, head: {} });
    assert.equal(data.head.scope, 'repository');
    assert(data.findings.some((f) => f.kind === 'boundary'));
    const again = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(again.status, 1);
    assert.match(again.stderr, /Refusing to overwrite/);
});
test('legacy CLI rejects Git flags for directory capture and keeps both capture modes', (t) => {
    const { root, git, write } = fixture(t);
    write('before/a.ts', 'export const a=1;');
    write('after/a.ts', 'export const a=2;');
    for (const args of [['--base', 'missing'], ['--head', 'missing'], ['--merge-base']]) {
        const flag = args[0];
        const rejectedOut = path.join(root, `rejected-${flag.slice(2)}`);
        const run = spawnSync(
            process.execPath,
            [
                cli,
                '--base-dir',
                path.join(root, 'before'),
                '--head-dir',
                path.join(root, 'after'),
                ...args,
                '--out',
                rejectedOut,
            ],
            { encoding: 'utf8', timeout: 30000 },
        );
        assert.equal(run.status, 1, `${flag}: ${run.stderr}`);
        assert.match(run.stderr, /Git comparison flags require --repo/);
        assert.equal(fs.existsSync(rejectedOut), false);
    }

    const blankRefOut = path.join(root, 'blank-ref');
    let run = spawnSync(
        process.execPath,
        [
            cli,
            '--base-dir',
            path.join(root, 'before'),
            '--head-dir',
            path.join(root, 'after'),
            '--base',
            '',
            '--out',
            blankRefOut,
        ],
        { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Git comparison flags require --repo/);
    assert.equal(fs.existsSync(blankRefOut), false);

    const directoryOut = path.join(root, 'directory');
    run = spawnSync(
        process.execPath,
        [cli, '--base-dir', path.join(root, 'before'), '--head-dir', path.join(root, 'after'), '--out', directoryOut],
        { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directoryOut, 'review.json'), 'utf8')).head.scope, 'subset');

    write('src/a.ts', 'export const a=1;');
    git('add', '.');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'feature');
    write('src/a.ts', 'export const a=2;');
    git('commit', '-am', 'feature');
    const head = git('rev-parse', 'HEAD');
    git('checkout', 'main');
    write('src/main-only.ts', 'export const mainOnly=true;');
    git('add', '.');
    git('commit', '-m', 'advance main');
    const mergeOut = path.join(root, 'merge-base');
    run = spawnSync(
        process.execPath,
        [cli, '--repo', root, '--base', 'main', '--head', 'feature', '--merge-base', '--out', mergeOut],
        { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(fs.readFileSync(path.join(mergeOut, 'review.json'), 'utf8'));
    assert.equal(report.base.revision, base);
    assert.equal(report.head.revision, head);
});
test('CLI errors are actionable; help runs without project code', () => {
    let r = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /No accounts/);
    r = spawnSync(process.execPath, [cli, '--fail-on', 'banana'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /must be error or warning/);
});
test('missing promisor blobs cannot invoke configured remote transport', (t) => {
    const { root, git, write } = fixture(t);
    write('a.ts', 'export const a=1;');
    git('add', '.');
    git('commit', '-m', 'base');
    const blob = git('rev-parse', 'HEAD:a.ts');
    const marker = path.join(root, 'REMOTE_EXECUTED');
    git('config', 'extensions.partialClone', 'origin');
    git('config', 'remote.origin.promisor', 'true');
    git('config', 'remote.origin.url', `ext::sh -c touch% ${marker}`);
    git('config', 'protocol.ext.allow', 'always');
    fs.unlinkSync(path.join(root, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    assert.throws(() => readGit(root, 'HEAD'));
    assert(!fs.existsSync(marker));
});
test('loopback preview serves only reports and rejects hostile hosts/methods/paths', async (t) => {
    const { root, write } = fixture(t);
    write('review.html', '<!doctype html><title>test</title>');
    write('secret.txt', 'must not serve');
    const net = require('node:net'),
        http = require('node:http'),
        { spawn } = require('node:child_process');
    const socket = net.createServer();
    await new Promise((r) => socket.listen(0, '127.0.0.1', r));
    const port = socket.address().port;
    await new Promise((r) => socket.close(r));
    const child = spawn(
        process.execPath,
        [path.resolve(__dirname, '../scripts/serve.cjs'), '--dir', root, '--port', String(port)],
        { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    t.after(() => child.kill());
    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('preview startup timeout')), 5000);
        child.stdout.once('data', () => {
            clearTimeout(timeout);
            resolve();
        });
        child.once('exit', (code) => {
            clearTimeout(timeout);
            reject(new Error('preview exited ' + code));
        });
    });
    const request = (url = '/', host = `127.0.0.1:${port}`, method = 'GET') =>
        new Promise((resolve, reject) => {
            const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers: { host } }, (res) => {
                let body = '';
                res.on('data', (d) => (body += d));
                res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
            });
            req.on('error', reject);
            req.end();
        });
    assert.equal((await request()).status, 200);
    assert.equal((await request('/secret.txt')).status, 404);
    assert.equal((await request('/../secret.txt')).status, 404);
    assert.equal((await request('/', 'evil.example')).status, 403);
    assert.equal((await request('/', `127.0.0.1:${port}`, 'POST')).status, 405);
    assert.equal((await request()).headers['cross-origin-resource-policy'], 'same-origin');
});
