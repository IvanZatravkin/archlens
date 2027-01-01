const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { validateRuntimeFacts } = require('../../dist/runtime/validate');
const { validateConnectorResult } = require('../../dist/connectors/validate');
const { readRuntimeConnectorResult } = require('../../dist/cli/runtime-adapter');
const { decidePictureMode, encodeRuntimeRoutesCards, encodeRuntimeRoutesText } = require('../../dist/pictures/encode');
const { PICTURE_REGISTRY, describeViewEntry } = require('../../dist/pictures/render');
const { verifyRuntimeRoutes } = require('../../dist/pictures/verify');
const { writeReviewReport } = require('../../dist/review/stored');

function writeRuntimeCliCapture(tmpDir, files, compileFixtureSource, findGeneratedPos) {
    const bundleDir = path.join(tmpDir, 'bundle');
    fs.mkdirSync(bundleDir, { recursive: true });
    const compiled = new Map();
    for (const [name, repoPath] of [
        ['attack.js', 'src/state/combat/attack.ts'],
        ['vec.js', 'src/engine/math/vec.ts'],
        ['draw.js', 'src/engine/render/draw.ts'],
    ]) {
        const res = compileFixtureSource(repoPath, files[repoPath]);
        compiled.set(name, res);
        fs.writeFileSync(path.join(bundleDir, name), res.code);
        fs.writeFileSync(path.join(bundleDir, `${name}.map`), JSON.stringify(res.mapJson));
    }
    fs.writeFileSync(path.join(bundleDir, 'vendor-chunk.js'), 'export const vendor = 1;\n');

    const callVec = findGeneratedPos(compiled.get('attack.js').code, 'addVec(1)');
    const callCb = findGeneratedPos(compiled.get('attack.js').code, 'cb(v)');
    const vecBody = findGeneratedPos(compiled.get('vec.js').code, 'return x + 1');
    const drawBody = findGeneratedPos(compiled.get('draw.js').code, 'return n * 2');
    const cpuProfile = {
        nodes: [
            { id: 1, callFrame: { url: '', lineNumber: -1, columnNumber: -1 }, children: [2, 4] },
            {
                id: 2,
                callFrame: { url: 'http://local/attack.js', lineNumber: callVec.line0, columnNumber: callVec.col0 },
                children: [3],
            },
            { id: 3, callFrame: { url: 'http://local/vec.js', lineNumber: vecBody.line0, columnNumber: vecBody.col0 } },
            {
                id: 4,
                callFrame: { url: 'http://local/attack.js', lineNumber: callCb.line0, columnNumber: callCb.col0 },
                children: [5],
            },
            {
                id: 5,
                callFrame: { url: 'http://local/draw.js', lineNumber: drawBody.line0, columnNumber: drawBody.col0 },
            },
        ],
        samples: [3, 5],
        timeDeltas: [2000, 3000],
    };
    const vecFnOffset = findGeneratedPos(compiled.get('vec.js').code, 'function addVec').offset;
    const coverage = {
        result: [
            {
                url: 'http://local/vec.js',
                functions: [
                    {
                        functionName: 'addVec',
                        ranges: [{ startOffset: vecFnOffset, endOffset: vecFnOffset + 10, count: 9 }],
                    },
                ],
            },
        ],
    };

    fs.writeFileSync(path.join(tmpDir, 'battle.cpuprofile'), JSON.stringify(cpuProfile));
    fs.writeFileSync(path.join(tmpDir, 'coverage.json'), JSON.stringify(coverage));
    const manifestPath = path.join(tmpDir, 'runtime.json');
    fs.writeFileSync(
        manifestPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'abc1234',
            cpuProfilePath: 'battle.cpuprofile',
            coveragePath: 'coverage.json',
            sourceRoot: '.worktrees/rev1/',
            bundles: [
                { bundlePath: 'bundle/attack.js', sourceMapPath: 'bundle/attack.js.map' },
                { bundlePath: 'bundle/vec.js', sourceMapPath: 'bundle/vec.js.map' },
                { bundlePath: 'bundle/draw.js', sourceMapPath: 'bundle/draw.js.map' },
                { bundlePath: 'bundle/vendor-chunk.js' },
            ],
        }),
    );
    return manifestPath;
}

function assertRuntimeConnectionAndEncoding(manifestPath, report) {
    const connResult = validateConnectorResult(readRuntimeConnectorResult(manifestPath, report), validateRuntimeFacts);
    assert.equal(connResult.checks.revision.status, 'matched');
    assert.equal(connResult.checks.content.status, 'matched');
    assert.equal(connResult.checks.content.matchedFiles, 3);
    assert.equal(connResult.checks.content.mappedFiles, 3);
    assert.equal(connResult.facts.unmappedScripts, 1);

    const desc = describeViewEntry(PICTURE_REGISTRY['runtime-routes']);
    assert.equal(desc.hasPicture, false);
    assert.equal(desc.defaultOutput, 'text');
    assert.equal(decidePictureMode('x'.repeat(50_000), 'auto', false), 'text');

    const text = encodeRuntimeRoutesText(connResult.facts);
    const cards = encodeRuntimeRoutesCards(connResult.facts);
    verifyRuntimeRoutes(connResult.facts, text, cards);
    assert.match(text, /Revision: matched/);
    assert.match(text, /Content check: 3 of 3 mapped files match/);
    assert.match(text, /Missing input: bundle\/vendor-chunk\.js\.map/);
    assert.match(text, /Caveat \(window\):/);
    assert.match(text, /Caveat \(libraries\):/);
    assert.match(text, /Caveat \(overhead\):/);
    assert.match(cards.cards['state/combat'], /src\/state\/combat\/attack\.ts:\d+/);
}

