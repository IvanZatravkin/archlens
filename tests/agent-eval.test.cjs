const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');

const projectRoot = path.resolve(__dirname, '..');

function makeTempDir(t, prefix = 'archlens-agent-eval-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('generic typed grader scores set, number with tolerance, ranked_list and enum without per-round vocab', async () => {
    const { scoreAnswer } = await import('../tools/agent-eval/grade.mjs');

    // Set type (with src/ normalization only when expected omits src/, plus partial credit and ANY k=N)
    assert.equal(scoreAnswer('{engine/layers, (root)}', 'src/engine/layers/ and (root)'), 1.0);
    assert.equal(scoreAnswer('observableReplica', 'src/observableReplica/'), 1.0);
    assert.equal(scoreAnswer('engine/layers', 'engine/layers (Store and UI had quiet reset changes)'), 1.0);
    assert.equal(scoreAnswer('{Store, Tile}', 'in folder engine and ui: {Store, Tile} (gpuFilter)'), 1.0);
    assert.equal(scoreAnswer('placeable.MapHexagon', 'placeable.MapHexagon (not cards/ui.txt or ui.Store)'), 1.0);
    assert.equal(scoreAnswer('ui', 'cards/ui.txt'), null);
    assert.equal(scoreAnswer('src/engine/utils', 'src/utils'), 0.0);
    assert.equal(scoreAnswer('ANY{alpha, beta, gamma} k=2', '{alpha, gamma}'), 1.0);
    assert.equal(scoreAnswer('ANY{alpha, beta, gamma} k=2', '{alpha}'), 0.5);

    // Number with absolute and relative tolerance
    assert.equal(scoreAnswer({ type: 'number', expected: 1445, tolerance: 1 }, '1,446'), 1.0);
    assert.equal(scoreAnswer({ type: 'number', expected: 1445, tolerance: 1 }, '1443'), 0.0);
    assert.equal(scoreAnswer({ type: 'number', expected: 200, tolerance: 0.05, toleranceMode: 'rel' }, '209'), 1.0);
    assert.equal(scoreAnswer({ type: 'number', expected: 200, tolerance: 0.05, toleranceMode: 'rel' }, '215'), 0.0);

    // Ranked list (exact, positional, kendall)
    assert.equal(
        scoreAnswer({ type: 'ranked_list', expected: ['src/a', 'src/b', 'src/c'] }, '[src/a, src/b, src/c]'),
        1.0,
    );
    assert.equal(
        scoreAnswer({ type: 'ranked_list', expected: ['src/a', 'src/b', 'src/c'] }, 'src/b > src/a > src/c'),
        0.0,
    );
    assert.equal(
        scoreAnswer(
            { type: 'ranked_list', expected: ['src/a', 'src/b', 'src/c'], rankMode: 'positional' },
            '1. src/a 2. src/c 3. src/c',
        ),
        2 / 3,
    );

    // Enumerated class
    assert.equal(
        scoreAnswer({ type: 'enum', expected: 'outgoing', choices: ['outgoing', 'incoming'] }, 'Outgoing'),
        1.0,
    );
    assert.equal(
        scoreAnswer({ type: 'enum', expected: 'outgoing', choices: ['outgoing', 'incoming'] }, 'outgoing or incoming'),
        0.0,
    );
    assert.equal(
        scoreAnswer({ type: 'enum', expected: 'outgoing', choices: ['outgoing', 'incoming'] }, 'unknown'),
        null,
    );
});

test('grader strips Markdown links and file citations from answers before scoring', async () => {
    const { parseAnswers, scoreAnswer } = await import('../tools/agent-eval/grade.mjs');

    const rawText = [
        'Q1: workerCore (from [observableReplica.txt](file:///tmp/cell/cards/observableReplica.txt#L12))',
        'Q2: engine/layers [observableReplica.txt](file:///tmp/cell/cards/observableReplica.txt)',
        'Q3: 42 (see [overview.txt](file:///tmp/cell/overview.txt#L99))',
        'Q4: C [material.png](file:///tmp/cell/material.png#L1)',
        'Q5a: [workerCore](file:///tmp/cell/cards/workerCore.txt)',
    ].join('\n');

    const parsed = parseAnswers(rawText);
    assert.equal(scoreAnswer('workerCore', parsed['1']), 1.0);
    assert.equal(scoreAnswer('engine/layers', parsed['2']), 1.0);
    assert.equal(scoreAnswer('42', parsed['3']), 1.0);
    assert.equal(scoreAnswer('C', parsed['4']), 1.0);
    assert.equal(scoreAnswer('workerCore', parsed['5a']), 1.0);
});

