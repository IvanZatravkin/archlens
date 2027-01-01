function registerPlacementQueryTests({
    test,
    assert,
    buildViews,
    snapshotFromText,
    main,
    browser,
    memberships,
    changedPlacements,
    evidencePath,
}) {
    test('execution: same function gaining worker reachability has delta with unchanged source', () => {
        const base = { ...browser, 'task.worker.ts': 'self.onmessage=(e)=>{self.postMessage(1);};' },
            head = { ...browser };
        const d = buildViews(snapshotFromText(base, 'base'), snapshotFromText(head, 'head'), { execution: main });
        assert.equal(d.review.nodes.find((n) => n.id === 'shared.ts#function:work').status, 'unchanged');
        const m = memberships(d.execution, 'shared.ts#function:work');
        assert.ok(m.some((m) => m.status === 'added' && m.context.kind === 'dedicated-worker'));
        assert.ok(changedPlacements(d.execution).some((r) => r.symbolId === 'shared.ts#function:work'));
    });
    test('execution: changed placements keeps shared-procedure memberships deduplicated and ordered', () => {
        const context = (id, kind, label) => ({ id, kind, label });
        const data = {
            base: {
                procedures: [
                    { id: 'base-a', symbolId: 'shared', kind: 'callable' },
                    { id: 'base-b', symbolId: 'shared', kind: 'callable' },
                    { id: 'shared', symbolId: 'other', kind: 'callable' },
                ],
                reachable: [
                    { procedureId: 'base-a', contextId: 'common' },
                    { procedureId: 'shared', contextId: 'id-match' },
                    { procedureId: 'base-b', contextId: 'removed' },
                    { procedureId: 'base-b', contextId: 'removed' },
                ],
                contexts: [
                    context('common', 'browser-main', 'Base label'),
                    context('id-match', 'dedicated-worker', 'ID match'),
                    context('removed', 'dedicated-worker', 'Same label'),
                ],
            },
            head: {
                procedures: [
                    { id: 'head-a', symbolId: 'shared', kind: 'callable' },
                    { id: 'shared', symbolId: 'other', kind: 'callable' },
                ],
                reachable: [
                    { procedureId: 'head-a', contextId: 'common' },
                    { procedureId: 'shared', contextId: 'id-match' },
                    { procedureId: 'head-a', contextId: 'added' },
                    { procedureId: 'head-a', contextId: 'added' },
                ],
                contexts: [
                    context('common', 'dedicated-worker', 'Head label'),
                    context('id-match', 'dedicated-worker', 'ID match'),
                    context('added', 'dedicated-worker', 'Same label'),
                ],
            },
        };
        assert.deepEqual(changedPlacements(data), [
            {
                symbolId: 'shared',
                memberships: [
                    {
                        context: context('common', 'dedicated-worker', 'Head label'),
                        before: true,
                        after: true,
                        status: 'unchanged',
                    },
                    {
                        context: context('id-match', 'dedicated-worker', 'ID match'),
                        before: true,
                        after: true,
                        status: 'unchanged',
                    },
                    {
                        context: context('removed', 'dedicated-worker', 'Same label'),
                        before: true,
                        after: false,
                        status: 'removed',
                    },
                    {
                        context: context('added', 'dedicated-worker', 'Same label'),
                        before: false,
                        after: true,
                        status: 'added',
                    },
                ],
            },
        ]);
    });
    test('execution: moving call from Main to worker preserves two snapshot-specific evidence paths', () => {
        const base = { ...browser, 'task.worker.ts': 'self.onmessage=e=>{};' },
            head = {
                ...browser,
                'main.ts': browser['main.ts'].replace('work(1);', '').replace('work(event.data);', ''),
            };
        const d = buildViews(snapshotFromText(base, 'base'), snapshotFromText(head, 'head'), { execution: main }),
            ms = memberships(d.execution, 'shared.ts#function:work');
        assert.ok(ms.some((m) => m.status === 'removed' && m.context.kind === 'browser-main'));
        assert.ok(ms.some((m) => m.status === 'added' && m.context.kind === 'dedicated-worker'));
        const added = ms.find((m) => m.status === 'added');
        assert.equal(evidencePath(d.execution.base, added.context.id, 'shared.ts#function:work').length, 0);
    });
}

