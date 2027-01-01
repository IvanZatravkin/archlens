'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PNG } = require('pngjs');
const {
    inferJudgeFamily,
    resolveJudgeConfig,
    assertSealedKeyOutside,
    buildSealedQuestions,
    parseBlindResponse,
    gradeAbsenceAnswer,
    scoreBlindAnswer,
    runBlindRead,
} = require('../../scripts/audit-pages/blind-read.cjs');

function assertBlindResponseBasics() {
    assert.equal(gradeAbsenceAnswer('none'), 1.0);
    assert.equal(gradeAbsenceAnswer('All checked.'), 1.0);
    assert.equal(gradeAbsenceAnswer('unknown'), null);
    assert.equal(gradeAbsenceAnswer('arrow-1'), 0.0);

    const rawJson =
        '```json\n{"neutral_title":true,"task_leak_badges":false,"answers":{"Q1":"host.cfg","2":["a1","a2"]}}\n```';
    assert.deepEqual(parseBlindResponse(rawJson), {
        neutral_title: true,
        task_leak_badges: false,
        direction_legible: null,
        answers: { 1: 'host.cfg', 2: 'a1, a2' },
        fromJson: true,
    });
}

function assertSealedQuestionCases(tmp) {
    const txtPath = path.join(tmp, 'report.txt');
    fs.writeFileSync(
        txtPath,
        'picture "after"\n  arrow a1 host -> worker\n    wire host.cfg → worker.cfg-in [verified-ts]\n    proof [not checked]\nframe "GPU"\n  pass 1. shadow\n    write shadow_map@v0\n  pass 2. light\n    read shadow_map@v0\nfaults: 0\n',
        'utf8',
    );
    const frameYaml = path.join(tmp, 'frame.yaml');
    fs.writeFileSync(frameYaml, 'frame:\n  resources:\n    - { id: shadow_map, title: Shadow map }\n', 'utf8');
    const built = buildSealedQuestions({ reportTxtPath: txtPath, reportYamlPath: frameYaml });
    assert.equal(built.factualCount, 4);
    assert.deepEqual(
        built.questions.map((q) => q.expected),
        [['host.cfg'], ['host -> worker'], 'none', ['Shadow map']],
    );
    assert.equal(scoreBlindAnswer(built.questions[3], 'Shadow map@v0', null), 1.0);
    // report.txt alone names resources by id, which the picture does not show.
    assert.equal(buildSealedQuestions({ reportTxtPath: txtPath }).factualCount, 3);

    const emptyTxt = path.join(tmp, 'empty.txt');
    fs.writeFileSync(emptyTxt, 'title only\n', 'utf8');
    assert.throws(() => buildSealedQuestions({ reportTxtPath: emptyTxt }), /fewer than 1 factual lookup/u);

    const namedTxt = path.join(tmp, 'named.txt');
    fs.writeFileSync(
        namedTxt,
        [
            'picture after (head) "After: wired"',
            '  box cli in main [modified] "main()"',
            '    output options: ReportCheckOptions [verified-ts]',
            '  box anc in engine [added] "engine-anchor.ts"',
            '    input options: ReportCheckOptions [verified-ts]',
            '  arrow a1 cli -> anc call [unchanged] "call: start → helper"',
            '    wire cli.opts-out → anc.opts-in: ReportCheckOptions → ReportCheckOptions [verified-ts]',
            '    proof [not checked]',
            'faults: 0',
        ].join('\n'),
        'utf8',
    );
    const namedQs = buildSealedQuestions({ reportTxtPath: namedTxt });
    assert.deepEqual(
        namedQs.questions.map((q) => q.expected),
        [['main().options'], ['main() -> engine-anchor.ts'], 'none', ['engine-anchor.ts']],
    );
    const namedYaml = path.join(tmp, 'named.yaml');
    fs.writeFileSync(
        namedYaml,
        [
            'pictures:',
            '  - id: after',
            '    title: "After: wired"',
            '    boxes:',
            '      - { id: cli, title: "main()", outputs: [{ id: opts-out, name: options }] }',
            '      - { id: resolve, title: "resolveReport()", marker: added, inputs: [{ id: opts-in, name: options }] }',
            '    arrows:',
            '      - { id: a1, from: cli.opts-out, to: resolve.opts-in }',
        ].join('\n'),
        'utf8',
    );
    // report.txt is the rendered text, so its resolved labels win over the raw YAML when both exist.
    const yamlQs = buildSealedQuestions({ reportTxtPath: namedTxt, reportYamlPath: namedYaml });
    assert.equal(yamlQs.questions[0].prompt.includes('engine-anchor.ts.options'), true);
    assert.deepEqual(yamlQs.questions[0].expected, ['main().options']);
    const yamlOnly = buildSealedQuestions({ reportYamlPath: namedYaml });
    assert.equal(yamlOnly.questions[0].prompt.includes('resolveReport().options'), true);
    assert.equal(scoreBlindAnswer(namedQs.questions[0], 'main().options', null), 1.0);
    assert.equal(scoreBlindAnswer(namedQs.questions[0], 'main.options', null), 1.0);
    assert.equal(scoreBlindAnswer(namedQs.questions[1], 'main() → engine-anchor.ts', null), 1.0);

    const beforeAfterTxt = path.join(tmp, 'before-after.txt');
    const pictureWithSource = (id, title, source) =>
        [
            `picture ${id} "${title}"`,
            '  box x in m "Worker"',
            '    input cfg: Config',
            `  box src in m "${source}"`,
            '    output out: Config',
            `  wire src.out → x.cfg: Config → Config [verified-ts]`,
        ].join('\n');
    fs.writeFileSync(
        beforeAfterTxt,
        [
            pictureWithSource('before', 'Before: a', 'Source'),
            pictureWithSource('after', 'After: b', 'Other'),
            'faults: 0',
        ].join('\n'),
        'utf8',
    );
    const beforeAfter = buildSealedQuestions({ reportTxtPath: beforeAfterTxt }).questions.filter((q) =>
        /feeds/u.test(q.prompt),
    );
    assert.equal(beforeAfter.length, 2);
    assert.match(beforeAfter[0].prompt, /titled "Before: a".*feeds Worker\.cfg/u);
    assert.deepEqual(beforeAfter[0].expected, ['Source.out']);
    assert.match(beforeAfter[1].prompt, /titled "After: b".*feeds Worker\.cfg/u);
    assert.deepEqual(beforeAfter[1].expected, ['Other.out']);

    const absenceOnlyTxt = path.join(tmp, 'absence-only.txt');
    fs.writeFileSync(absenceOnlyTxt, 'picture after "After: x"\nfaults: 0\n', 'utf8');
    assert.throws(() => buildSealedQuestions({ reportTxtPath: absenceOnlyTxt }), /no positive lookup/u);
}

