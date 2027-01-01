import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { checkTagRules } from './tag-rules.mjs';
import { loadTagRegistry, queryTags, suggestNearestTags } from './tags.mjs';
import {
    SAMPLE_MAP,
    SAMPLE_TAGS_YAML,
    SNAPSHOT,
    ans,
    declItem,
    expItem,
    initGitRepo,
    makeFakeBinary,
    makeTempDir,
    memberItem,
    tagItem,
    writeProject,
} from './tags-test-helpers.mjs';

const require = createRequire(import.meta.url);
const { detectBase } = require('../../scripts/check-tags.cjs');

test('loadTagRegistry rejects copied feature definitions, duplicates, reserved names, and invalid slugs', async (t) => {
    const cases = [
        ['feature key', 'feature:\n  - id: foo\n    description: bar\n'],
        ['features key', 'features:\n  - id: foo\n    description: bar\n'],
        ['feature dimension', 'dimensions:\n  - id: feature\n    values:\n      - id: foo\n        description: bar\n'],
        ['reserved topic dim', 'dimensions:\n  - id: topic\n    values: []\n'],
        ['reserved language dim', 'dimensions:\n  - id: language\n    values: []\n'],
        ['reserved joinKey dim', 'dimensions:\n  - id: joinKey\n    values: []\n'],
        ['reserved fileFeatures dim', 'dimensions:\n  - id: fileFeatures\n    values: []\n'],
        ['leading digit dim', 'dimensions:\n  - id: 1layer\n    values: []\n'],
        ['duplicate topic', 'topics:\n  - id: clamp\n    description: a\n  - id: clamp\n    description: b\n'],
        ['invalid slug', 'topics:\n  - id: Bad_Slug\n    description: nope\n'],
        [
            'duplicate dim value',
            'dimensions:\n  - id: layer\n    values:\n      - id: core\n        description: a\n      - id: core\n        description: b\n',
        ],
    ];
    for (const [label, tagsYaml] of cases) {
        const repo = await makeTempDir(t);
        await writeProject(repo, { tagsYaml });
        assert.throws(() => loadTagRegistry({ repo }), Error, `expected throw for ${label}`);
    }
});

test('loadTagRegistry preserves title and description on map nodes and suggests from both', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: SAMPLE_MAP });
    const registry = loadTagRegistry({ repo });
    assert.deepEqual(registry.extraDimensions, ['layer']);
    const skill = registry.dimensions.feature.entries.find((e) => e.id === 'skill-tree');
    assert.deepEqual(
        [skill?.title, skill?.description, skill?.status, skill?.type, skill?.parent],
        ['Skill tree panel', 'Interactive upgrade graph', 'done', 'feature', 'ui'],
    );
    assert.equal(suggestNearestTags(registry, 'feature', 'interactive')[0]?.id, 'skill-tree');
    assert.equal(suggestNearestTags(registry, 'feature', 'panel')[0]?.id, 'skill-tree');
    const emptyReg = loadTagRegistry({ repo: await makeTempDir(t) });
    assert.deepEqual(emptyReg.dimensions.topic.entries, []);
    assert.deepEqual(emptyReg.dimensions.feature.entries, []);
});

test('suggestNearestTags matches exact, alias, stem, reorder, prefix, typo, description, and filters noise', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: SAMPLE_MAP });
    const registry = loadTagRegistry({ repo });
    const clamp = suggestNearestTags(registry, 'topic', 'clamp');
    assert.ok(clamp[0].id === 'clamping' && clamp[0].score >= 0.85 && clamp[0].matchReason === 'stem');
    assert.ok(suggestNearestTags(registry, 'topic', 'escape_xml')[0].id === 'xml-escaping');
    assert.ok(suggestNearestTags(registry, 'topic', 'bounds')[0].matchReason === 'alias');
    assert.equal(suggestNearestTags(registry, 'topic', 'valid')[0].id, 'validation');
    assert.equal(suggestNearestTags(registry, 'topic', 'clampng')[0].id, 'clamping');
    assert.equal(suggestNearestTags(registry, 'topic', 'invariant')[0].matchReason, 'description');
    assert.deepEqual(suggestNearestTags(registry, 'topic', 'zzzzqqqq'), []);
    assert.ok(suggestNearestTags(registry, 'topic', 'a', { limit: 1 }).length <= 1);
});

