/* Complete synthetic multi-commit repository. Dates are fixture data, not team activity. */
const fs = require('node:fs'),
    path = require('node:path'),
    cp = require('node:child_process');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { readReviewGit } = require('../dist/review/snapshot');
const { writeReviewReport } = require('../dist/review/stored');
const { readHistory } = require('../dist/connectors/git-history');
const { analysisCache } = require('../dist/workspace/cache');
const root = path.resolve(__dirname, '..'),
    repo = path.join(root, 'out/workspace-history/repository'),
    out = path.dirname(repo);
fs.mkdirSync(out, { recursive: true });
fs.rmSync(repo, { recursive: true, force: true });
fs.mkdirSync(repo, { recursive: true });
let tick = 0;
const git = (...args) =>
    cp
        .execFileSync('git', ['-C', repo, ...args], {
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Synthetic team fixture',
                GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
                GIT_COMMITTER_NAME: 'Synthetic team fixture',
                GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
                GIT_AUTHOR_DATE: `2026-09-${String(1 + tick * 3).padStart(2, '0')}T12:00:00Z`,
                GIT_COMMITTER_DATE: `2026-09-${String(1 + tick * 3).padStart(2, '0')}T12:00:00Z`,
            },
        })
        .trim();
git('init', '-q');
const files = {
    'package.json': JSON.stringify(
        { name: 'image-studio-fixture', private: true, workspaces: ['apps/*', 'packages/*'] },
        null,
        2,
    ),
    'tsconfig.json': JSON.stringify(
        {
            compilerOptions: {
                target: 'ES2022',
                module: 'ESNext',
                moduleResolution: 'bundler',
                strict: true,
                baseUrl: '.',
                paths: {
                    '@studio/core': ['packages/core/src/index.ts'],
                    '@studio/contracts': ['packages/contracts/src/index.ts'],
                },
            },
            include: ['apps', 'packages'],
        },
        null,
        2,
    ),
    'README.md': '# Image studio\n\nSynthetic multi-week source history, generated for tool validation.\n',
    'apps/editor/package.json': '{"name":"@studio/editor"}',
    'apps/editor/index.html': '<script type="module" src="./src/main.ts"></script>',
    'apps/editor/src/main.ts': `import {revision} from '@studio/contracts'; import {trace} from '../../../packages/telemetry/src/trace'; import {renderPreview} from './preview'; import {runExport} from './export';\nrenderPreview(2);runExport(3);revision;trace(0);\n`,
    'apps/editor/src/preview.ts': `import {format} from '@studio/core';\nexport function renderPreview(frame:number){return format(frame);}\n`,
    'apps/editor/src/export.ts': `import {format} from '@studio/core';\nexport function runExport(frame:number){return format(frame);}\n`,
    'apps/editor/settings.json': '{\n "previewRate": 30,\n "quality": "standard"\n}\n',
    'packages/contracts/package.json': '{"name":"@studio/contracts"}',
    'packages/contracts/src/index.ts':
        'export interface RenderOptions { quality: number; }\nexport const revision = "fixture";\n',
    'packages/core/package.json': '{"name":"@studio/core","exports":{".":"./src/index.ts"}}',
    'packages/core/src/index.ts': `export {format} from './format';\nexport {render} from './render';\n`,
    'packages/core/src/format.ts': 'export function format(value:number){return String(value);}\n',
    'packages/core/src/render.ts': `import type {RenderOptions} from '@studio/contracts';\nexport function render(frame:number, options?:RenderOptions){return options ? frame * options.quality : frame;}\n`,
    'packages/core/src/internal/color.ts': 'export function blendInternal(value:number){return value*0.5;}\n',
    'packages/telemetry/package.json': '{"name":"@studio/telemetry"}',
    'packages/telemetry/src/trace.ts': 'export function trace(value:unknown){return value;}\n',
    'packages/core/README.md': '# Core\n\n## Public surface\n\nImport through the package root.\n',
};
for (let i = 0; i < 32; i++)
    files[`apps/editor/src/panels/panel${String(i).padStart(2, '0')}.ts`] =
        `import {format} from '@studio/core';\nexport function panel${i}(value:number){\n` +
        Array.from({ length: 32 }, (_, j) => `  format(value+${j});`).join('\n') +
        `\n return format(value);\n}\n`;
