'use strict';

async function assertCritiqueCase({ assert, critiqueImage, parseCritiqueResponse, imgs }) {
    const crit = await critiqueImage({
        imagePath: imgs[0],
        runner: 'claude',
        model: 'claude-sonnet-4-5',
        spawnImpl: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({
                result: JSON.stringify({
                    first_impression: 'Radial routes around center',
                    hottest_item: 'src/state/defenseInstance',
                    defects: [
                        {
                            severity: 'blocking',
                            category: 'overlap',
                            description: 'Two labels collide',
                            location: 'ring 2',
                        },
                    ],
                    rubric_scores: { orientation: 4, legibility: 2, encoding_direction: 4, omission: 4, aesthetics: 4 },
                    overall_score: 72,
                }),
                usage: { input_tokens: 600, output_tokens: 120 },
            }),
            stderr: '',
        }),
    });
    assert.equal(crit.blockingDefects, 1);
    assert.equal(crit.evidenceComplete, true);
    assert.equal(crit.passedCritique, false);
    assert.equal(crit.judgeFamily, 'claude');

    const validCritique = {
        first_impression: 'Clear overview',
        hottest_item: 'src/core',
        defects: [],
        rubric_scores: { orientation: 4, legibility: 4, encoding_direction: 4, omission: 4, aesthetics: 4 },
    };
    for (const invalid of [
        { ...validCritique, first_impression: { text: 'Clear overview' } },
        { ...validCritique, hottest_item: false },
        { ...validCritique, defects: [{ severity: ['minor'], category: 'layout', description: 'Crowded labels' }] },
        { ...validCritique, defects: [null] },
    ]) {
        assert.equal(parseCritiqueResponse(JSON.stringify(invalid)).passedCritique, false);
    }
}

function createGoldSet(imgs) {
    const goldSet = {
        pairs: [
            { id: 'p1', source: 'owner', imageA: imgs[0], imageB: imgs[1], winner: 'A' },
            { id: 'p2', source: 'owner', imageA: imgs[0], imageB: imgs[2], winner: 'A' },
            { id: 'p3', source: 'owner', imageA: imgs[1], imageB: imgs[2], winner: 'B' },
            { id: 'p4', source: 'owner', imageA: imgs[0], imageB: imgs[1], winner: 'B' },
            { id: 'w1', source: 'worker', imageA: imgs[0], imageB: imgs[1], winner: 'A' },
        ],
    };

    return goldSet;
}

async function assertBiasedCalibration({ assert, calibrateJudge, rankCandidates, imgs, goldSet }) {
    const biasedCal = await calibrateJudge({
        goldSet,
        floor: 0.75,
        spawnImpl: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({
                result: JSON.stringify({ winner: 'LEFT' }),
                usage: { input_tokens: 100, output_tokens: 10 },
            }),
            stderr: '',
        }),
    });
    assert.equal(biasedCal.ownerTotal, 4);
    assert.equal(biasedCal.ownerFlipped, 4);
    assert.equal(biasedCal.agreement, 0);
    assert.equal(biasedCal.canRank, false);
    assert.equal(biasedCal.underpowered, true);

    const blockedRank = await rankCandidates({
        candidates: [
            { id: 'C1', image: imgs[0] },
            { id: 'C2', image: imgs[1] },
            { id: 'C3', image: imgs[2] },
        ],
        calibration: biasedCal,
        floor: 0.75,
    });
    assert.equal(blockedRank.ranked, false);
    assert.equal(blockedRank.reason, 'below-calibration-floor');
}

async function createConsistentCalibration({ assert, calibrateJudge, goldSet, fs, path }) {
    // Consistent judge matching 3/4 owner pairs = 0.75 -> meets floor and ranks >=3 candidates
    const goodCal = await calibrateJudge({
        goldSet,
        floor: 0.75,
        spawnImpl: async ({ cwd }) => {
            const left = fs.readFileSync(path.join(cwd, 'left.png'), 'utf8');
            const right = fs.readFileSync(path.join(cwd, 'right.png'), 'utf8');
            // Always prefer a > c > b
            const score = (s) => (s.includes('a.png') ? 3 : s.includes('c.png') ? 2 : 1);
            const winner = score(left) > score(right) ? 'LEFT' : 'RIGHT';
            return {
                exitCode: 0,
                stdout: JSON.stringify({
                    result: JSON.stringify({ winner }),
                    usage: { input_tokens: 100, output_tokens: 10 },
                }),
                stderr: '',
            };
        },
    });
    assert.equal(goodCal.agreement, 0.75);
    assert.equal(goodCal.canRank, true);
    assert.ok(goodCal.uncertainty.low < 0.75 && goodCal.uncertainty.high > 0.75);

    return goodCal;
}

