import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const build = 'a'.repeat(64);

export async function withFakeBinary(t, byId) {
    const dir = await mkdtemp(join(tmpdir(), 'archlens-remove-'));
    const binary = join(dir, 'fake-archlens');
    const callsFile = join(dir, 'calls.json');
    await writeFile(
        binary,
        `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const req = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(req));
const expectedSteps = {
    tags: ['extensions'],
    files: ['files'],
    links: ['files', 'links'],
    decls: ['files', 'declarations'],
    exports: ['extensions'],
};
for (const q of req.questions) {
    assert.deepEqual(q.query.steps.map((s) => s[0]), expectedSteps[q.id], 'unexpected steps for ' + q.id);
    if (q.query.steps[0][0] === 'files') {
        assert.ok(q.query.steps[0][1].includes('**/*.mjs'), 'missing **/*.mjs glob for ' + q.id);
        assert.ok(q.query.steps[0][1].includes('**/*.cjs'), 'missing **/*.cjs glob for ' + q.id);
    }
}
const byId = JSON.parse(fs.readFileSync(__filename + '.data', 'utf8'));
const results = req.questions.map((q) => {
    const spec = byId[q.id] ?? { items: [], limits: [], unmeasured: [] };
    const counts = q.query.steps.map(() => spec.items.length);
    return { id: q.id, counts, items: spec.items, limits: spec.limits ?? [], unmeasured: spec.unmeasured ?? [] };
});
process.stdout.write(JSON.stringify({
    version: 'batch-1',
    build: req.build,
    snapshot: 'b'.repeat(40),
    plan: 'full',
    planReason: 'Requested code-tag evidence.',
    results,
    errors: [],
    exit: 0,
}) + '\\n');
`,
        { mode: 0o755 },
    );
    await writeFile(binary + '.data', JSON.stringify(byId));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return { dir, binary, callsFile };
}

export const fileItem = (file) => ({
    id: `file:${file}`,
    kind: 'file',
    provider: 'files',
    location: { file, line: 1, column: 1 },
    name: file,
});
export const linkItem = (from, target, external = false) => ({
    id: `link:${from}->${target}`,
    kind: 'link',
    provider: 'imports',
    location: { file: from, line: 1, column: 1 },
    attrs: { target, external, typeOnly: false, namesOnlyTypes: false },
});
export const declItem = (file, line, symbol, exported = true) => ({
    id: `decl:${file}:${symbol}`,
    kind: 'declaration',
    provider: 'code',
    location: { file, line, column: 1 },
    name: symbol,
    attrs: { exported },
});
export function tagItem(
    file,
    tagLine,
    value,
    targetKind,
    symbol,
    line = 1,
    language = 'typescript',
    exported,
    joinKey,
) {
    const resolvedJoinKey =
        joinKey !== undefined
            ? joinKey
            : symbol && targetKind !== 'file' && targetKind !== 'unattached'
              ? `decl:${file}:${symbol}`
              : undefined;
    return {
        id: `code-tag:${file}:${tagLine}:feature:${value}`,
        kind: 'extension',
        provider: 'code-tags',
        subkind: 'code-tag',
        name: symbol ?? file,
        location: { file, line, column: 1 },
        attrs: {
            dimension: 'feature',
            value,
            targetKind,
            language,
            tagLine,
            ...(symbol ? { symbol } : {}),
            ...(exported !== undefined ? { exported } : {}),
            ...(resolvedJoinKey ? { joinKey: resolvedJoinKey } : {}),
        },
    };
}

export const buildPrimaryFixture = () => ({
    tags: {
        items: [
            tagItem('src/feat/panel.ts', 1, 'skill-tree', 'file', undefined, 1, 'typescript'),
            tagItem('src/feat/calc.ts', 4, 'skill-tree', 'declaration', 'calcBonus', 5, 'typescript', true),
            tagItem('src/other/other.ts', 1, 'billing', 'file', undefined, 1, 'typescript'),
            tagItem('src/shared/tagged-other.ts', 1, 'billing', 'file', undefined, 1, 'typescript'),
        ],
    },
    files: {
        items: [
            'src/feat/panel.ts',
            'src/feat/calc.ts',
            'src/feat/untagged-neighbor.ts',
            'src/feat/helper-a.ts',
            'src/feat/helper-b.ts',
            'src/shared/util.ts',
            'src/shared/tagged-other.ts',
            'src/other/caller.ts',
            'src/other/other.ts',
            'src/main.ts',
        ].map(fileItem),
    },
    links: {
        items: [
            linkItem('src/feat/panel.ts', 'src/feat/helper-a.ts'),
            linkItem('src/feat/helper-a.ts', 'src/feat/helper-b.ts'),
            linkItem('src/feat/panel.ts', 'src/shared/util.ts'),
            linkItem('src/other/other.ts', 'src/shared/util.ts'),
            linkItem('src/feat/panel.ts', 'src/shared/tagged-other.ts'),
            linkItem('src/feat/panel.ts', 'src/main.ts'),
            linkItem('src/other/caller.ts', 'src/feat/calc.ts'),
            linkItem('src/feat/panel.ts', 'react', true),
        ],
        limits: [
            {
                kind: 'unresolved-import',
                detail: 'dynamic import(./lazy)',
                location: { file: 'src/feat/panel.ts', line: 12, column: 5 },
                reason: 'computed',
            },
            {
                kind: 'unresolved-import',
                detail: 'missing elsewhere',
                location: { file: 'src/unrelated/x.ts', line: 3, column: 1 },
                reason: 'local-missing',
            },
        ],
    },
    decls: {
        items: [
            declItem('src/feat/calc.ts', 5, 'calcBonus', true),
            declItem('src/feat/calc.ts', 20, 'internalNote', false),
            declItem('src/feat/untagged-neighbor.ts', 2, 'neighborFn', true),
        ],
    },
    exports: { items: [] },
});