function assertJudgeFamilyAndKeyCustody(tmp, REPO_ROOT) {
    assert.equal(inferJudgeFamily('claude', 'claude-sonnet-5-5'), 'claude');
    assert.equal(inferJudgeFamily('agy', 'gemini-4-neon-high'), 'gemini');
    assert.equal(inferJudgeFamily('antigravity', ''), 'gemini');
    assert.equal(inferJudgeFamily('codex', 'gpt-6.2-sol'), 'codex');
    assert.equal(inferJudgeFamily('other', 'mystery-1'), 'unknown');
    assert.throws(
        () =>
            resolveJudgeConfig({
                authorFamily: 'claude',
                judgeProvider: 'codex',
                judgeModel: 'claude-sonnet-5-5',
                env: {},
            }),
        /belongs to codex/u,
    );
    assert.throws(() => resolveJudgeConfig({ authorFamily: 'gemini', judgeProvider: 'agy', env: {} }), /Cross-family/u);
    assert.throws(() => resolveJudgeConfig({ authorFamily: 'unknown', env: {} }), /authorFamily/u);
    assert.equal(
        resolveJudgeConfig({ authorFamily: 'gemini', judgeProvider: 'claude', env: {} }).judgeFamily,
        'claude',
    );
    assert.deepEqual(
        resolveJudgeConfig({
            authorFamily: 'claude',
            judgeProvider: 'antigravity',
            judgeModel: 'gemini-4-neon-high',
            env: {},
        }),
        { authorFamily: 'claude', judgeProvider: 'agy', judgeModel: 'gemini-4-neon-high', judgeFamily: 'gemini' },
    );

    assert.throws(() => assertSealedKeyOutside(path.join(REPO_ROOT, 'key.json')), /inside repository/u);
    assert.equal(assertSealedKeyOutside(path.join(tmp, 'outside-key.json')), path.join(tmp, 'outside-key.json'));
}

function registerQuestionParsingTest(test, REPO_ROOT) {
    test('blind-read parses report.txt, grades absence/JSON answers, and fails closed on family and key custody', (t) => {
        assertBlindResponseBasics();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-audit-test-'));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        assertSealedQuestionCases(tmp);
        assert.equal(
            parseBlindResponse('{"neutral_title":true,"direction_legible":false,"answers":{}}').direction_legible,
            false,
        );
        assertJudgeFamilyAndKeyCustody(tmp, REPO_ROOT);
    });
}

