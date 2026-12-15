'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { projectModules } = require('../dist/core/project-modules');

function sha256(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

function site(file, kind, state, start, specifier, extra = {}, owner) {
    return {
        kind,
        span: { file, line: start, column: 1, endLine: start, endColumn: 12, start, end: start + 11 },
        ...(owner ? { owner } : {}),
        ...(specifier === undefined ? {} : { specifier }),
        target: { state, ...extra },
        text: `import '${specifier ?? 'dynamic'}'`,
        fingerprint: `site-${start}`,
    };
}

function emptyFacts(overrides = {}) {
    return {
        modules: [],
        declarations: [],
        moduleSites: [],
        symbolSites: [],
        dynamicBoundaries: [],
        diagnostics: [],
        ...overrides,
    };
}

test('projects module kinds, canonical routes, candidates, and exact occurrence sites', () => {
    const { nodes, edges, unknowns } = projectModules(
        emptyFacts({
            moduleSites: [
                site('src/a.ts', 'import', 'internal', 1, './a', { file: 'src/a.ts' }),
                site('src/a.ts', 'import', 'external', 20, 'pkg/one', { reason: 'installed package' }),
                site('src/a.ts', 'import', 'external', 40, 'pkg/two', { reason: 'installed package' }),
                site('src/a.ts', 'type-import', 'local-missing', 60, './missing', {
                    reason: 'relative project import',
                    candidates: ['src/missing', 'src/missing/index.ts'],
                }),
                site('src/a.ts', 'reexport', 'internal', 80, './entry', { file: 'src/entry.ts' }),
                site('src/a.ts', 'import', 'unclassified', 100, 'mystery', {
                    reason: 'bare import',
                    candidates: [],
                }),
                site('src/a.ts', 'import', 'dynamic', 120, undefined),
            ],
        }),
    );

    const self = edges.find((edge) => edge.target === 'src/a.ts#file');
    assert.equal(self.source, 'src/a.ts#file');
    assert.equal(self.target, 'src/a.ts#file');
    assert.deepEqual(self.occurrences[0].route, {
        specifier: './a',
        entryFile: 'src/a.ts',
        implementationFile: 'src/a.ts',
        via: 'local',
    });
    assert.deepEqual(self.evidence[0], {
        file: 'src/a.ts',
        line: 1,
        endLine: 1,
        column: 1,
        endColumn: 12,
        start: 1,
        end: 12,
    });

    const external = edges.find((edge) => edge.target === '@package/pkg');
    assert.equal(external.kind, 'import');
    assert.deepEqual(
        external.occurrences.map((entry) => entry.route.specifier),
        ['pkg/one', 'pkg/two'],
    );
    assert.deepEqual(
        external.evidence.map((entry) => entry.start),
        [20, 40],
    );
    assert.deepEqual(nodes.find((node) => node.id === '@package/pkg').importCandidates, []);

    const expectedMissingId = `@unresolved/local/./missing/${sha256('src/missing\0src/missing/index.ts')}`;
    const unresolved = nodes.find((node) => node.id === expectedMissingId);
    assert.ok(unresolved);
    assert.equal(unresolved.importResolution, 'local-missing');
    assert.deepEqual(unresolved.importCandidates, ['src/missing', 'src/missing/index.ts']);
    assert.equal(edges.find((edge) => edge.target === 'src/entry.ts#file').kind, 'reexport');
    assert.equal(edges.find((edge) => edge.target === '@unresolved/unknown/mystery').kind, 'import');
    assert.equal(unknowns.length, 5);
    assert.deepEqual(
        unknowns.map(({ line, kind }) => [line, kind]),
        [
            [20, 'external-import'],
            [40, 'external-import'],
            [60, 'unresolved-import'],
            [100, 'unresolved-import'],
            [120, 'dynamic-import'],
        ],
    );
    assert.equal(nodes.length, 3);
    assert.equal(
        edges.some((edge) => edge.evidence.some(({ line }) => line === 120)),
        false,
    );
});

test('disambiguates importer-relative missing IDs by candidate set while sharing same-directory and fixed aliases', () => {
    const { nodes, edges } = projectModules(
        emptyFacts({
            moduleSites: [
                site('src/a/one.ts', 'import', 'local-missing', 1, './missing', {
                    reason: 'relative/absolute project import',
                    candidates: ['src/a/missing'],
                }),
                site('src/a/two.ts', 'import', 'local-missing', 2, './missing', {
                    reason: 'relative/absolute project import',
                    candidates: ['src/a/missing'],
                }),
                site('src/b/two.ts', 'import', 'local-missing', 3, './missing', {
                    reason: 'relative/absolute project import',
                    candidates: ['src/b/missing'],
                }),
                site('src/a/one.ts', 'import', 'local-missing', 4, '@app/shared', {
                    reason: 'tsconfig paths: @app/*',
                    candidates: ['packages/app/shared'],
                }),
                site('src/b/two.ts', 'import', 'local-missing', 5, '@app/shared', {
                    reason: 'tsconfig paths: @app/*',
                    candidates: ['packages/app/shared'],
                }),
            ],
        }),
    );

    const relativeNodes = nodes.filter((node) => node.name === './missing');
    assert.equal(relativeNodes.length, 2);

    const aOneEdge = edges.find(
        (edge) => edge.source === 'src/a/one.ts#file' && edge.target !== '@unresolved/local/@app/shared',
    );
    const aTwoEdge = edges.find((edge) => edge.source === 'src/a/two.ts#file');
    const bTwoEdge = edges.find(
        (edge) => edge.source === 'src/b/two.ts#file' && edge.target !== '@unresolved/local/@app/shared',
    );

    assert.equal(aOneEdge.target, `@unresolved/local/./missing/${sha256('src/a/missing')}`);
    assert.equal(aTwoEdge.target, aOneEdge.target);
    assert.equal(bTwoEdge.target, `@unresolved/local/./missing/${sha256('src/b/missing')}`);
    assert.notEqual(aOneEdge.target, bTwoEdge.target);

    const aliasNodes = nodes.filter((node) => node.name === '@app/shared');
    assert.equal(aliasNodes.length, 1);
    assert.equal(aliasNodes[0].id, '@unresolved/local/@app/shared');
    assert.deepEqual(
        edges.filter((edge) => edge.target === '@unresolved/local/@app/shared').map((edge) => edge.source),
        ['src/a/one.ts#file', 'src/b/two.ts#file'],
    );
});

test('does not turn locally shadowed require() sites into module import edges', () => {
    const useLocalOwner = {
        file: 'src/app.ts',
        start: 0,
        kind: 'function',
        name: 'useLocal',
        qualifiedName: 'useLocal',
    };
    const shadowedSpan = { file: 'src/app.ts', line: 2, column: 5, endLine: 2, endColumn: 20, start: 50, end: 65 };
    const { nodes, edges, unknowns } = projectModules(
        emptyFacts({
            moduleSites: [
                {
                    kind: 'import',
                    span: shadowedSpan,
                    owner: useLocalOwner,
                    specifier: './dep',
                    target: { state: 'internal', file: 'src/dep.ts' },
                    text: "require('./dep')",
                    fingerprint: 'shadowed-require',
                    requireIsShadowed: true,
                },
                {
                    kind: 'import',
                    span: { file: 'src/app.ts', line: 3, column: 1, endLine: 3, endColumn: 16, start: 80, end: 95 },
                    specifier: './dep',
                    target: { state: 'internal', file: 'src/dep.ts' },
                    text: "require('./dep')",
                    fingerprint: 'real-require',
                },
                {
                    kind: 'import',
                    span: { file: 'src/app.ts', line: 4, column: 5, endLine: 4, endColumn: 24, start: 110, end: 129 },
                    owner: useLocalOwner,
                    specifier: './missing-dep',
                    target: {
                        state: 'local-missing',
                        candidates: ['src/missing-dep'],
                        reason: 'relative/absolute project import',
                    },
                    text: "require('./missing-dep')",
                    fingerprint: 'matching-symbol-shadow',
                },
            ],
            symbolSites: [
                {
                    kind: 'call',
                    span: shadowedSpan,
                    owner: useLocalOwner,
                    operand: 'require',
                    text: "require('./dep')",
                    fingerprint: 'shadowed-require',
                    requireIsShadowed: true,
                },
                {
                    kind: 'call',
                    span: { file: 'src/app.ts', line: 4, column: 5, endLine: 4, endColumn: 24, start: 110, end: 129 },
                    owner: useLocalOwner,
                    operand: 'require',
                    text: "require('./missing-dep')",
                    fingerprint: 'matching-symbol-shadow',
                    requireIsShadowed: true,
                },
            ],
        }),
    );

    assert.equal(nodes.length, 0);
    assert.equal(unknowns.length, 0);
    assert.deepEqual(
        edges.map((edge) => ({ source: edge.source, target: edge.target, kind: edge.kind })),
        [{ source: 'src/app.ts#file', target: 'src/dep.ts#file', kind: 'import' }],
    );
});