test('grader parses keys in Markdown layouts and JSON typed key schemas', async () => {
    const { loadKey, parseTypedKey } = await import('../tools/agent-eval/grade.mjs');

    const headingLayout = [
        '# View Key',
        '## Q1',
        'Rationale line',
        'Answer: {engine, ui}',
        '## Q2',
        'Answer: B',
        '## Q5a',
        'Answer: engine/layers',
        '## Q5b',
        'Answer: 19',
    ].join('\n');

    const inlineLayout = ['Q1: {engine, ui}', 'Q2: B', 'Q5a: engine/layers', 'Q5b: 19'].join('\n');

    assert.deepEqual(loadKey(headingLayout), {
        1: { ans: '{engine, ui}' },
        2: { ans: 'B' },
        '5a': { ans: 'engine/layers' },
        '5b': { ans: '19' },
    });
    assert.deepEqual(loadKey(inlineLayout), loadKey(headingLayout));

    const typedJson = parseTypedKey(
        JSON.stringify({
            meta: { refArm: 'RJ' },
            questions: {
                1: { type: 'set', expected: ['src/a', 'src/b'], surface: 'fuzzy', weight: 1 },
                7: { type: 'number', expected: 1445, tolerance: 1, surface: 'exact', weight: 1 },
            },
        }),
        {},
        'json',
    );
    assert.equal(typedJson.meta.refArm, 'RJ');
    assert.equal(typedJson.questions['7'].type, 'number');
    assert.equal(typedJson.questions['7'].tolerance, 1);
    assert.equal(typedJson.questions['7'].surface, 'exact');
});

test('grader scores synthetic round without hardcoded b-suffix assumption and never leaks keys', async (t) => {
    const { gradeRound } = await import('../tools/agent-eval/grade.mjs');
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

    const result = gradeRound({ roundDir, runsDir, keysDir, outFile: scoresFile });
    const sv1 = result.summary.SV1;

    assert.equal(sv1.T1Q.fuzzy, 15.0);
    assert.equal(sv1.T1Q.fuzzyMax, 15.0);
    assert.equal(sv1.T1Q.exact, 6.0);
    assert.equal(sv1.T1Q.exactMax, 6.0);
    assert.equal(sv1.T1Q.baseline_tokens, 6000);
    assert.equal(sv1.T1Q.raw_tokens, 18000);
    assert.equal(sv1.T1Q.net_tokens, 12000);
    assert.equal(sv1.T1Q.vs_R, '-40%');
    assert.equal(sv1.T1Q.wall_seconds, 22.0);

    assert.equal(sv1.RJ.fuzzy, 12.0);
    assert.equal(sv1.RJ.exact, 3.0);
    assert.equal(sv1.RJ.net_tokens, 20000);
    assert.equal(sv1.RJ.vs_R, '—');

    assert.equal(result.unparsed.length, 2);
    assert.deepEqual(
        result.unparsed.map((u) => `${u.cell}:${u.question}:${u.got}`),
        ['SV1-RJ-r2:7:unknown', 'SV1-RJ-r3:7:unknown'],
    );

    assert.match(result.table, /\| View \| Arm \| Fuzzy \| Exact \| Net tokens \| vs RJ \| Wall time \|/);
    assert.match(result.table, /\| SV1 \| T1Q \| 15\/15 \| 6\/6 \| 12,000 \| -40% \| 22\.0 s \|/);

    const savedScores = fs.readFileSync(scoresFile, 'utf8');
    const parsedScores = JSON.parse(savedScores);
    assert.equal(parsedScores.length, 7);
    assert.ok(!savedScores.includes('1250'), 'scores.json must never contain answer keys');
    assert.ok(!result.table.includes('1250'), 'printed table must never contain answer keys');
});

