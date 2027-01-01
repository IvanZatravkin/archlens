const assert = require('node:assert/strict');
const { analyzeRuntimeProfile, buildRuntimeGraphContext } = require('../../dist/runtime/facts');
const { validateRuntimeFacts } = require('../../dist/runtime/validate');

function compileProfileSources(files, compileFixtureSource) {
    const compiled = new Map([
        [
            'http://local/attack.js',
            compileFixtureSource('src/state/combat/attack.ts', files['src/state/combat/attack.ts']),
        ],
        ['http://local/vec.js', compileFixtureSource('src/engine/math/vec.ts', files['src/engine/math/vec.ts'])],
        ['http://local/draw.js', compileFixtureSource('src/engine/render/draw.ts', files['src/engine/render/draw.ts'])],
        [
            'http://local/mobx.js',
            compileFixtureSource('node_modules/mobx/dist/mobx.js', 'export function autorun(fn) { return fn(); }\n'),
        ],
        [
            'http://local/ambig.js',
            compileFixtureSource('shared/helper.ts', 'export function help() { return 1; }\n', ''),
        ],
    ]);
    return compiled;
}

function createProfileCapture(compiled, findGeneratedPos) {
    const attackCallVec = findGeneratedPos(compiled.get('http://local/attack.js').code, 'addVec(1)');
    const attackCallCb = findGeneratedPos(compiled.get('http://local/attack.js').code, 'cb(v)');
    const vecBody = findGeneratedPos(compiled.get('http://local/vec.js').code, 'return x + 1');
    const drawBody = findGeneratedPos(compiled.get('http://local/draw.js').code, 'return n * 2');
    const mobxBody = findGeneratedPos(compiled.get('http://local/mobx.js').code, 'return fn()');
    const ambigBody = findGeneratedPos(compiled.get('http://local/ambig.js').code, 'return 1');

    // Call tree:
    // 1 (root)
    //  -> 2 (attack: addVec call) -> 3 (vec body) -> 4 (attack: cb call, recursive) -> 5 (vec body) [overlapping route!]
    //  -> 6 (attack: cb call) -> 7 (mobx external frame) -> 8 (draw body) [external skipped; no-import route!]
    //  -> 9 (mobx external leaf)
    //  -> 10 (unmapped script leaf)
    //  -> 11 (ambiguous suffix source leaf)
    const cpuProfile = {
        nodes: [
            { id: 1, callFrame: { url: '', lineNumber: -1, columnNumber: -1 }, children: [2, 6, 9, 10, 11] },
            {
                id: 2,
                callFrame: {
                    url: 'http://local/attack.js',
                    lineNumber: attackCallVec.line0,
                    columnNumber: attackCallVec.col0,
                },
                children: [3],
            },
            {
                id: 3,
                callFrame: { url: 'http://local/vec.js', lineNumber: vecBody.line0, columnNumber: vecBody.col0 },
                children: [4],
            },
            {
                id: 4,
                callFrame: {
                    url: 'http://local/attack.js',
                    lineNumber: attackCallCb.line0,
                    columnNumber: attackCallCb.col0,
                },
                children: [5],
            },
            { id: 5, callFrame: { url: 'http://local/vec.js', lineNumber: vecBody.line0, columnNumber: vecBody.col0 } },
            {
                id: 6,
                callFrame: {
                    url: 'http://local/attack.js',
                    lineNumber: attackCallCb.line0,
                    columnNumber: attackCallCb.col0,
                },
                children: [7],
            },
            {
                id: 7,
                callFrame: { url: 'http://local/mobx.js', lineNumber: mobxBody.line0, columnNumber: mobxBody.col0 },
                children: [8],
            },
            {
                id: 8,
                callFrame: { url: 'http://local/draw.js', lineNumber: drawBody.line0, columnNumber: drawBody.col0 },
            },
            {
                id: 9,
                callFrame: { url: 'http://local/mobx.js', lineNumber: mobxBody.line0, columnNumber: mobxBody.col0 },
            },
            { id: 10, callFrame: { url: 'http://local/vendor-chunk.js', lineNumber: 0, columnNumber: 0 } },
            {
                id: 11,
                callFrame: { url: 'http://local/ambig.js', lineNumber: ambigBody.line0, columnNumber: ambigBody.col0 },
            },
        ],
        // Sample durations in microseconds (delta to next sample, last keeps its own):
        // 1000us (1ms), 2000us (2ms), 500us (0.5ms), 500us (0.5ms), 500us (0.5ms) -> total 4.5ms.
        samples: [5, 8, 9, 10, 11],
        timeDeltas: [0, 1000, 2000, 500, 500],
    };

    const vecFnOffset = findGeneratedPos(compiled.get('http://local/vec.js').code, 'function addVec').offset;
    const drawFnOffset = findGeneratedPos(compiled.get('http://local/draw.js').code, 'function paintFrame').offset;
    const coverage = {
        result: [
            {
                url: 'http://local/vec.js',
                functions: [
                    {
                        functionName: 'addVec',
                        ranges: [{ startOffset: vecFnOffset, endOffset: vecFnOffset + 10, count: 42 }],
                    },
                ],
            },
            {
                url: 'http://local/draw.js',
                functions: [
                    {
                        functionName: 'paintFrame',
                        ranges: [{ startOffset: drawFnOffset, endOffset: drawFnOffset + 10, count: 17 }],
                    },
                ],
            },
        ],
    };

    const bundles = [
        ...[...compiled.entries()].map(([url, c]) => ({ url, hasSourceMap: true, text: c.code })),
        { url: 'http://local/vendor-chunk.js', hasSourceMap: false },
    ];
    const sourceMapLookup = (scriptUrl, line0, col0) => {
        const entry = compiled.get(scriptUrl)?.sourceMap.findEntry(line0, col0);
        if (!entry || !entry.originalSource) return null;
        return {
            originalSource: entry.originalSource,
            originalLine: entry.originalLine,
            originalColumn: entry.originalColumn,
        };
    };
    return { cpuProfile, coverage, bundles, sourceMapLookup };
}