async function assertJudgeMismatch({ assert, rankCandidates, imgs, goodCal }) {
    let mismatchCalled = false;
    const mismatchRank = await rankCandidates({
        candidates: [
            { id: 'C1', image: imgs[0] },
            { id: 'C2', image: imgs[1] },
            { id: 'C3', image: imgs[2] },
        ],
        calibration: goodCal,
        runner: 'gemini',
        model: 'gemini-test',
        spawnImpl: async () => {
            mismatchCalled = true;
        },
    });
    assert.equal(mismatchRank.reason, 'calibration-judge-mismatch');
    assert.equal(mismatchCalled, false);

    for (const calibration of [
        { ...goodCal, runner: 'gemini' },
        { ...goodCal, model: 'other-model' },
    ]) {
        let called = false;
        const result = await rankCandidates({
            candidates: [
                { id: 'C1', image: imgs[0] },
                { id: 'C2', image: imgs[1] },
                { id: 'C3', image: imgs[2] },
            ],
            calibration,
            spawnImpl: async () => {
                called = true;
            },
        });
        assert.equal(result.reason, 'calibration-judge-mismatch');
        assert.equal(called, false);
    }
}

async function assertRankedCandidates({ assert, rankCandidates, imgs, goodCal, fs, path }) {
    const ranked = await rankCandidates({
        candidates: [
            { id: 'C1', image: imgs[0] },
            { id: 'C2', image: imgs[1] },
            { id: 'C3', image: imgs[2] },
        ],
        calibration: goodCal,
        floor: 0.75,
        spawnImpl: async ({ cwd }) => {
            const left = fs.readFileSync(path.join(cwd, 'left.png'), 'utf8');
            const right = fs.readFileSync(path.join(cwd, 'right.png'), 'utf8');
            const score = (s) => (s.includes('a.png') ? 3 : s.includes('c.png') ? 2 : 1);
            const winner = score(left) > score(right) ? 'LEFT' : 'RIGHT';
            return {
                exitCode: 0,
                stdout: JSON.stringify({
                    result: JSON.stringify({ winner }),
                    usage: { input_tokens: 100, output_tokens: 10 },
                }),
                stderr: '',
            };
        },
    });
    assert.equal(ranked.ranked, true);
    assert.deepEqual(
        ranked.standings.map((s) => s.id),
        ['C1', 'C3', 'C2'],
    );
}

function registerVisionCase(test, context) {
    const { assert, fs, path, makeTempDir, importFromTestEntry } = context;

    test('vision judge critiques screenshots, calibrates with position-swap flip detection, and enforces ranking floor', async (t) => {
        const { critiqueImage, calibrateJudge, rankCandidates, parseCritiqueResponse } = await importFromTestEntry(
            'tools/agent-eval/vision-judge.mjs',
        );
        const root = makeTempDir(t, 'archlens-vision-');
        const imgs = ['a.png', 'b.png', 'c.png'].map((n) => {
            const p = path.join(root, n);
            fs.writeFileSync(p, `PNG_${n}`);
            return p;
        });

        await assertCritiqueCase({ assert, critiqueImage, parseCritiqueResponse, imgs });
        const goldSet = createGoldSet(imgs);
        await assertBiasedCalibration({ assert, calibrateJudge, rankCandidates, imgs, goldSet });
        const goodCal = await createConsistentCalibration({ assert, calibrateJudge, goldSet, fs, path });
        await assertJudgeMismatch({ assert, rankCandidates, imgs, goodCal });
        await assertRankedCandidates({ assert, rankCandidates, imgs, goodCal, fs, path });
    });
}

