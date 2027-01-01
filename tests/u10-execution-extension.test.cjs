'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { executionEngineExtension, executionFactsKey } = require('../dist/execution/extension');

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

function normalise(snapshot, existingEntities = [], existingRelations = []) {
    const extension = executionEngineExtension({ files: {} }, () => snapshot);
    const read = [];
    const output = extension.normalise(
        {
            read(key) {
                read.push(key.id);
                return key.id === executionFactsKey.id ? [{ schemaVersion: 1, snapshot }] : [];
            },
        },
        base(existingEntities, existingRelations),
    );
    return { extension, output, read };
}

test('registers an empty execution snapshot under the raw key and advertises every navigable family', () => {
    const emptySnapshot = {
        contexts: [],
        procedures: [],
        reachable: [],
        bindings: [],
        events: [],
        messages: [],
        gaps: [],
        complete: false,
        converged: true,
        passes: 1,
    };
    const { output, read } = normalise(emptySnapshot);

    assert.deepEqual(read, ['archlens.execution.v2']);
    assert.deepEqual(output.entities, []);
    assert.deepEqual(output.relations, []);
    assert.deepEqual(output.limits, []);
    assert.deepEqual(output.families, [
        'extension',
        'extension:archlens.execution.context',
        'extension:archlens.execution.procedure',
        'extension:archlens.execution.reach',
        'extension:archlens.execution.binding',
        'extension:archlens.execution.event',
        'extension:archlens.execution.endpoint',
        'extension:archlens.execution.message',
        'extension:archlens.execution.gap',
        'relation:extension-link',
    ]);
});