function write(changes) {
    for (const [p, s] of Object.entries(changes)) {
        if (s === null) {
            delete files[p];
            fs.rmSync(path.join(repo, p), { force: true });
            continue;
        }
        files[p] = s;
        fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
        fs.writeFileSync(path.join(repo, p), s);
    }
}
function commit(subject, changes = {}) {
    write(changes);
    git('add', '.');
    git('commit', '-qm', subject);
    tick++;
    return git('rev-parse', 'HEAD');
}
write(files);
const base = commit('Fixture baseline: common public helper and three packages');
commit('Feature: configurable preview', {
    'apps/editor/src/preview.ts': `import {render,format} from '@studio/core';\nexport function renderPreview(frame:number){return format(render(frame,{quality:2}));}\n`,
    'apps/editor/settings.json': '{\n "previewRate": 30,\n "quality": "high"\n}\n',
    'packages/contracts/src/index.ts':
        'export interface RenderOptions { quality: number; cache?: boolean; }\nexport const revision = "fixture";\n',
});
commit('Investigate export latency: temporary telemetry dependency', {
    'apps/editor/src/export.ts': `import {format} from '@studio/core';\nimport {trace} from '../../../packages/telemetry/src/trace';\nexport function runExport(frame:number){return trace(format(frame));}\n`,
    'docs/latency-investigation.md': '# Temporary measurement\n\nFixture-only investigation.\n',
});
commit('Feature: tune preview defaults', {
    'apps/editor/src/preview.ts': files['apps/editor/src/preview.ts'].replace('quality:2', 'quality:3,cache:true'),
    'apps/editor/settings.json': '{\n "previewRate": 60,\n "quality": "high"\n}\n',
});
commit('Remove temporary telemetry', {
    'apps/editor/src/export.ts': `import {format} from '@studio/core';\nexport function runExport(frame:number){return format(frame);}\n`,
    'docs/latency-investigation.md': null,
});
commit('Feature: new direct internal access', {
    'apps/editor/src/preview.ts': files['apps/editor/src/preview.ts']
        .replace(
            "import {render,format} from '@studio/core';",
            "import {render,format} from '@studio/core';\nimport {blendInternal} from '../../../packages/core/src/internal/color';",
        )
        .replace('format(render(frame,', 'format(render(blendInternal(frame),'),
    'packages/core/README.md':
        files['packages/core/README.md'] + '\nPreview path has a direct internal import to review.\n',
});
const sweep = {};
for (const [p, s] of Object.entries(files))
    if (p.endsWith('.ts')) sweep[p] = '// Fixture-wide header sweep; no behavior intended.\n' + s;
commit('Broad header sweep (explicit fixture operation)', sweep);
commit('Feature: export offloads to a worker', {
    'apps/editor/src/export.ts': `const worker = new Worker(new URL('./export.worker.ts',import.meta.url),{type:'module'});\nexport function runExport(frame:number){worker.postMessage(frame);}\n`,
    'apps/editor/src/export.worker.ts': `import {render} from '@studio/core';\ndeclare const self:DedicatedWorkerGlobalScope;\nself.onmessage=event=>{self.postMessage(render(event.data,{quality:4}));};\n`,
    'README.md': files['README.md'] + '\nExport work can run in a dedicated worker.\n',
});
const head = commit('Feature: align preview rate with contract', {
    'apps/editor/src/preview.ts': files['apps/editor/src/preview.ts'].replace('quality:3', 'quality:4'),
    'apps/editor/settings.json': '{\n "previewRate": 48,\n "quality": "high"\n}\n',
});
const cache = analysisCache(path.join(out, 'analysis-cache'));
const history = readHistory(
    repo,
    base,
    head,
    {},
    {
        structural: true,
        broadThreshold: 20,
        analyze: (s) => cache.analyze(s),
        progress: (done, total) => process.stdout.write(`history ${done}/${total}\n`),
    },
);
const d = buildViews(readReviewGit(repo, base), readReviewGit(repo, head));
d.history = history;
d.title = 'Image studio · 8 commits across 24 days';
d.note = 'Synthetic multi-week repository · complete fixture source · 8 first-parent commits';
delete d.initialFunction;
writeReviewReport(out, d, { replace: true });
fs.writeFileSync(
    path.join(out, 'provenance.json'),
    JSON.stringify(
        {
            synthetic: true,
            base,
            head,
            commitCount: history.events.length,
            paths: d.artifacts.length,
            changedFiles: d.artifacts.filter((a) => a.status !== 'unchanged').length,
            analysisCache: cache.stats,
        },
        null,
        2,
    ),
);
console.log(
    JSON.stringify({
        out,
        paths: d.artifacts.length,
        changes: d.artifacts.filter((a) => a.status !== 'unchanged').length,
        nodes: d.review.nodes.length,
        edges: d.review.edges.length,
        commits: history.events.length,
    }),
);
const churnBefore = {
    'src/group.ts': 'function a(){return 1;} function b(){return 2;} export function run(){return a();}',
};
const churnAfter = { 'src/group.ts': churnBefore['src/group.ts'].replace('return a();', 'return b();') };
const churn = buildViews(snapshotFromText(churnBefore, 'Before'), snapshotFromText(churnAfter, 'After'));
churn.note = 'Synthetic equal-count internal relationship replacement; captured text only.';
const churnOut = path.join(root, 'out/workspace-internal-churn');
writeReviewReport(churnOut, churn, { replace: true });

const withRuntime = structuredClone(d);
withRuntime.note =
    'Synthetic workspace fixture with attached runtime profile routes, profile qualifications and subfolders.';