test('grader supports explicit legacy options (exact ranges, weights, ref) for cycle 7-10 shape', async (t) => {
    const { gradeRound } = await import('../tools/agent-eval/grade.mjs');
    const root = makeTempDir(t, 'archlens-legacy-opt-');
    const roundDir = path.join(root, 'round');
    const runsDir = path.join(roundDir, 'runs');
    const keysDir = path.join(root, 'keys');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(keysDir, { recursive: true });

    fs.writeFileSync(path.join(keysDir, 'key-V1.md'), 'Q1: consumer\nQ5a: src/a\nQ5b: 10\n');
    fs.writeFileSync(
        path.join(runsDir, 'V1-empty-r1.json'),
        JSON.stringify({ total_tokens: 1000, wall_seconds: 1, answer: '' }),
    );
    fs.writeFileSync(
        path.join(runsDir, 'V1-RF-r1.json'),
        JSON.stringify({ total_tokens: 5000, wall_seconds: 10, answer: 'Q1: consumer\nQ5a: src/a\nQ5b: 11' }),
    );

    const res = gradeRound({
        roundDir,
        runsDir,
        keysDir,
        exact: '5b',
        weights: '*a=0.5,*b=0.5',
        tolerance: 1,
        ref: 'RF',
    });
    assert.equal(res.summary.V1.RF.fuzzy, 1.5);
    assert.equal(res.summary.V1.RF.fuzzyMax, 1.5);
    assert.equal(res.summary.V1.RF.exact, 0.5);
    assert.equal(res.summary.V1.RF.exactMax, 0.5);
});

test('grader and cell builder refuse paths inside the repository or via symlinks into the repository', async (t) => {
    const { assertOutsideRepo, gradeRound, loadKeyFile } = await import('../tools/agent-eval/grade.mjs');
    const { buildCells } = await import('../tools/agent-eval/cells.mjs');

    const inRepoKeys = path.join(projectRoot, 'tools', 'agent-eval', 'keys');
    assert.throws(() => assertOutsideRepo(inRepoKeys, 'keys directory'), /Refusing keys directory inside repository/);
    assert.throws(() => loadKeyFile(inRepoKeys, 'RV1'), /Refusing keys directory inside repository/);
    assert.throws(
        () => gradeRound({ roundDir: projectRoot, runsDir: projectRoot, keysDir: inRepoKeys }),
        /Refusing keys directory inside repository/,
    );
    assert.throws(() => assertOutsideRepo('', 'keys directory'), /Missing or invalid/);
    assert.throws(() => assertOutsideRepo('--round', 'keys directory'), /Missing or invalid/);

    const tmp = makeTempDir(t, 'archlens-symlink-check-');
    const symlinkIntoRepo = path.join(tmp, 'linked-keys');
    fs.symlinkSync(path.join(projectRoot, 'src'), symlinkIntoRepo);
    assert.throws(
        () => assertOutsideRepo(path.join(symlinkIntoRepo, 'sub'), 'keys directory'),
        /Refusing keys directory inside repository/,
    );

    assert.throws(
        () => buildCells({ roundDir: tmp, outDir: path.join(projectRoot, 'scratch-cells') }),
        /Refusing cells output directory inside repository/,
    );
});