test('queryTags passes extraDimensions and serves list, places, forPlace, and suggest', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: SAMPLE_MAP });
    const registry = loadTagRegistry({ repo });
    const fake = await makeFakeBinary(t, {
        '*': {
            tags: ans('tags', [
                tagItem('t1', 'src/a.ts', 'clamp', 'topic', 'clamping', 'd1', { line: 5, tagLine: 4 }),
                tagItem('t2', 'src/b.ts', undefined, 'layer', 'core', undefined, { targetKind: 'file' }),
            ]),
        },
    });
    const view = await queryTags({ repo, head: 'HEAD' }, registry, fake);
    const [call] = await fake.calls();
    assert.deepEqual(call.capture.tagDimensions, ['layer']);
    assert.equal(view.snapshot, SNAPSHOT);
    assert.equal(view.rows.length, 2);
    assert.deepEqual(
        view.list('topic').find((x) => x.id === 'clamping'),
        {
            dimension: 'topic',
            id: 'clamping',
            description: 'Clamp numeric values to minimum and maximum bounds',
            count: 1,
            files: ['src/a.ts'],
        },
    );
    assert.equal(view.places('layer', 'core').length, 1);
    assert.equal(view.forPlace('src/a.ts', 'clamp').length, 1);
    assert.equal(view.forPlace('src/a.ts', 'other').length, 0);
});

test('checkTagRules Part 1 validates all tags including unattached, while Part 2 excludes unattached from coverage', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: SAMPLE_MAP });
    const fake = await makeFakeBinary(t, {
        '*': {
            tags: ans('tags', [
                tagItem('t1', 'src/a.ts', undefined, 'topic', 'clampng', undefined, {
                    targetKind: 'unattached',
                    line: 5,
                    tagLine: 4,
                }),
                tagItem('t2', 'src/a.ts', undefined, 'feature', 'old-widget', undefined, {
                    targetKind: 'unattached',
                    line: 10,
                    tagLine: 9,
                }),
                tagItem('t3', 'src/a.ts', undefined, 'feature', 'skill-tree', undefined, {
                    targetKind: 'unattached',
                    line: 12,
                    tagLine: 11,
                }),
            ]),
        },
    });
    const baseOpts = { repo, head: 'HEAD', binary: fake.binary, build: fake.build };
    const allOn = await checkTagRules(baseOpts);
    assert.equal(allOn.status, 'violation');
    assert.equal(allOn.errors.find((e) => e.code === 'unknown-tag').suggestions[0].id, 'clamping');
    assert.equal(allOn.errors.find((e) => e.code === 'dangling-feature').suggestions[0].id, 'new-widget');
    assert.deepEqual(
        allOn.errors.filter((e) => e.code === 'untagged-feature').map((e) => e.featureId),
        ['skill-tree'],
    );
    const onlyReq = await checkTagRules({
        ...baseOpts,
        rules: { unknownValues: false, requireTags: true, duplicateHint: false },
    });
    assert.equal(onlyReq.errors.filter((e) => e.code === 'unknown-tag').length, 0);
    assert.equal(onlyReq.errors.filter((e) => e.code === 'dangling-feature').length, 1);
    const allOff = await checkTagRules({
        ...baseOpts,
        rules: { unknownValues: false, requireTags: false, duplicateHint: false },
    });
    assert.equal(allOff.status, 'clean');
});

