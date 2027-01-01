const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadInputsFromManifest } = require('../dist/connectors/host');
const { readRuntimeDeltaFromManifests } = require('../dist/cli/runtime-adapter');
const { buildRuntimeDelta, compareScenarioCommands, MEASURED_NOISE_THRESHOLD } = require('../dist/runtime/delta');
const { buildRuntimeDeltaFromConnectorResults, runtimeFactsFromConnectorResult } = require('../dist/runtime/join');

function runtimeFacts(command, share, chromeVersion) {
    return {
        schemaVersion: 1,
        view: 'runtime-routes',
        profileRevision: 'same-revision',
        command,
        ...(chromeVersion ? { chromeVersion } : {}),
        folderDepth: 1,
        coverageMissing: false,
        unmappedScripts: 0,
        ambiguousSources: 0,
        breakdown: {
            totalMs: 100,
            capturedMs: 100,
            externalMs: 0,
            unmappedMs: 0,
            capturedShare: 1,
            externalShare: 0,
            unmappedShare: 0,
        },
        routes: [
            { callerFolder: 'src/a', calleeFolder: 'src/b', unionMs: share * 100, share, calls: null, noImport: false },
        ],
        folders: [],
        statusLines: [],
    };
}

test('runtime delta warns when workload-owned path options change and preserves measured share thresholds', () => {
    const delta = buildRuntimeDelta({
        base: runtimeFacts('node probe.cjs --out base-results --scenario battle', 0.2),
        head: runtimeFacts('node probe.cjs --out head-results --scenario battle', 0.21),
    });

    assert.equal(delta.scenario, 'mismatch');
    assert.equal(delta.warnings.length, 1);
    assert.match(delta.warnings[0], /Scenario differs/);
    assert.deepEqual(delta.threshold, MEASURED_NOISE_THRESHOLD);
    assert.equal(delta.routes[0].verdict, 'within-noise');
    assert.equal(
        compareScenarioCommands(
            'node probe.cjs browser-probe.cjs --out base-results',
            'node probe.cjs browser-probe.cjs --out head-results',
        ),
        'mismatch',
    );
});

test('runtime scenario comparison keeps exact capture directories and evidenced browser wrappers equivalent', () => {
    assert.equal(
        compareScenarioCommands(
            'node probe.cjs --out /tmp/capture-base --scenario battle',
            'node probe.cjs --out /tmp/capture-head --scenario battle',
            ['/tmp/capture-base'],
            ['/tmp/capture-head'],
        ),
        'matched',
    );
    assert.equal(
        compareScenarioCommands(
            'node probe.cjs --out=/tmp/capture-base --scenario battle',
            'node probe.cjs --out=/tmp/capture-head --scenario battle',
            ['/tmp/capture-base'],
            ['/tmp/capture-head'],
        ),
        'matched',
    );
    assert.equal(
        compareScenarioCommands(
            'node browser-probe.cjs --repo /repo/base --out /tmp/capture-base --dist /repo/base/dist --scenario battle',
            'node browser-probe.cjs --repo /repo/head --out /tmp/capture-head --dist /repo/head/dist --scenario battle',
            [],
            [],
            '131.0',
            '131.0',
        ),
        'matched',
    );
    assert.equal(compareScenarioCommands(undefined, 'node probe.cjs --scenario battle'), 'unchecked');
});

test('runtime scenario comparison applies browser evidence policy symmetrically', () => {
    for (const [baseChrome, headChrome] of [
        ['131.0', undefined],
        [undefined, '131.0'],
    ]) {
        assert.equal(
            compareScenarioCommands(
                'node browser-probe.cjs --repo /repo/base --scenario battle',
                'node browser-probe.cjs --repo /repo/head --scenario battle',
                [],
                [],
                baseChrome,
                headChrome,
            ),
            'mismatch',
        );
        assert.equal(
            compareScenarioCommands(
                'node browser-probe.cjs --repo /repo --out /tmp/out --scenario battle',
                'node browser-probe.cjs --repo /repo --out /tmp/out --scenario battle',
                [],
                [],
                baseChrome,
                headChrome,
            ),
            'matched',
        );
    }
});