function registerScorecardCase(test, context) {
    const { assert, fs, path, spawnSync, makeTempDir, projectRoot, createScorecardFixture, importFromTestEntry } =
        context;

    test('per-view scorecard evaluates both surfaces, round cap, logged changes and renders safe HTML', async (t) => {
        const { evaluateScorecard, writeScorecard } = await importFromTestEntry('tools/agent-eval/scorecard.mjs');
        const root = makeTempDir(t, 'archlens-scorecard-');
        const { scorecard, html, jsonOut, htmlOut } = createScorecardFixture({ root, writeScorecard, path });
        assert.equal(scorecard.roundsUsed, 3);
        assert.equal(scorecard.agentSurface.decision, 'drop');
        assert.equal(scorecard.peopleSurface.decision, 'ship');
        assert.equal(scorecard.decision, 'ship-people-only');
        assert.equal(scorecard.visionJudge.sameFamilyJudging, 'same-family judging (claude)');
        assert.ok(fs.existsSync(jsonOut));
        assert.ok(fs.existsSync(htmlOut));
        assert.ok(!html.includes('<script>alert(1)</script>'), 'HTML must escape user strings');
        assert.match(html, /same-family judging \(claude\)/);
        assert.match(html, /Added ±1 ms tolerance/);

        const incomplete = evaluateScorecard({
            view: 'VO',
            hardGates: { claims: { summary: 'No result recorded' } },
            visionJudge: { critique: { defects: [], passedCritique: false, evidenceComplete: false } },
            pictureAlone: { correct: 9, total: 10 },
        });
        assert.equal(incomplete.peopleSurface.hardGatesPassed, null);
        assert.deepEqual(incomplete.peopleSurface.missingHardGates, ['claims']);
        assert.equal(incomplete.peopleSurface.noBlockingDefects, null);
        assert.equal(incomplete.peopleSurface.decision, 'research');
        assert.equal(incomplete.peopleSurface.blockingDefects, 0);
        assert.equal(incomplete.visionJudge.critiqueEvidenceComplete, false);
        const { renderScorecardHtml } = await importFromTestEntry('tools/agent-eval/scorecard.mjs');
        assert.match(renderScorecardHtml(incomplete), /Critique evidence: MISSING/);
        const legacyCritique = evaluateScorecard({
            view: 'VO',
            visionJudge: { critique: { defects: [], passedCritique: true } },
            pictureAlone: { correct: 9, total: 10 },
        });
        assert.equal(legacyCritique.peopleSurface.critiqueStatus, 'MISSING');
        assert.equal(legacyCritique.peopleSurface.decision, 'research');
        assert.equal(legacyCritique.visionJudge.critiqueEvidenceComplete, false);
        const scorecardCli = path.join(projectRoot, 'tools/agent-eval/scorecard.mjs');
        for (const [i, critique] of [
            { hottestItem: 'false', defects: [], evidenceComplete: true, passedCritique: true },
            { firstImpression: 'old normalized value', defects: [], evidenceComplete: true, passedCritique: true },
        ].entries()) {
            const legacyInput = path.join(root, `legacy-${i}.json`);
            const legacyOutput = path.join(root, `legacy-${i}-scorecard.json`);
            fs.writeFileSync(
                legacyInput,
                JSON.stringify({
                    view: 'VO',
                    hardGates: { claims: { pass: true } },
                    visionJudge: { critique },
                    pictureAlone: { correct: 9, total: 10 },
                }),
            );
            const result = spawnSync(
                process.execPath,
                [scorecardCli, '--input', legacyInput, '--json-out', legacyOutput],
                {
                    encoding: 'utf8',
                },
            );
            assert.equal(result.status, 0, result.stderr);
            const legacyScorecard = JSON.parse(fs.readFileSync(legacyOutput, 'utf8'));
            assert.equal(legacyScorecard.peopleSurface.critiqueStatus, 'MISSING');
            assert.equal(legacyScorecard.peopleSurface.decision, 'research');
        }
        const blockedCritique = evaluateScorecard({
            view: 'VO',
            visionJudge: {
                critique: {
                    evidenceComplete: true,
                    validationVersion: 1,
                    passedCritique: false,
                    defects: [{ severity: 'blocking' }],
                },
            },
        });
        assert.equal(blockedCritique.peopleSurface.critiqueStatus, 'BLOCKED');
        assert.match(renderScorecardHtml(blockedCritique), /Critique evidence: BLOCKED/);

        // Agent speed-win path (+30% faster with tokens <= +10%)
        const speedWinSc = evaluateScorecard({
            view: 'ML',
            rounds: [
                {
                    round: 1,
                    arms: {
                        PQ: { score: 50, scoreMax: 50, net_tokens: 13000, wall_seconds: 20.0 },
                        RJ: { score: 50, scoreMax: 50, net_tokens: 12000, wall_seconds: 35.0 },
                    },
                },
            ],
        });
        assert.equal(speedWinSc.agentSurface.latest.speedWin, true);
        assert.equal(speedWinSc.agentSurface.decision, 'ship');
    });
}

function registerJudgeCases(test, context) {
    registerVisionCase(test, context);
    registerScorecardCase(test, context);
}

module.exports = registerJudgeCases;
