'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { declRefId, projectRelations } = require('../dist/core/project-relations');

const span = (start, line = 1, file = 'src/app.ts') => ({
    file,
    line,
    column: start + 1,
    endLine: line,
    endColumn: start + 3,
    start,
    end: start + 2,
});
const ref = (kind, name, file = 'src/app.ts', start = 0) => ({ file, start, kind, name, qualifiedName: name });
const node = (id, kind, name, ownerId, exported = false) => ({
    id,
    file: id.split('#')[0],
    name,
    qualifiedName: name,
    kind,
    location: span(0),
    fingerprint: id,
    signature: '',
    exported,
    test: false,
    generated: false,
    ownerId,
});
const observation = (start, target, fields = {}) => ({
    kind: 'call',
    span: span(start),
    owner: ref('function', 'run'),
    operand: 'work()',
    target: target === undefined ? undefined : ref('function', target),
    text: `work(${start})`,
    fingerprint: `fp-${start}`,
    ...fields,
});
const emptyFacts = (overrides = {}) => ({
    modules: [],
    declarations: [],
    moduleSites: [],
    symbolSites: [],
    dynamicBoundaries: [],
    diagnostics: [],
    ...overrides,
});
const analysis = () => {
    const run = node('src/app.ts#function:run', 'function', 'run', 'src/app.ts#file');
    const exported = node('src/app.ts#class:Public', 'class', 'Public', 'src/app.ts#file', true);
    const method = node('src/app.ts#method:Public.method', 'method', 'method', exported.id, true);
    const inner = node('src/app.ts#function:Public.method.inner', 'function', 'inner', method.id, false);
    const work = node('src/app.ts#function:work', 'function', 'work', 'src/app.ts#file');
    return {
        nodes: [node('src/app.ts#file', 'file', 'app.ts'), run, exported, method, inner, work],
        edges: [],
        files: [],
        unknowns: [],
        diagnostics: [],
        scope: 'fixture',
        inventory: [],
        metrics: { files: 1, nodes: 6, edges: 0, calls: 0, resolvedCalls: 0, elapsedMs: 0 },
    };
};

test('relation projection preserves call-site order, groups targets, deduplicates spans, and reports unresolved and dynamic gaps', () => {
    const result = analysis();
    const returned = projectRelations(
        emptyFacts({
            symbolSites: [
                observation(8, 'work'),
                observation(2, 'work'),
                observation(2, 'work', { text: 'duplicate-span' }),
                observation(14, undefined),
                observation(25, undefined, {
                    kind: 'reference',
                    owner: ref('method', 'Public.method'),
                    operand: 'RemoteType',
                    externalPackage: 'pkg-z',
                }),
                observation(27, undefined, {
                    kind: 'reference',
                    owner: ref('method', 'Public.method'),
                    operand: 'RemoteValue',
                    externalPackage: 'pkg-a',
                }),
            ],
            dynamicBoundaries: [
                {
                    span: span(20, 2),
                    owner: ref('function', 'run'),
                    label: 'Worker',
                    workerEntry: { specifier: './worker.js' },
                },
            ],
        }),
        result,
    );

    assert.equal(returned, result);
    assert.equal(result.edges.length, 1);
    assert.deepEqual(
        result.edges[0].evidence.map((loc) => loc.start),
        [8, 2],
    );
    assert.deepEqual(
        result.edges[0].occurrences.map((site) => site.text),
        ['work(8)', 'work(2)'],
    );
    assert.deepEqual(
        result.edges[0].occurrences.map((site) => site.fingerprint),
        ['fp-8', 'fp-2'],
    );
    assert.equal(result.metrics.edges, 1);
    assert.equal(result.metrics.calls, 4);
    assert.equal(result.metrics.resolvedCalls, 2);
    assert.deepEqual(result.nodes.find((item) => item.name === 'Public').externalPackages, ['pkg-a', 'pkg-z']);
    assert.deepEqual(result.nodes.find((item) => item.name === 'method').externalPackages, ['pkg-a', 'pkg-z']);
    assert.equal(result.nodes.find((item) => item.name === 'inner').externalPackages, undefined);
    assert.deepEqual(
        result.unknowns.map(({ kind }) => kind),
        ['unresolved-call', 'dynamic-boundary'],
    );
    assert.deepEqual(result.unknowns[0], { file: 'src/app.ts', line: 1, kind: 'unresolved-call', detail: 'work()' });
    assert.deepEqual(result.unknowns[1].workerEntry, { owner: 'src/app.ts#function:run', specifier: './worker.js' });
});