test('runtime scenario comparison preserves distinct Node workload --out paths and relative basenames', () => {
    const baseDir = '/tmp/archlens-captures/base-results';
    const headDir = '/tmp/archlens-captures/hd-results';

    assert.equal(
        compareScenarioCommands(
            'node probe.cjs base-results --scenario battle',
            'node probe.cjs hd-results --scenario battle',
            [baseDir],
            [headDir],
        ),
        'mismatch',
    );

    for (const [baseArg, headArg] of [
        ['base-results', 'hd-results'],
        [`${baseDir}/first-results`, `${headDir}/second-results`],
        [`${baseDir}/../base-results`, `${headDir}/../hd-results`],
    ]) {
        assert.equal(
            compareScenarioCommands(
                `node probe.cjs --out ${baseArg} --scenario battle`,
                `node probe.cjs --out ${headArg} --scenario battle`,
                [baseDir],
                [headDir],
            ),
            'mismatch',
        );
        assert.equal(
            compareScenarioCommands(
                `node probe.cjs --out=${baseArg} --scenario battle`,
                `node probe.cjs --out=${headArg} --scenario battle`,
                [baseDir],
                [headDir],
            ),
            'mismatch',
        );
    }
});

function assertBrowserVersionPolicy(baseDir, headDir, writeManifest, compare) {
    for (const [baseVersions, headVersions] of [
        [{ chrome: '131.0' }, undefined],
        [undefined, { chrome: '131.0' }],
    ]) {
        assert.equal(
            compare(
                writeManifest(
                    baseDir,
                    'base-revision',
                    'node browser-probe.cjs --out base-results --scenario battle',
                    baseVersions,
                ),
                writeManifest(
                    headDir,
                    'head-revision',
                    'node browser-probe.cjs --out head-results --scenario battle',
                    headVersions,
                ),
            ),
            'mismatch',
        );
        assert.equal(
            compare(
                writeManifest(
                    baseDir,
                    'base-revision',
                    'node browser-probe.cjs --repo /repo --out /tmp/out --scenario battle',
                    baseVersions,
                ),
                writeManifest(
                    headDir,
                    'head-revision',
                    'node browser-probe.cjs --repo /repo --out /tmp/out --scenario battle',
                    headVersions,
                ),
            ),
            'matched',
        );
    }
}

function assertOutputPathIdentity(baseDir, headDir, writeManifest, compare) {
    assert.equal(
        compare(
            writeManifest(baseDir, 'base-revision', `node probe.cjs --out ${baseDir} --scenario battle`),
            writeManifest(headDir, 'head-revision', `node probe.cjs --out ${headDir} --scenario battle`),
        ),
        'matched',
    );

    for (const flag of ['--out', '--out=']) {
        const formatOut = (out) =>
            flag === '--out'
                ? `node probe.cjs ${flag} ${out} --scenario battle`
                : `node probe.cjs ${flag}${out} --scenario battle`;

        for (const [baseOut, headOut] of [
            ['base-results', 'head-results'],
            [`${baseDir}/first-results`, `${headDir}/second-results`],
            [`${baseDir}/../base-results`, `${headDir}/../hd-results`],
        ]) {
            assert.equal(
                compare(
                    writeManifest(baseDir, 'base-revision', formatOut(baseOut)),
                    writeManifest(headDir, 'head-revision', formatOut(headOut)),
                ),
                'mismatch',
            );
        }
    }
}

