const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../../dist/review/build');
const { projectChangeFlows } = require('../../dist/review/change-flows');
const { buildChangeView } = require('../../dist/review/change-view');
const { changeFixture, syntheticFlowsFixture } = require('../fixtures/change-view.cjs');

function withExcludedCollaboratorNodes(prelim) {
    return {
        ...prelim,
        changeFlows: undefined,
        review: {
            ...prelim.review,
            nodes: [
                ...prelim.review.nodes,
                {
                    id: 'test:specFn',
                    file: 'tests/spec.test.ts',
                    kind: 'function',
                    qualifiedName: 'specFn',
                    status: 'added',
                    test: true,
                    generated: false,
                    apiChanged: true,
                    location: { file: 'tests/spec.test.ts', line: 1, endLine: 3, column: 1 },
                    after: {
                        id: 'test:specFn',
                        file: 'tests/spec.test.ts',
                        name: 'specFn',
                        qualifiedName: 'specFn',
                        kind: 'function',
                        location: { file: 'tests/spec.test.ts', line: 1, endLine: 3, column: 1 },
                        fingerprint: 't1',
                        signature: '() => void',
                        exported: false,
                        test: true,
                        generated: false,
                    },
                },
                {
                    id: 'gen:genFn',
                    file: 'src/gen/out.ts',
                    kind: 'function',
                    qualifiedName: 'genFn',
                    status: 'added',
                    test: false,
                    generated: true,
                    apiChanged: true,
                    location: { file: 'src/gen/out.ts', line: 1, endLine: 2, column: 1 },
                    after: {
                        id: 'gen:genFn',
                        file: 'src/gen/out.ts',
                        name: 'genFn',
                        qualifiedName: 'genFn',
                        kind: 'function',
                        location: { file: 'src/gen/out.ts', line: 1, endLine: 2, column: 1 },
                        fingerprint: 'g1',
                        signature: '() => void',
                        exported: false,
                        test: false,
                        generated: true,
                    },
                },
                {
                    id: 'pkg:dep',
                    file: 'package.json',
                    kind: 'package',
                    qualifiedName: 'pkg:dep',
                    status: 'modified',
                    test: false,
                    generated: false,
                    apiChanged: null,
                    location: { file: 'package.json', line: 1, endLine: 1, column: 1 },
                    after: {
                        id: 'pkg:dep',
                        file: 'package.json',
                        name: 'pkg:dep',
                        qualifiedName: 'pkg:dep',
                        kind: 'package',
                        location: { file: 'package.json', line: 1, endLine: 1, column: 1 },
                        fingerprint: 'p1',
                        signature: '',
                        exported: false,
                        test: false,
                        generated: false,
                    },
                },
                {
                    id: 'unchanged:nullApi',
                    file: 'src/app/runner.ts',
                    kind: 'function',
                    qualifiedName: 'unchangedNullApi',
                    status: 'unchanged',
                    test: false,
                    generated: false,
                    apiChanged: null,
                    location: { file: 'src/app/runner.ts', line: 1, endLine: 1, column: 1 },
                    after: {
                        id: 'unchanged:nullApi',
                        file: 'src/app/runner.ts',
                        name: 'unchangedNullApi',
                        qualifiedName: 'unchangedNullApi',
                        kind: 'function',
                        location: { file: 'src/app/runner.ts', line: 1, endLine: 1, column: 1 },
                        fingerprint: 'u1',
                        signature: '() => void',
                        exported: true,
                        test: false,
                        generated: false,
                    },
                },
            ],
        },
    };
}

const collaboratorSignatures = () => {
    const { prelim } = syntheticFlowsFixture();
    const tweaked = withExcludedCollaboratorNodes(prelim);
    const sigs = buildChangeView(tweaked).flows.observations.collaboratorSignatures.items;
    assert.equal(
        sigs.some((s) => s.name === 'specFn'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'genFn'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'pkg:dep'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'unchangedNullApi'),
        false,
    );
    assert.equal(
        sigs.some((s) => s.name === 'inspectHelper'),
        true,
    );
};

const callsAndOps = () => {
    const syn = changeFixture();
    const synCalls = syn.changeFlows.observations.callsAndOps.items;
    assert.equal(
        synCalls.some((x) => x.kind === 'call' && x.text.includes('postMessage')),
        true,
    );
    const { baseSnap, headSnap, config } = syntheticFlowsFixture();
    const withFlows = buildViews(baseSnap, headSnap, config);
    const postCalls = withFlows.changeFlows.observations.callsAndOps.items.filter(
        (x) => x.kind === 'call' && x.text.includes('worker.postMessage'),
    );
    assert.equal(postCalls.length, 1);
};

