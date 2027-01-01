import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeFeatureRemoval } from './remove-feature.mjs';
import { checkTagRules } from './tag-rules.mjs';
import { loadTagRegistry } from './tags.mjs';
import {
    SAMPLE_TAGS_YAML,
    ans,
    declItem,
    initGitRepo,
    makeFakeBinary,
    makeTempDir,
    writeProject,
} from './tags-test-helpers.mjs';

const node = (id, status) => `id: ${id}\ntype: feature\nstatus: ${status}\n`;

test('absolute tag paths are read as given, and a named path that is missing is an error', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { tagsYaml: SAMPLE_TAGS_YAML, mapFiles: { 'kite.yaml': node('kite', 'done') } });
    const registry = loadTagRegistry({
        repo,
        tagsFile: join(repo, '.archlens/tags.yaml'),
        mapDir: join(repo, '.archlens/project-map'),
    });
    assert.ok(registry.dimensions.topic.entries.length > 0);
    assert.deepEqual(
        registry.dimensions.feature.entries.map((entry) => entry.id),
        ['kite'],
    );
    assert.throws(() => loadTagRegistry({ repo, tagsFile: 'no-tags.yaml' }), /tagsFile "no-tags.yaml" does not exist/);
    assert.throws(() => loadTagRegistry({ repo, mapDir: join(repo, 'no-map') }), /mapDir .* does not exist/);
    await assert.rejects(
        analyzeFeatureRemoval({ repo, head: 'HEAD' }, 'kite', { mapDir: 'no-map' }),
        /mapDir "no-map" does not exist/,
    );
});

test('a map id defined twice keeps the tag verdict from being clean', async (t) => {
    const repo = await makeTempDir(t);
    // The unfinished entry sorts first and hides the finished, untagged one.
    await writeProject(repo, {
        mapFiles: { 'a-kite.yaml': node('kite', 'not_done'), 'b-kite.yaml': node('kite', 'done') },
    });
    const fake = await makeFakeBinary(t, {});
    const report = await checkTagRules({ repo, head: 'HEAD', binary: fake.binary, build: fake.build });
    assert.equal(report.status, 'unknown');
    assert.match(report.limits.find((limit) => limit.kind === 'map-warning').detail, /Duplicate map node id "kite"/);
});

test('source is read at the pinned revision after the named one has moved', async (t) => {
    const repo = await makeTempDir(t);
    await writeProject(repo, { sourceFiles: { 'src/pick.ts': '\n' } });
    const git = initGitRepo(repo);
    const commit = async (text) => {
        await writeFile(join(repo, 'src/pick.ts'), text, 'utf8');
        git('add', '.');
        git('commit', '-m', 'step');
        return git('rev-parse', 'HEAD');
    };
    const base = await commit('\n');
    const read = await commit('export const pick = () => 1;\n');
    await commit('export const pick = 1;\n');
    // The engine read `read`; by now the branch points one commit further.
    const fake = await makeFakeBinary(t, {
        main: {
            snapshot: read,
            decls: ans('decls', [declItem('d-pick', 'src/pick.ts', 'pick', true, 'variable', 1)]),
        },
    });
    const report = await checkTagRules({
        repo,
        head: 'main',
        base: 'main~2',
        binary: fake.binary,
        build: fake.build,
    });
    assert.deepEqual(
        report.errors.map((error) => [error.code, error.symbol]),
        [['missing-topic', 'pick']],
    );
    assert.deepEqual(
        (await fake.calls()).map((call) => call.capture.head),
        ['main', base],
    );
});
