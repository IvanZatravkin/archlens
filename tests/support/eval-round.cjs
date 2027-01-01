'use strict';

function registerRoundCase1(test, context) {
    const { assert, fs, path, makeTempDir, importFromTestEntry } = context;

    test('buildCells builds isolated arm and empty-baseline cells and runner executes claude and gemini replicates', async (t) => {
        const { buildCells } = await importFromTestEntry('tools/agent-eval/cells.mjs');
        const { runCells } = await importFromTestEntry('tools/agent-eval/run.mjs');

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
}

function registerRoundCase2(test, context) {
    const { assert, fs, path, makeTempDir, importFromTestEntry } = context;

    test('reachability check proves keys derivable from text arms without printing keys and flags omissions', async (t) => {
        const { checkReachability } = await importFromTestEntry('tools/agent-eval/reachability.mjs');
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
}

function registerRoundCase3(test, context) {
    const { assert, fs, path, makeTempDir, importFromTestEntry } = context;

    test('free-recall claims test scores precision/recall, catches false claims and isolates image only', async (t) => {
        const { scoreClaims, runClaimsTest } = await importFromTestEntry('tools/agent-eval/claims.mjs');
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
                                {
                                    kind: 'hottest_route',
                                    caller: 'src/state/defenseInstance',
                                    callee: 'src/engine/utils',
                                },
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
}

function registerRoundCase4(test, context) {
    const { assert, fs, path, makeTempDir, importFromTestEntry } = context;

    test('perturbation test perturbs facts, rejects unchanged renders, and scores reader detection', async (t) => {
        const { perturbFacts, runPerturbationTest } = await importFromTestEntry('tools/agent-eval/perturbation.mjs');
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
}

function registerCellCases(test, context) {
    registerRoundCase1(test, context);
    registerRoundCase2(test, context);
}

function registerEvidenceCases(test, context) {
    registerRoundCase3(test, context);
    registerRoundCase4(test, context);
}

module.exports = { registerCellCases, registerEvidenceCases };
