/** Synthetic code/relationship workloads; not a production-speed or semantic accuracy claim. */
const fs = require('node:fs'),
    path = require('node:path');
const { performance } = require('node:perf_hooks');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { WorkspaceIndex, initialWorkspaceState } = require('../dist/workspace/index');
const { projectWorkspace, projectionConservation } = require('../dist/workspace/projection');
const { writeReviewReport } = require('../dist/review/stored');
const { diffLines } = require('../dist/atlas/source-diff');
const out = path.resolve(__dirname, '../out/workspace-scale');
fs.mkdirSync(out, { recursive: true });
const before = {
        'package.json': '{"private":true,"workspaces":["packages/*"]}',
        'README.md': '# Synthetic scale fixture\n',
    },
    after = { ...before };
const count = 480,
    linesPerFile = 50;
for (let p = 0; p < 12; p++) {
    before[`packages/p${p}/package.json`] = after[`packages/p${p}/package.json`] = JSON.stringify({ name: 'p' + p });
    before[`packages/p${p}/src/helper.ts`] = after[`packages/p${p}/src/helper.ts`] =
        'export function helper(n:number){return n;}\n';
}
for (let i = 0; i < count; i++) {
    const p = i % 12,
        q = (p + 1) % 12,
        k = `packages/p${p}/src/file${i}.ts`,
        head = `import {helper} from '../../p${q}/src/helper';\nexport function feature${i}(value:number){\n`;
    before[k] =
        head +
        Array.from({ length: linesPerFile }, (_, j) => `  helper(value+${j});`).join('\n') +
        '\nreturn value;\n}\n';
    after[k] =
        head +
        Array.from({ length: linesPerFile }, (_, j) => `  helper(value * 2 + ${j});`).join('\n') +
        '\nreturn value+1;\n}\n';
}
let inserted = 0,
    deleted = 0;
for (const key of Object.keys(before)) {
    for (const row of diffLines(before[key].split('\n'), after[key].split('\n')).rows) {
        if (row.kind === 'add') inserted++;
        if (row.kind === 'remove') deleted++;
    }
}
let t = performance.now();
const data = buildViews(snapshotFromText(before, 'Synthetic baseline'), snapshotFromText(after, 'Synthetic endpoint'));
const buildMs = performance.now() - t;
data.title = 'Synthetic scale · 480 changed files';
data.note =
    'Synthetic workload: 480 changed TypeScript files, 24,480 changed operation/return lines per side. Not real team history.';
t = performance.now();
const index = new WorkspaceIndex(data),
    indexMs = performance.now() - t;
const state = initialWorkspaceState(index);
t = performance.now();
const cut = projectWorkspace(index, state),
    projectionMs = performance.now() - t;
if (!projectionConservation(cut).valid) throw new Error('Relationship loss');
writeReviewReport(out, data, { replace: true });
// Second probe scales canonical relationship count without conflating it with parsing work.
const amplified = structuredClone(data),
    originals = amplified.review.edges;
amplified.review.edges = [];
for (let i = 0; i < 100000; i++) {
    const e = originals[i % originals.length];
    amplified.review.edges.push({ ...e, id: e.id + '\0synthetic-instance-' + i });
}
t = performance.now();
const big = new WorkspaceIndex(amplified),
    bigIndexMs = performance.now() - t;
t = performance.now();
const largeCut = projectWorkspace(big, initialWorkspaceState(big)),
    bigProjectionMs = performance.now() - t;
if (!projectionConservation(largeCut).valid) throw new Error('Amplified relationship loss');
const result = {
    synthetic: true,
    node: process.version,
    host: 'current Linux container, not target GPU or phone',
    code: {
        changedFiles: count,
        expectedChangedSourceLinesPerSide: count * (linesPerFile + 1),
        measuredLineDiff: { inserted, deleted },
        inputBytes: Buffer.byteLength(JSON.stringify(before)) + Buffer.byteLength(JSON.stringify(after)),
        nodes: data.review.nodes.length,
        relationships: data.review.edges.length,
        buildMs,
        indexMs,
        projectionMs,
        visibleNodes: cut.nodes.length,
        bundles: cut.bundles.length,
        conservation: projectionConservation(cut),
    },
    relationshipProbe: {
        note: 'Duplicated endpoint patterns with distinct IDs for aggregation throughput; not independent real code relationships',
        relationships: 100000,
        indexMs: bigIndexMs,
        projectionMs: bigProjectionMs,
        conservation: projectionConservation(largeCut),
    },
};
fs.writeFileSync(path.join(out, 'measurements.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