test('checkTagRules requireTags detects renamed-in-place map ID, replaced const->fn, truncated arrow; skips Color & Go/Py', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, {
        tagsYaml: SAMPLE_TAGS_YAML,
        mapFiles: SAMPLE_MAP,
        sourceFiles: { 'src/vars.ts': 'export const ids = rows.map(r => r.id);\nexport const f = 1;\n' },
    });
    const git = initGitRepo(repo);
    git('add', '.');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    await writeFile(
        join(repo, '.archlens/project-map/new-widget.yaml'),
        'id: renamed-widget\ntitle: Renamed\ntype: feature\nstatus: not_done\n',
        'utf8',
    );
    await writeFile(
        join(repo, 'src/vars.ts'),
        `export const ids = rows.map(r => r.id);\nexport const f = () => 1;\nexport const longFn = (\n${'  a,\n'.repeat(9)}) => a;\n`,
        'utf8',
    );
    git('add', '.');
    git('commit', '-m', 'head');
    const head = git('rev-parse', 'HEAD');
    const truncatedSig = `export const longArrow = (${'a: string, '.repeat(25)}…`;
    const fake = await makeFakeBinary(t, {
        [base]: {
            baseDecls: ans('baseDecls', [
                declItem('d-old', 'src/old.ts', 'oldFn', true),
                declItem('d-morph', 'src/morph.ts', 'morph', true, 'variable'),
                declItem('b-f', 'src/vars.ts', 'f', true, 'variable', 2),
            ]),
        },
        [head]: {
            tags: ans('tags', [tagItem('t-old', 'src/old.ts', 'oldFn', 'feature', 'skill-tree', 'd-old')]),
            decls: ans('decls', [
                declItem('d-old', 'src/old.ts', 'oldFn', true),
                declItem('d-morph2', 'src/morph.ts', 'morph', true, 'function', 3),
                declItem('d-fn', 'src/new.ts', 'newFn', true, 'function', 2),
                declItem('d-long', 'src/new.ts', 'longArrow', true, 'variable', 5),
                declItem('d-color', 'src/new.ts', 'Color', true, 'variable', 8),
                declItem('d-go', 'pkg/main.go', 'GoExport', true, 'function', 1),
                declItem('d-py', 'pkg/app.py', 'py_export', true, 'function', 1),
                declItem('d-test', 'src/new.test.ts', 'helper', true),
                declItem('h-ids', 'src/vars.ts', 'ids', true, 'variable', 1),
                declItem('h-f', 'src/vars.ts', 'f', true, 'variable', 2),
                declItem('h-lfn', 'src/vars.ts', 'longFn', true, 'variable', 3),
            ]),
            exports: ans('exports', [
                expItem('d-long', 'src/new.ts', 'longArrow', { signature: truncatedSig }),
                expItem('d-color', 'src/new.ts', 'Color', { signature: 'export const Color = 1' }),
            ]),
        },
    });
    const report = await checkTagRules({ repo, head, base, binary: fake.binary, build: fake.build });
    assert.equal(report.status, 'violation');
    assert.deepEqual(
        report.errors.filter((e) => e.code === 'untagged-feature').map((e) => e.featureId),
        ['renamed-widget'],
    );
    assert.deepEqual(
        report.errors
            .filter((e) => e.code === 'missing-topic')
            .map((e) => e.symbol)
            .sort(),
        ['f', 'longArrow', 'longFn', 'morph', 'newFn'],
    );
});

