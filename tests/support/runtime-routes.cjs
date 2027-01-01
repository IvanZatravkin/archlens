const assert = require('node:assert/strict');
const { readReviewReport } = require('../../dist/review/stored');

function writeReviewRuntimeFixture(root, fs, path) {
    const baseDir = path.join(root, 'base');
    const headDir = path.join(root, 'head');
    const capDir = path.join(root, 'cap');
    const outDir = path.join(root, 'out');
    for (const d of [
        path.join(baseDir, 'src/a'),
        path.join(baseDir, 'src/b'),
        path.join(headDir, 'src/a'),
        path.join(headDir, 'src/b'),
        capDir,
    ]) {
        fs.mkdirSync(d, { recursive: true });
    }
    const aSrc = 'export function run(x) { return helper(x); }\nimport { helper } from "../b/helper";\n';
    const bSrc = 'export function helper(x) { return x + 1; }\n';
    fs.writeFileSync(path.join(baseDir, 'src/a/index.ts'), aSrc);
    fs.writeFileSync(path.join(baseDir, 'src/b/helper.ts'), bSrc);
    fs.writeFileSync(path.join(headDir, 'src/a/index.ts'), aSrc);
    fs.writeFileSync(path.join(headDir, 'src/b/helper.ts'), bSrc);

    const profile = {
        nodes: [
            {
                id: 1,
                callFrame: { functionName: '(root)', url: '', lineNumber: 0, columnNumber: 0 },
                hitCount: 0,
                children: [2],
            },
            {
                id: 2,
                callFrame: { functionName: 'run', url: 'file:///src/a/index.ts', lineNumber: 0, columnNumber: 0 },
                hitCount: 1,
                children: [3],
            },
            {
                id: 3,
                callFrame: {
                    functionName: 'helper',
                    url: 'file:///src/b/helper.ts',
                    lineNumber: 0,
                    columnNumber: 0,
                },
                hitCount: 9,
                children: [],
            },
        ],
        startTime: 0,
        endTime: 100000,
        samples: [2, 3, 3, 3, 3, 3, 3, 3, 3, 3],
        timeDeltas: [10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000],
    };
    fs.writeFileSync(path.join(capDir, 'a.js'), 'function run() {}\n');
    fs.writeFileSync(path.join(capDir, 'b.js'), 'function helper() {}\n');
    fs.writeFileSync(
        path.join(capDir, 'a.js.map'),
        JSON.stringify({ version: 3, sources: ['src/a/index.ts'], mappings: 'AAAA' }),
    );
    fs.writeFileSync(
        path.join(capDir, 'b.js.map'),
        JSON.stringify({ version: 3, sources: ['src/b/helper.ts'], mappings: 'AAAA' }),
    );
    profile.nodes[1].callFrame.url = 'file:///bundle/a.js';
    profile.nodes[2].callFrame.url = 'file:///bundle/b.js';
    fs.writeFileSync(path.join(capDir, 'profile.cpuprofile'), JSON.stringify(profile));
    fs.writeFileSync(
        path.join(capDir, 'runtime.json'),
        JSON.stringify({
            schemaVersion: 1,
            cpuProfilePath: 'profile.cpuprofile',
            bundles: [
                { bundlePath: 'a.js', sourceMapPath: 'a.js.map' },
                { bundlePath: 'b.js', sourceMapPath: 'b.js.map' },
            ],
        }),
    );
    return { baseDir, headDir, capDir, outDir };
}

function runReviewRuntimeCli(fixture, execFileSync, path, slimReport) {
    const { baseDir, headDir, capDir, outDir } = fixture;
    execFileSync(
        process.execPath,
        [
            path.resolve(__dirname, '../../dist/cli/review.js'),
            '--base-dir',
            baseDir,
            '--head-dir',
            headDir,
            '--inputs',
            path.join(capDir, 'runtime.json'),
            '--allow-revision-mismatch',
            '--out',
            outDir,
        ],
        { stdio: 'pipe' },
    );

    const report = readReviewReport(outDir).data;
    assert(report.runtime);
    assert.equal(report.runtime.routes.length, 1);
    assert.equal(report.runtime.routes[0].callerFolder, 'a');
    assert.equal(report.runtime.routes[0].calleeFolder, 'b');
    assert.deepEqual(slimReport(report).runtime, report.runtime);
    return report;
}

