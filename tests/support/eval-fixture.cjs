'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function makeTempDir(t, prefix = 'archlens-agent-eval-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function createSyntheticRoundFixture({ t, makeTempDir, fs, path }) {
    const root = makeTempDir(t, 'archlens-synth-eval-');
    const roundDir = path.join(root, 'round');
    const runsDir = path.join(roundDir, 'runs');
    const keysDir = path.join(root, 'external-keys');
    const scoresFile = path.join(root, 'out', 'scores.json');

    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(keysDir, { recursive: true });

    fs.writeFileSync(
        path.join(keysDir, 'key-SV1.json'),
        JSON.stringify({
            meta: { refArm: 'RJ' },
            questions: {
                1: { type: 'set', expected: ['alpha', 'beta'], partial: true, surface: 'fuzzy', weight: 1 },
                2: { type: 'enum', expected: 'C', choices: ['A', 'B', 'C', 'D'], surface: 'fuzzy', weight: 1 },
                3: { type: 'enum', expected: 'yes', choices: ['yes', 'no'], surface: 'fuzzy', weight: 1 },
                4: {
                    type: 'set',
                    expected: ['alpha', 'beta', 'gamma'],
                    k: 2,
                    partial: true,
                    surface: 'fuzzy',
                    weight: 1,
                },
                5: { type: 'ranked_list', expected: ['alpha', 'beta'], surface: 'fuzzy', weight: 1 },
                7: { type: 'number', expected: 1250, tolerance: 1, surface: 'exact', weight: 1 },
                8: { type: 'number', expected: -7, tolerance: 0, surface: 'exact', weight: 1 },
            },
        }),
    );

    const writeRun = (cell, payload) => {
        fs.writeFileSync(path.join(runsDir, `${cell}.json`), JSON.stringify(payload));
    };

    writeRun('SV1-empty-r1', {
        cell: 'SV1-empty-r1',
        status: 'SUCCESS',
        answer: 'Q1: unknown\nQ2: unknown\n',
        input_tokens: 5700,
        output_tokens: 300,
        thinking_tokens: 200,
        total_tokens: 6000,
        wall_seconds: 5.0,
    });

    for (const [rep, tot, wall] of [
        ['r1', 17500, 20.0],
        ['r2', 18000, 22.0],
        ['r3', 19000, 25.0],
    ]) {
        writeRun(`SV1-T1Q-${rep}`, {
            cell: `SV1-T1Q-${rep}`,
            status: 'SUCCESS',
            answer: [
                'Q1: {src/alpha/, beta} (from [beta.txt](file:///tmp/cards/beta.txt#L9))',
                'Q2: C',
                'Q3: Yes',
                'Q4: {alpha, gamma}',
                'Q5: [alpha, beta]',
                'Q7: 1,251 [alpha.txt](file:///tmp/cards/alpha.txt#L88)',
                'Q8: -7',
            ].join('\n'),
            input_tokens: tot - 2000,
            output_tokens: 2000,
            thinking_tokens: 1500,
            total_tokens: tot,
            wall_seconds: wall,
        });
    }

    writeRun('SV1-RJ-r1', {
        cell: 'SV1-RJ-r1',
        status: 'SUCCESS',
        answer: ['Q1: {alpha}', 'Q2: A', 'Q3: yes', 'Q4: {alpha}', 'Q5: [beta, alpha]', 'Q7: 1250', 'Q8: 99'].join(
            '\n',
        ),
        input_tokens: 23000,
        output_tokens: 2000,
        thinking_tokens: 1500,
        total_tokens: 25000,
        wall_seconds: 30.0,
    });
    for (const [rep, tot, wall] of [
        ['r2', 26000, 32.0],
        ['r3', 28000, 34.0],
    ]) {
        writeRun(`SV1-RJ-${rep}`, {
            cell: `SV1-RJ-${rep}`,
            status: 'SUCCESS',
            answer: [
                'Q1: {alpha, beta}',
                'Q2: C',
                'Q3: yes',
                'Q4: {beta, gamma}',
                'Q5: [alpha, beta]',
                'Q7: unknown',
                'Q8: -7',
            ].join('\n'),
            input_tokens: tot - 2000,
            output_tokens: 2000,
            thinking_tokens: 1500,
            total_tokens: tot,
            wall_seconds: wall,
        });
    }

    return { roundDir, runsDir, keysDir, scoresFile };
}