const resolveSymbolNode = () => {
    const base = snapshotFromText(
        { 'src/a.ts': 'export function dup() { return 1; }', 'src/b.ts': 'export function dup() { return 2; }' },
        'Before',
    );
    const head = snapshotFromText(
        { 'src/a.ts': 'export function dup() { return 3; }', 'src/b.ts': 'export function dup() { return 4; }' },
        'After',
    );
    const data = buildViews(base, head);
    const projected = projectChangeFlows(data, {
        baseRevision: 'directory',
        headRevision: 'directory',
        fingerprint: data.review.fingerprint,
        flows: [
            {
                id: 'ambig',
                title: 'Ambiguity check',
                before: {
                    anchors: ['dup'],
                    boxes: [
                        { id: 'b1', title: 'Ambiguous without file', symbol: 'dup' },
                        { id: 'b2', title: 'Disambiguated with file', symbol: 'dup', file: 'src/b.ts' },
                    ],
                    arrows: [],
                },
                after: { boxes: [], arrows: [] },
            },
        ],
    });
    const lane = projected.flows[0].before;
    assert.equal(lane.anchors[0].resolved, false);
    assert.match(lane.anchors[0].unresolvedReason, /Ambiguous symbol "dup"/);
    assert.equal(lane.boxes[0].symbol, undefined);
    assert.match(lane.boxes[0].unresolvedReason, /Ambiguous symbol "dup"/);
    assert.equal(lane.boxes[1].unresolvedReason, undefined);
    assert.equal(lane.boxes[1].location.file, 'src/b.ts');
};

function arrowResolutionContext() {
    const files = {
        'src/physics.ts': [
            'export class Physics {',
            '    tick(v: number) {',
            '        return v + 1;',
            '    }',
            '}',
        ].join('\n'),
        'src/cell.ts': ['export interface Cell {', '    blocked: boolean;', '}'].join('\n'),
        'src/blast.ts': [
            "import { Physics } from './physics';",
            'function withContext(tag: string, fn: () => void) {',
            '    void tag;',
            '    fn();',
            '}',
            'function throwUnit(n: number) {',
            '    return n * 2;',
            '}',
            'export function runBlast(physics: Physics, n: number) {',
            "    withContext('burst', () => {",
            '        if (n > 0) throwUnit(n);',
            '        throwUnit(n + 1);',
            '    });',
            '    physics.tick(',
            '        n',
            '    );',
            '}',
        ].join('\n'),
        'src/spread.ts': [
            "import type { Cell } from './cell';",
            'export function spread(cell: Cell, fallbackFlag: boolean) {',
            '    if (cell.blocked) return;',
            '    if (fallbackFlag) return;',
            '    return 1;',
            '}',
        ].join('\n'),
        'src/layer.ts': [
            "import type { Cell } from './cell';",
            'function subscribe(cb: () => void) {',
            '    cb();',
            '}',
            'export class Layer {',
            '    mount(cell: Cell, flag: boolean) {',
            '        subscribe(() => {',
            '            const blocked = cell.blocked ? 1 : 0;',
            '            const mode = flag ? 1 : 0;',
            '            return blocked + mode;',
            '        });',
            '    }',
            '}',
        ].join('\n'),
        'src/recorder.ts': [
            'export interface Counters { total: number; }',
            'export function record(counters: Counters, stats?: { count?: number }) {',
            '    const hits = stats?.count ?? 0;',
            '    return counters.total + hits;',
            '}',
        ].join('\n'),
    };
    const snap = snapshotFromText(files, 'Head');
    const data = buildViews(snap, snap);
    const targetedCallId = data.decisions.head.calls.find(
        (c) => c.location.file === 'src/blast.ts' && c.text.includes('physics.tick'),
    )?.id;
    return { data, targetedCallId };
}