function assertRuntimeRevisionMismatch(manifestPath, report, tmpDir) {
    // Revision mismatch stops by default, passes when allowRevisionMismatch=true, and distinguishes capture head vs base.
    const mismatchManifest = path.join(tmpDir, 'mismatch.json');
    fs.writeFileSync(
        mismatchManifest,
        JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')), revision: 'deadbeef' }),
    );
    assert.throws(
        () => readRuntimeConnectorResult(mismatchManifest, report),
        /does not match capture head revision abc1234deadbeef/,
    );
    const allowedMismatch = readRuntimeConnectorResult(mismatchManifest, report, { allowRevisionMismatch: true });
    assert.equal(allowedMismatch.checks.revision.status, 'mismatch');
    assert.equal(
        allowedMismatch.statusLines[0],
        'Revision: mismatch (deadbeef does not match capture head abc1234deadbeef).',
    );

    assert.throws(
        () => readRuntimeConnectorResult(mismatchManifest, report, { side: 'base' }),
        /does not match capture base revision abc1234deadbeef/,
    );
    const allowedBaseMismatch = readRuntimeConnectorResult(mismatchManifest, report, {
        side: 'base',
        allowRevisionMismatch: true,
    });
    assert.equal(allowedBaseMismatch.checks.revision.status, 'mismatch');
    assert.equal(
        allowedBaseMismatch.statusLines[0],
        'Revision: mismatch (deadbeef does not match capture base abc1234deadbeef).',
    );
}

function assertRuntimeContentMismatch(manifestPath, report) {
    // Content mismatch is caught when embedded source differs from capture.
    const alteredReport = {
        ...report,
        review: {
            ...report.review,
            sources: {
                ...report.review.sources,
                head: {
                    ...report.review.sources.head,
                    'src/engine/math/vec.ts': 'export function addVec(x: number) { return x + 99; }\n',
                },
            },
        },
    };
    const contentMismatch = readRuntimeConnectorResult(manifestPath, alteredReport);
    assert.equal(contentMismatch.checks.content.status, 'mismatch');
    assert.deepEqual(contentMismatch.checks.content.mismatchedFiles, ['src/engine/math/vec.ts']);
}

function assertMissingRuntimeProfile(manifestPath, report, tmpDir) {
    // Missing cpuprofile returns facts=null with structured missingInputs.
    const missingProfManifest = path.join(tmpDir, 'missing-prof.json');
    fs.writeFileSync(
        missingProfManifest,
        JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')), cpuProfilePath: 'absent.cpuprofile' }),
    );
    const missingRes = readRuntimeConnectorResult(missingProfManifest, report);
    assert.equal(missingRes.facts, null);
    assert.equal(missingRes.checks.presence, 'missing');
    assert.equal(missingRes.checks.missingInputs[0].kind, 'cpuprofile');
}

function assertRuntimeCliOutput(manifestPath, tmpDir, report) {
    // CLI emits overview.txt + cards/ (no overview.png) and refuses --mode picture.
    const reportPath = path.join(tmpDir, 'review');
    writeReviewReport(reportPath, report);
    const cli = path.resolve(__dirname, '../../dist/cli/pictures.js');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

    const listed = run('--report', reportPath, '--inputs', manifestPath);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /runtime-routes\ttext\t\d+B\ttext\nruntime-delta\ttext\t\d+B\ttext\n$/);

    const outDir = path.join(tmpDir, 'out-runtime');
    const emitted = run('--report', reportPath, '--view', 'runtime-routes', '--inputs', manifestPath, '--out', outDir);
    assert.equal(emitted.status, 0, emitted.stderr);
    assert(fs.existsSync(path.join(outDir, 'overview.txt')));
    assert(fs.existsSync(path.join(outDir, 'cards', 'INDEX.txt')));
    assert(fs.existsSync(path.join(outDir, 'cards', 'state', 'combat.txt')));
    assert(!fs.existsSync(path.join(outDir, 'overview.png')));

    const forcedPic = run(
        '--report',
        reportPath,
        '--view',
        'runtime-routes',
        '--inputs',
        manifestPath,
        '--mode',
        'picture',
        '--out',
        path.join(tmpDir, 'out-pic'),
    );
    assert.equal(forcedPic.status, 1);
    assert.match(forcedPic.stderr, /has no picture renderer/);
}

function registerRuntimeCliTests(test, fixture) {
    const { makeFixtureReport, compileFixtureSource, findGeneratedPos } = fixture;
    test('runtime adapter, text/cards encoding, registry, and CLI handle checks and text-only output', (t) => {
        const { files, report } = makeFixtureReport();
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-runtime-'));
        t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
        const manifestPath = writeRuntimeCliCapture(tmpDir, files, compileFixtureSource, findGeneratedPos);
        assertRuntimeConnectionAndEncoding(manifestPath, report);
        assertRuntimeRevisionMismatch(manifestPath, report, tmpDir);
        assertRuntimeContentMismatch(manifestPath, report);
        assertMissingRuntimeProfile(manifestPath, report, tmpDir);
        assertRuntimeCliOutput(manifestPath, tmpDir, report);
    });
}

module.exports = registerRuntimeCliTests;