function registerBlindPacketTest(test) {
    test('blind packet contains only the PNG and questions, and grading leaves C13 pending', async (t) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-blind-run-'));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const png = path.join(tmp, 'delivered.png');
        const bytes = PNG.sync.write(
            Object.assign(new PNG({ width: 1, height: 1 }), { data: Buffer.from([0, 0, 0, 255]) }),
        );
        fs.writeFileSync(png, bytes);
        const plantedPath = path.join(tmp, 'planted.txt');
        fs.writeFileSync(plantedPath, 'private canary', 'utf8');
        assert.equal(fs.readFileSync(plantedPath, 'utf8'), 'private canary');
        const keyPath = path.join(tmp, 'prepared-key.json');
        fs.writeFileSync(
            keyPath,
            JSON.stringify({
                questions: [
                    { id: '1', prompt: 'Which output port feeds Worker.cfg?', type: 'set', expected: ['Source.out'] },
                ],
            }),
            'utf8',
        );
        const opts = { pngPaths: [png], authorFamily: 'claude', judgeProvider: 'codex', keyPath };
        const prepared = await runBlindRead(opts);
        t.after(() => fs.rmSync(prepared.packetDir, { recursive: true, force: true }));
        assert.equal(prepared.pending, true);
        assert.equal(prepared.passed, false);
        assert.equal(path.dirname(prepared.packetDir), os.tmpdir());
        assert.deepEqual(fs.readdirSync(prepared.packetDir).sort(), ['page.png', 'questions.txt']);
        assert.deepEqual(fs.readFileSync(path.join(prepared.packetDir, 'page.png')), bytes);
        assert.equal(prepared.delivery.pngs[0].sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
        const prompt = fs.readFileSync(path.join(prepared.packetDir, 'questions.txt'), 'utf8');
        assert.match(prompt, /Which output port feeds Worker\.cfg\?/u);
        for (const withheld of [png, keyPath, plantedPath, 'private canary', 'Source.out']) {
            assert.ok(!prompt.includes(withheld));
        }

        const responsePath = path.join(tmp, 'response.json');
        const answer =
            '{"neutral_title":true,"task_leak_badges":false,"direction_legible":true,"answers":{"1":"Source.out"}}';
        const { inputSha256 } = prepared;
        fs.writeFileSync(responsePath, JSON.stringify({ inputSha256: 'different packet', answer }));
        await assert.rejects(runBlindRead({ ...opts, responsePath }), /packet inputSha256/u);

        fs.writeFileSync(responsePath, JSON.stringify({ inputSha256, answer }));
        const passing = await runBlindRead({ ...opts, responsePath });
        assert.equal(passing.responsePassed, true, JSON.stringify(passing.findings));
        assert.equal(passing.passed, false);
        assert.equal(passing.pending, true);
        assert.match(passing.pendingReason, /procedural, not technically enforced/u);
        assert.equal(passing.judgeFamily, 'codex');

        const changedKey = fs.readFileSync(keyPath, 'utf8').replace('Source.out', 'Other.out');
        fs.writeFileSync(keyPath, changedKey, 'utf8');
        await assert.rejects(runBlindRead({ ...opts, responsePath }), /packet inputSha256/u);
    });
}

function registerEndpointLookupTest(test) {
    test('a checked diagram with no ports, additions or handoffs gets a positive endpoint lookup', (t) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-endpoint-test-'));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const txt = path.join(tmp, 'report.txt');
        fs.writeFileSync(
            txt,
            [
                'picture river "River flow"',
                '  box story in page [unchanged] "story setup"',
                '  box setobs in page [unchanged] "RiverLayer.setObstacles()"',
                '  box reset in page [unchanged] "resetStory()"',
                '  arrow c0 reset -> story call [unchanged] "call: reset → story"',
                '  arrow c1 story -> setobs call [unchanged] "call: story → setobs"',
                '',
            ].join('\n'),
            'utf8',
        );
        // c0 is backward, so the picture draws no wire for it and report.txt does not say so.
        assert.throws(() => buildSealedQuestions({ reportTxtPath: txt }), /--report <report\.yaml>.*--key/u);
        const yaml = path.join(tmp, 'report.yaml');
        fs.writeFileSync(yaml, 'pictures:\n  - id: river\n    arrows:\n      - { id: c0, backward: true }\n', 'utf8');
        const { questions } = buildSealedQuestions({ reportTxtPath: txt, reportYamlPath: yaml });
        const lookup = questions.find((q) => q.type === 'set');
        assert.equal(
            lookup?.prompt,
            'In the picture titled "River flow", which box does the arrow starting at the box "story setup" point to?',
        );
        assert.deepEqual(lookup.expected, ['RiverLayer.setObstacles()']);
    });
}

module.exports = {
    registerQuestionParsingTest,
    registerBlindPacketTest,
    registerEndpointLookupTest,
};
