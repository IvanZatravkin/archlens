import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fromJSON as barrelFromJSON, query as barrelQuery, rule as barrelRule, run as barrelRun } from './index.mjs';
import { query, fromJSON } from './builder.mjs';
import { rule, run } from './run.mjs';

const capture = { repo: '.', head: 'HEAD' };
const build = 'a'.repeat(64);
const questions = [
    { id: 'files', query: query().repositoryFiles().limit(0) },
    { id: 'imports', query: query().files('**/*.ts').imports() },
];
const row = { id: 'files', counts: [2, 0], items: [], limits: [], unmeasured: [] };
const other = { ...row, id: 'imports', limits: [{ kind: 'unresolved-import', detail: 'missing dependency' }] };
const reply = {
    version: 'batch-1',
    build,
    snapshot: 'b'.repeat(40),
    plan: 'imports',
    results: [row, other],
    errors: [],
    exit: 0,
};

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'archlens-client-'));
    const binary = join(dir, 'fake binary');
    await writeFile(
        binary,
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'query' && args[1] === '--help') {
    fs.appendFileSync(__filename + '.help', '1\\n');
    const help = fs.existsSync(__filename + '.helpText') ? fs.readFileSync(__filename + '.helpText', 'utf8') : '';
    process.stdout.write(help);
    process.exit(0);
}
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(__filename + '.calls', JSON.stringify([args, request])+'\\n');
const [output, status] = JSON.parse(fs.readFileSync(__filename + '.response'));
process.stdout.write(output);
process.exitCode = status;
`,
        { mode: 0o755 },
    );
    t.after(() => rm(dir, { recursive: true, force: true }));
    return {
        binary,
        calls: () => readFile(binary + '.calls', 'utf8'),
        helpCalls: () => readFile(binary + '.help', 'utf8').then((text) => text.trim().split('\n').length),
        setHelp: (text) => writeFile(binary + '.helpText', text),
        async send(output, status = 0, options = { binary, build }) {
            await writeFile(binary + '.response', JSON.stringify([output, status]));
            return run(capture, questions, options);
        },
    };
}

test('branches and returned recipes cannot mutate earlier steps', () => {
    const options = { typeOnly: false };
    const first = query().files('src/**').imports(options);
    options.typeOnly = true;
    const second = first.limit(4);
    const recipe = second.toJSON();
    const copy = fromJSON(recipe);
    recipe.steps[1][1].typeOnly = true;
    assert.deepEqual(first.toJSON(), {
        v: 1,
        steps: [
            ['files', 'src/**'],
            ['imports', { typeOnly: false }],
        ],
    });
    assert.deepEqual(copy.toJSON(), second.toJSON());
});

test('cycles appends its options as immutable v1 recipe data', () => {
    const options = { groups: { 'a.ts': 'one' }, owners: { 'a.ts': 'owner' }, self: true };
    const built = query().files('**/*.ts').cycles(options);
    options.groups['a.ts'] = 'changed';
    assert.deepEqual(built.toJSON(), {
        v: 1,
        steps: [
            ['files', '**/*.ts'],
            ['cycles', { groups: { 'a.ts': 'one' }, owners: { 'a.ts': 'owner' }, self: true }],
        ],
    });
});

test('links and detailed cycles append their v1 steps', () => {
    assert.deepEqual(query().files('src/**').links().toJSON(), {
        v: 1,
        steps: [['files', 'src/**'], ['links']],
    });
    assert.deepEqual(query().files('src/**').cycles({ details: true }).toJSON(), {
        v: 1,
        steps: [
            ['files', 'src/**'],
            ['cycles', { details: true }],
        ],
    });
});

test('rule retains query evidence and marks each gap source unknown', () => {
    const item = { id: 'cycle', kind: 'cycle', provider: 'imports', location: { file: 'a.ts', line: 2 } };
    const complete = { id: 'cycles', counts: [1], items: [item], limits: [], unmeasured: [] };
    const cases = [
        { answer: { ...complete, limits: [{ kind: 'unresolved-import', detail: 'missing target' }] }, projectGaps: [] },
        {
            answer: {
                ...complete,
                unmeasured: [{ step: 1, provider: 'imports', family: null, name: 'cycle', ids: [] }],
            },
            projectGaps: [],
        },
        { answer: complete, projectGaps: ['owner map is incomplete'] },
    ];
    for (const { answer, projectGaps } of cases) {
        const result = rule([answer], () => false, 'Explain the cycle.', 'Move a shared import.', projectGaps);
        assert.equal(result.status, 'unknown');
    }
    assert.equal(rule([complete], () => false, 'Explain the cycle.', 'Move a shared import.').status, 'clean');
    const result = rule([complete], () => true, 'Explain the cycle.', 'Move a shared import.');
    assert.equal(result.status, 'violation');
    assert.deepEqual(result.setAside, []);
    assert.deepEqual(result.results[0].items, [item]);
    assert.deepEqual(result.results[0].items[0].location, item.location);
});

test('rule records reasons for detailed import gaps and stays strict elsewhere', () => {
    const detailed = {
        kind: 'unresolved-import',
        detail: 'cannot resolve external package',
        location: { file: 'a.ts', line: 3, column: 9 },
        typeOnly: false,
        specifier: 'package-name',
        reason: 'outside-package',
    };
    const uncapturedImport = {
        kind: 'uncaptured',
        detail: 'source file is outside the capture',
        location: { file: 'c.ts', line: 7, column: 5 },
        typeOnly: true,
        specifier: './missing.js',
        reason: 'uncaptured',
    };
    const answer = {
        ...row,
        limits: [
            detailed,
            { ...detailed, location: { file: 'b.ts', line: 4, column: 2 } },
            uncapturedImport,
            { kind: 'unresolved-import', detail: 'legacy gap' },
            { kind: 'uncaptured', detail: 'generic capture gap', reason: 'whole file was not captured' },
            { kind: 'provider-limit', detail: 'provider unavailable' },
        ],
    };
    const seen = [];
    const result = rule(
        [answer],
        () => false,
        'Imports must follow the project boundary.',
        'Move the import behind an allowed module.',
        [],
        (gap) => {
            seen.push(gap);
            gap.detail = 'changed by callback';
            return gap.reason === 'outside-package'
                ? 'External packages are outside this rule.'
                : 'Uncaptured import sites are outside this rule.';
        },
    );
    assert.equal(seen.length, 3);
    assert.deepEqual(result.setAside, [
        { reason: 'External packages are outside this rule.', count: 2 },
        { reason: 'Uncaptured import sites are outside this rule.', count: 1 },
    ]);
    assert.equal(result.status, 'unknown');
    assert.deepEqual(result.results, [answer]);

    const assess = (limits, setAside, projectGaps = [], unmeasured = []) =>
        rule(
            [{ ...row, limits, unmeasured }],
            () => false,
            'Imports must follow the project boundary.',
            'Move the import behind an allowed module.',
            projectGaps,
            setAside,
        );
    const allSetAside = assess([detailed], () => 'External packages are outside this rule.');
    assert.equal(allSetAside.status, 'clean');
    assert.equal(assess([detailed], () => '  ').status, 'unknown');
    assert.equal(
        assess(
            [detailed],
            () => 'External packages are outside this rule.',
            ['owner map is incomplete'],
            [{ step: 1, provider: 'imports', family: null, name: 'links', ids: [] }],
        ).status,
        'unknown',
    );
});

test('value evidence stays unknown until each located gap has a project reason', () => {
    const location = { file: 'list.ts', line: 1, column: 8 };
    const limits = [
        { kind: 'value-export', detail: 'unknown type', location },
        { kind: 'list-entry', detail: 'spread', location },
    ];
    const answer = { ...row, limits };
    const explain = () => 'Project excludes this generated file.';
    assert.equal(rule([answer], () => false, 'why', 'repair').status, 'unknown');
    const explained = rule([answer], () => false, 'why', 'repair', [], explain);
    assert.equal(explained.status, 'clean');
    assert.deepEqual(explained.setAside, [{ reason: explain(), count: 2 }]);
    const incomplete = { ...row, limits: [{ kind: 'list-entry', detail: 'spread' }] };
    assert.equal(rule([incomplete], () => false, 'why', 'repair', [], explain).status, 'unknown');
    assert.equal(rule([answer], () => true, 'why', 'repair').status, 'violation');
});

test('rule snapshots gaps before a decision callback can hide them', () => {
    const answer = { ...row, limits: [{ kind: 'unresolved-import', detail: 'missing target' }] };
    const result = rule(
        [answer],
        (answers) => {
            answers[0].limits.length = 0;
            answers[0].items.push({ id: 'hidden', kind: 'cycle', provider: 'imports', location: { file: 'b.ts' } });
            return false;
        },
        'Explain the cycle.',
        'Move a shared import.',
    );
    assert.equal(result.status, 'unknown');
    assert.deepEqual(result.results, [answer]);
});

test('rule rejects absent or malformed evidence and nonboolean decisions', () => {
    assert.throws(() => rule([], () => false, 'why', 'repair'), /non-empty/);
    assert.throws(() => rule(Array(1), () => false, 'why', 'repair'), /evidence/);
    assert.throws(() => rule([{ ...row, limits: undefined }], () => false, 'why', 'repair'), /evidence/);
    assert.throws(() => rule([row], () => undefined, 'why', 'repair'), /boolean/);
});

test('one process receives both v1 questions and returns gaps intact', async (t) => {
    const fake = await fixture(t);
    assert.deepEqual(await fake.send(JSON.stringify(reply) + '\n'), reply);
    assert.deepEqual(JSON.parse(await fake.calls()), [
        ['query', '--batch', '-'],
        {
            version: 'batch-1',
            build,
            capture,
            questions: questions.map((q) => ({ id: q.id, query: q.query.toJSON() })),
        },
    ]);
});

test('invalid or incomplete output never counts as an answer', async (t) => {
    const fake = await fixture(t);
    for (const change of [
        { version: 'old' },
        { build: 'bad' },
        { exit: 1 },
        { plan: 'full' },
        { plan: 'full', planReason: '   ' },
        { planReason: 42 },
        { results: [other, row] },
        { results: [row] },
        { results: [row, { ...other, limits: undefined }] },
        { results: [row, { ...other, unmeasured: undefined }] },
        { results: [row, { ...other, counts: [0] }] },
        { results: [row, { ...other, counts: [1, 1] }] },
    ])
        await assert.rejects(fake.send(JSON.stringify({ ...reply, ...change }) + '\n'), /Invalid batch reply/);
    const fullReply = { ...reply, plan: 'full', planReason: "Question 'imports' requires full analysis" };
    assert.deepEqual(await fake.send(JSON.stringify(fullReply) + '\n'), fullReply);
    await assert.rejects(fake.send(JSON.stringify(reply)), /complete JSON line/);
    await assert.rejects(fake.send(JSON.stringify(reply) + '\n', 1), /process failed/);
});

test('run discovers and caches build id, resolves default binary, and barrel re-exports API', async (t) => {
    assert.equal(barrelFromJSON, fromJSON);
    assert.equal(barrelQuery, query);
    assert.equal(barrelRule, rule);
    assert.equal(barrelRun, run);

    const fake = await fixture(t);
    await fake.setHelp(`archlens query\n\nBatch build ${build}\n`);
    assert.deepEqual(await fake.send(JSON.stringify(reply) + '\n', 0, { binary: fake.binary }), reply);
    assert.deepEqual(await fake.send(JSON.stringify(reply) + '\n', 0, { binary: fake.binary }), reply);
    assert.equal(await fake.helpCalls(), 1);

    const prev = process.env.ARCHLENS_BINARY;
    process.env.ARCHLENS_BINARY = fake.binary;
    t.after(() => {
        if (prev === undefined) delete process.env.ARCHLENS_BINARY;
        else process.env.ARCHLENS_BINARY = prev;
    });
    assert.deepEqual(await fake.send(JSON.stringify(reply) + '\n', 0, undefined), reply);

    const bad = await fixture(t);
    await bad.setHelp('archlens query without build hash\n');
    await assert.rejects(bad.send(JSON.stringify(reply) + '\n', 0, { binary: bad.binary }), /Batch build <sha256>/);
});
