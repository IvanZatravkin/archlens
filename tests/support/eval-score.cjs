'use strict';

function registerScoreCase1(test, context) {
    const { assert, importFromTestEntry } = context;

    test('generic typed grader scores set, number with tolerance, ranked_list and enum without per-round vocab', async () => {
        const { scoreAnswer } = await importFromTestEntry('tools/agent-eval/grade.mjs');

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
            scoreAnswer(
                { type: 'enum', expected: 'outgoing', choices: ['outgoing', 'incoming'] },
                'outgoing or incoming',
            ),
            0.0,
        );
        assert.equal(
            scoreAnswer({ type: 'enum', expected: 'outgoing', choices: ['outgoing', 'incoming'] }, 'unknown'),
            null,
        );
    });
}

function registerScoreCase2(test, context) {
    const { assert, importFromTestEntry } = context;

    test('grader strips Markdown links and file citations from answers before scoring', async () => {
        const { parseAnswers, scoreAnswer } = await importFromTestEntry('tools/agent-eval/grade.mjs');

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
}

function registerScoreCase3(test, context) {
    const { assert, importFromTestEntry } = context;

    test('grader parses keys in Markdown layouts and JSON typed key schemas', async () => {
        const { loadKey, parseTypedKey } = await importFromTestEntry('tools/agent-eval/grade.mjs');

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
}

function registerScoreCase4(test, context) {
    const { assert, fs, path, makeTempDir, createSyntheticRoundFixture, importFromTestEntry } = context;

    test('grader scores synthetic round without hardcoded b-suffix assumption and never leaks keys', async (t) => {
        const { gradeRound } = await importFromTestEntry('tools/agent-eval/grade.mjs');
        const { roundDir, runsDir, keysDir, scoresFile } = createSyntheticRoundFixture({ t, makeTempDir, fs, path });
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
}

function registerScoreCase5(test, context) {
    const { assert, fs, path, makeTempDir, importFromTestEntry } = context;

    test('grader supports explicit legacy options (exact ranges, weights, ref) for cycle 7-10 shape', async (t) => {
        const { gradeRound } = await importFromTestEntry('tools/agent-eval/grade.mjs');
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
}

function registerScoreCase6(test, context) {
    const { assert, fs, path, projectRoot, makeTempDir, importFromTestEntry } = context;

    test('grader and cell builder refuse paths inside the repository or via symlinks into the repository', async (t) => {
        const { assertOutsideRepo, gradeRound, loadKeyFile } = await importFromTestEntry('tools/agent-eval/grade.mjs');
        const { buildCells } = await importFromTestEntry('tools/agent-eval/cells.mjs');

        const inRepoKeys = path.join(projectRoot, 'tools', 'agent-eval', 'keys');
        assert.throws(
            () => assertOutsideRepo(inRepoKeys, 'keys directory'),
            /Refusing keys directory inside repository/,
        );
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
}

function registerScoreCases(test, context) {
    registerScoreCase1(test, context);
    registerScoreCase2(test, context);
    registerScoreCase3(test, context);
    registerScoreCase4(test, context);
    registerScoreCase5(test, context);
    registerScoreCase6(test, context);
}

module.exports = registerScoreCases;
