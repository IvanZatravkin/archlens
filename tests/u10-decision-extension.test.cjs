'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { openEngine, QueryError } = require('arch-engine/engine');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { decisionExtension, decisionFactsKey } = require('../dist/decision/extension');

const location = (file, line, column = 1) => ({
    file,
    line,
    column,
    endLine: line,
    endColumn: column + 1,
    start: line * 10,
    end: line * 10 + 1,
});

const base = (entities = [], relations = []) => ({
    provider: 'typescript',
    entities,
    families: [],
    relations,
    limits: [],
    limitFamilies: new Map(),
    limitScopes: new Map(),
    universe: [],
});

function collect(snapshot, existing = [], existingRelations = []) {
    const read = [];
    const output = decisionExtension.normalise(
        {
            read(key) {
                read.push(key.id);
                return key.id === decisionFactsKey.id ? [{ schemaVersion: 1, snapshot }] : [];
            },
        },
        base(existing, existingRelations),
    );
    return { output, read };
}

function bySubkindId(output, kind) {
    return output.entities.find((item) => item.subkind === `archlens.decision.${kind}`).id;
}

function openDecisionEngine(files, canonicalEntities, baseRelations, snapshot) {
    const provider = {
        name: 'typescript',
        sources: () => Object.keys(files),
        collect(captureFiles) {
            const catalog = {
                has: (key) => key.id === decisionFactsKey.id,
                provenance: captureFiles.provenance,
                read: (key) => (key.id === decisionFactsKey.id ? [{ schemaVersion: 1, snapshot }] : []),
            };
            const baseOutput = {
                collected: new Set(['module', 'declaration', 'member']),
                entities: canonicalEntities,
                limitFamilies: new Map(),
                limitScopes: new Map(),
                limits: [],
                provider: 'typescript',
                relations: baseRelations,
                universe: Object.keys(files),
            };
            const addition = decisionExtension.normalise(catalog, baseOutput);
            return {
                catalog,
                output: {
                    ...baseOutput,
                    collected: new Set([...baseOutput.collected, ...addition.families]),
                    entities: [...baseOutput.entities, ...addition.entities],
                    limitScopes: new Map([...baseOutput.limitScopes, ...(addition.limitScopes ?? [])]),
                    limits: [...baseOutput.limits, ...(addition.limits ?? [])],
                    relations: [...baseOutput.relations, ...addition.relations],
                },
            };
        },
    };
    return openEngine(snapshotFromFiles(files), { cache: false, providers: [provider] });
}

test('registers an empty decision snapshot under the raw key and advertises every navigable family', () => {
    const { output, read } = collect({ functions: {}, calls: [] });

    assert.deepEqual(read, ['archlens.decision.v1']);
    assert.deepEqual(output.entities, []);
    assert.deepEqual(output.relations, []);
    assert.deepEqual(output.limits, []);
    assert.deepEqual(output.families, [
        'extension',
        'extension:archlens.decision.function',
        'extension:archlens.decision.input',
        'extension:archlens.decision.gate',
        'extension:archlens.decision.operation',
        'extension:archlens.decision.call',
        'relation:extension-link',
    ]);
});

