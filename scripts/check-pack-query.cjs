'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const QUERY_CLIENT_FILES = [
    'builder.mjs',
    'builder.d.mts',
    'index.mjs',
    'index.d.mts',
    'run.mjs',
    'run.d.mts',
    'tags.mjs',
    'tag-suggest.mjs',
    'tags.d.mts',
    'tag-rules.mjs',
    'tag-rules-helpers.mjs',
    'tag-rules.d.mts',
    'remove-feature.mjs',
    'remove-feature-tag-index.mjs',
    'remove-feature-graph.mjs',
    'remove-feature.d.mts',
    'example.mjs',
    'example.mts',
    'GUIDE.md',
].map((name) => `clients/query/${name}`);

// Tag rules and feature removal from the installed package, on a project whose tsconfig is in a subfolder.
function runTagCheck(cwd) {
    const repo = path.join(cwd, 'tagged');
    const write = (file, text) => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
    };
    const git = (...args) =>
        execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
            cwd: repo,
            encoding: 'utf8',
        });
    write('.archlens/tags.yaml', 'version: 1\ntopics:\n    - id: parsing\n      description: Reads text\n');
    write('.archlens/project-map/demo.yaml', 'id: demo\ntype: feature\nstatus: done\ndescription: Demo\n');
    write('tools/tsconfig.json', '{ "include": ["src/**/*.ts"] }\n');
    write(
        'tools/src/read.ts',
        '// @feature demo\n\n// @topic parsing\nexport function readNote() {\n    return 1;\n}\n',
    );
    write('tools/src/blur.wgsl', 'struct Weights {\n    center: f32,\n}\n');
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'Base');
    write('tools/src/write.ts', 'export function writeNote() {\n    return 2;\n}\n');
    git('add', '.');
    git('commit', '-qm', 'Head');
    const script = [
        "import assert from 'node:assert/strict';",
        "import path from 'node:path';",
        "import { execFileSync } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "import { analyzeFeatureRemoval, checkTagRules } from '@pack-check/archlens/query';",
        'const repo = process.argv[1];',
        "const capture = { repo, head: 'HEAD', project: 'tools/tsconfig.json' };",
        'for (const at of [(file) => file, (file) => path.join(repo, file)]) {',
        "    const paths = { tagsFile: at('.archlens/tags.yaml'), mapDir: at('.archlens/project-map') };",
        "    const report = await checkTagRules({ ...capture, ...paths, base: 'HEAD~1' });",
        "    assert.deepEqual(report.errors.map((error) => [error.code, error.symbol]), [['missing-topic', 'writeNote']]);",
        "    const removal = await analyzeFeatureRemoval(capture, 'demo', { mapDir: paths.mapDir });",
        "    assert.equal(removal.mapEntry?.id, 'demo');",
        "    assert.deepEqual(removal.tagged.files.map((row) => row.file), ['tools/src/read.ts']);",
        '}',
        // Everything read and nothing new: a shader in the repository must not keep the verdict from being clean.
        "const rules = { ...capture, tagsFile: '.archlens/tags.yaml', mapDir: '.archlens/project-map', base: 'HEAD' };",
        "assert.equal((await checkTagRules(rules)).status, 'clean');",
        // A shader over the capture limit was not read, so the verdict is not clean.
        "writeFileSync(path.join(repo, 'tools/src/large.wgsl'), '// padding\\n'.repeat(300_000));",
        "execFileSync('git', ['-C', repo, 'add', '.']);",
        "execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Large']);",
        "assert.equal((await checkTagRules({ ...rules, base: 'HEAD' })).status, 'unknown');",
    ].join('\n');
    execFileSync(process.execPath, ['--input-type=module', '-e', script, repo], {
        cwd,
        encoding: 'utf8',
        timeout: 120_000,
    });
}

function runQueryCheck(cwd, repo) {
    const queryBin = path.join(cwd, 'node_modules', '.bin', 'archlens-query');
    const help = execFileSync(queryBin, ['--help'], { cwd, encoding: 'utf8', timeout: 120_000 });
    const build = /^Batch build ([0-9a-f]{64})$/m.exec(help)?.[1];
    assert.ok(build, 'archlens-query --help did not print Batch build hash');
    const batch = execFileSync(queryBin, ['--batch', '-'], {
        cwd,
        encoding: 'utf8',
        input: JSON.stringify({
            version: 'batch-1',
            build,
            capture: { repo, head: 'HEAD' },
            questions: [{ id: 'files', query: { v: 1, steps: [['repositoryFiles']] } }],
        }),
        timeout: 120_000,
    });
    const parsed = JSON.parse(batch);
    assert.equal(parsed.exit, 0);
    assert.ok(parsed.results[0].items.length > 0, 'archlens-query --batch returned no files');
    const script = [
        "import assert from 'node:assert/strict';",
        "import { query, run, rule } from '@pack-check/archlens/query';",
        "const { results } = await run({ repo: process.argv[1], head: 'HEAD' }, [{ id: 'files', query: query().repositoryFiles('**/*.ts') }]);",
        "const checked = rule(results, (rows) => rows[0].items.some((item) => item.location.file === 'app/main.ts'), 'Fixture contains app/main.ts.', 'Remove app/main.ts.');",
        "assert.equal(checked.status, 'violation');",
    ].join('\n');
    execFileSync(process.execPath, ['--input-type=module', '-e', script, repo], {
        cwd,
        encoding: 'utf8',
        timeout: 120_000,
    });
    runTagCheck(cwd);
}

module.exports = { QUERY_CLIENT_FILES, runQueryCheck };
