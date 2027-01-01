'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');
const { pathToFileURL } = require('node:url');
const fixtures = require('./support/eval-fixture.cjs');
const {
    makeTempDir,
    createSelectedViewFixture,
    createDefaultViewFixture,
    createNamedRoundFixture,
    createMissingRoundFixture,
} = fixtures;

const projectRoot = path.resolve(__dirname, '..');
const importFromTestEntry = (relativePath) => import(pathToFileURL(path.join(projectRoot, relativePath)));
const context = {
    assert,
    fs,
    path,
    spawnSync,
    stripVTControlCharacters,
    projectRoot,
    importFromTestEntry,
    ...fixtures,
};

const registerScoreCases = require('./support/eval-score.cjs');
registerScoreCases(test, context);

const roundCases = require('./support/eval-round.cjs');
roundCases.registerCellCases(test, context);

test('cell building and reachability CLI share selected question and material views', async (t) => {
    const { buildCells } = await importFromTestEntry('tools/agent-eval/cells.mjs');
    const root = makeTempDir(t, 'archlens-selected-view-');
    const { roundDir, keysDir, cellsDir } = createSelectedViewFixture({ root, fs, path });
    const built = buildCells({ roundDir, outDir: cellsDir, views: ['V'] });
    assert.deepEqual(
        built.cells.map((cell) => cell.name),
        ['V-R', 'V-empty'],
    );
    const reach = spawnSync(
        process.execPath,
        [
            path.join(projectRoot, 'tools/agent-eval/reachability.mjs'),
            '--round',
            roundDir,
            '--keys',
            keysDir,
            '--views',
            'V',
            '--json',
        ],
        { encoding: 'utf8' },
    );
    assert.equal(reach.status, 0, reach.stderr);
    assert.equal(JSON.parse(reach.stdout).ok, true);

    const defaultRound = createDefaultViewFixture({ root, keysDir, fs, path });
    assert.deepEqual(
        buildCells({ roundDir: defaultRound, outDir: path.join(root, 'default-cells') }).cells.map((cell) => cell.name),
        ['R', 'empty'],
    );
    assert.deepEqual(
        buildCells({
            roundDir: defaultRound,
            outDir: path.join(root, 'explicit-default-cells'),
            views: ['default'],
        }).cells.map((cell) => cell.name),
        ['R', 'empty'],
    );
    const defaultReach = spawnSync(
        process.execPath,
        [
            path.join(projectRoot, 'tools/agent-eval/reachability.mjs'),
            '--round',
            defaultRound,
            '--keys',
            keysDir,
            '--views',
            'default',
            '--json',
        ],
        { encoding: 'utf8' },
    );
    assert.equal(defaultReach.status, 0, defaultReach.stderr);
    assert.equal(JSON.parse(defaultReach.stdout).ok, true);

    const namedRound = createNamedRoundFixture({ root, fs, path });
    assert.throws(
        () => buildCells({ roundDir: namedRound, outDir: path.join(root, 'stale-cells'), views: ['stale'] }),
        /No question file/,
    );
    const stale = spawnSync(
        process.execPath,
        [
            path.join(projectRoot, 'tools/agent-eval/reachability.mjs'),
            '--round',
            namedRound,
            '--keys',
            keysDir,
            '--views',
            'stale',
            '--json',
        ],
        { encoding: 'utf8' },
    );
    assert.equal(stale.status, 1);
    assert.equal(JSON.parse(stale.stdout).results[0].reason, 'no-reader-cell');

    const missingRound = createMissingRoundFixture({ root, fs, path });
    assert.throws(
        () => buildCells({ roundDir: missingRound, outDir: path.join(root, 'missing-cells'), views: ['V'] }),
        /No question file/,
    );
    const missing = spawnSync(
        process.execPath,
        [
            path.join(projectRoot, 'tools/agent-eval/reachability.mjs'),
            '--round',
            missingRound,
            '--keys',
            keysDir,
            '--views',
            'V',
            '--json',
        ],
        { encoding: 'utf8' },
    );
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stdout).results[0].reason, 'no-reader-cell');
});