test('registers navigable context, procedure, endpoint, and message entities with distinct extension-link roles', () => {
    const mainFile = 'src/main.ts';
    const workerFile = 'src/worker.ts';
    const mainProcId = `${mainFile}#file`;
    const workerProcId = `${workerFile}#file`;
    const callbackId = `${workerProcId}::callback1`;
    const mainCtxId = 'entry:src/main.ts|browser-main';
    const workerCtxId = 'spawn:src/main.ts:30';
    const sendEndpoint = 'worker-channel:w:1';
    const recvEndpoint = 'worker-channel:w:2';
    const channelId = 'worker-channel:w';

    const canonical = [
        {
            id: 'mod:main',
            kind: 'module',
            subkind: 'production',
            qualifiedName: mainFile,
            location: location(mainFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'mod:worker',
            kind: 'module',
            subkind: 'production',
            qualifiedName: workerFile,
            location: location(workerFile, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
    ];

    const snapshot = {
        contexts: [
            {
                id: mainCtxId,
                label: 'Main',
                kind: 'browser-main',
                mode: 'app',
                entryFile: mainFile,
                entrySource: 'configuration',
                location: location(mainFile, 1),
                family: false,
            },
            {
                id: workerCtxId,
                label: 'Worker',
                kind: 'dedicated-worker',
                mode: 'worker',
                entryFile: workerFile,
                parentId: mainCtxId,
                entrySource: 'worker-construction',
                location: location(mainFile, 3),
                family: false,
            },
        ],
        procedures: [
            { id: mainProcId, name: mainFile, file: mainFile, kind: 'module', location: location(mainFile, 1) },
            { id: workerProcId, name: workerFile, file: workerFile, kind: 'module', location: location(workerFile, 1) },
            {
                id: callbackId,
                name: 'onmessage',
                file: workerFile,
                kind: 'callback',
                location: location(workerFile, 2),
            },
        ],
        reachable: [
            {
                id: 'reach:1',
                contextId: mainCtxId,
                procedureId: mainProcId,
                via: 'entry',
                trigger: 'module initialization',
                location: location(mainFile, 1),
            },
            {
                id: 'reach:2',
                contextId: workerCtxId,
                procedureId: callbackId,
                fromProcedure: workerProcId,
                via: 'callback',
                trigger: 'message handler',
                location: location(workerFile, 2),
            },
        ],
        bindings: [
            {
                id: 'bind:1',
                contextId: workerCtxId,
                targetId: callbackId,
                callerId: workerProcId,
                parameter: 'event',
                argument: 'MessageEvent',
                location: location(workerFile, 2),
                valueKinds: ['object'],
            },
        ],
        events: [
            {
                id: 'ev:send',
                contextId: mainCtxId,
                procedureId: mainProcId,
                kind: 'send',
                location: location(mainFile, 4),
                text: 'w.postMessage(1)',
                endpoint: sendEndpoint,
                channelId,
                movement: 'structured-clone-request',
            },
            {
                id: 'ev:recv',
                contextId: workerCtxId,
                procedureId: workerProcId,
                kind: 'receive',
                location: location(workerFile, 2),
                text: 'self.onmessage = ...',
                endpoint: recvEndpoint,
                channelId,
                callbackId,
            },
        ],
        messages: [
            {
                id: 'msg:1',
                sendId: 'ev:send',
                receiveId: 'ev:recv',
                sourceContext: mainCtxId,
                targetContext: workerCtxId,
                channelId,
                movement: 'structured-clone-request',
                evidence: 'endpoint-provenance',
            },
        ],
        gaps: [],
        complete: false,
        converged: true,
        passes: 2,
    };

    const { output } = normalise(snapshot, canonical);
    const bySubkind = (kind) => output.entities.filter((item) => item.subkind === `archlens.execution.${kind}`);
    const linkRoles = new Set(
        output.relations.filter((rel) => rel.kind === 'extension-link').map((rel) => rel.attrs.role),
    );

    assert.equal(bySubkind('context').length, 2);
    assert.equal(bySubkind('procedure').length, 3);
    assert.equal(bySubkind('reach').length, 2);
    assert.equal(bySubkind('binding').length, 1);
    assert.equal(bySubkind('event').length, 2);
    assert.equal(bySubkind('endpoint').length, 2);
    assert.equal(bySubkind('message').length, 1);

    const msgEntity = bySubkind('message')[0];
    assert.equal(msgEntity.id, `typescript:extension:archlens.execution.message:${encodeURIComponent('msg:1')}`);
    assert.ok(output.relations.some((rel) => rel.kind === 'contains' && rel.from === 'mod:main'));
    assert.ok(
        output.relations.some(
            (rel) =>
                rel.kind === 'contains' &&
                rel.from === bySubkind('procedure').find((item) => item.attrs.modelId === workerProcId).id &&
                rel.to === bySubkind('procedure').find((item) => item.attrs.modelId === callbackId).id,
        ),
    );
    for (const expectedRole of [
        'execution-parent-context',
        'execution-context',
        'execution-target-context',
        'execution-procedure',
        'execution-caller',
        'execution-send',
        'execution-receiver',
        'execution-channel',
        'execution-peer-channel',
    ]) {
        assert.ok(linkRoles.has(expectedRole), `missing role ${expectedRole}`);
    }
    assert.deepEqual(output.limits, []);
});

test('binds class method and property procedures to canonical Engine member entities by identity and actual owner', () => {
    const file = 'src/widget.ts';
    const alphaMethodId = `${file}#method:Alpha.render`;
    const betaMethodId = `${file}#method:Beta.render`;
    const alphaPropId = `${file}#property:Alpha.worker`;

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
            id: 'decl:alpha',
            kind: 'declaration',
            subkind: 'class',
            name: 'Alpha',
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'decl:beta',
            kind: 'declaration',
            subkind: 'class',
            name: 'Beta',
            location: location(file, 6),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'member:alpha.render',
            kind: 'member',
            subkind: 'member',
            name: 'render',
            qualifiedName: 'Alpha.render',
            location: location(file, 2),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'member:beta.render',
            kind: 'member',
            subkind: 'method',
            name: 'render',
            qualifiedName: 'Beta.render',
            location: location(file, 7),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'member:alpha.worker',
            kind: 'member',
            subkind: 'member',
            name: 'worker',
            qualifiedName: 'Alpha.worker',
            location: location(file, 3),
            provider: 'typescript',
            certainty: 'syntax',
        },
    ];
    const baseRelations = [
        {
            kind: 'contains',
            from: 'decl:alpha',
            to: 'member:alpha.render',
            location: location(file, 2),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'decl:beta',
            to: 'member:beta.render',
            location: location(file, 7),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
        {
            kind: 'contains',
            from: 'decl:alpha',
            to: 'member:alpha.worker',
            location: location(file, 3),
            provider: 'typescript',
            certainty: 'syntax',
            resolved: true,
        },
    ];

    const snapshot = {
        contexts: [],
        procedures: [
            {
                id: alphaMethodId,
                symbolId: alphaMethodId,
                name: 'Alpha.render',
                file,
                kind: 'callable',
                location: location(file, 2),
            },
            {
                id: betaMethodId,
                symbolId: betaMethodId,
                name: 'Beta.render',
                file,
                kind: 'callable',
                location: location(file, 7),
            },
            {
                id: alphaPropId,
                symbolId: alphaPropId,
                name: 'Alpha.worker',
                file,
                kind: 'callable',
                location: location(file, 3),
            },
        ],
        reachable: [],
        bindings: [],
        events: [],
        messages: [],
        gaps: [],
        complete: false,
        converged: true,
        passes: 1,
    };

    const { output } = normalise(snapshot, canonical, baseRelations);
    assert.deepEqual(output.limits, []);
    assert.ok(
        output.relations.some(
            (rel) =>
                rel.kind === 'contains' &&
                rel.from === 'member:alpha.render' &&
                rel.to === `typescript:extension:archlens.execution.procedure:${encodeURIComponent(alphaMethodId)}`,
        ),
    );
    assert.ok(
        output.relations.some(
            (rel) =>
                rel.kind === 'contains' &&
                rel.from === 'member:beta.render' &&
                rel.to === `typescript:extension:archlens.execution.procedure:${encodeURIComponent(betaMethodId)}`,
        ),
    );
    assert.ok(
        output.relations.some(
            (rel) =>
                rel.kind === 'contains' &&
                rel.from === 'member:alpha.worker' &&
                rel.to === `typescript:extension:archlens.execution.procedure:${encodeURIComponent(alphaPropId)}`,
        ),
    );
});

test('scopes boundedness and missing evidence limits to real subjects and paths without fabricating locations', () => {
    const file = 'src/app.ts';
    const procId = `${file}#function:spawnWorker`;
    const ctxId = 'entry:src/app.ts|browser-main';

    const canonical = [
        {
            id: 'mod:app',
            kind: 'module',
            subkind: 'production',
            qualifiedName: file,
            location: location(file, 1),
            provider: 'typescript',
            certainty: 'syntax',
        },
        {
            id: 'decl:spawnWorker',
            kind: 'declaration',
            subkind: 'function',
            name: 'spawnWorker',
            location: location(file, 2),
            provider: 'typescript',
            certainty: 'syntax',
        },
    ];

    const snapshot = {
        contexts: [
            {
                id: ctxId,
                label: 'Main',
                kind: 'browser-main',
                mode: 'app',
                entryFile: file,
                entrySource: 'configuration',
                location: location(file, 1),
                family: false,
            },
        ],
        procedures: [
            { id: procId, symbolId: procId, name: 'spawnWorker', file, kind: 'callable', location: location(file, 2) },
        ],
        reachable: [],
        bindings: [],
        events: [],
        messages: [],
        gaps: [
            {
                id: 'worker-entry-unresolved|...',
                code: 'worker-entry-unresolved',
                detail: 'Dynamic worker entry cannot be statically resolved.',
                location: location(file, 4),
                contextId: ctxId,
                procedureId: procId,
            },
            {
                id: 'analysis-limit|||',
                code: 'analysis-limit',
                detail: 'Static propagation did not converge within 1 passes.',
            },
        ],
        complete: false,
        converged: false,
        passes: 1,
    };

    const { output } = normalise(snapshot, canonical);
    const gapEntities = output.entities.filter((item) => item.subkind === 'archlens.execution.gap');
    assert.equal(gapEntities.length, 1);
    assert.equal(gapEntities[0].attrs.code, 'worker-entry-unresolved');

    assert.equal(output.limits.length, 2);
    const workerLimitScope = output.limitScopes.get(output.limits[0]);
    assert.deepEqual(workerLimitScope.paths, [file]);
    assert.ok(workerLimitScope.subjects.includes(gapEntities[0].id));
    assert.ok(workerLimitScope.subjects.includes('decl:spawnWorker'));

    const boundedLimitScope = output.limitScopes.get(output.limits[1]);
    assert.deepEqual(boundedLimitScope.paths, [file]);
    assert.ok(boundedLimitScope.subjects.includes('decl:spawnWorker'));
    assert.ok(!boundedLimitScope.paths.includes('src/unrelated.ts'));
});

test('collects custom execution snapshot and fails closed when captured TypeScript context is absent', () => {
    const ext = executionEngineExtension({ files: { 'a.ts': '' } }, (context, snap) => {
        assert.ok(context.typescript);
        assert.equal(context.typescript.session, context.session);
        assert.equal('project' in context, false);
        return {
            contexts: [],
            procedures: Object.keys(snap.files).map((file) => ({
                id: `${file}#file`,
                name: file,
                file,
                kind: 'module',
                location: location(file, 1),
            })),
            reachable: [],
            bindings: [],
            events: [],
            messages: [],
            gaps: [],
            complete: false,
            converged: true,
            passes: 1,
        };
    });

    const session = {};
    const facts = ext.query.collect({ typescript: { session }, session });
    assert.equal(facts.length, 1);
    assert.equal(facts[0].schemaVersion, 1);
    assert.equal(facts[0].snapshot.procedures[0].id, 'a.ts#file');

    assert.throws(() => executionEngineExtension().query.collect({}), /captured TypeScript collection/);
});

test('execution extension indexed base-entity lookup handles 5,000 entities without quadratic slowdown', () => {
    const procedures = [];
    const canonicalEntities = [];
    for (let i = 0; i < 500; i++) {
        const file = `src/exec_${i}.ts`;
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
            const name = `run_${i}_${j}`;
            const symId = `${file}#function:${name}`;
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
            procedures.push({
                id: symId,
                symbolId: symId,
                name,
                file,
                kind: 'callable',
                location: location(file, line),
            });
        }
    }
    const started = performance.now();
    const { output } = normalise(
        {
            contexts: [],
            procedures,
            reachable: [],
            bindings: [],
            events: [],
            messages: [],
            gaps: [],
            complete: true,
            converged: true,
            passes: 1,
        },
        canonicalEntities,
    );
    const elapsedMs = performance.now() - started;
    assert.equal(output.limits.length, 0);
    assert.equal(output.entities.filter((e) => e.subkind === 'archlens.execution.procedure').length, 4500);
    assert.ok(elapsedMs < 1000, `expected sub-linear normalisation under 1000ms, got ${elapsedMs.toFixed(1)}ms`);
});