test('buildCells builds isolated arm and empty-baseline cells and runner executes claude and gemini replicates', async (t) => {
    const { buildCells } = await import('../tools/agent-eval/cells.mjs');
    const { runCells } = await import('../tools/agent-eval/run.mjs');

    const root = makeTempDir(t, 'archlens-cells-runner-');
    const roundDir = path.join(root, 'round');
    const matDir = path.join(roundDir, 'materials');
    const qDir = path.join(roundDir, 'questions');
    const cardsDir = path.join(matDir, 'VO-cards', 'cards');
    const cellsDir = path.join(root, 'cells');
    const runsDir = path.join(root, 'runs');

    fs.mkdirSync(cardsDir, { recursive: true });
    fs.mkdirSync(qDir, { recursive: true });
    fs.writeFileSync(path.join(qDir, 'VO.md'), 'Q1: Which folder?\n');
    fs.writeFileSync(path.join(matDir, 'VO-P.png'), 'PNG_BYTES');
    fs.writeFileSync(path.join(matDir, 'VO-RJ.txt'), 'RJ_TEXT');
    fs.writeFileSync(path.join(cardsDir, 'INDEX.txt'), 'cards/core.txt\n');
    fs.writeFileSync(path.join(cardsDir, 'core.txt'), 'folder=core\n');

    const built = buildCells({ roundDir, outDir: cellsDir });
    assert.deepEqual(built.cells.map((c) => c.name).sort(), ['VO-PQ', 'VO-RJ', 'VO-empty']);
    assert.ok(fs.existsSync(path.join(cellsDir, 'VO-PQ', 'material.png')));
    assert.ok(fs.existsSync(path.join(cellsDir, 'VO-PQ', 'cards', 'core.txt')));
    assert.ok(fs.existsSync(path.join(cellsDir, 'VO-RJ', 'material.txt')));
    assert.ok(!fs.existsSync(path.join(cellsDir, 'VO-RJ', 'cards')));
    assert.ok(fs.existsSync(path.join(cellsDir, 'VO-empty', 'questions.md')));

    const seenCommands = [];
    const records = await runCells({
        cellsDir,
        outDir: runsDir,
        runner: 'gemini',
        model: 'gemini-4-hydrogen-medium',
        reps: 2,
        parallel: 2,
        spawnImpl: async ({ bin, args, cwd, cell }) => {
            seenCommands.push({ bin, args, cwd, cell });
            assert.ok(fs.existsSync(path.join(cwd, '.agents', 'agents', 'reader.md')));
            assert.ok(fs.existsSync(path.join(cwd, 'questions.md')));
            return {
                exitCode: 0,
                stdout: JSON.stringify({
                    status: 'SUCCESS',
                    response: 'Q1: core',
                    num_turns: 1,
                    usage: { input_tokens: 1000, output_tokens: 300, thinking_tokens: 200 },
                }),
                stderr: '',
            };
        },
    });

    assert.equal(records.length, 5);
    assert.equal(seenCommands.length, 5);
    for (const rec of records) {
        assert.equal(rec.total_tokens, 1300);
        assert.ok(fs.existsSync(path.join(runsDir, `${rec.cell}.json`)));
    }

    const claudeRunsDir = path.join(root, 'runs-claude');
    const claudeCommands = [];
    const claudeRecords = await runCells({
        cellsDir,
        outDir: claudeRunsDir,
        runner: 'claude',
        model: 'claude-haiku-5-5',
        reps: 1,
        parallel: 2,
        spawnImpl: async ({ bin, args, cwd, cell }) => {
            claudeCommands.push({ bin, args, cwd, cell });
            return {
                exitCode: 0,
                stdout: JSON.stringify({
                    result: 'Q1: core',
                    duration_ms: 4200,
                    total_cost_usd: 0.05,
                    usage: {
                        input_tokens: 500,
                        cache_creation_input_tokens: 1000,
                        cache_read_input_tokens: 200,
                        output_tokens: 150,
                    },
                }),
                stderr: '',
            };
        },
    });
    assert.equal(claudeRecords.length, 3);
    assert.ok(claudeCommands[0].args.includes('--tools'));
    assert.ok(claudeCommands[0].args.includes('Read'));
    assert.ok(claudeCommands[0].args.includes('claude-haiku-5-5'));
    assert.equal(claudeRecords[0].input_tokens, 1700);
    assert.equal(claudeRecords[0].total_tokens, 1850);
});