roundCases.registerEvidenceCases(test, context);

const registerJudgeCases = require('./support/eval-judge.cjs');
registerJudgeCases(test, context);

test('non-primary edge cases: JSON multi-item sets retain partial credit, malformed brace prose never crashes, and scorecard formats rankCandidates & unevaluated rounds cleanly', async () => {
    const { parseTypedKey, scoreAnswer } = await import('../tools/agent-eval/grade.mjs');
    const { parseCritiqueResponse } = await import('../tools/agent-eval/vision-judge.mjs');
    const { parseReaderClaims } = await import('../tools/agent-eval/claims.mjs');
    const { parsePerturbationResponse } = await import('../tools/agent-eval/perturbation.mjs');
    const { evaluateScorecard, renderScorecardHtml } = await import('../tools/agent-eval/scorecard.mjs');

    const jsonKey = parseTypedKey(
        JSON.stringify({
            questions: {
                1: { type: 'set', expected: ['alpha', 'beta'] },
                2: { type: 'set', expected: ['alpha', 'beta'], partial: false },
            },
        }),
        {},
        'json',
    );
    assert.equal(jsonKey.questions['1'].partial, true);
    assert.equal(scoreAnswer(jsonKey.questions['1'], 'alpha'), 0.5);
    assert.equal(jsonKey.questions['2'].partial, false);
    assert.equal(scoreAnswer(jsonKey.questions['2'], 'alpha'), 0.0);

    const prose = 'Model output with {unclosed or invalid json} and {another: broken brace';
    const crit = parseCritiqueResponse(prose);
    assert.equal(crit.parseError, true);
    assert.equal(crit.passedCritique, false);
    assert.deepEqual(crit.defects, []);
    assert.equal(crit.evidenceComplete, false);
    assert.deepEqual(parseReaderClaims(prose), []);
    assert.equal(parsePerturbationResponse(prose).kind, 'unknown');

    const sc = evaluateScorecard({
        view: 'VO',
        rounds: [{ round: 1, arms: { PQ: { score: 10, scoreMax: 10, net_tokens: 5000, wall_seconds: 5 } } }],
        visionJudge: { sameFamilyJudging: true, judgeFamily: 'claude' },
    });
    assert.equal(sc.agentSurface.latest.evaluated, false);
    assert.equal(sc.agentSurface.latest.vsRivalTokensPct, null);
    assert.equal(sc.agentSurface.latest.speedGainPct, null);
    assert.equal(sc.visionJudge.sameFamilyJudging, 'same-family judging (claude)');

    const html = renderScorecardHtml(sc);
    assert.ok(!html.includes('undefined%'), 'unevaluated rounds must not render undefined%');
    assert.ok(!html.includes('same-family judging (true)'), 'boolean sameFamilyJudging must not render (true)');
    assert.match(html, /UNEVALUATED/);
    assert.match(html, /same-family judging \(claude\)/);
});

test('production architecture rule forbids src/ from importing tools/agent-eval', (t) => {
    const root = makeTempDir(t, 'archlens-gate-eval-');
    for (const dir of ['scripts', 'src/core', 'tools/agent-eval']) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    for (const file of ['package.json', 'tsconfig.json', 'scripts/architecture-gate.cjs']) {
        fs.copyFileSync(path.join(projectRoot, file), path.join(root, file));
    }
    fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(root, 'node_modules'), 'junction');
    fs.writeFileSync(path.join(root, 'tools/agent-eval/grade.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(
        path.join(root, 'src/core/bad.ts'),
        "import { x } from '../../tools/agent-eval/grade.mjs'; export const y = x;\n",
    );

    const result = spawnSync(process.execPath, ['scripts/architecture-gate.cjs'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    const output = stripVTControlCharacters(result.stdout + result.stderr);
    assert.match(output, /^source-does-not-import-agent-eval: src\/core\/bad\.ts -> tools\/agent-eval\/grade\.mjs$/m);
});
