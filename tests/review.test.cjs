const test = require('node:test'),
    assert = require('node:assert/strict'),
    fs = require('node:fs'),
    path = require('node:path'),
    os = require('node:os'),
    cp = require('node:child_process');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { loadInputsFromManifest } = require('../dist/connectors/host');
const { readReviewGit, readReviewDirectory } = require('../dist/review/snapshot');
const reviewQueries = require('./support/review-queries.cjs');
const { renderReviewViews } = require('../dist/review/report');
const { readReviewReport } = require('../dist/review/stored');
const base = {
    'tsconfig.json': '{"compilerOptions":{"resolveJsonModule":true,"moduleResolution":"bundler","module":"esnext"}}',
    'src/core/f.ts': 'export function f(x:number){return x+1;}',
    'src/ui/a.ts': 'import {f} from "../core/f";export function a(){return f(1)}',
    'README.md': '# Old\n',
    'config.json': '{"x":1}',
};
const head = {
    ...base,
    'src/core/f.ts': 'export function f(x:number){return x+2;}',
    'src/ui/a.ts': 'import {f} from "../core/f";export function a(){return f(1)+f(2)}',
    'README.md': '# New\n',
    'config.json': '{"x":2}',
};
const make = (a = base, b = head) => buildViews(snapshotFromText(a, 'Before'), snapshotFromText(b, 'After'));
reviewQueries.registerMetadataAndQueryTests({ test, assert, base, head, make });
function repo(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-views-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const g = (...args) => cp.execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    g('init', '-q');
    g('config', 'user.email', 'fixture@invalid');
    g('config', 'user.name', 'Fixture');
    const write = (p, v) => {
        fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
        fs.writeFileSync(path.join(dir, p), v);
    };
    return { dir, g, write };
}
test('new Git reader captures every text type and inventory includes binary/excluded/symlink', (t) => {
    const { dir, g, write } = repo(t);
    for (const [p, v] of Object.entries(base)) write(p, v);
    write('shader.glsl', 'void main() {}');
    write('assets/blob.png', Buffer.from([0, 1, 2]));
    write('odd.dat', Buffer.from([0, 1, 2]));
    write('dist/file.txt', 'excluded');
    fs.symlinkSync('/etc/passwd', path.join(dir, 'external.md'));
    g('add', '-A');
    g('commit', '-qm', 'base');
    const r = readReviewGit(dir, 'HEAD');
    assert.equal(r.entries.length, 10);
    for (const f of ['README.md', 'config.json', 'shader.glsl']) assert.equal(typeof r.files[f], 'string');
    assert.equal(r.entries.find((e) => e.path === 'external.md').availability, 'symlink');
    assert.equal(r.entries.find((e) => e.path === 'dist/file.txt').availability, 'excluded');
    assert.equal(r.entries.find((e) => e.path === 'odd.dat').availability, 'binary');
    assert(!r.files['external.md']);
});
test('a .env file is listed with its change, without its contents; templates stay readable', (t) => {
    const { dir, g, write } = repo(t);
    const secrets = ['.env', '.env.local', 'apps/web/.env.production', '.envrc', 'deploy/production.env'];
    const templates = ['.env.example', '.env.sample', '.env.template'];
    for (const file of [...secrets, ...templates]) write(file, 'TOKEN=invented\n');
    g('add', '-A', '-f');
    g('commit', '-qm', 'base');
    for (const capture of [readReviewGit(dir, 'HEAD'), readReviewDirectory(dir, 'directory')]) {
        for (const file of secrets) {
            const entry = capture.entries.find((e) => e.path === file);
            assert.deepEqual([entry.availability, typeof entry.oid], ['excluded', 'string'], file);
            assert.equal(capture.files[file], undefined, file);
        }
        for (const file of templates) assert.equal(capture.files[file], 'TOKEN=invented\n', file);
    }
});
test('binary changes are detectable with Git object hashes; oversized file remains in inventory', (t) => {
    const { dir, g, write } = repo(t);
    write('a.ts', 'export const a=1;');
    write('large.json', '{"data":"' + 'x'.repeat(200) + '"}');
    write('image.png', Buffer.from([0, 1]));
    g('add', '-A');
    g('commit', '-qm', 'a');
    const base = readReviewGit(dir, 'HEAD', { maxFileBytes: 100 });
    write('image.png', Buffer.from([0, 2]));
    g('add', '-A');
    g('commit', '-qm', 'b');
    const head = readReviewGit(dir, 'HEAD', { maxFileBytes: 100 }),
        d = buildViews(base, head);
    assert.equal(d.artifacts.find((f) => f.path === 'image.png').status, 'modified');
    assert.equal(d.artifacts.find((f) => f.path === 'large.json').after.availability, 'oversize');
    assert.equal(d.inventoryComplete, true);
});
test('all-text capture uses immutable source and refuses huge aggregate without silent truncation', (t) => {
    const { dir, g, write } = repo(t);
    write('README.md', '# committed');
    write('src/a.ts', 'export const a=1;');
    g('add', '-A');
    g('commit', '-qm', 'a');
    write('README.md', '# dirty');
    const s = readReviewGit(dir, 'HEAD');
    assert.equal(s.files['README.md'], '# committed');
    assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# dirty');
    assert.throws(() => readReviewGit(dir, 'HEAD', { maxTotalBytes: 5 }), /maxTotalBytes/);
});
test('rename comparison retains old and new text, including Markdown', (t) => {
    const { dir, g, write } = repo(t);
    write('old.md', '# Text\n');
    g('add', '-A');
    g('commit', '-qm', 'a');
    const b = readReviewGit(dir, 'HEAD');
    g('mv', 'old.md', 'new.md');
    g('commit', '-qm', 'b');
    const h = readReviewGit(dir, 'HEAD'),
        d = buildViews(b, h, {}, { 'new.md': 'old.md' });
    assert.equal(d.artifacts.length, 1);
    assert.equal(d.artifacts[0].previousPath, 'old.md');
    assert.equal(d.artifacts[0].status, 'modified');
});
test('report embeds text safely and has no remote resources', () => {
    const d = make(base, { ...head, 'evil.md': '</script><script>globalThis.PWNED=1</script>' });
    const html = renderReviewViews(d, { modelDigest: 'fixture' });
    assert(!html.includes('</script><script>globalThis.PWNED'));
    assert(html.includes("connect-src 'none'"));
    assert(html.includes('JSON value changes'));
});
test('CLI emits all-file views and refuses overwriting results', (t) => {
    const { dir, g, write } = repo(t);
    for (const [p, v] of Object.entries(base)) write(p, v);
    g('add', '-A');
    g('commit', '-qm', 'a');
    const baseSha = g('rev-parse', 'HEAD');
    write('README.md', '# Updated');
    g('add', '-A');
    g('commit', '-qm', 'b');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-review-out-'));
    t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
    const out = path.join(outDir, 'report'),
        cli = path.resolve(__dirname, '../dist/cli/review.js'),
        args = [cli, '--repo', dir, '--base', baseSha, '--out', out];
    cp.execFileSync(process.execPath, args, { stdio: 'pipe' });
    const { data } = readReviewReport(out);
    assert(data.artifacts.find((f) => f.path === 'README.md' && f.status === 'modified'));
    assert(fs.existsSync(path.join(out, 'review.html')));
    assert.throws(() => cp.execFileSync(process.execPath, args, { stdio: 'pipe' }));
});
reviewQueries.registerRemainingQueryTests({ test, assert, base, head, make });