test('checkTagRules duplicateHint ranks top 3, includes members and private arrows, and avoids same-name merge', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, {
        tagsYaml: SAMPLE_TAGS_YAML,
        mapFiles: SAMPLE_MAP,
        sourceFiles: { 'src/priv.ts': 'const privArrow = (x: number) => x;\n' },
    });
    const git = initGitRepo(repo);
    git('add', '.');
    git('commit', '-m', 'head');
    const head = git('rev-parse', 'HEAD');
    const baseDecls = [
        declItem('e1', 'src/a.ts', 'clampLow', true),
        declItem('e2', 'src/b.ts', 'clampHigh', true),
        declItem('e3', 'src/c.ts', 'clampBoth', true),
        declItem('e4', 'src/d.ts', 'clampExtra', true),
        declItem('e5', 'src/r.rs', 'clamp_rs', true),
    ];
    const fake = await makeFakeBinary(t, {
        BASE: { baseDecls: ans('baseDecls', baseDecls) },
        [head]: {
            tags: ans('tags', [
                tagItem('t1', 'src/a.ts', 'clampLow', 'topic', 'clamping', 'e1'),
                tagItem('t2', 'src/b.ts', 'clampHigh', 'topic', 'clamping', 'e2'),
                tagItem('t3', 'src/c.ts', 'clampBoth', 'topic', 'clamping', 'e3'),
                tagItem('t3v', 'src/c.ts', 'clampBoth', 'topic', 'validation', 'e3'),
                tagItem('t4', 'src/d.ts', 'clampExtra', 'topic', 'clamping', 'e4'),
                tagItem('t5', 'src/r.rs', 'clamp_rs', 'topic', 'clamping', 'e5', { language: 'rust' }),
                tagItem('tm', 'src/m.ts', 'run', 'topic', 'clamping', 'm1', { targetKind: 'member' }),
                tagItem('tp', 'src/priv.ts', 'privArrow', 'topic', 'clamping', 'p1'),
                tagItem('tnew1', 'src/new.ts', 'myHelper', 'topic', 'clamping', 'new1'),
                tagItem('tnew2', 'src/new.ts', 'myHelper', 'topic', 'validation', 'new1'),
                tagItem('tunrel', 'src/m.ts', 'run', 'feature', 'skill-tree', 'other-m'),
            ]),
            decls: ans('decls', [
                ...baseDecls,
                declItem('new1', 'src/new.ts', 'myHelper', false),
                declItem('p1', 'src/priv.ts', 'privArrow', false, 'variable', 1),
            ]),
            members: ans('members', [memberItem('m1', 'src/m.ts', 'run', 'Box.run', 'method', 2)]),
            exports: ans('exports', [
                expItem('e1', 'src/a.ts', 'clampLow', { usingFiles: 2 }),
                expItem('e2', 'src/b.ts', 'clampHigh', { usingFiles: 9 }),
                expItem('e3', 'src/c.ts', 'clampBoth', { usingFiles: 1 }),
                expItem('e4', 'src/d.ts', 'clampExtra', { usingFiles: 0 }),
            ]),
        },
    });
    const opts = {
        repo,
        head,
        base: 'BASE',
        binary: fake.binary,
        build: fake.build,
        rules: { unknownValues: false, requireTags: false, duplicateHint: true },
    };
    const capped = await checkTagRules(opts);
    assert.equal(capped.status, 'clean');
    assert.deepEqual(capped.hints.map((h) => h.symbol).sort(), ['Box.run', 'myHelper', 'privArrow']);
    const myHelper = capped.hints.find((h) => h.symbol === 'myHelper');
    assert.deepEqual(
        myHelper.matches.map((m) => m.symbol),
        ['clampBoth', 'clampHigh', 'clampLow'],
    );
    assert.equal(myHelper.totalMatches, 4);
    assert.equal(myHelper.message.includes('(+1 more; pass --all to view)'), true);
    const all = await checkTagRules({ ...opts, showAll: true });
    assert.equal(all.hints.find((h) => h.symbol === 'myHelper').matches.length, 4);
});

