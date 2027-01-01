const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { MEASURED_NOISE_THRESHOLD } = require('../../dist/runtime/delta');
const { validateRuntimeDeltaFacts } = require('../../dist/runtime/validate');
const { readReviewReport } = require('../../dist/review/stored');
const { encodeRuntimeDeltaCards, encodeRuntimeDeltaText } = require('../../dist/pictures/encode');
const { verifyRuntimeDelta } = require('../../dist/pictures/verify');
const { assertAncestryWarnings } = require('./runtime-delta-cases.cjs');

function makeDeltaSourceFiles() {
    const baseFiles = {
        'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
        'src/state/combat/attack.ts': [
            "import { addVec } from '../../engine/math/vec';",
            "import { paintFrame } from '../../engine/render/draw';",
            'export function stepAttack(): number {',
            '    return addVec(1) + paintFrame(2);',
            '}',
        ].join('\n'),
        'src/engine/math/vec.ts': 'export function addVec(x: number): number {\n    return x + 1;\n}\n',
        'src/engine/render/draw.ts': 'export function paintFrame(n: number): number {\n    return n * 2;\n}\n',
    };
    const headFiles = {
        ...baseFiles,
        'src/state/combat/attack.ts': [
            "import { addVec } from '../../engine/math/vec';",
            "import { paintFrame } from '../../engine/render/draw';",
            "import { emitSound } from '../../engine/audio/sfx';",
            'export function stepAttack(): number {',
            '    return addVec(1) + paintFrame(2) + emitSound(3);',
            '}',
        ].join('\n'),
        'src/engine/audio/sfx.ts': 'export function emitSound(n: number): number {\n    return n + 5;\n}\n',
    };
    return { baseFiles, headFiles };
}