function writeBundleInputs(dir, baseSnap, headSnap, sha) {
    const traceBase = JSON.stringify({
        traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'step', ts: 0, dur: 2000 }],
    });
    const traceHead = JSON.stringify({
        traceEvents: [
            { ph: 'X', pid: 1, tid: 1, name: 'step', ts: 0, dur: 1000, args: { file: 'src/core/f.ts', line: 1 } },
        ],
    });
    const gatesBase = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'g1', passed: true }] });
    const gatesHead = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'g1', passed: true }] });
    const covJson = JSON.stringify({
        'src/core/f.ts': { path: 'src/core/f.ts', s: { 0: 3 }, f: { 0: 1 } },
    });
    const jestJson = JSON.stringify({
        success: true,
        testResults: [
            {
                name: 'src/core/f.test.ts',
                status: 'passed',
                startTime: 0,
                endTime: 10,
                assertionResults: [{ fullName: 'works', status: 'passed', duration: 10 }],
            },
        ],
    });

    fs.writeFileSync(path.join(dir, 'trace-base.json'), traceBase);
    fs.writeFileSync(path.join(dir, 'trace-head.json'), traceHead);
    fs.writeFileSync(path.join(dir, 'gates-base.json'), gatesBase);
    fs.writeFileSync(path.join(dir, 'gates-head.json'), gatesHead);
    fs.writeFileSync(path.join(dir, 'cov.json'), covJson);
    fs.writeFileSync(path.join(dir, 'jest-base.json'), jestJson);
    fs.writeFileSync(path.join(dir, 'jest-head.json'), jestJson);

    const baseManifest = path.join(dir, 'base-inputs.json');
    fs.writeFileSync(
        baseManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: '1111111',
            inputs: [
                { kind: 'trace-events', path: 'trace-base.json', sha256: sha(traceBase) },
                { kind: 'gates', path: 'gates-base.json', sha256: sha(gatesBase) },
                { kind: 'jest-json', path: 'jest-base.json', sha256: sha(jestJson) },
            ],
        }),
    );
    const headManifest = path.join(dir, 'head-inputs.json');
    fs.writeFileSync(
        headManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: '2222222',
            inputs: [
                { kind: 'trace-events', path: 'trace-head.json', sha256: sha(traceHead) },
                { kind: 'gates', path: 'gates-head.json', sha256: sha(gatesHead) },
                { kind: 'istanbul-coverage', path: 'cov.json', sha256: sha(covJson) },
                { kind: 'jest-json', path: 'jest-head.json', sha256: sha(jestJson) },
            ],
        }),
    );
    return { baseManifest, headManifest, gatesHead, jestJson };
}