function assertReviewRuntimePictures(root, fixture, execFileSync, path, fs) {
    const { capDir, outDir } = fixture;
    const pictures = (out, ...extra) => {
        execFileSync(
            process.execPath,
            [
                path.resolve(__dirname, '../../dist/cli/pictures.js'),
                '--report',
                outDir,
                '--view',
                'runtime-routes',
                ...extra,
                '--out',
                path.join(root, out),
            ],
            { stdio: 'pipe' },
        );
        return fs.readFileSync(path.join(root, out, 'overview.txt'), 'utf8');
    };
    const fromReport = pictures('pic-report');
    const fromInputs = pictures(
        'pic-inputs',
        '--inputs',
        path.join(capDir, 'runtime.json'),
        '--allow-revision-mismatch',
    );
    assert.equal(fromReport, fromInputs);
}

function registerRuntimeUrlTest(test) {
    test('matchScriptUrl disambiguates bundle/<rel> against dist/<rel> with duplicate basenames', () => {
        const { matchScriptUrl } = require('../../dist/runtime/facts');
        const bundles = [
            { url: 'bundle/core/model.js', id: 'core' },
            { url: 'bundle/runtime/model.js', id: 'runtime' },
            { url: 'bundle/review/facts.js', id: 'review' },
        ];
        assert.equal(matchScriptUrl('file:///repo/dist/core/model.js', bundles)?.id, 'core');
        assert.equal(matchScriptUrl('file:///repo/dist/runtime/model.js', bundles)?.id, 'runtime');
        assert.equal(matchScriptUrl('file:///repo/dist/review/facts.js', bundles)?.id, 'review');
    });
}

function makeRuntimeLandingsReviewData() {
    const headFiles = [
        { after: { path: 'src/caller/entry.ts', lines: 20, exports: {}, functions: 1 } },
        { after: { path: 'src/target/direct.ts', lines: 15, exports: {}, functions: 1 } },
        { after: { path: 'src/target/subA/a.ts', lines: 15, exports: {}, functions: 1 } },
        { after: { path: 'src/target/subB/b.ts', lines: 15, exports: {}, functions: 1 } },
        { after: { path: 'src/target/subC/c.ts', lines: 15, exports: {}, functions: 1 } },
        { after: { path: 'src/target/subD/d.ts', lines: 15, exports: {}, functions: 1 } },
    ];
    const data = {
        schemaVersion: 3,
        title: 'landings-test',
        artifacts: headFiles.map((f) => ({ path: f.after.path, category: 'code', status: 'unchanged' })),
        review: {
            base: { label: 'base', files: [] },
            head: { label: 'head', files: [] },
            files: headFiles.map((f) => ({ path: f.after.path, ...f })),
            nodes: [
                { id: 'c', after: { file: 'src/caller/entry.ts' } },
                { id: 't', after: { file: 'src/target/direct.ts' } },
            ],
            edges: [],
        },
    };
    return { headFiles, data };
}