test('a selected library signature preserves the site without implying a package or a project target', () => {
    const selectedSignature = span(80, 4, '/__arch_engine_ts7__/lib/lib.es5.d.ts');
    const call = observation(2, undefined, {
        owner: ref('method', 'Public.method'),
        operand: 'String',
        selectedSignature,
    });
    const result = projectRelations(emptyFacts({ symbolSites: [call] }), analysis());
    assert.deepEqual(result.unknowns, [
        {
            file: 'src/app.ts',
            line: 1,
            kind: 'unresolved-call',
            detail: 'String',
            location: call.span,
            selectedSignature,
        },
    ]);
    assert.deepEqual(result.nodes.find((item) => item.name === 'method').externalPackages, []);
    assert.deepEqual(result.edges, []);
    assert.equal(result.metrics.resolvedCalls, 0);
});

test('ambiguous calls and property reads retain each site and its candidate origins without verified edges', () => {
    const candidates = [span(12, 2, 'typed.ts'), span(18, 3, 'literal.ts')];
    const reason = 'Several declaration origins';
    const call = observation(1, undefined, {
        operand: 'handlers[key]',
        reason,
        candidates,
        selectedSignature: candidates[0],
    });
    const reads = [6, 14].map((start) =>
        observation(start, undefined, { kind: 'reference', operand: 'item.id', reason, candidates }),
    );
    const result = projectRelations(emptyFacts({ symbolSites: [call, ...reads] }), analysis());

    assert.deepEqual(result.edges, []);
    assert.equal(result.metrics.calls, 1);
    assert.equal(result.metrics.resolvedCalls, 0);
    assert.deepEqual(
        result.unknowns,
        [call, ...reads].map((site) => ({
            file: site.span.file,
            line: site.span.line,
            location: site.span,
            kind: site === call ? 'unresolved-call' : 'unresolved-reference',
            detail: site.operand,
            reason,
            candidates,
            ...(site === call ? { selectedSignature: candidates[0] } : {}),
        })),
    );
    assert.notEqual(result.unknowns[0].candidates[0], candidates[0]);
});