function assertSourceRootIdentity(report, baseDir, headDir, writeManifest, compare) {
    const baseRootManifest = writeManifest(
        baseDir,
        'base-revision',
        'node workload.cjs --repo /repo --out /repo/out-base --scenario battle',
        undefined,
        '/repo',
    );
    const headRootManifest = writeManifest(
        headDir,
        'head-revision',
        'node workload.cjs --repo /repo --out /repo/out-head --scenario battle',
        undefined,
        '/repo',
    );
    assert.equal(compare(baseRootManifest, headRootManifest), 'mismatch');
    assert.equal(
        buildRuntimeDeltaFromConnectorResults({
            report,
            baseRuntime: loadInputsFromManifest(baseRootManifest).runtime,
            headRuntime: loadInputsFromManifest(headRootManifest).runtime,
            baseManifestDir: baseDir,
            headManifestDir: headDir,
        }).scenario,
        'mismatch',
    );
    assert.equal(
        buildRuntimeDeltaFromConnectorResults({
            report,
            baseRuntime: loadInputsFromManifest(
                writeManifest(
                    baseDir,
                    'base-revision',
                    'node workload.cjs --repo /repo/base --scenario battle',
                    undefined,
                    '/repo/base',
                ),
            ).runtime,
            headRuntime: loadInputsFromManifest(
                writeManifest(
                    headDir,
                    'head-revision',
                    'node workload.cjs --repo /repo/head --scenario battle',
                    undefined,
                    '/repo/head',
                ),
            ).runtime,
            baseManifestDir: baseDir,
            headManifestDir: headDir,
        }).scenario,
        'matched',
    );
}

test('runtime manifest join threads chromeVersion for both profiles and preserves workload identity', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-runtime-scenario-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const report = {
        artifacts: [],
        review: {
            base: { revision: 'base-revision' },
            head: { revision: 'head-revision' },
            files: [],
            nodes: [],
            edges: [],
        },
    };

    const writeManifest = (dir, revision, command, toolVersions, sourceRoot) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'profile.cpuprofile'),
            JSON.stringify({ nodes: [], samples: [], timeDeltas: [], startTime: 0, endTime: 1 }),
        );
        const manifestPath = path.join(dir, 'runtime.json');
        fs.writeFileSync(
            manifestPath,
            JSON.stringify({
                schemaVersion: 1,
                revision,
                cpuProfilePath: 'profile.cpuprofile',
                bundles: [],
                command,
                ...(toolVersions ? { toolVersions } : {}),
                ...(sourceRoot ? { sourceRoot } : {}),
            }),
        );
        return manifestPath;
    };

    const compare = (base, head) => readRuntimeDeltaFromManifests(head, base, report).scenario;

    const baseDir = path.join(root, 'base-results');
    const headDir = path.join(root, 'head-results');

    const baseBrowserManifest = writeManifest(
        baseDir,
        'base-revision',
        `node browser-probe.cjs --repo /repo/base --out ${baseDir} --dist /repo/base/dist --scenario battle`,
        { chrome: '131.0' },
        '/repo/base',
    );
    const headBrowserManifest = writeManifest(
        headDir,
        'head-revision',
        `node browser-probe.cjs --repo /repo/head --out ${headDir} --dist /repo/head/dist --scenario battle`,
        { chrome: '131.0' },
        '/repo/head',
    );

    const baseLoaded = loadInputsFromManifest(baseBrowserManifest);
    const headLoaded = loadInputsFromManifest(headBrowserManifest);
    assert.equal(
        runtimeFactsFromConnectorResult(baseLoaded.runtime, report, { side: 'base' }).facts.chromeVersion,
        '131.0',
    );
    assert.equal(
        runtimeFactsFromConnectorResult(headLoaded.runtime, report, { side: 'head' }).facts.chromeVersion,
        '131.0',
    );
    assert.equal(
        buildRuntimeDeltaFromConnectorResults({
            report,
            baseRuntime: baseLoaded.runtime,
            headRuntime: headLoaded.runtime,
            baseManifestDir: baseDir,
            headManifestDir: headDir,
        }).scenario,
        'matched',
    );
    assert.equal(compare(baseBrowserManifest, headBrowserManifest), 'matched');

    assert.equal(
        compare(
            writeManifest(
                baseDir,
                'base-revision',
                'node /target/scripts/browser-probe.cjs --out base-results --scenario battle',
            ),
            writeManifest(
                headDir,
                'head-revision',
                'node /target/scripts/browser-probe.cjs --out head-results --scenario battle',
            ),
        ),
        'mismatch',
    );

    assertBrowserVersionPolicy(baseDir, headDir, writeManifest, compare);
    assertOutputPathIdentity(baseDir, headDir, writeManifest, compare);
    assertSourceRootIdentity(report, baseDir, headDir, writeManifest, compare);
});
