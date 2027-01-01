import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { checkTagRules } from './tag-rules.mjs';
import {
    SAMPLE_TAGS_YAML,
    ans,
    declItem,
    initGitRepo,
    makeFakeBinary,
    makeTempDir,
    memberItem,
    tagItem,
    writeProject,
} from './tags-test-helpers.mjs';

test('checkTagRules scopes both revisions to the selected project and leaves hints opt-in', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, {
        tagsYaml: SAMPLE_TAGS_YAML,
        sourceFiles: {
            'tools/tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src/**/*.ts"]}\n',
            'tools/src/base.ts':
                'export function existing() { return 1; }\nexport class Base { run() { return 1; } }\n',
        },
    });
    const git = initGitRepo(repo);
    git('add', '.');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    await writeFile(
        join(repo, 'tools/src/head.ts'),
        'export function addedApi() { return 2; }\nexport class Head { run() { return 2; } }\n',
        'utf8',
    );
    git('add', '.');
    git('commit', '-m', 'head');
    const head = git('rev-parse', 'HEAD');
    const oldRun = memberItem('old-run', 'tools/src/base.ts', 'run', 'Base.run', 'method', 2);
    const fake = await makeFakeBinary(t, {
        [base]: {
            baseDecls: ans('baseDecls', [declItem('old-api', 'tools/src/base.ts', 'existing', true)]),
            baseMembers: ans('baseMembers', [oldRun]),
        },
        [head]: {
            tags: ans('tags', [
                tagItem('old-topic', 'tools/src/base.ts', 'run', 'topic', 'clamping', 'old-run', {
                    targetKind: 'member',
                    line: 2,
                }),
                tagItem('new-topic', 'tools/src/head.ts', 'run', 'topic', 'clamping', 'new-run', {
                    targetKind: 'member',
                    line: 2,
                }),
            ]),
            decls: ans('decls', [
                declItem('old-api', 'tools/src/base.ts', 'existing', true),
                declItem('new-api', 'tools/src/head.ts', 'addedApi', true),
            ]),
            members: ans('members', [
                oldRun,
                memberItem('new-run', 'tools/src/head.ts', 'run', 'Head.run', 'method', 2),
            ]),
            exports: ans('exports'),
        },
    });
    const common = {
        repo,
        head,
        base,
        binary: fake.binary,
        build: fake.build,
        rules: { unknownValues: false, requireTags: true },
    };
    const defaultHints = await checkTagRules(common);
    assert.equal(defaultHints.stats.newExportedDeclarations, 1);
    assert.deepEqual(
        defaultHints.errors.filter((error) => error.code === 'missing-topic').map((error) => error.symbol),
        ['addedApi'],
    );
    assert.deepEqual(defaultHints.hints, []);

    const optedIn = await checkTagRules({
        ...common,
        project: 'tools/tsconfig.json',
        rules: { ...common.rules, duplicateHint: true },
    });
    assert.equal(optedIn.stats.newExportedDeclarations, 1);
    assert.deepEqual(
        optedIn.errors.filter((error) => error.code === 'missing-topic').map((error) => error.symbol),
        ['addedApi'],
    );
    assert.deepEqual(
        optedIn.hints.map((hint) => hint.symbol),
        ['Head.run'],
    );
    assert.deepEqual(
        optedIn.hints[0].matches.map((match) => match.symbol),
        ['Base.run'],
    );

    const calls = await fake.calls();
    assert.deepEqual(
        calls.map((call) => call.capture.head),
        [head, base, head, base],
    );
    assert.ok(calls.slice(0, 2).every((call) => !Object.hasOwn(call.capture, 'project')));
    assert.ok(calls.slice(2).every((call) => call.capture.project === 'tools/tsconfig.json'));
    assert.ok(calls.every((call) => call.build === fake.build));
    assert.deepEqual(
        calls.map((call) => call.capture.tagDimensions),
        Array.from({ length: 4 }, () => ['layer']),
    );
    assert.deepEqual(
        calls.map((call) => call.questions.map((question) => question.id)),
        [
            ['tags', 'decls', 'members', 'exports'],
            ['baseDecls', 'baseMembers'],
            ['tags', 'decls', 'members', 'exports'],
            ['baseDecls', 'baseMembers'],
        ],
    );
});