function assertCapturedProfileFacts(facts) {
    assert.equal(facts.coverageMissing, false);
    assert.equal(facts.unmappedScripts, 1);
    assert.equal(facts.ambiguousSources, 1);
    assert.equal(facts.breakdown.totalMs, 4.5);
    assert.equal(facts.breakdown.capturedMs, 3);
    assert.equal(facts.breakdown.externalMs, 1); // node 9 (0.5ms) + node 11 dropped ambiguous (0.5ms)
    assert.equal(facts.breakdown.unmappedMs, 0.5); // node 10

    // Overlapping frames in node 5's stack (attack -> vec -> attack -> vec) count sample duration (1ms) ONCE, not twice.
    const attackToVec = facts.routes.find((r) => r.callerFolder === 'state/combat' && r.calleeFolder === 'engine/math');
    assert(attackToVec, 'expected state/combat -> engine/math route');
    assert.equal(attackToVec.unionMs, 1);
    assert.equal(attackToVec.calls, 42);
    assert.equal(attackToVec.noImport, false);

    // External mobx frame between attack and draw is skipped; route has no import edge.
    const attackToDraw = facts.routes.find(
        (r) => r.callerFolder === 'state/combat' && r.calleeFolder === 'engine/render',
    );
    assert(attackToDraw, 'expected state/combat -> engine/render route');
    assert.equal(attackToDraw.unionMs, 2);
    assert.equal(attackToDraw.calls, 17);
    assert.equal(attackToDraw.noImport, true);
    assert.equal(attackToDraw.filePairs, 1);

    const renderFolder = facts.folders.find((f) => f.folder === 'engine/render');
    assert.equal(renderFolder.selfMs, 2);
    assert.equal(renderFolder.stackMs, 2);
    assert.equal(renderFolder.calls, 17);

    const combatFolder = facts.folders.find((f) => f.folder === 'state/combat');
    assert.equal(combatFolder.selfMs, 0);
    assert.equal(combatFolder.stackMs, 3);
}

function assertMissingCoverageFacts(noCovFacts) {
    assert.equal(noCovFacts.coverageMissing, true);
    assert(noCovFacts.routes.every((r) => r.calls === null));
    assert(noCovFacts.folders.every((f) => f.calls === null));
    assert(noCovFacts.statusLines.some((l) => l.includes('coverage.json')));
}

function registerRuntimeProfileTests(test, fixture) {
    const { makeFixtureReport, compileFixtureSource, findGeneratedPos } = fixture;
    test('src/runtime analyzes real source maps, stack union time, calls per callee, self time, and no-import flags', () => {
        const { files, report } = makeFixtureReport();
        const graph = buildRuntimeGraphContext(report, 2);
        const compiled = compileProfileSources(files, compileFixtureSource);
        const { cpuProfile, coverage, bundles, sourceMapLookup } = createProfileCapture(compiled, findGeneratedPos);
        const facts = analyzeRuntimeProfile({
            cpuProfile,
            coverage,
            bundles,
            sourceMapLookup,
            graph,
            sourceRoot: '.worktrees/rev1/',
            profileRevision: 'abc1234',
            folderDepth: 2,
        });
        validateRuntimeFacts(facts);
        assertCapturedProfileFacts(facts);
        const noCovFacts = analyzeRuntimeProfile({
            cpuProfile,
            bundles,
            sourceMapLookup,
            graph,
            sourceRoot: '.worktrees/rev1/',
        });
        validateRuntimeFacts(noCovFacts);
        assertMissingCoverageFacts(noCovFacts);
    });
}

module.exports = registerRuntimeProfileTests;