async function assertSingleBundle(baseSnap, headSnap, baseManifest, headManifest) {
    const loadedBase = loadInputsFromManifest(baseManifest, {
        headRevision: baseSnap.revision,
        revisionSide: 'base',
        capturedFiles: baseSnap.files,
        capturedPaths: baseSnap.inventory,
    });
    const loadedHead = loadInputsFromManifest(headManifest, {
        headRevision: headSnap.revision,
        capturedFiles: headSnap.files,
        capturedPaths: headSnap.inventory,
    });

    const bundle = await assembleReviewBundle(baseSnap, headSnap, {
        title: 'Measured bundle',
        coverage: loadedHead.coverage,
        testResults: { base: loadedBase.testResults[0], head: loadedHead.testResults[0] },
        spans: { base: loadedBase.spans, head: loadedHead.spans },
        gates: { base: loadedBase.gates[0], head: loadedHead.gates[0] },
    });
    assert.equal(bundle.schemaVersion, 3);
    assert.equal(bundle.coverage.checks.inputs[0].path, 'cov.json');
    assert.match(bundle.coverage.statusLines[0], /^Revision: matched/);
    assert.equal(bundle.testResults.base.checks.inputs[0].path, 'jest-base.json');
    assert.match(bundle.testResults.base.statusLines[0], /^Revision: matched \(1111111\)/);
    assert.equal(bundle.testResults.head.checks.inputs[0].path, 'jest-head.json');
    assert.match(bundle.testResults.head.statusLines[0], /^Revision: matched \(2222222\)/);
    assert.equal(bundle.spans.base.checks.inputs[0].path, 'trace-base.json');
    assert.match(bundle.spans.base.statusLines[0], /^Revision: matched \(1111111\)/);
    assert.equal(bundle.spans.head.checks.inputs[0].path, 'trace-head.json');
    assert.match(bundle.spans.head.statusLines[0], /^Revision: matched \(2222222\)/);
    assert.equal(bundle.gates.base.checks.inputs[0].path, 'gates-base.json');
    assert.match(bundle.gates.base.statusLines[0], /^Revision: matched \(1111111\)/);
    assert.equal(bundle.gates.head.checks.inputs[0].path, 'gates-head.json');
    assert.match(bundle.gates.head.statusLines[0], /^Revision: matched \(2222222\)/);
}