test('reachability check proves keys derivable from text arms without printing keys and flags omissions', async (t) => {
    const { checkReachability } = await import('../tools/agent-eval/reachability.mjs');
    const root = makeTempDir(t, 'archlens-reach-');
    const roundDir = path.join(root, 'round');
    const matDir = path.join(roundDir, 'materials');
    const qDir = path.join(roundDir, 'questions');
    const keysDir = path.join(root, 'keys');
    fs.mkdirSync(matDir, { recursive: true });
    fs.mkdirSync(qDir, { recursive: true });
    fs.mkdirSync(keysDir, { recursive: true });

    fs.writeFileSync(path.join(qDir, 'VO.md'), 'Q1: Hottest no-import caller?\nQ2: Total route time?\n');
    fs.writeFileSync(
        path.join(matDir, 'VO-RJ.txt'),
        [
            '# routes: caller -> callee, time_ms, calls, no_import',
            '[routes]',
            'src/engine/deferred → src/engine/layers\t744\t11970\t1',
            'src/state/defenseInstance → src/engine/utils\t892\t1503168\t0',
            '[folders]',
            'src/state/defenseInstance\t2383',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(matDir, 'VO-incomplete.txt'),
        ['[routes]', 'src/state/defenseInstance → src/engine/utils\t892\t1503168\t0'].join('\n'),
    );
    fs.writeFileSync(path.join(matDir, 'VO-raw.txt'), 'No route table here.');
    const cardsDir = path.join(matDir, 'VO-cards', 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });
    fs.writeFileSync(path.join(cardsDir, 'routes.txt'), fs.readFileSync(path.join(matDir, 'VO-RJ.txt'), 'utf8'));

    const secretSentinel = 'src/engine/deferred';
    fs.writeFileSync(
        path.join(keysDir, 'key-VO.json'),
        JSON.stringify({
            questions: {
                1: {
                    type: 'set',
                    expected: [secretSentinel],
                    derive: {
                        table: 'routes',
                        where: { no_import: 1 },
                        op: 'argmax',
                        groupBy: 'caller',
                        field: 'time_ms',
                    },
                },
                2: {
                    type: 'number',
                    expected: 1636,
                    derive: { table: 'routes', op: 'sum', field: 'time_ms' },
                },
            },
        }),
    );

    const okRes = checkReachability({ roundDir, keysDir, arms: ['RJ'], strictDerive: true });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.unreachableCount, 0);
    assert.ok(!JSON.stringify(okRes).includes(secretSentinel), 'reachability output must never print keys');
    assert.ok(!JSON.stringify(okRes).includes('1636'), 'reachability output must never print numeric keys');

    const failRes = checkReachability({ roundDir, keysDir, arms: ['incomplete'], strictDerive: true });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.unreachableCount, 2);
    assert.ok(!JSON.stringify(failRes).includes(secretSentinel), 'failure output must never print keys');

    const builtArmsRes = checkReachability({ roundDir, keysDir, arms: ['R', 'RQ'], strictDerive: true });
    assert.equal(builtArmsRes.checked, 4);
    assert.equal(builtArmsRes.results.find((r) => r.arm === 'RQ').reachable, true);
    assert.equal(builtArmsRes.results.find((r) => r.arm === 'R').reachable, false);

    fs.writeFileSync(path.join(matDir, 'STALE-raw.txt'), 'irrelevant stale material');
    fs.writeFileSync(
        path.join(keysDir, 'key-STALE.json'),
        JSON.stringify({ questions: { 1: { type: 'text', expected: 'irrelevant stale material' } } }),
    );
    const staleViewRes = checkReachability({ roundDir, keysDir, views: ['STALE'] });
    assert.equal(staleViewRes.ok, false);
    assert.equal(staleViewRes.results[0].reason, 'no-reader-cell');

    const emptyKeysDir = path.join(root, 'empty-keys');
    fs.mkdirSync(emptyKeysDir);
    fs.writeFileSync(path.join(emptyKeysDir, 'key-VO.json'), JSON.stringify({ questions: {} }));
    const emptyRes = checkReachability({ roundDir, keysDir: emptyKeysDir });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.results[0].reason, 'no-questions');
});