test('registers decision rows and links guards, inputs, writes, and out-of-order calls to canonical entities', () => {
    const file = 'src/example.ts';
    const fnId = `${file}#function:run`;
    const targetId = `${file}#function:save`;
    const variableId = `${file}#variable:result`;
    const canonical = [
        {
            id: 'decl:run',
            kind: 'declaration',
            subkind: 'function',
            name: 'run',
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'compiler',
        },
        {
            id: 'decl:save',
            kind: 'declaration',
            subkind: 'function',
            name: 'save',
            location: location(file, 8),
            provider: 'typescript',
            certainty: 'compiler',
        },
        {
            id: 'decl:result',
            kind: 'declaration',
            subkind: 'variable',
            name: 'result',
            location: location(file, 12),
            provider: 'typescript',
            certainty: 'compiler',
        },
        {
            id: 'module:example',
            kind: 'module',
            subkind: 'production',
            qualifiedName: file,
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'compiler',
        },
    ];
    const snapshot = {
        functions: {
            [fnId]: {
                id: fnId,
                name: 'run',
                location: location(file, 1),
                inputs: [
                    {
                        origin: 'parameter',
                        key: '0',
                        name: 'value',
                        position: 0,
                        path: [],
                        type: 'string',
                        optional: false,
                        rest: false,
                        location: location(file, 1),
                    },
                ],
                gates: [
                    {
                        id: 'gate-1',
                        kind: 'if',
                        purpose: 'operations',
                        condition: { kind: 'input', text: 'value', refs: ['0'], location: location(file, 2) },
                        location: location(file, 2),
                        parents: [],
                        region: [],
                    },
                ],
                operations: [
                    {
                        id: 'op-1',
                        kind: 'write',
                        label: 'write result',
                        text: 'result = value',
                        location: location(file, 3),
                        guards: [{ id: 'gate-1', arm: 'true' }],
                        region: [],
                        refs: ['0'],
                        writtenSymbolId: variableId,
                        callbacks: [],
                    },
                    {
                        id: 'op-2',
                        kind: 'call',
                        label: 'call save',
                        text: 'save(value)',
                        location: location(file, 4),
                        guards: [{ id: 'gate-1', arm: 'true' }],
                        region: [],
                        refs: ['0'],
                        targetId,
                        callbacks: [],
                    },
                ],
                limits: [],
            },
            [targetId]: {
                id: targetId,
                name: 'save',
                location: location(file, 8),
                inputs: [],
                gates: [],
                operations: [],
                limits: [],
            },
        },
        calls: [
            {
                id: `${file}:40`,
                ownerId: fnId,
                targetId,
                text: 'save(value)',
                location: location(file, 4),
                args: [],
                deferred: false,
            },
        ],
    };

    const { output } = collect(snapshot, canonical);
    const bySubkind = (kind) => output.entities.filter((item) => item.subkind === `archlens.decision.${kind}`);
    const roles = output.relations
        .filter((relation) => relation.kind === 'extension-link')
        .map((relation) => relation.attrs.role);

    assert.equal(bySubkind('function').length, 2);
    assert.equal(bySubkind('input').length, 1);
    assert.equal(bySubkind('gate').length, 1);
    assert.equal(bySubkind('operation').length, 2);
    assert.equal(bySubkind('call').length, 1);
    assert.equal(
        bySubkind('function').find((item) => item.attrs.modelId === fnId).id,
        `typescript:extension:archlens.decision.function:${encodeURIComponent(fnId)}`,
    );
    assert.ok(output.relations.some((relation) => relation.kind === 'contains' && relation.from === 'decl:run'));
    assert.ok(roles.includes('decision-guard'));
    assert.ok(roles.includes('decision-input'));
    assert.ok(roles.includes('decision-write-target'));
    assert.ok(roles.includes('decision-call-target'));
    assert.ok(
        output.relations.some((relation) => relation.attrs?.role === 'decision-guard' && relation.attrs.arm === 'true'),
    );
    assert.ok(
        output.relations.some(
            (relation) => relation.attrs?.role === 'decision-write-target' && relation.to === 'decl:result',
        ),
    );
    assert.ok(
        output.relations.some(
            (relation) =>
                relation.attrs?.role === 'decision-call-target' &&
                relation.to === bySubkind('function').find((item) => item.attrs.modelId === targetId).id,
        ),
    );
    assert.deepEqual(output.limits, []);
});