async function assertMultipleBundles(dir, baseSnap, headSnap, baseManifest, gatesHead, jestJson, sha) {
    // loadCliBundleInputs carries every test-results and gates entry into the bundle without dropping any.
    const { loadCliBundleInputs } = require('../dist/cli/inputs');
    const gatesExtra = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'g2', passed: false }] });
    const jestExtra = JSON.stringify({
        success: false,
        testResults: [
            {
                name: 'src/core/g.test.ts',
                status: 'failed',
                assertionResults: [{ fullName: 'g fails', status: 'failed', duration: 4 }],
            },
        ],
    });
    fs.writeFileSync(path.join(dir, 'gates-extra.json'), gatesExtra);
    fs.writeFileSync(path.join(dir, 'jest-extra.json'), jestExtra);
    const multiHeadManifest = path.join(dir, 'multi-head-inputs.json');
    fs.writeFileSync(
        multiHeadManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: '2222222',
            inputs: [
                { kind: 'gates', path: 'gates-head.json', sha256: sha(gatesHead) },
                { kind: 'gates', path: 'gates-extra.json', sha256: sha(gatesExtra) },
                { kind: 'jest-json', path: 'jest-head.json', sha256: sha(jestJson) },
                { kind: 'jest-json', path: 'jest-extra.json', sha256: sha(jestExtra) },
            ],
        }),
    );
    const cliMulti = loadCliBundleInputs({
        inputsPath: multiHeadManifest,
        inputsBasePath: baseManifest,
        headContext: {
            headRevision: headSnap.revision,
            capturedFiles: headSnap.files,
            capturedPaths: headSnap.inventory,
        },
        baseContext: {
            headRevision: baseSnap.revision,
            revisionSide: 'base',
            capturedFiles: baseSnap.files,
            capturedPaths: baseSnap.inventory,
        },
        allowRevisionMismatch: false,
    });
    const multiBundle = await assembleReviewBundle(baseSnap, headSnap, {
        title: 'Multi measured bundle',
        ...cliMulti.measured,
    });
    assert.equal(Array.isArray(multiBundle.testResults.head), true);
    assert.deepEqual(
        multiBundle.testResults.head.map((r) => r.checks.inputs[0].path),
        ['jest-head.json', 'jest-extra.json'],
    );
    assert.equal(Array.isArray(multiBundle.gates.head), true);
    assert.deepEqual(
        multiBundle.gates.head.map((r) => r.checks.inputs[0].path),
        ['gates-head.json', 'gates-extra.json'],
    );
}

test('assembleReviewBundle attaches spans, gates, coverage and testResults with source paths and status lines', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-assemble-inputs-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sha = (buf) => require('node:crypto').createHash('sha256').update(buf).digest('hex');

    const baseSnap = { ...snapshotFromText(base, 'Before'), revision: '1111111aaaa' };
    const headSnap = { ...snapshotFromText(head, 'After'), revision: '2222222bbbb' };
    const { baseManifest, headManifest, gatesHead, jestJson } = writeBundleInputs(dir, baseSnap, headSnap, sha);
    await assertSingleBundle(baseSnap, headSnap, baseManifest, headManifest);
    await assertMultipleBundles(dir, baseSnap, headSnap, baseManifest, gatesHead, jestJson, sha);
});