test('checkTagRules same-feature subset rule does not suppress [a, b] match for feature [a]', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: SAMPLE_MAP });
    const fake = await makeFakeBinary(t, {
        BASE: {
            baseDecls: ans('baseDecls', [
                declItem('e1', 'src/a.ts', 'existingFn', true),
                declItem('e2', 'src/a.ts', 'sharedFn', true),
            ]),
        },
        HEAD: {
            tags: ans('tags', [
                tagItem('t1', 'src/a.ts', 'existingFn', 'topic', 'clamping', 'e1'),
                tagItem('t2', 'src/a.ts', 'existingFn', 'feature', 'skill-tree', 'e1'),
                tagItem('t2b', 'src/a.ts', 'existingFn', 'feature', 'new-widget', 'e1'),
                tagItem('t3', 'src/b.ts', 'newFn', 'topic', 'clamping', 'n1'),
                tagItem('t4', 'src/b.ts', 'newFn', 'feature', 'skill-tree', 'n1'),
                tagItem('t5', 'src/a.ts', 'sharedFn', 'topic', 'validation', 'e2'),
                tagItem('t6', 'src/a.ts', 'sharedFn', 'feature', 'skill-tree', 'e2'),
                tagItem('t7', 'src/b.ts', 'sameFeat', 'topic', 'validation', 'n2'),
                tagItem('t8', 'src/b.ts', 'sameFeat', 'feature', 'skill-tree', 'n2'),
            ]),
            decls: ans('decls', [
                declItem('e1', 'src/a.ts', 'existingFn', true),
                declItem('e2', 'src/a.ts', 'sharedFn', true),
                declItem('n1', 'src/b.ts', 'newFn', false),
                declItem('n2', 'src/b.ts', 'sameFeat', false),
            ]),
        },
    });
    const report = await checkTagRules({
        repo,
        head: 'HEAD',
        base: 'BASE',
        binary: fake.binary,
        build: fake.build,
        rules: { unknownValues: false, requireTags: false, duplicateHint: true },
    });
    assert.deepEqual(
        report.hints.map((h) => h.symbol),
        ['newFn'],
    );
});

test('checkTagRules incomplete base declarations emit gap instead of false C2 violation', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: SAMPLE_MAP });
    const git = initGitRepo(repo);
    git('add', '.');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    const fake = await makeFakeBinary(t, {
        [base]: {
            baseDecls: ans('baseDecls', [], [{ provider: 'typescript', kind: 'parse-error', detail: 'base failed' }]),
        },
        HEAD: {
            tags: ans('tags', [tagItem('t1', 'src/a.ts', 'fn', 'feature', 'skill-tree', 'd1')]),
            decls: ans('decls', [declItem('d1', 'src/a.ts', 'fn', true, 'function', 1)]),
        },
    });
    const report = await checkTagRules({
        repo,
        head: 'HEAD',
        base,
        binary: fake.binary,
        build: fake.build,
        rules: { unknownValues: false, requireTags: true, duplicateHint: false },
    });
    assert.equal(report.status, 'unknown');
    assert.deepEqual(report.errors, []);
    assert.ok(report.limits.some((lim) => lim.kind === 'incomplete-base'));
});

test('checkTagRules reports base-map-unavailable for malformed YAML and suppresses untagged-feature on incomplete head tags', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: { 'bad.yaml': 'id: [unclosed\n' } });
    const git = initGitRepo(repo);
    git('add', '.');
    git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    await writeProject(repo, { mapFiles: { 'bad.yaml': SAMPLE_MAP['skill-tree.yaml'] } });
    git('add', '.');
    git('commit', '-m', 'head');
    const head = git('rev-parse', 'HEAD');
    const fake = await makeFakeBinary(t, {
        [head]: {
            tags: ans('tags', [], [{ provider: 'code-tags', kind: 'uncaptured', detail: 'src/x.ts uncaptured' }]),
        },
    });
    const report = await checkTagRules({
        repo,
        head,
        base,
        binary: fake.binary,
        build: fake.build,
        rules: { unknownValues: false, requireTags: true, duplicateHint: false },
    });
    assert.equal(report.status, 'unknown');
    assert.deepEqual(report.errors, []);
    assert.ok(report.limits.some((lim) => lim.kind === 'base-map-unavailable'));
});

test('check-tags detectBase handles absent origin/dev and rejects unexpected git failure', async (t) => {
    const repo = await makeTempDir(t);
    const git = initGitRepo(repo);
    await writeFile(join(repo, 'a.txt'), '1\n', 'utf8');
    git('add', '.');
    git('commit', '-m', 'c1');
    assert.equal(detectBase(repo, undefined, 'HEAD'), undefined);
    const broken = await makeTempDir(t);
    assert.throws(() => detectBase(broken, undefined, 'HEAD'), /Failed to check refs\/remotes\/origin\/dev/);
});