test('binds class method and property decision facts to canonical member entities via contains-parent owners without orphan limits', () => {
    const file = 'src/widget.ts';
    const widgetRenderId = `${file}#method:Widget.render`;
    const otherRenderId = `${file}#method:OtherWidget.render`;
    const widgetFlagId = `${file}#property:Widget.lastFlag`;

    const canonical = [
        {
            id: 'mod:widget',
            kind: 'module',
            subkind: 'production',
            qualifiedName: file,
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'decl:widget',
            kind: 'declaration',
            subkind: 'class',
            name: 'Widget',
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'decl:other',
            kind: 'declaration',
            subkind: 'class',
            name: 'OtherWidget',
            location: location(file, 9),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'member:widget.render',
            kind: 'member',
            subkind: 'method',
            name: 'render',
            qualifiedName: 'Widget.render',
            location: location(file, 2),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'member:widget.lastFlag',
            kind: 'member',
            subkind: 'property',
            name: 'lastFlag',
            qualifiedName: 'Widget.lastFlag',
            location: location(file, 3),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'member:other.render',
            kind: 'member',
            subkind: 'member',
            name: 'render',
            qualifiedName: 'OtherWidget.render',
            location: location(file, 10),
            provider: 'typescript',
            certainty: 'syntax',
        },
    ];
    const baseRelations = [
        {
            kind: 'contains',
            from: 'mod:widget',
            to: 'decl:widget',
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'mod:widget',
            to: 'decl:other',
            location: location(file, 9),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'decl:widget',
            to: 'member:widget.render',
            location: location(file, 2),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'decl:widget',
            to: 'member:widget.lastFlag',
            location: location(file, 3),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'decl:other',
            to: 'member:other.render',
            location: location(file, 10),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
    ];

    const snapshot = {
        functions: {
            [widgetRenderId]: {
                id: widgetRenderId,
                name: 'Widget.render',
                location: location(file, 2),
                inputs: [
                    {
                        origin: 'parameter',
                        key: '0',
                        name: 'flag',
                        position: 0,
                        path: [],
                        type: 'boolean',
                        optional: false,
                        rest: false,
                        location: location(file, 2),
                    },
                ],
                gates: [
                    {
                        id: 'g0',
                        kind: 'if',
                        purpose: 'operations',
                        condition: { kind: 'input', text: 'flag', refs: ['0'], location: location(file, 4) },
                        location: location(file, 4),
                        parents: [],
                        region: [],
                    },
                ],
                operations: [
                    {
                        id: 'o0',
                        kind: 'write',
                        label: 'this.lastFlag = flag',
                        text: 'this.lastFlag = flag',
                        location: location(file, 5),
                        guards: [{ id: 'g0', arm: 'true' }],
                        region: [],
                        refs: ['0'],
                        writtenSymbolId: widgetFlagId,
                        callbacks: [],
                    },
                ],
                limits: [],
            },
            [otherRenderId]: {
                id: otherRenderId,
                name: 'OtherWidget.render',
                location: location(file, 10),
                inputs: [],
                gates: [],
                operations: [],
                limits: [],
            },
        },
        calls: [],
    };

    const { output } = collect(snapshot, canonical, baseRelations);
    assert.deepEqual(output.limits, []);
    assert.ok(
        output.relations.some(
            (rel) =>
                rel.kind === 'contains' &&
                rel.from === 'member:widget.render' &&
                rel.to === `typescript:extension:archlens.decision.function:${encodeURIComponent(widgetRenderId)}`,
        ),
    );
    assert.ok(
        output.relations.some(
            (rel) =>
                rel.kind === 'contains' &&
                rel.from === 'member:other.render' &&
                rel.to === `typescript:extension:archlens.decision.function:${encodeURIComponent(otherRenderId)}`,
        ),
    );
    assert.ok(
        output.relations.some(
            (rel) => rel.attrs?.role === 'decision-write-target' && rel.to === 'member:widget.lastFlag',
        ),
    );
});

test('supports bidirectional two-role extension-link queries and preserves scoped reverse linkage failures without fabricating locations', () => {
    const widgetFile = 'src/widget.ts';
    const calleeFile = 'src/callee.ts';
    const otherFile = 'src/other.ts';
    const renderId = `${widgetFile}#method:Widget.render`;
    const missingTargetId = `${calleeFile}#function:unextractedTarget`;

    const files = {
        [widgetFile]: 'export class Widget { render(flag: boolean) { if (flag) return 1; return 0; } }',
        [calleeFile]: 'export declare function unextractedTarget(): void;',
        [otherFile]: 'export const untouched = 1;',
    };
    const canonicalEntities = [
        {
            id: 'mod:widget',
            kind: 'module',
            subkind: 'production',
            qualifiedName: widgetFile,
            location: location(widgetFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'decl:widget',
            kind: 'declaration',
            subkind: 'class',
            name: 'Widget',
            location: location(widgetFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'member:widget.render',
            kind: 'member',
            subkind: 'method',
            name: 'render',
            qualifiedName: 'Widget.render',
            location: location(widgetFile, 1, 22),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'mod:callee',
            kind: 'module',
            subkind: 'production',
            qualifiedName: calleeFile,
            location: location(calleeFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'decl:unextractedTarget',
            kind: 'declaration',
            subkind: 'function',
            name: 'unextractedTarget',
            location: location(calleeFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'mod:other',
            kind: 'module',
            subkind: 'production',
            qualifiedName: otherFile,
            location: location(otherFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
    ];
    const baseRelations = [
        {
            kind: 'contains',
            from: 'mod:widget',
            to: 'decl:widget',
            location: location(widgetFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'decl:widget',
            to: 'member:widget.render',
            location: location(widgetFile, 1, 22),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'mod:callee',
            to: 'decl:unextractedTarget',
            location: location(calleeFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
    ];
    const snapshot = {
        functions: {
            [renderId]: {
                id: renderId,
                name: 'Widget.render',
                location: location(widgetFile, 1, 22),
                inputs: [
                    {
                        origin: 'parameter',
                        key: '0',
                        name: 'flag',
                        position: 0,
                        path: [],
                        type: 'boolean',
                        optional: false,
                        rest: false,
                        location: location(widgetFile, 1, 29),
                    },
                ],
                gates: [
                    {
                        id: 'g0',
                        kind: 'if',
                        purpose: 'operations',
                        condition: { kind: 'input', text: 'flag', refs: ['0'], location: location(widgetFile, 1, 48) },
                        location: location(widgetFile, 1, 48),
                        parents: [],
                        region: [],
                    },
                ],
                operations: [
                    {
                        id: 'o0',
                        kind: 'return',
                        label: 'Return 1',
                        text: 'return 1;',
                        location: location(widgetFile, 1, 54),
                        guards: [{ id: 'g0', arm: 'true' }],
                        region: [],
                        refs: ['0'],
                        callbacks: [],
                    },
                ],
                limits: [],
            },
        },
        calls: [
            {
                id: `${widgetFile}:80`,
                ownerId: renderId,
                targetId: missingTargetId,
                text: 'unextractedTarget()',
                location: location(widgetFile, 1, 64),
                args: [],
                deferred: false,
            },
        ],
    };

    const engine = openDecisionEngine(files, canonicalEntities, baseRelations, snapshot);

    const widgetFn = engine
        .query()
        .files(widgetFile)
        .declarations({ kind: 'class', name: 'Widget' })
        .members({ name: 'render' })
        .extensions({ kind: 'archlens.decision.function' })
        .one();
    assert.equal(widgetFn.attrs.modelId, renderId);

    const opToGuard = engine
        .fromJSON([
            ['files', widgetFile],
            ['extensions', { kind: 'archlens.decision.operation' }],
            ['targets', { kind: 'extension-link', role: 'decision-guard' }],
        ])
        .inspect();
    assert.deepEqual(
        opToGuard.result.items.map((item) => item.subkind),
        ['archlens.decision.gate'],
    );
    assert.deepEqual(
        opToGuard.touched.relations.map((rel) => rel.attrs?.role),
        ['decision-guard'],
    );

    const guardToOp = engine
        .fromJSON([
            ['files', widgetFile],
            ['extensions', { kind: 'archlens.decision.gate' }],
            ['sources', { kind: 'extension-link', role: 'decision-guard' }],
        ])
        .inspect();
    assert.deepEqual(
        guardToOp.result.items.map((item) => item.subkind),
        ['archlens.decision.operation'],
    );
    assert.deepEqual(
        guardToOp.touched.relations.map((rel) => rel.attrs?.role),
        ['decision-guard'],
    );

    const opToInput = engine
        .fromJSON([
            ['files', widgetFile],
            ['extensions', { kind: 'archlens.decision.operation' }],
            ['targets', { kind: 'extension-link', role: 'decision-input' }],
        ])
        .inspect();
    assert.deepEqual(
        opToInput.result.items.map((item) => item.subkind),
        ['archlens.decision.input'],
    );
    assert.deepEqual(
        opToInput.touched.relations.map((rel) => rel.attrs?.role),
        ['decision-input'],
    );

    const inputFromSources = engine
        .fromJSON([
            ['files', widgetFile],
            ['extensions', { kind: 'archlens.decision.input' }],
            ['sources', { kind: 'extension-link', role: 'decision-input' }],
        ])
        .inspect();
    assert.deepEqual(inputFromSources.result.items.map((item) => item.subkind).sort(), [
        'archlens.decision.gate',
        'archlens.decision.operation',
    ]);
    assert.deepEqual(
        inputFromSources.touched.relations.map((rel) => rel.attrs?.role),
        ['decision-input', 'decision-input'],
    );

    assert.throws(
        () =>
            engine.fromJSON([
                ['files', widgetFile],
                ['targets', { kind: 'extension-link', role: '' }],
            ]),
        QueryError,
    );
    assert.throws(
        () =>
            engine.fromJSON([
                ['files', widgetFile],
                ['targets', { kind: 'calls', role: 'decision-guard' }],
            ]),
        QueryError,
    );

    const reverseFailure = engine
        .fromJSON([
            ['files', calleeFile],
            ['declarations', { name: 'unextractedTarget' }],
            ['sources', { kind: 'extension-link', role: 'decision-call-target' }],
        ])
        .expect(0);
    assert.equal(reverseFailure.ok, false);
    assert.equal(reverseFailure.limits.length, 1);
    assert.equal(reverseFailure.limits[0].kind, 'not-collected');
    assert.deepEqual(reverseFailure.limits[0].location, { file: widgetFile, line: 1, column: 64 });
    assert.throws(
        () =>
            engine
                .fromJSON([
                    ['files', calleeFile],
                    ['declarations', { name: 'unextractedTarget' }],
                    ['sources', { kind: 'extension-link', role: 'decision-call-target' }],
                ])
                .oneResult(),
        QueryError,
    );

    const unrelated = engine
        .fromJSON([
            ['files', otherFile],
            ['sources', { kind: 'extension-link', role: 'decision-call-target' }],
        ])
        .expect(0);
    assert.equal(unrelated.ok, true);
    assert.deepEqual(unrelated.limits, []);
});

test('reports an unsupported decision target against its operation and source path', () => {
    const file = 'src/example.ts';
    const fnId = `${file}#function:run`;
    const snapshot = {
        functions: {
            [fnId]: {
                id: fnId,
                name: 'run',
                location: location(file, 1),
                inputs: [],
                gates: [],
                operations: [
                    {
                        id: 'op-1',
                        kind: 'write',
                        label: 'write missing',
                        text: 'missing = 1',
                        location: location(file, 3),
                        guards: [],
                        region: [],
                        refs: [],
                        writtenSymbolId: `${file}#variable:missing`,
                        callbacks: [],
                    },
                ],
                limits: [],
            },
        },
        calls: [],
    };

    const { output } = collect(snapshot, [
        {
            id: 'decl:run',
            kind: 'declaration',
            subkind: 'function',
            name: 'run',
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'compiler',
        },
    ]);
    assert.equal(output.limits.length, 1);
    assert.equal(output.limits[0].kind, 'not-collected');
    assert.match(output.limits[0].detail, /decision-write-target/);
    assert.deepEqual(output.limitScopes.get(output.limits[0]), {
        families: ['extension:archlens.decision.operation', 'relation:extension-link'],
        paths: [file],
        subjects: [bySubkindId(output, 'operation')],
    });
});

test('fails collection when the captured TypeScript context is absent', () => {
    assert.throws(() => decisionExtension.query.collect({}), /captured TypeScript collection/);
    assert.throws(() => decisionExtension.query.collect({ typescript: {} }), /captured TypeScript collection/);
});

test('indexed base-entity lookup scales linearly across 5,000 entities and preserves exact declaration matching', () => {
    const functions = {};
    const canonicalEntities = [];
    for (let i = 0; i < 500; i++) {
        const file = `src/mod_${i}.ts`;
        canonicalEntities.push({
            id: `mod:${i}`,
            kind: 'module',
            subkind: 'production',
            qualifiedName: file,
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'syntax',
        });
        for (let j = 0; j < 9; j++) {
            const name = `fn_${i}_${j}`;
            const fnId = `${file}#function:${name}`;
            const line = j * 3 + 1;
            canonicalEntities.push({
                id: `decl:${i}:${j}`,
                kind: 'declaration',
                subkind: 'function',
                name,
                qualifiedName: name,
                location: location(file, line),
                provider: 'typescript',
                certainty: 'compiler',
            });
            functions[fnId] = {
                id: fnId,
                name,
                location: location(file, line),
                inputs: [],
                gates: [],
                operations: [],
                limits: [],
            };
        }
    }
    const started = performance.now();
    const { output } = collect({ functions, calls: [] }, canonicalEntities);
    const elapsedMs = performance.now() - started;
    assert.equal(output.limits.length, 0);
    assert.equal(output.entities.filter((e) => e.subkind === 'archlens.decision.function').length, 4500);
    assert.ok(elapsedMs < 1000, `expected sub-linear normalisation under 1000ms, got ${elapsedMs.toFixed(1)}ms`);
});