test('projects construct, heritage, jsx, reference, type-reference, self-reference filter, nested externalPackages, and module-site exposure', () => {
    const result = analysis();
    const widget = node('src/app.ts#class:Widget', 'class', 'Widget', 'src/app.ts#file', true);
    const base = node('src/app.ts#class:Base', 'class', 'Base', 'src/app.ts#file', false);
    const cfg = node('src/app.ts#interface:Cfg', 'interface', 'Cfg', 'src/app.ts#file', false);
    result.nodes.push(widget, base, cfg);
    result.edges.push({
        id: 'src/app.ts#file\0import\0src/dep.ts#file',
        source: 'src/app.ts#file',
        target: 'src/dep.ts#file',
        kind: 'import',
        evidence: [span(0, 1)],
        certainty: 'syntax',
        occurrences: [],
    });
    result.unknowns.push({ file: 'src/app.ts', line: 10, kind: 'external-import', detail: '@scope/mod' });

    const longOperand = 'x'.repeat(200);
    projectRelations(
        emptyFacts({
            moduleSites: [
                {
                    kind: 'import',
                    span: span(30, 3),
                    owner: ref('function', 'Public.method.inner'),
                    specifier: '@scope/mod/subpath',
                    text: "import('@scope/mod/subpath')",
                    fingerprint: 'mod-fp',
                    target: { state: 'external', reason: 'declared package' },
                },
            ],
            symbolSites: [
                observation(1, 'work', {
                    kind: 'construct',
                    owner: undefined,
                    target: ref('class', 'Widget'),
                    text: 'new Widget()',
                    route: { specifier: '', implementationFile: 'src/app.ts', via: 'local' },
                }),
                observation(5, 'work', {
                    kind: 'heritage',
                    owner: ref('class', 'Widget'),
                    target: ref('class', 'Base'),
                    text: 'Base',
                }),
                observation(9, 'work', {
                    kind: 'jsx',
                    owner: ref('function', 'run'),
                    target: ref('class', 'Widget'),
                    text: '<Widget />',
                }),
                observation(12, 'work', {
                    kind: 'reference',
                    owner: ref('function', 'run'),
                    target: ref('function', 'run'),
                    text: 'run',
                }),
                observation(15, 'work', {
                    kind: 'type-reference',
                    owner: ref('interface', 'Cfg'),
                    target: ref('interface', 'Cfg'),
                    text: 'Cfg',
                }),
                observation(18, 'work', {
                    kind: 'call',
                    owner: ref('function', 'run'),
                    target: ref('function', 'run'),
                    text: 'run()',
                }),
                observation(22, undefined, {
                    kind: 'construct',
                    operand: longOperand,
                    span: span(22, 4),
                    externalPackage: 'pkg-top',
                    owner: undefined,
                }),
            ],
            dynamicBoundaries: [
                {
                    span: span(40, 2),
                    owner: undefined,
                    label: 'Worker',
                    workerEntry: null,
                },
                {
                    span: span(50, 2),
                    owner: ref('function', 'run'),
                    label: 'postMessage',
                },
            ],
        }),
        result,
    );

    assert.equal(declRefId(ref('function', 'run')), 'src/app.ts#function:run');
    assert.equal(result.metrics.calls, 3);
    assert.equal(result.metrics.resolvedCalls, 2);
    assert.equal(result.metrics.edges, 5);
    assert.ok(result.edges.some((edge) => edge.kind === 'import'));
    assert.ok(
        result.edges.some(
            (edge) =>
                edge.kind === 'construct' &&
                edge.source === 'src/app.ts#file' &&
                edge.target === 'src/app.ts#class:Widget' &&
                edge.occurrences[0].route?.via === 'local',
        ),
    );
    assert.ok(result.edges.some((edge) => edge.kind === 'heritage' && !('route' in edge.occurrences[0])));
    assert.ok(result.edges.some((edge) => edge.kind === 'jsx'));
    assert.equal(
        result.edges.some((edge) => edge.kind === 'reference' || edge.kind === 'type-reference'),
        false,
    );
    assert.ok(
        result.edges.some(
            (edge) =>
                edge.kind === 'call' &&
                edge.source === 'src/app.ts#function:run' &&
                edge.target === 'src/app.ts#function:run',
        ),
    );

    assert.deepEqual(result.nodes.find((item) => item.name === 'Public').externalPackages, ['@scope/mod']);
    assert.deepEqual(result.nodes.find((item) => item.name === 'method').externalPackages, ['@scope/mod']);
    assert.deepEqual(result.nodes.find((item) => item.name === 'Widget').externalPackages, []);
    assert.equal(result.nodes.find((item) => item.name === 'app.ts').externalPackages, undefined);

    assert.deepEqual(
        result.unknowns.map((item) => [item.line, item.kind]),
        [
            [2, 'dynamic-boundary'],
            [2, 'dynamic-boundary'],
            [4, 'unresolved-call'],
            [10, 'external-import'],
        ],
    );
    assert.equal(result.unknowns.find((item) => item.kind === 'unresolved-call').detail.length, 160);
    assert.equal(result.unknowns.find((item) => item.detail.startsWith('Worker')).workerEntry, null);
    assert.equal('workerEntry' in result.unknowns.find((item) => item.detail.startsWith('postMessage')), false);
});

test('supports custom resolveId key injection across edges, owners, and dynamic worker entries', () => {
    const customIdOf = (item) => `custom:${item.file}::${item.kind}::${item.qualifiedName}`;
    const callerRef = ref('function', 'caller');
    const calleeRef = ref('function', 'callee');
    const result = {
        nodes: [
            node(customIdOf(callerRef), 'function', 'caller', 'src/app.ts#file', true),
            node(customIdOf(calleeRef), 'function', 'callee', 'src/app.ts#file', false),
        ],
        edges: [],
        files: [],
        unknowns: [],
        diagnostics: [],
        scope: 'fixture',
        inventory: [],
        metrics: { files: 1, nodes: 2, edges: 0, calls: 0, resolvedCalls: 0, elapsedMs: 0 },
    };

    projectRelations(
        emptyFacts({
            symbolSites: [
                observation(4, 'callee', {
                    owner: callerRef,
                    target: calleeRef,
                    externalPackage: 'pkg-custom',
                }),
            ],
            dynamicBoundaries: [
                {
                    span: span(10, 1),
                    owner: callerRef,
                    label: 'Worker',
                    workerEntry: { specifier: './w.js' },
                },
            ],
        }),
        result,
        customIdOf,
    );

    assert.equal(result.edges[0].source, customIdOf(callerRef));
    assert.equal(result.edges[0].target, customIdOf(calleeRef));
    assert.deepEqual(result.nodes[0].externalPackages, ['pkg-custom']);
    assert.deepEqual(result.unknowns[0].workerEntry, {
        owner: customIdOf(callerRef),
        specifier: './w.js',
    });
});
