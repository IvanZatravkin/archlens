import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BUILD = 'c'.repeat(64);
export const SNAPSHOT = 'd'.repeat(40);
const SUPPORTED_GLOBS = [
    '**/*.ts',
    '**/*.tsx',
    '**/*.mts',
    '**/*.cts',
    '**/*.js',
    '**/*.jsx',
    '**/*.mjs',
    '**/*.cjs',
    '**/*.rs',
    '**/*.wgsl',
];
const MEMBER_GLOBS = SUPPORTED_GLOBS.filter((glob) => glob !== '**/*.wgsl');
const EXPECTED_STEPS = {
    tags: [['extensions', { kind: 'code-tag' }]],
    decls: [['files', SUPPORTED_GLOBS], ['declarations']],
    members: [['files', MEMBER_GLOBS], ['members']],
    exports: [['extensions', { kind: 'export-index' }]],
    baseDecls: [['files', SUPPORTED_GLOBS], ['declarations']],
    baseMembers: [['files', MEMBER_GLOBS], ['members']],
};
export const ans = (id, items = [], limits = [], unmeasured = []) => ({
    id,
    counts: Array(EXPECTED_STEPS[id].length).fill(items.length),
    items,
    limits,
    unmeasured,
});
export const tagItem = (id, file, symbol, dimension, value, joinKey, opts = {}) => ({
    id,
    kind: 'extension',
    provider: 'code-tags',
    subkind: 'code-tag',
    location: { file, line: opts.line ?? 1, column: 1 },
    attrs: {
        dimension,
        value,
        targetKind: opts.targetKind ?? 'declaration',
        language: opts.language ?? 'typescript',
        tagLine: opts.tagLine ?? opts.line ?? 1,
        ...(symbol !== undefined ? { symbol } : {}),
        ...(joinKey !== undefined ? { joinKey } : {}),
    },
});
export const declItem = (id, file, name, exported = false, subkind = 'function', line = 1, extra = {}) => ({
    id,
    kind: 'declaration',
    provider: file.endsWith('.rs') ? 'rust' : 'typescript',
    subkind,
    name,
    exported,
    location: { file, line, column: 1 },
    ...extra,
});
export const memberItem = (id, file, name, qualifiedName, subkind = 'method', line = 1) => ({
    id,
    kind: 'member',
    provider: file.endsWith('.rs') ? 'rust' : 'typescript',
    subkind,
    name,
    qualifiedName,
    location: { file, line, column: 1 },
});
export const expItem = (joinKey, file, name, extra = {}) => ({
    id: `ex:${joinKey}`,
    kind: 'extension',
    provider: 'export-discovery',
    subkind: 'export-index',
    name,
    location: { file, line: 1, column: 1 },
    attrs: { joinKey, ...extra },
});

export async function makeTempDir(t, prefix = 'archlens-tags-') {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}

export async function writeProject(repo, { tagsYaml, mapFiles = {}, sourceFiles = {} } = {}) {
    if (tagsYaml !== undefined) {
        await mkdir(join(repo, '.archlens'), { recursive: true });
        await writeFile(join(repo, '.archlens/tags.yaml'), tagsYaml, 'utf8');
    }
    const mapDir = join(repo, '.archlens/project-map');
    await mkdir(mapDir, { recursive: true });
    for (const [name, content] of Object.entries(mapFiles)) await writeFile(join(mapDir, name), content, 'utf8');
    for (const [rel, content] of Object.entries(sourceFiles)) {
        const parts = rel.split('/');
        if (parts.length > 1) await mkdir(join(repo, ...parts.slice(0, -1)), { recursive: true });
        await writeFile(join(repo, rel), content, 'utf8');
    }
}

export function initGitRepo(repo) {
    const git = (...args) =>
        execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    return git;
}

export async function makeFakeBinary(t, byHead) {
    const dir = await makeTempDir(t, 'archlens-fake-tags-');
    const binary = join(dir, 'fake-archlens');
    const dataPath = join(dir, 'responses.json');
    await writeFile(dataPath, JSON.stringify(byHead), 'utf8');
    await writeFile(
        binary,
        `#!/usr/bin/env node
const fs = require('node:fs');
const expected = ${JSON.stringify(EXPECTED_STEPS)};
const data = JSON.parse(fs.readFileSync(${JSON.stringify(dataPath)}, 'utf8'));
const req = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(__filename + '.calls', JSON.stringify(req) + '\\n');
const answers = data[req.capture.head] || data['*'] || {};
const results = req.questions.map((q) => {
    const want = expected[q.id];
    if (!want || JSON.stringify(q.query.steps) !== JSON.stringify(want)) {
        process.stderr.write('unexpected steps for ' + q.id + ': ' + JSON.stringify(q.query.steps) + '\\n');
        process.exit(2);
    }
    return answers[q.id] || { id: q.id, counts: Array(want.length).fill(0), items: [], limits: [], unmeasured: [] };
});
process.stdout.write(JSON.stringify({ version: 'batch-1', build: req.build, snapshot: answers.snapshot || (/^[0-9a-f]{40}$/.test(req.capture.head) ? req.capture.head : ${JSON.stringify(SNAPSHOT)}), plan: 'full', planReason: 'fixture', results, errors: [], exit: 0 }) + '\\n');
`,
        { mode: 0o755 },
    );
    return {
        binary,
        build: BUILD,
        async calls() {
            return (await readFile(binary + '.calls', 'utf8'))
                .trim()
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line));
        },
    };
}

export const SAMPLE_TAGS_YAML = `
topics:
  - id: clamping
    description: Clamp numeric values to minimum and maximum bounds
    aliases: [bounds, saturate]
    example: "@topic clamping"
  - id: xml-escaping
    description: Escape special XML characters safely
  - id: validation
    description: Validate user input shapes and invariants
dimensions:
  - id: layer
    description: Architectural layer
    values:
      - id: core
        description: Pure domain logic
      - id: cli
        description: Command line adapters
`;

export const SAMPLE_MAP = {
    'skill-tree.yaml':
        'id: skill-tree\ntitle: Skill tree panel\ndescription: Interactive upgrade graph\ntype: feature\nstatus: done\nparent: ui\n',
    'release-flow.yaml': 'id: release-flow\ntitle: Release checklist\ntype: process\nstatus: done\n',
    'new-widget.yaml': 'id: new-widget\ntitle: New widget card\ntype: feature\nstatus: not_done\n',
};