function createSelectedViewFixture({ root, fs, path }) {
    const roundDir = path.join(root, 'round');
    const matDir = path.join(roundDir, 'materials');
    const keysDir = path.join(root, 'keys');
    const cellsDir = path.join(root, 'cells');
    fs.mkdirSync(matDir, { recursive: true });
    fs.mkdirSync(keysDir, { recursive: true });

    fs.writeFileSync(path.join(roundDir, 'questions.md'), 'Q1: What is the value?\n');
    fs.writeFileSync(path.join(matDir, 'V-raw.txt'), 'value 42');
    fs.writeFileSync(
        path.join(keysDir, 'key-V.json'),
        JSON.stringify({ questions: { 1: { type: 'number', expected: 42 } } }),
    );
    return { roundDir, keysDir, cellsDir };
}

function createDefaultViewFixture({ root, keysDir, fs, path }) {
    const defaultRound = path.join(root, 'default-round');
    fs.mkdirSync(path.join(defaultRound, 'questions'), { recursive: true });
    fs.mkdirSync(path.join(defaultRound, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(defaultRound, 'questions', 'default.md'), 'Q1: What is the value?\n');
    fs.writeFileSync(path.join(defaultRound, 'materials', 'raw.txt'), 'value 42');
    fs.writeFileSync(
        path.join(keysDir, 'key-default.json'),
        JSON.stringify({ questions: { 1: { type: 'number', expected: 42 } } }),
    );
    return defaultRound;
}

function createNamedRoundFixture({ root, fs, path }) {
    const namedRound = path.join(root, 'named-round');
    fs.mkdirSync(path.join(namedRound, 'questions'), { recursive: true });
    fs.mkdirSync(path.join(namedRound, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(namedRound, 'questions', 'V.md'), 'Q1: What is the value?\n');
    fs.writeFileSync(path.join(namedRound, 'materials', 'V-raw.txt'), 'value 42');
    return namedRound;
}

function createMissingRoundFixture({ root, fs, path }) {
    const missingRound = path.join(root, 'missing-round');
    fs.mkdirSync(path.join(missingRound, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(missingRound, 'materials', 'V-raw.txt'), 'value 42');
    return missingRound;
}

function createScorecardFixture({ root, writeScorecard, path }) {
    const jsonOut = path.join(root, 'VO.scorecard.json');
    const htmlOut = path.join(root, 'VO.scorecard.html');

    const { scorecard, html } = writeScorecard({
        input: {
            view: 'VO',
            title: 'Runtime routes <overview>',
            rivalArm: 'RJ',
            rounds: [
                {
                    round: 1,
                    arms: {
                        PQ: { score: 45, scoreMax: 50, net_tokens: 27850, wall_seconds: 19.5 },
                        RJ: { score: 50, scoreMax: 50, net_tokens: 4213, wall_seconds: 11.7 },
                    },
                },
                {
                    round: 2,
                    arms: {
                        PQ: { score: 50, scoreMax: 50, net_tokens: 21000, wall_seconds: 12.0 },
                        RJ: { score: 50, scoreMax: 50, net_tokens: 4213, wall_seconds: 11.7 },
                    },
                },
                {
                    round: 3,
                    arms: {
                        PQ: { score: 50, scoreMax: 50, net_tokens: 20500, wall_seconds: 11.9 },
                        RJ: { score: 50, scoreMax: 50, net_tokens: 4213, wall_seconds: 11.7 },
                    },
                },
            ],
            hardGates: {
                claims: { pass: true, summary: 'precision 1.0, recall 0.8' },
                perturbation: { pass: true, summary: 'detected deleted route' },
            },
            visionJudge: {
                judgeFamily: 'claude',
                calibration: {
                    canRank: true,
                    agreement: 0.8,
                    uncertainty: { low: 0.55, high: 0.93 },
                    underpowered: false,
                    judgeFamily: 'claude',
                },
                critique: {
                    overallScore: 88,
                    passedCritique: true,
                    evidenceComplete: true,
                    validationVersion: 1,
                    defects: [],
                    judgeFamily: 'claude',
                },
            },
            pictureAlone: { correct: 9, total: 10 },
            ownerSample: { status: 'approved' },
            changes: [
                {
                    round: 2,
                    kind: 'threshold',
                    description: 'Added ±1 ms tolerance',
                    reason: 'rounding',
                    reScored: true,
                },
            ],
            pictures: [{ src: 'vo.png', caption: 'VO overview <script>alert(1)</script>' }],
        },
        jsonOut,
        htmlOut,
    });

    return { scorecard, html, jsonOut, htmlOut };
}

module.exports = {
    makeTempDir,
    createSyntheticRoundFixture,
    createSelectedViewFixture,
    createDefaultViewFixture,
    createNamedRoundFixture,
    createMissingRoundFixture,
    createScorecardFixture,
};