function arrowResolutionProjection(data, targetedCallId) {
    return projectChangeFlows(data, {
        baseRevision: 'directory',
        headRevision: 'directory',
        fingerprint: data.review.fingerprint,
        flows: [
            {
                id: 'regression-shapes',
                title: 'Arrow fallback regressions',
                before: { boxes: [], arrows: [] },
                after: {
                    boxes: [
                        { id: 'b-blast', title: 'runBlast', symbol: 'runBlast' },
                        { id: 'b-physics', title: 'Physics.tick', symbol: 'Physics.tick' },
                        { id: 'b-spread', title: 'spread', symbol: 'spread' },
                        { id: 'b-layer', title: 'Layer.mount', symbol: 'Layer.mount' },
                        { id: 'b-cell', title: 'Cell', symbol: 'Cell' },
                        { id: 'b-recorder', title: 'record', symbol: 'record' },
                        { id: 'b-counters', title: 'Counters', symbol: 'Counters' },
                    ],
                    arrows: [
                        {
                            id: 'a-enclosing-cond',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 11,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-enclosing-callee',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 11,
                            callee: 'throwUnit',
                        },
                        {
                            id: 'a-enclosing-stmt',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 12,
                        },
                        {
                            id: 'a-same-line-if-edge',
                            fromMarkId: 'b-spread',
                            toMarkId: 'b-cell',
                            file: 'src/spread.ts',
                            line: 3,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-same-line-if-source',
                            fromMarkId: 'b-spread',
                            toMarkId: 'b-cell',
                            file: 'src/spread.ts',
                            line: 4,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-callback-prop-edge',
                            fromMarkId: 'b-layer',
                            toMarkId: 'b-cell',
                            file: 'src/layer.ts',
                            line: 8,
                        },
                        {
                            id: 'a-callback-prop-source',
                            fromMarkId: 'b-layer',
                            toMarkId: 'b-cell',
                            file: 'src/layer.ts',
                            line: 9,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-nullish-fallback',
                            fromMarkId: 'b-recorder',
                            toMarkId: 'b-counters',
                            file: 'src/recorder.ts',
                            line: 3,
                            certainty: 'resolved',
                        },
                        {
                            id: 'a-targeted-callee',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            file: 'src/blast.ts',
                            line: 15,
                            callee: 'tick',
                        },
                        {
                            id: 'a-targeted-evidence',
                            fromMarkId: 'b-blast',
                            toMarkId: 'b-physics',
                            evidence: targetedCallId,
                        },
                    ],
                },
            },
        ],
    });
}

const resolveArrow = () => {
    const { data, targetedCallId } = arrowResolutionContext();
    assert.ok(targetedCallId);
    const projected = arrowResolutionProjection(data, targetedCallId);

    const arrows = Object.fromEntries(projected.flows[0].after.arrows.map((a) => [a.id, a]));

    assert.equal(arrows['a-enclosing-cond'].codeText, 'if (n > 0) throwUnit(n);');
    assert.equal(arrows['a-enclosing-cond'].origin, 'source-text');
    assert.equal(arrows['a-enclosing-cond'].certainty, 'inferred');
    assert.equal(arrows['a-enclosing-cond'].codeText.includes('withContext'), false);

    assert.equal(arrows['a-enclosing-callee'].codeText, 'throwUnit(n)');
    assert.equal(arrows['a-enclosing-callee'].origin, 'decision-ir');
    assert.equal(arrows['a-enclosing-callee'].certainty, 'resolved');

    assert.equal(arrows['a-enclosing-stmt'].codeText, 'throwUnit(n + 1)');
    assert.equal(arrows['a-enclosing-stmt'].origin, 'decision-ir');
    assert.equal(arrows['a-enclosing-stmt'].codeText.includes('withContext'), false);

    assert.equal(arrows['a-same-line-if-edge'].codeText, 'if (cell.blocked) return;');
    assert.equal(arrows['a-same-line-if-edge'].origin, 'decision-ir');

    assert.equal(arrows['a-same-line-if-source'].codeText, 'if (fallbackFlag) return;');
    assert.equal(arrows['a-same-line-if-source'].origin, 'source-text');
    assert.equal(arrows['a-same-line-if-source'].certainty, 'inferred');

    assert.equal(arrows['a-callback-prop-edge'].codeText, 'const blocked = cell.blocked ? 1 : 0;');
    assert.equal(arrows['a-callback-prop-edge'].origin, 'decision-ir');
    assert.equal(arrows['a-callback-prop-edge'].codeText.includes('subscribe'), false);

    assert.equal(arrows['a-callback-prop-source'].codeText, 'const mode = flag ? 1 : 0;');
    assert.equal(arrows['a-callback-prop-source'].origin, 'source-text');
    assert.equal(arrows['a-callback-prop-source'].certainty, 'inferred');
    assert.equal(arrows['a-callback-prop-source'].codeText.includes('subscribe'), false);

    assert.equal(arrows['a-nullish-fallback'].codeText, 'const hits = stats?.count ?? 0;');
    assert.equal(arrows['a-nullish-fallback'].origin, 'source-text');
    assert.equal(arrows['a-nullish-fallback'].certainty, 'inferred');

    assert.match(arrows['a-targeted-callee'].codeText, /physics\.tick/);
    assert.equal(arrows['a-targeted-callee'].origin, 'decision-ir');
    assert.equal(arrows['a-targeted-callee'].certainty, 'resolved');

    assert.match(arrows['a-targeted-evidence'].codeText, /physics\.tick/);
    assert.equal(arrows['a-targeted-evidence'].origin, 'decision-ir');
    assert.equal(arrows['a-targeted-evidence'].certainty, 'resolved');
};

module.exports = { collaboratorSignatures, callsAndOps, resolveSymbolNode, resolveArrow };