test('cell building and reachability CLI share selected question and material views', async (t) => {
    const { buildCells } = await import('../tools/agent-eval/cells.mjs');
    const root = makeTempDir(t, 'archlens-selected-view-');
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

    const defaultRound = path.join(root, 'default-round');
    fs.mkdirSync(path.join(defaultRound, 'questions'), { recursive: true });
    fs.mkdirSync(path.join(defaultRound, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(defaultRound, 'questions', 'default.md'), 'Q1: What is the value?\n');
    fs.writeFileSync(path.join(defaultRound, 'materials', 'raw.txt'), 'value 42');
    fs.writeFileSync(
        path.join(keysDir, 'key-default.json'),
        JSON.stringify({ questions: { 1: { type: 'number', expected: 42 } } }),
    );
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

    const namedRound = path.join(root, 'named-round');
    fs.mkdirSync(path.join(namedRound, 'questions'), { recursive: true });
    fs.mkdirSync(path.join(namedRound, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(namedRound, 'questions', 'V.md'), 'Q1: What is the value?\n');
    fs.writeFileSync(path.join(namedRound, 'materials', 'V-raw.txt'), 'value 42');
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

    const missingRound = path.join(root, 'missing-round');
    fs.mkdirSync(path.join(missingRound, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(missingRound, 'materials', 'V-raw.txt'), 'value 42');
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

test('free-recall claims test scores precision/recall, catches false claims and isolates image only', async (t) => {
    const { scoreClaims, runClaimsTest } = await import('../tools/agent-eval/claims.mjs');
    const root = makeTempDir(t, 'archlens-claims-');
    const img = path.join(root, 'view.png');
    const factsFile = path.join(root, 'view.facts.json');
    const outFile = path.join(root, 'claims-out.json');
    fs.writeFileSync(img, 'FAKE_PNG');

    const facts = {
        routes: [
            { caller: 'src/engine/deferred', callee: 'src/engine/layers', time_ms: 744, no_import: 1 },
            { caller: 'src/state/defenseInstance', callee: 'src/engine/utils', time_ms: 892, no_import: 0 },
        ],
        folders: [
            { folder: 'src/state/defenseInstance', self_ms: 2383 },
            { folder: 'src/engine/deferred', self_ms: 383 },
        ],
    };
    fs.writeFileSync(factsFile, JSON.stringify(facts));

    // False claim detection: reversed direction + wrong no_import flag
    const badScore = scoreClaims({
        facts,
        readerText: JSON.stringify({
            claims: [
                { kind: 'route', caller: 'src/engine/layers', callee: 'src/engine/deferred' },
                { kind: 'route', caller: 'src/state/defenseInstance', callee: 'src/engine/utils', no_import: true },
            ],
        }),
    });
    assert.equal(badScore.pass, false);
    assert.equal(badScore.falseClaimsCount, 2);
    assert.deepEqual(
        badScore.falseClaims.map((f) => f.reason),
        ['reversed-direction', 'wrong-no-import-flag'],
    );

    const runRes = await runClaimsTest({
        imagePath: img,
        factsPath: factsFile,
        outFile,
        runner: 'claude',
        model: 'claude-haiku-5-5',
        spawnImpl: async ({ cwd, args }) => {
            assert.ok(fs.existsSync(path.join(cwd, 'material.png')));
            assert.ok(!fs.existsSync(path.join(cwd, 'view.facts.json')), 'facts must not be exposed to reader');
            assert.ok(args.includes('claude-haiku-5-5'));
            return {
                exitCode: 0,
                stdout: JSON.stringify({
                    result: JSON.stringify({
                        claims: [
                            {
                                kind: 'route',
                                caller: 'src/engine/deferred',
                                callee: 'src/engine/layers',
                                no_import: true,
                            },
                            {
                                kind: 'route',
                                caller: 'src/state/defenseInstance',
                                callee: 'src/engine/utils',
                                no_import: false,
                            },
                            { kind: 'hottest_route', caller: 'src/state/defenseInstance', callee: 'src/engine/utils' },
                            { kind: 'hot_place', subject: 'src/state/defenseInstance' },
                        ],
                    }),
                    usage: { input_tokens: 500, output_tokens: 100 },
                }),
                stderr: '',
            };
        },
    });
    assert.equal(runRes.pass, true);
    assert.equal(runRes.precision, 1);
    assert.equal(runRes.recall, 1);
    assert.ok(fs.existsSync(outFile));
});

test('perturbation test perturbs facts, rejects unchanged renders, and scores reader detection', async (t) => {
    const { perturbFacts, runPerturbationTest } = await import('../tools/agent-eval/perturbation.mjs');
    const root = makeTempDir(t, 'archlens-perturb-');
    const beforeImg = path.join(root, 'before.png');
    const afterSameImg = path.join(root, 'after-same.png');
    const afterDiffImg = path.join(root, 'after-diff.png');
    fs.writeFileSync(beforeImg, 'PNG_V1');
    fs.writeFileSync(afterSameImg, 'PNG_V1');
    fs.writeFileSync(afterDiffImg, 'PNG_V2_MODIFIED');

    const baseFacts = {
        routes: [
            { caller: 'src/state/defenseInstance', callee: 'src/engine/utils', time_ms: 892 },
            { caller: 'src/engine/deferred', callee: 'src/engine/layers', time_ms: 744 },
        ],
    };
    const del = perturbFacts(baseFacts, 'delete_hottest');
    assert.equal(del.perturbedFacts.routes.length, 1);
    assert.deepEqual(del.spec.affectedEntities, ['src/state/defenseInstance', 'src/engine/utils']);

    const swap = perturbFacts(baseFacts, 'swap_weights');
    assert.equal(swap.perturbedFacts.routes[0].time_ms, 744);
    assert.equal(swap.perturbedFacts.routes[1].time_ms, 892);

    // Unchanged render fails immediately without calling the model
    let called = false;
    const sameRes = await runPerturbationTest({
        beforeImage: beforeImg,
        afterImage: afterSameImg,
        spec: del.spec,
        spawnImpl: async () => {
            called = true;
            return { exitCode: 0, stdout: '{}', stderr: '' };
        },
    });
    assert.equal(called, false);
    assert.equal(sameRes.renderChanged, false);
    assert.equal(sameRes.pass, false);

    // Changed render detected accurately by reader
    const passRes = await runPerturbationTest({
        beforeImage: beforeImg,
        afterImage: afterDiffImg,
        spec: del.spec,
        runner: 'claude',
        model: 'claude-haiku-5-5',
        spawnImpl: async ({ cwd }) => {
            assert.ok(fs.existsSync(path.join(cwd, 'before.png')));
            assert.ok(fs.existsSync(path.join(cwd, 'after.png')));
            return {
                exitCode: 0,
                stdout: JSON.stringify({
                    result: JSON.stringify({
                        changed: true,
                        kind: 'deleted',
                        entities: ['src/state/defenseInstance', 'src/engine/utils'],
                        summary: 'Removed route from src/state/defenseInstance to src/engine/utils',
                    }),
                    usage: { input_tokens: 400, output_tokens: 80 },
                }),
                stderr: '',
            };
        },
    });
    assert.equal(passRes.renderChanged, true);
    assert.equal(passRes.detected, true);
    assert.equal(passRes.entityMatch, true);
    assert.equal(passRes.pass, true);
});

test('vision judge critiques screenshots, calibrates with position-swap flip detection, and enforces ranking floor', async (t) => {
    const { critiqueImage, calibrateJudge, rankCandidates, parseCritiqueResponse } =
        await import('../tools/agent-eval/vision-judge.mjs');
    const root = makeTempDir(t, 'archlens-vision-');
    const imgs = ['a.png', 'b.png', 'c.png'].map((n) => {
        const p = path.join(root, n);
        fs.writeFileSync(p, `PNG_${n}`);
        return p;
    });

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

    const goldSet = {
        pairs: [
            { id: 'p1', source: 'owner', imageA: imgs[0], imageB: imgs[1], winner: 'A' },
            { id: 'p2', source: 'owner', imageA: imgs[0], imageB: imgs[2], winner: 'A' },
            { id: 'p3', source: 'owner', imageA: imgs[1], imageB: imgs[2], winner: 'B' },
            { id: 'p4', source: 'owner', imageA: imgs[0], imageB: imgs[1], winner: 'B' },
            { id: 'w1', source: 'worker', imageA: imgs[0], imageB: imgs[1], winner: 'A' },
        ],
    };

    // Position-biased judge always picks LEFT -> flips on every pair -> agreement 0 -> below floor 0.75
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
});

test('per-view scorecard evaluates both surfaces, round cap, logged changes and renders safe HTML', async (t) => {
    const { evaluateScorecard, writeScorecard } = await import('../tools/agent-eval/scorecard.mjs');
    const root = makeTempDir(t, 'archlens-scorecard-');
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
    const { renderScorecardHtml } = await import('../tools/agent-eval/scorecard.mjs');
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
        const result = spawnSync(process.execPath, [scorecardCli, '--input', legacyInput, '--json-out', legacyOutput], {
            encoding: 'utf8',
        });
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
