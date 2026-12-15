const { test } = require('node:test');
const assert = require('node:assert/strict');
const { analyze, compare, layoutReview } = require('../dist/core');

test('file and module projections omit source-less endpoints and preserve unresolved coverage', async () => {
    const before = { files: {}, label: 'before', scope: 'fixture' };
    const after = {
        files: {
            'root.ts': 'export const root = true;',
            'src/feature/fault.ts': "import './missing-fault';\nimport '../shared/shared';\nexport const ready = true;",
            'src/shared/shared.ts': 'export const shared = true;',
        },
        label: 'after',
        scope: 'fixture',
    };
    const review = compare(analyze(before), analyze(after), before, after);
    const diagrams = await layoutReview(review);
    const files = diagrams.find((diagram) => diagram.level === 'files');
    const modules = diagrams.find((diagram) => diagram.level === 'modules');

    assert(review.unknowns.head.some((unknown) => unknown.kind === 'unresolved-import'));
    assert(files.nodes.some((node) => node.label === 'fault.ts' && node.status === 'added'));
    assert(files.nodes.every((node) => node.status));
    const moduleById = new Map(modules.nodes.map((node) => [node.id, node.label]));
    assert.deepEqual(
        modules.edges.map((edge) => [moduleById.get(edge.source), moduleById.get(edge.target)]),
        [['src/feature', 'src/shared']],
    );
});