function makeRuntimeLandingsCpuProfile() {
    return {
        nodes: [
            {
                id: 1,
                callFrame: { functionName: '(root)', url: '', lineNumber: 0, columnNumber: 0 },
                hitCount: 0,
                children: [2],
            },
            {
                id: 2,
                callFrame: {
                    functionName: 'run',
                    url: 'file:///src/caller/entry.ts',
                    lineNumber: 0,
                    columnNumber: 0,
                },
                hitCount: 1,
                children: [3, 4, 5, 6, 7],
            },
            {
                id: 3,
                callFrame: {
                    functionName: 'direct',
                    url: 'file:///src/target/direct.ts',
                    lineNumber: 0,
                    columnNumber: 0,
                },
                hitCount: 1,
                children: [],
            },
            {
                id: 4,
                callFrame: {
                    functionName: 'fa',
                    url: 'file:///src/target/subA/a.ts',
                    lineNumber: 0,
                    columnNumber: 0,
                },
                hitCount: 1,
                children: [],
            },
            {
                id: 5,
                callFrame: {
                    functionName: 'fb',
                    url: 'file:///src/target/subB/b.ts',
                    lineNumber: 0,
                    columnNumber: 0,
                },
                hitCount: 1,
                children: [],
            },
            {
                id: 6,
                callFrame: {
                    functionName: 'fc',
                    url: 'file:///src/target/subC/c.ts',
                    lineNumber: 0,
                    columnNumber: 0,
                },
                hitCount: 1,
                children: [],
            },
            {
                id: 7,
                callFrame: {
                    functionName: 'fd',
                    url: 'file:///src/target/subD/d.ts',
                    lineNumber: 0,
                    columnNumber: 0,
                },
                hitCount: 1,
                children: [],
            },
        ],
        startTime: 0,
        endTime: 100000,
        samples: [2, 3, 4, 5, 6, 7],
        timeDeltas: [5000, 25000, 20000, 20000, 15000, 15000],
    };
}

function registerRuntimeLandingsTest(test) {
    test('analyzeRuntimeProfile emits route landings and subfolders with mixed (files) split', () => {
        const { analyzeRuntimeProfile, buildRuntimeGraphContext } = require('../../dist/runtime/facts');
        const { validateRuntimeFacts } = require('../../dist/runtime/validate');
        const { folderOf } = require('../../dist/workspace/folders');
        const { headFiles, data } = makeRuntimeLandingsReviewData();
        const graph = buildRuntimeGraphContext(
            data,
            1,
            (f) => folderOf(f, data, 1),
            'head',
            (f) => folderOf(f, data, 2),
        );
        const cpuProfile = makeRuntimeLandingsCpuProfile();

        const facts = analyzeRuntimeProfile({
            graph,
            cpuProfile,
            bundles: headFiles.map((f) => ({ url: `file:///${f.after.path}`, hasSourceMap: true })),
            sourceMapLookup: (scriptUrl, line0, column0) => ({
                originalSource: scriptUrl.replace('file:///', ''),
                originalLine: line0,
                originalColumn: column0,
            }),
            folderDepth: 1,
        });
        validateRuntimeFacts(facts);

        const route = facts.routes.find((r) => r.callerFolder === 'caller' && r.calleeFolder === 'target');
        assert(route);
        assert.equal(route.landings.length, 5);
        assert(route.landings.some((l) => l.folder === 'target/(files)' && l.unionMs === 20));
        assert(facts.subfolders.some((sf) => sf.folder === 'target/(files)' && sf.selfMs === 20));
        assert.throws(() => validateRuntimeFacts({ ...facts, subfolders: [{ ...facts.subfolders[0], folder: '' }] }));
    });
}

function registerRuntimeCliTest(test) {
    test('review CLI populates data.runtime from --inputs and slimReport preserves it', () => {
        const os = require('node:os');
        const path = require('node:path');
        const fs = require('node:fs');
        const { execFileSync } = require('node:child_process');
        const { slimReport } = require('../../dist/server/review');
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-rt-cli-'));
        try {
            const fixture = writeReviewRuntimeFixture(root, fs, path);
            runReviewRuntimeCli(fixture, execFileSync, path, slimReport);
            assertReviewRuntimePictures(root, fixture, execFileSync, path, fs);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
}

function registerRuntimeRouteTests(test) {
    registerRuntimeUrlTest(test);
    registerRuntimeLandingsTest(test);
    registerRuntimeCliTest(test);
}

module.exports = registerRuntimeRouteTests;