withRuntime.runtime = {
    schemaVersion: 1,
    view: 'runtime-routes',
    folderDepth: 2,
    coverageMissing: false,
    unmappedScripts: 0,
    ambiguousSources: 1,
    breakdown: {
        totalMs: 1600,
        capturedMs: 1200,
        externalMs: 240,
        unmappedMs: 160,
        capturedShare: 0.75,
        externalShare: 0.15,
        unmappedShare: 0.1,
    },
    routes: [
        {
            callerFolder: 'editor',
            calleeFolder: 'internal',
            unionMs: 0.2,
            share: 0.0002,
            calls: 1,
            noImport: false,
            landings: [{ folder: 'internal', unionMs: 0.2, share: 0.0002 }],
        },
        {
            callerFolder: 'editor',
            calleeFolder: 'core',
            unionMs: 620,
            share: 0.5167,
            calls: 420,
            noImport: false,
            landings: [
                { folder: 'core/(files)', unionMs: 420, share: 0.35 },
                { folder: 'internal', unionMs: 200, share: 0.1667 },
            ],
        },
        {
            callerFolder: 'core',
            calleeFolder: 'contracts',
            unionMs: 180,
            share: 0.15,
            calls: 90,
            noImport: true,
            landings: [{ folder: 'contracts', unionMs: 180, share: 0.15 }],
        },
        {
            callerFolder: 'editor',
            calleeFolder: 'contracts',
            unionMs: 0,
            share: 0,
            calls: 1,
            noImport: false,
            landings: [{ folder: 'contracts', unionMs: 0, share: 0 }],
        },
        {
            callerFolder: 'telemetry',
            calleeFolder: 'editor',
            unionMs: 95,
            share: 0.0792,
            calls: 35,
            noImport: true,
            landings: [
                { folder: 'editor/(files)', unionMs: 55, share: 0.0458 },
                { folder: 'editor/panels', unionMs: 40, share: 0.0333 },
            ],
        },
    ],
    folders: [
        { folder: 'core', selfMs: 640, selfShare: 0.5333, stackMs: 820, stackShare: 0.6833, calls: 510 },
        { folder: 'editor', selfMs: 310, selfShare: 0.2583, stackMs: 930, stackShare: 0.775, calls: 420 },
        { folder: 'contracts', selfMs: 160, selfShare: 0.1333, stackMs: 180, stackShare: 0.15, calls: 90 },
        { folder: 'telemetry', selfMs: 90, selfShare: 0.075, stackMs: 185, stackShare: 0.1542, calls: 35 },
    ],
    subfolders: [
        { folder: 'core/(files)', selfMs: 420, selfShare: 0.35, stackMs: 600, stackShare: 0.5, calls: 300 },
        {
            folder: 'internal',
            selfMs: 220,
            selfShare: 0.1833,
            stackMs: 220,
            stackShare: 0.1833,
            calls: 210,
        },
        { folder: 'editor/(files)', selfMs: 190, selfShare: 0.1583, stackMs: 600, stackShare: 0.5, calls: 300 },
        { folder: 'editor/panels', selfMs: 120, selfShare: 0.1, stackMs: 330, stackShare: 0.275, calls: 120 },
        { folder: 'contracts', selfMs: 160, selfShare: 0.1333, stackMs: 180, stackShare: 0.15, calls: 90 },
        { folder: 'telemetry', selfMs: 90, selfShare: 0.075, stackMs: 185, stackShare: 0.1542, calls: 35 },
    ],
    statusLines: [
        'Revision: runtime profile fixture-profile differs from report head fixture-head; accepted by --allow-revision-mismatch.',
        'Mapping: 1 source-map entry was dropped because it matched multiple captured files.',
        'Window: captured leaf time 75.0%; captured stack time 75.0%; external 15.0%; unmapped 10.0%.',
    ],
};
const runtimeOut = path.join(root, 'out/workspace-runtime');
writeReviewReport(runtimeOut, withRuntime, { replace: true });
const belowFloorRuntime = structuredClone(withRuntime);
belowFloorRuntime.runtime.routes = belowFloorRuntime.runtime.routes.filter(
    (route) => route.unionMs > 0 && route.unionMs < 0.5,
);
writeReviewReport(path.join(root, 'out/workspace-runtime-below-floor'), belowFloorRuntime, { replace: true });
const subtenthRuntime = structuredClone(belowFloorRuntime);
subtenthRuntime.runtime.routes = subtenthRuntime.runtime.routes.map((route) => ({
    ...route,
    unionMs: 0.02,
    share: 0,
    landings: route.landings?.map((landing) => ({ ...landing, unionMs: 0.02, share: 0 })),
}));
writeReviewReport(path.join(root, 'out/workspace-runtime-subtenth'), subtenthRuntime, { replace: true });
const emptyRuntime = structuredClone(withRuntime);
emptyRuntime.runtime.routes = [];
writeReviewReport(path.join(root, 'out/workspace-runtime-empty'), emptyRuntime, { replace: true });