function registerTeardownDeltaTest({ test, assert, buildViews, snapshotFromText, main, runtimeDeltas }) {
    test('execution: removed wait and teardown are discoverable deltas', () => {
        const b = {
                'main.ts': `async function init(){const w=new Worker(new URL('./w.ts',import.meta.url));await Promise.resolve();w.terminate();}init();`,
                'w.ts': '',
            },
            h = { ...b, 'main.ts': b['main.ts'].replace('await Promise.resolve();', '').replace('w.terminate();', '') };
        const d = buildViews(snapshotFromText(b, 'b'), snapshotFromText(h, 'h'), { execution: main });
        assert.ok(runtimeDeltas(d.execution).some((x) => x.kind === 'await' && x.status === 'removed'));
        assert.ok(runtimeDeltas(d.execution).some((x) => x.kind === 'terminate' && x.status === 'removed'));
    });
}

function registerTransportDeltaTests({
    test,
    assert,
    buildViews,
    snapshotFromText,
    main,
    browser,
    directPorts,
    node,
    runtimeDeltas,
}) {
    test('execution: route delta keeps topology when only receiving handler body changes', () => {
        const b = { ...browser },
            h = { ...browser, 'task.worker.ts': browser['task.worker.ts'].replace('work(e.data)', 'work(e.data + 1)') };
        // Guarantee a real body change independently of the fixture's event variable spelling.
        h['task.worker.ts'] = b['task.worker.ts'].replace('work(', 'work(1 + ');
        const d = buildViews(snapshotFromText(b, 'base'), snapshotFromText(h, 'head'), { execution: main });
        const rows = runtimeDeltas(d.execution).filter((x) => x.kind === 'message');
        assert.ok(rows.length > 0);
        assert.ok(rows.some((r) => r.status === 'modified'));
        assert.ok(
            rows.every((r) => r.beforeLink && r.afterLink),
            'Retained routes must not be duplicated as added/removed',
        );
        assert.ok(
            rows
                .filter((r) => r.status === 'modified')
                .every((r) => r.changes.topology === 'retained' && r.changes.handler),
        );
    });
    test('execution: channel whitespace does not invent transport changes', () => {
        const d = buildViews(
            snapshotFromText(directPorts, 'base'),
            snapshotFromText({ ...directPorts, 'main.ts': '\n\n' + directPorts['main.ts'] }, 'head'),
            { execution: node },
        );
        assert.ok(
            runtimeDeltas(d.execution)
                .filter((d) => d.kind === 'message')
                .every((d) => d.status === 'unchanged'),
        );
    });
    test('execution: repeated sends match retained occurrences before added payloads', () => {
        const b = {
            'main.ts': `const w=new Worker(new URL('./w.ts',import.meta.url));w.postMessage(1);w.postMessage(2);`,
            'w.ts': 'self.onmessage=e=>{};',
        };
        const h = { ...b, 'main.ts': b['main.ts'].replace('w.postMessage(1);', 'w.postMessage(9);w.postMessage(1);') };
        const d = buildViews(snapshotFromText(b, 'base'), snapshotFromText(h, 'head'), { execution: main });
        const rows = runtimeDeltas(d.execution).filter((r) => r.kind === 'message');
        assert.equal(rows.filter((r) => r.status === 'unchanged').length, 2);
        assert.equal(rows.filter((r) => r.status === 'added').length, 1);
        assert.equal(rows.filter((r) => r.status === 'modified').length, 0);
    });
}

function registerRevisionIdentityQueryTest({
    test,
    assert,
    buildViews,
    snapshotFromText,
    main,
    memberships,
    evidencePath,
}) {
    test('execution: Git-renamed callable keeps review identity and revision-local source evidence', () => {
        const b = { 'main.ts': `import {work} from './old';work();`, 'old.ts': `export function work(){return 1;}` };
        const h = { 'main.ts': `import {work} from './new';work();`, 'new.ts': b['old.ts'] };
        const d = buildViews(
            snapshotFromText(b, 'base'),
            snapshotFromText(h, 'head'),
            { execution: main },
            { 'new.ts': 'old.ts' },
        );
        const ms = memberships(d.execution, 'old.ts#function:work');
        assert.equal(ms.length, 1);
        assert.equal(ms[0].status, 'unchanged');
        const p = evidencePath(d.execution.head, ms[0].context.id, 'old.ts#function:work');
        assert.ok(p.length > 0);
        assert.equal(d.execution.head.procedures.find((p) => p.id === 'old.ts#function:work').location.file, 'new.ts');
    });
}

module.exports = {
    registerPlacementQueryTests,
    registerTeardownDeltaTest,
    registerTransportDeltaTests,
    registerRevisionIdentityQueryTest,
};