function createDeltaRepository(tmpDir, baseFiles, headFiles) {
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (...args) => {
        const res = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' });
        assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
        return res.stdout.trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    for (const [rel, content] of Object.entries(baseFiles)) {
        const abs = path.join(repoDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    git('add', '.');
    git('commit', '-m', 'base commit');
    const baseRev = git('rev-parse', 'HEAD');

    // Create a sibling branch off baseRev so base vs sibling test covers non-ancestor commits.
    git('checkout', '-b', 'side-branch');
    fs.writeFileSync(
        path.join(repoDir, 'src/engine/render/draw.ts'),
        'export function paintFrame(n: number): number {\n    return n * 3;\n}\n',
    );
    git('commit', '-am', 'side branch commit');
    const sideRev = git('rev-parse', 'HEAD');

    git('checkout', 'main');
    for (const [rel, content] of Object.entries(headFiles)) {
        const abs = path.join(repoDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    git('add', '.');
    git('commit', '-m', 'head commit');
    const headRev = git('rev-parse', 'HEAD');
    return { repoDir, baseRev, headRev, sideRev };
}

function createDeltaProfiles(tmpDir, baseRev, headRev, baseFiles, headFiles, writeFixtureProfileBundle) {
    const writeExactProfile = (dir, rev, cmd, srcMap, chains, seq, deltasUs) =>
        writeFixtureProfileBundle(dir, {
            revision: rev,
            command: cmd,
            sourceFiles: srcMap,
            samples: { chains, seq },
            timeDeltas: deltasUs,
        });

    const baseSrcMap = {
        attack: { relPath: 'src/state/combat/attack.ts', code: baseFiles['src/state/combat/attack.ts'] },
        vec: { relPath: 'src/engine/math/vec.ts', code: baseFiles['src/engine/math/vec.ts'] },
        draw: { relPath: 'src/engine/render/draw.ts', code: baseFiles['src/engine/render/draw.ts'] },
    };
    const headSrcMap = {
        attack: { relPath: 'src/state/combat/attack.ts', code: headFiles['src/state/combat/attack.ts'] },
        vec: { relPath: 'src/engine/math/vec.ts', code: headFiles['src/engine/math/vec.ts'] },
        draw: { relPath: 'src/engine/render/draw.ts', code: headFiles['src/engine/render/draw.ts'] },
        sfx: { relPath: 'src/engine/audio/sfx.ts', code: headFiles['src/engine/audio/sfx.ts'] },
    };

    const mkEqual = (counts) => {
        const seq = [];
        for (const [k, n] of Object.entries(counts)) {
            for (let i = 0; i < n; i++) seq.push(k);
        }
        return { seq, deltas: seq.map(() => 10_000) };
    };

    // Base: combat->render = 60%, combat->math = 15%, render->math = 25%; folder self: render 60%, math 40%.
    const baseDir = path.join(tmpDir, 'prof-base');
    const baseEq = mkEqual({ combatRender: 12, combatMath: 3, renderMath: 5 });
    const baseManifest = writeExactProfile(
        baseDir,
        baseRev,
        `node probe.cjs --out ${baseDir} --scenario battle`,
        baseSrcMap,
        {
            combatRender: [
                ['attack', 'paintFrame(2)'],
                ['draw', 'return n * 2'],
            ],
            combatMath: [
                ['attack', 'addVec(1)'],
                ['vec', 'return x + 1'],
            ],
            renderMath: [
                ['draw', 'return n * 2'],
                ['vec', 'return x + 1'],
            ],
        },
        baseEq.seq,
        baseEq.deltas,
    );

    // Head: combat->math = 11/20 (55%, +40pp -> hotter!), combat->audio = 5/20 (25%, new & hotter!),
    //       render->math = 4/20 (20%, -5pp -> within-noise), combat->render = gone (-60pp -> cooler!).
    // Folder self: math = 15/20 (75%, +35pp -> hotter!), render = 0% (gone, -60pp -> cooler!), audio = 5/20 (25%, new & hotter!).
    const headDir = path.join(tmpDir, 'prof-head');
    const headEq = mkEqual({ combatMath: 11, combatAudio: 5, renderMath: 4 });
    const headManifest = writeExactProfile(
        headDir,
        headRev,
        `node probe.cjs --out ${headDir} --scenario battle`,
        headSrcMap,
        {
            combatMath: [
                ['attack', 'addVec(1)'],
                ['vec', 'return x + 1'],
            ],
            combatAudio: [
                ['attack', 'emitSound(3)'],
                ['sfx', 'return n + 5'],
            ],
            renderMath: [
                ['draw', 'return n * 2'],
                ['vec', 'return x + 1'],
            ],
        },
        headEq.seq,
        headEq.deltas,
    );
    return { baseManifest, headManifest, writeExactProfile };
}

function createComparisonReview(tmpDir, repoDir, baseRev, headRev, headManifest, baseManifest) {
    const reviewOut = path.join(tmpDir, 'review-out');
    const reviewCli = path.resolve(__dirname, '../../dist/cli/review.js');
    const revRes = spawnSync(
        process.execPath,
        [
            reviewCli,
            '--repo',
            repoDir,
            '--base',
            baseRev,
            '--head',
            headRev,
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
            '--out',
            reviewOut,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(revRes.status, 0, revRes.stderr);

    const report = readReviewReport(reviewOut).data;
    const html = fs.readFileSync(path.join(reviewOut, 'review.html'), 'utf8');
    const delta = validateRuntimeDeltaFacts(report.runtimeDelta);

    assert.equal(delta.mode, 'comparison');
    assert.equal(delta.ancestry, 'ancestor');
    assert.equal(delta.scenario, 'matched');
    assert.deepEqual(delta.warnings, []);
    assert.deepEqual(delta.threshold, MEASURED_NOISE_THRESHOLD);
    return { reviewOut, reviewCli, report, html, delta };
}

function assertComparisonRoutes(delta, html) {
    const findRoute = (c, d) => delta.routes.find((r) => r.callerFolder === c && r.calleeFolder === d);
    const rHot = findRoute('state/combat', 'engine/math');
    assert.equal(rHot.verdict, 'hotter');
    assert.equal(rHot.presence, 'both');
    assert.equal(rHot.shareDelta, 0.4);

    const rCool = findRoute('state/combat', 'engine/render');
    assert.equal(rCool.verdict, 'cooler');
    assert.equal(rCool.presence, 'gone');
    assert.equal(rCool.shareDelta, -0.6);

    const rNew = findRoute('state/combat', 'engine/audio');
    assert.equal(rNew.verdict, 'hotter');
    assert.equal(rNew.presence, 'new');
    assert.equal(rNew.shareDelta, 0.25);

    const rNoise = findRoute('engine/render', 'engine/math');
    assert.equal(rNoise.verdict, 'within-noise');
    assert.equal(rNoise.presence, 'both');

    const fMath = delta.folders.find((f) => f.folder === 'engine/math');
    assert.equal(fMath.verdict, 'hotter');
    const fRender = delta.folders.find((f) => f.folder === 'engine/render');
    assert.equal(fRender.verdict, 'cooler');
    assert.equal(fRender.presence, 'both');
    assert.equal(fRender.headSelfShare, 0);
    const fAudio = delta.folders.find((f) => f.folder === 'engine/audio');
    assert.equal(fAudio.verdict, 'hotter');
    assert.equal(fAudio.presence, 'new');
    assert(html.includes('runtime-delta-panel'), 'review.html must bundle the runtime-delta panel');
    assert(html.includes(MEASURED_NOISE_THRESHOLD.source), 'review.html must carry threshold provenance');
}

function assertDeltaPictureOutput(tmpDir, delta, reviewOut, headManifest, baseManifest) {
    // Compact text via pictures CLI --view runtime-delta
    const picCli = path.resolve(__dirname, '../../dist/cli/pictures.js');
    const picOut = path.join(tmpDir, 'pic-delta');
    const picRes = spawnSync(
        process.execPath,
        [
            picCli,
            '--report',
            reviewOut,
            '--view',
            'runtime-delta',
            '--inputs',
            headManifest,
            '--inputs-base',
            baseManifest,
            '--out',
            picOut,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(picRes.status, 0, picRes.stderr);
    const deltaTxt = fs.readFileSync(path.join(picOut, 'overview.txt'), 'utf8');
    assert.match(
        deltaTxt,
        /Threshold: route \|Δshare\| & folder \|ΔselfShare\| > max\(1\.5 pp, 20% × max\(base, head\)\), min share 1\.0%/,
    );
    assert(deltaTxt.includes(MEASURED_NOISE_THRESHOLD.source));
    assert.match(deltaTxt, /route\tstate\/combat\tengine\/math\tboth\thotter/);
    assert.match(deltaTxt, /route\tstate\/combat\tengine\/render\tgone\tcooler/);
    assert.match(deltaTxt, /route\tstate\/combat\tengine\/audio\tnew\thotter/);
    assert.match(deltaTxt, /route\tengine\/render\tengine\/math\tboth\twithin-noise/);
    verifyRuntimeDelta(delta, deltaTxt, encodeRuntimeDeltaCards(delta));
    return picCli;
}

function assertSnapshotMode(tmpDir, repoDir, headRev, headManifest, reviewCli) {
    // Snapshot mode (single profile, no --inputs-base) must state "no base profile: no change claim".
    const snapOut = path.join(tmpDir, 'review-snap');
    const snapRes = spawnSync(
        process.execPath,
        [reviewCli, '--repo', repoDir, '--head', headRev, '--inputs', headManifest, '--out', snapOut],
        { encoding: 'utf8' },
    );
    assert.equal(snapRes.status, 0, snapRes.stderr);
    const snapReport = readReviewReport(snapOut).data;
    assert.equal(snapReport.runtimeDelta.mode, 'snapshot');
    assert.equal(snapReport.runtimeDelta.claimNote, 'no base profile: no change claim');
    const snapTxt = encodeRuntimeDeltaText(snapReport.runtimeDelta);
    assert(snapTxt.includes('no base profile: no change claim'));
    verifyRuntimeDelta(snapReport.runtimeDelta, snapTxt, encodeRuntimeDeltaCards(snapReport.runtimeDelta));
    return snapReport;
}

function assertComparisonPanels(report, snapReport, warnReport, withRuntimeDeltaDom) {
    const { slimReport } = require('../../dist/server/review');
    assert.deepEqual(slimReport(report).runtimeDelta, report.runtimeDelta);
    withRuntimeDeltaDom((collectText) => {
        const { runtimeDeltaPanel } = require('../../dist/review-viewer/runtime-delta');
        const cmpText = collectText(runtimeDeltaPanel(JSON.parse(JSON.stringify(report.runtimeDelta))));
        assert(cmpText.includes('Runtime delta'));
        assert(cmpText.includes(MEASURED_NOISE_THRESHOLD.source));
        assert(cmpText.includes('hotter') && cmpText.includes('cooler') && cmpText.includes('within noise'));
        const snapPanelText = collectText(runtimeDeltaPanel(JSON.parse(JSON.stringify(snapReport.runtimeDelta))));
        assert(snapPanelText.includes('Runtime snapshot'));
        assert(snapPanelText.includes('no base profile: no change claim'));
        const warnPanelText = collectText(runtimeDeltaPanel(JSON.parse(JSON.stringify(warnReport.runtimeDelta))));
        assert(warnPanelText.toLowerCase().includes('not an ancestor'));
        assert(warnPanelText.toLowerCase().includes('scenario differs'));
    });
}

function assertMissingBaseInputs(tmpDir, repoDir, headRev, reviewOut, baseManifest, reviewCli, picCli) {
    // Reject --inputs-base without --inputs on both CLIs
    const noHeadRev = spawnSync(
        process.execPath,
        [
            reviewCli,
            '--repo',
            repoDir,
            '--head',
            headRev,
            '--inputs-base',
            baseManifest,
            '--out',
            path.join(tmpDir, 'bad1'),
        ],
        { encoding: 'utf8' },
    );
    assert.equal(noHeadRev.status, 1);
    assert.match(noHeadRev.stderr, /--inputs-base requires --inputs/);
    const noHeadPic = spawnSync(process.execPath, [picCli, '--report', reviewOut, '--inputs-base', baseManifest], {
        encoding: 'utf8',
    });
    assert.equal(noHeadPic.status, 1);
    assert.match(noHeadPic.stderr, /--inputs-base requires --inputs/);
}

function registerRuntimeDeltaTests(test, fixture, withRuntimeDeltaDom) {
    const { writeFixtureProfileBundle } = fixture;
    test('runtime-delta compares base and head shares against measured threshold, adds new/gone routes, and flags snapshot/ancestry/scenario', (t) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-runtime-delta-'));
        t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
        const { baseFiles, headFiles } = makeDeltaSourceFiles();
        const { repoDir, baseRev, headRev, sideRev } = createDeltaRepository(tmpDir, baseFiles, headFiles);
        const { baseManifest, headManifest, writeExactProfile } = createDeltaProfiles(
            tmpDir,
            baseRev,
            headRev,
            baseFiles,
            headFiles,
            writeFixtureProfileBundle,
        );
        const { reviewOut, reviewCli, report, html, delta } = createComparisonReview(
            tmpDir,
            repoDir,
            baseRev,
            headRev,
            headManifest,
            baseManifest,
        );
        assertComparisonRoutes(delta, html);
        const picCli = assertDeltaPictureOutput(tmpDir, delta, reviewOut, headManifest, baseManifest);
        const snapReport = assertSnapshotMode(tmpDir, repoDir, headRev, headManifest, reviewCli);
        const warnReport = assertAncestryWarnings(
            tmpDir,
            repoDir,
            headRev,
            headManifest,
            sideRev,
            baseFiles,
            reviewCli,
            writeExactProfile,
        );
        assertComparisonPanels(report, snapReport, warnReport, withRuntimeDeltaDom);
        assertMissingBaseInputs(tmpDir, repoDir, headRev, reviewOut, baseManifest, reviewCli, picCli);
    });
}

module.exports = registerRuntimeDeltaTests;
