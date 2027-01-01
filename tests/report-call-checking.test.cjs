const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openEngine, rust, typescript } = require('arch-engine/engine');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { validateConfig } = require('../dist/core/config');
const { getRustParser } = require('../dist/rust/modules');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');
const { reportFacts } = require('../dist/report/facts');
const { parseReportFile } = require('../dist/report/file');
const { openReportEngine } = require('../dist/report/engine-anchor');
const { resolveReport } = require('../dist/report/resolve');
const { layoutPicture, pictureSvg, PICTURE_FONTS } = require('../dist/report/picture');
const { geometryProblems } = require('./fixtures/picture-geometry.cjs');
const { renderReportPages } = require('../dist/report/html');
const { renderReportText } = require('../dist/report/text');
const {
    buildCallSideIndex,
    buildBoxScopes,
    checkPictureArrowCall,
    collectOmittedCallLinks,
} = require('../dist/report/call-check');

function anchor(file, line, endLine = line, side = 'head') {
    return { side, file, line, endLine };
}

function makePic(boxes, arrows, side = 'head') {
    return {
        id: 'flow',
        side,
        boxes,
        arrows,
    };
}

function boxSpec(id) {
    return { id, lane: 'main', title: id, anchors: [] };
}

function arrowSpec(id, from, to, kind = 'call') {
    return { id, from, to, kind, anchors: [] };
}

test('TS direct call and construct arrows verify as verified-ts with single-pass indexing', () => {
    const snap = snapshotFromFiles(
        {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
            'src/target.ts': [
                'export function compute(x: number): number {',
                '    return x + 1;',
                '}',
                'export class Worker {',
                '    constructor(public readonly id: number) {}',
                '}',
                '',
            ].join('\n'),
            'src/caller.ts': [
                "import { compute, Worker } from './target';",
                '',
                'export function run(n: number): number {',
                '    const w = new Worker(n);',
                '    return compute(w.id);',
                '}',
                '',
            ].join('\n'),
        },
        'ts-direct',
    );
    const engine = openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] });
    let relationScans = 0;
    const origRelations = engine.graph.relations.bind(engine.graph);
    const spiedEngine = {
        ...engine,
        graph: {
            ...engine.graph,
            relations(kinds) {
                relationScans++;
                return origRelations(kinds);
            },
        },
    };

    const index = buildCallSideIndex(spiedEngine, 'head');
    const scansAfterIndex = relationScans;
    assert.ok(scansAfterIndex > 0);

    const pic = makePic(
        [boxSpec('caller'), boxSpec('fn_target'), boxSpec('cls_target')],
        [arrowSpec('a_construct', 'caller', 'cls_target'), arrowSpec('a_call', 'caller', 'fn_target')],
    );
    const anchorsByBox = new Map([
        ['caller', [anchor('src/caller.ts', 3, 6)]],
        ['fn_target', [anchor('src/target.ts', 1, 3)]],
        ['cls_target', [anchor('src/target.ts', 4, 6)]],
    ]);
    const scopes = buildBoxScopes(pic, anchorsByBox, index);
    assert.equal(scopes.overlaps.length, 0);

    const constructRes = checkPictureArrowCall(
        pic.arrows[0],
        'caller',
        'cls_target',
        [anchor('src/caller.ts', 4)],
        index,
        scopes,
    );
    assert.equal(constructRes.proof.proof, 'verified-ts');
    assert.equal(constructRes.findingLevel, 'pass');
    assert.equal(constructRes.proof.matchedSites, 1);

    // The anchored construction is in `run`, not in the box the arrow starts at.
    const outside = checkPictureArrowCall(
        pic.arrows[0],
        'fn_target',
        'cls_target',
        [anchor('src/caller.ts', 4)],
        index,
        scopes,
    );
    assert.deepEqual([outside.proof.proof, outside.proof.reason], ['not-checked', 'outside-from']);

    const callRes = checkPictureArrowCall(
        pic.arrows[1],
        'caller',
        'fn_target',
        [anchor('src/caller.ts', 5)],
        index,
        scopes,
    );
    assert.equal(callRes.proof.proof, 'verified-ts');
    assert.equal(callRes.findingLevel, 'pass');
    assert.equal(callRes.proof.matchedSites, 1);

    // Zero additional relation scans during scope construction or arrow checking.
    assert.equal(relationScans, scansAfterIndex);
});

test('TS call with rel.to === undefined (targetFile + toText) targeting toBox verifies as verified-ts', () => {
    const snap = snapshotFromFiles(
        {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
            'src/service.ts': [
                'export const handlers = {',
                '    process(value: number): number {',
                '        return value * 2;',
                '    },',
                '};',
                '',
            ].join('\n'),
            'src/main.ts': [
                "import { handlers } from './service';",
                '',
                'export function invoke(v: number): number {',
                '    return handlers.process(v);',
                '}',
                '',
            ].join('\n'),
        },
        'ts-totext',
    );
    const engine = openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] });
    const index = buildCallSideIndex(engine, 'head');

    // Confirm the engine actually emitted rel.to === undefined with targetFile/toText for object literal method.
    const mainCalls = index.callRelationsByFile.get('src/main.ts') ?? [];
    assert.equal(mainCalls.length, 1);
    assert.equal(mainCalls[0].to, undefined);
    assert.equal(mainCalls[0].resolved, true);
    assert.equal(mainCalls[0].attrs?.targetFile, 'src/service.ts');

    const pic = makePic([boxSpec('main'), boxSpec('service')], [arrowSpec('a1', 'main', 'service')]);
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['main', [anchor('src/main.ts', 3, 5)]],
            ['service', [anchor('src/service.ts', 1, 5)]],
        ]),
        index,
    );

    const res = checkPictureArrowCall(pic.arrows[0], 'main', 'service', [anchor('src/main.ts', 4)], index, scopes);
    assert.equal(res.proof.proof, 'verified-ts');
    assert.equal(res.findingLevel, 'pass');
});

test('TS interface, abstract method, and callback parameter dispatch outside toBox stay not-checked (never fault)', () => {
    const snap = snapshotFromFiles(
        {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
            'src/contracts.ts': [
                'export interface Renderer {',
                '    draw(frame: number): void;',
                '}',
                'export abstract class BasePass {',
                '    abstract submit(): void;',
                '}',
                'export function realImpl(): void {}',
                '',
            ].join('\n'),
            'src/caller.ts': [
                "import type { BasePass, Renderer } from './contracts';",
                '',
                'export function runDispatch(r: Renderer, p: BasePass, cb: () => void): void {',
                '    r.draw(1);',
                '    p.submit();',
                '    cb();',
                '}',
                '',
            ].join('\n'),
        },
        'ts-dispatch',
    );
    const engine = openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] });
    const index = buildCallSideIndex(engine, 'head');
    const pic = makePic(
        [boxSpec('caller'), boxSpec('target')],
        [
            arrowSpec('a_iface', 'caller', 'target'),
            arrowSpec('a_abstract', 'caller', 'target'),
            arrowSpec('a_cb', 'caller', 'target'),
        ],
    );
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['caller', [anchor('src/caller.ts', 3, 7)]],
            ['target', [anchor('src/contracts.ts', 7, 7)]],
        ]),
        index,
    );

    for (const [idx, line] of [
        [0, 4],
        [1, 5],
        [2, 6],
    ]) {
        const res = checkPictureArrowCall(
            pic.arrows[idx],
            'caller',
            'target',
            [anchor('src/caller.ts', line)],
            index,
            scopes,
        );
        assert.equal(res.proof.proof, 'not-checked', `line ${line} must not be fault`);
        assert.equal(res.proof.reason, 'dispatch');
        assert.equal(res.findingLevel, 'warn');
    }

    // When toBox owns the interface itself, calling the interface method IS verified-ts.
    const ifacePic = makePic([boxSpec('caller'), boxSpec('iface_box')], [arrowSpec('a_iface', 'caller', 'iface_box')]);
    const ifaceScopes = buildBoxScopes(
        ifacePic,
        new Map([
            ['caller', [anchor('src/caller.ts', 3, 7)]],
            ['iface_box', [anchor('src/contracts.ts', 1, 3)]],
        ]),
        index,
    );
    const ifaceOwned = checkPictureArrowCall(
        ifacePic.arrows[0],
        'caller',
        'iface_box',
        [anchor('src/caller.ts', 4)],
        index,
        ifaceScopes,
    );
    assert.equal(ifaceOwned.proof.proof, 'verified-ts');
    assert.equal(ifaceOwned.findingLevel, 'pass');
});

test('TS false arrow emits fault on clean 0-site anchor and concrete external call outside toBox', () => {
    const snap = snapshotFromFiles(
        {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
            'src/other.ts': 'export function wrongTarget(n: number): number { return n + 1; }\n',
            'src/expected.ts': 'export function expectedTarget(): number { return 0; }\n',
            'src/caller.ts': [
                "import { wrongTarget } from './other';",
                '',
                'export function caller(n: number): number {',
                '    const doubled = n * 2;',
                '    return wrongTarget(doubled);',
                '}',
                '',
            ].join('\n'),
        },
        'ts-fault',
    );
    const engine = openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] });
    const index = buildCallSideIndex(engine, 'head');
    const pic = makePic(
        [boxSpec('caller'), boxSpec('expected')],
        [arrowSpec('a_zero', 'caller', 'expected'), arrowSpec('a_wrong', 'caller', 'expected')],
    );
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['caller', [anchor('src/caller.ts', 3, 6)]],
            ['expected', [anchor('src/expected.ts', 1, 1)]],
        ]),
        index,
    );

    const zeroSite = checkPictureArrowCall(
        pic.arrows[0],
        'caller',
        'expected',
        [anchor('src/caller.ts', 4)],
        index,
        scopes,
    );
    assert.equal(zeroSite.proof.proof, 'fault');
    assert.equal(zeroSite.findingLevel, 'fail');

    const concreteOther = checkPictureArrowCall(
        pic.arrows[1],
        'caller',
        'expected',
        [anchor('src/caller.ts', 5)],
        index,
        scopes,
    );
    assert.equal(concreteOther.proof.proof, 'fault');
    assert.equal(concreteOther.findingLevel, 'fail');
});

test('TS unresolved call (rel.resolved === false) emits not-checked instead of fault', () => {
    const snap = snapshotFromFiles(
        {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: false, noImplicitAny: false } }),
            'src/target.ts': 'export function realFn(): void {}\n',
            'src/caller.ts': ['export function caller(dyn: any): void {', '    dyn.invoke();', '}', ''].join('\n'),
        },
        'ts-unresolved',
    );
    const engine = openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] });
    const index = buildCallSideIndex(engine, 'head');
    const calls = index.callRelationsByFile.get('src/caller.ts') ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0].resolved, false);

    const pic = makePic([boxSpec('caller'), boxSpec('target')], [arrowSpec('a1', 'caller', 'target')]);
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['caller', [anchor('src/caller.ts', 1, 3)]],
            ['target', [anchor('src/target.ts', 1, 1)]],
        ]),
        index,
    );
    const res = checkPictureArrowCall(pic.arrows[0], 'caller', 'target', [anchor('src/caller.ts', 2)], index, scopes);
    assert.equal(res.proof.proof, 'not-checked');
    assert.equal(res.proof.reason, 'unresolved');
    assert.equal(res.findingLevel, 'warn');
});

test('Rust free function call verifies as syntactic-rust, method call stays not-checked, 0-site emits fault', async () => {
    const rustParser = await getRustParser();
    const snap = snapshotFromFiles(
        {
            'crates/app/src/lib.rs': [
                'pub mod audio;',
                'use crate::audio::encode;',
                'pub struct Mixer;',
                'impl Mixer { pub fn mix(&self) {} }',
                'pub fn run(m: &Mixer) {',
                '    encode();',
                '    m.mix();',
                '    let x = 1;',
                '}',
                '',
            ].join('\n'),
            'crates/app/src/audio.rs': ['pub fn encode() {}', ''].join('\n'),
        },
        'rust-calls',
    );
    const engine = openEngine(snap, { providers: [rust({ parser: rustParser })] });
    const index = buildCallSideIndex(engine, 'head');

    const pic = makePic(
        [boxSpec('run_box'), boxSpec('audio_box')],
        [
            arrowSpec('a_free', 'run_box', 'audio_box'),
            arrowSpec('a_method', 'run_box', 'audio_box'),
            arrowSpec('a_empty', 'run_box', 'audio_box'),
        ],
    );
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['run_box', [anchor('crates/app/src/lib.rs', 5, 9)]],
            ['audio_box', [anchor('crates/app/src/audio.rs', 1, 1)]],
        ]),
        index,
    );

    const freeRes = checkPictureArrowCall(
        pic.arrows[0],
        'run_box',
        'audio_box',
        [anchor('crates/app/src/lib.rs', 6)],
        index,
        scopes,
    );
    assert.equal(freeRes.proof.proof, 'syntactic-rust');
    assert.equal(freeRes.findingLevel, 'pass');

    const methodRes = checkPictureArrowCall(
        pic.arrows[1],
        'run_box',
        'audio_box',
        [anchor('crates/app/src/lib.rs', 7)],
        index,
        scopes,
    );
    assert.equal(methodRes.proof.proof, 'not-checked');
    assert.equal(methodRes.proof.reason, 'dispatch');
    assert.equal(methodRes.findingLevel, 'warn');

    const emptyRes = checkPictureArrowCall(
        pic.arrows[2],
        'run_box',
        'audio_box',
        [anchor('crates/app/src/lib.rs', 8)],
        index,
        scopes,
    );
    assert.equal(emptyRes.proof.proof, 'fault');
    assert.equal(emptyRes.findingLevel, 'fail');
});

test('WGSL call arrow stays not-checked ("no call-fact provider") and produces zero WGSL omitted links', () => {
    const snap = snapshotFromFiles(
        {
            'tsconfig.json': '{}',
            'src/host.ts': 'export function boot() {}\n',
            'src/shader.wgsl': [
                'fn helper(x: f32) -> f32 { return x * 2.0; }',
                '@compute @workgroup_size(1) fn main() {',
                '    let y = helper(1.0);',
                '}',
                '',
            ].join('\n'),
        },
        'wgsl-call',
    );
    const engine = openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] });
    const index = buildCallSideIndex(engine, 'head');

    const pic = makePic(
        [boxSpec('shader_main'), boxSpec('shader_helper')],
        [arrowSpec('a_wgsl', 'shader_main', 'shader_helper')],
    );
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['shader_main', [anchor('src/shader.wgsl', 2, 4)]],
            ['shader_helper', [anchor('src/shader.wgsl', 1, 1)]],
        ]),
        index,
    );

    const wgslRes = checkPictureArrowCall(
        pic.arrows[0],
        'shader_main',
        'shader_helper',
        [anchor('src/shader.wgsl', 3)],
        index,
        scopes,
    );
    assert.equal(wgslRes.proof.proof, 'not-checked');
    assert.equal(wgslRes.proof.reason, 'no call-fact provider');
    assert.match(wgslRes.proof.proofDetail, /no call-fact provider/);
    assert.equal(wgslRes.findingLevel, 'warn');

    const omitted = collectOmittedCallLinks(pic, new Set(), index, scopes);
    assert.deepEqual(omitted, []);
});

test('overlapping box claims emit WARN finding and mark incident arrows not-checked (ambiguous-scope)', () => {
    const snap = snapshotFromFiles(
        {
            'tsconfig.json': '{}',
            'src/a.ts': [
                'export function step() {',
                '    return helper();',
                '}',
                'function helper() { return 1; }',
                '',
            ].join('\n'),
            'src/b.ts': 'export function target() {}\n',
        },
        'overlap',
    );
    const engine = openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] });
    const index = buildCallSideIndex(engine, 'head');
    const pic = makePic([boxSpec('box1'), boxSpec('box2'), boxSpec('dest')], [arrowSpec('a1', 'box1', 'dest')]);
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['box1', [anchor('src/a.ts', 1, 3)]],
            ['box2', [anchor('src/a.ts', 2, 2)]],
            ['dest', [anchor('src/b.ts', 1, 1)]],
        ]),
        index,
    );

    assert.ok(scopes.overlappingBoxes.has('box1'));
    assert.ok(scopes.overlappingBoxes.has('box2'));
    assert.ok(
        scopes.findings.some(
            (f) => f.level === 'warn' && f.what === 'picture flow' && /overlapping box claim/.test(f.message),
        ),
    );

    const arrowRes = checkPictureArrowCall(pic.arrows[0], 'box1', 'dest', [anchor('src/a.ts', 2)], index, scopes);
    assert.equal(arrowRes.proof.proof, 'not-checked');
    assert.equal(arrowRes.proof.reason, 'ambiguous-scope');
    assert.equal(arrowRes.findingLevel, 'warn');
});

test('collectOmittedCallLinks collects resolved internal TS links between drawn boxes with changedSites & samples', async () => {
    const baseSnap = {
        ...snapshotFromText(
            {
                'tsconfig.json': '{}',
                'src/a.ts': [
                    "import { bFn } from './b';",
                    'export function aFn(): number {',
                    '    return bFn();',
                    '}',
                    '',
                ].join('\n'),
                'src/b.ts': 'export function bFn(): number { return 1; }\n',
                'src/c.ts': 'export function cFn(): number { return 2; }\n',
            },
            'Base',
        ),
        revision: 'a'.repeat(40),
    };
    const headSnap = {
        ...snapshotFromText(
            {
                'tsconfig.json': '{}',
                'src/a.ts': [
                    "import { bFn } from './b';",
                    "import { cFn } from './c';",
                    'export function aFn(): number {',
                    '    return bFn() + cFn() + cFn();',
                    '}',
                    '',
                ].join('\n'),
                'src/b.ts': 'export function bFn(): number { return 1; }\n',
                'src/c.ts': 'export function cFn(): number { return 2; }\n',
            },
            'Head',
        ),
        revision: 'b'.repeat(40),
    };
    const data = await assembleReviewBundle(baseSnap, headSnap, {
        config: validateConfig({}),
        title: 'Omitted links',
    });
    const facts = reportFacts(data);
    const engine = openReportEngine(data, 'head');
    assert.ok(engine);
    const index = buildCallSideIndex(engine, 'head');

    const pic = makePic([boxSpec('boxA'), boxSpec('boxB'), boxSpec('boxC')], [arrowSpec('drawn_ab', 'boxA', 'boxB')]);
    const scopes = buildBoxScopes(
        pic,
        new Map([
            ['boxA', [anchor('src/a.ts', 3, 5)]],
            ['boxB', [anchor('src/b.ts', 1, 1)]],
            ['boxC', [anchor('src/c.ts', 1, 1)]],
        ]),
        index,
    );

    const drawnPairs = new Set(['boxA\0boxB']);
    const omitted = collectOmittedCallLinks(pic, drawnPairs, index, scopes, facts);
    assert.equal(omitted.length, 1);
    assert.deepEqual(omitted[0], {
        from: 'boxA',
        to: 'boxC',
        sites: 2,
        samples: [{ file: 'src/a.ts', line: 4 }],
        changedSites: 2,
        changed: true,
    });
});

test('data return wires verify only with independent receipt evidence and render separately from calls', async () => {
    const files = {
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'src/callee.ts': [
            'export interface SampleCue {',
            '    alias: string;',
            '    gain: number;',
            '}',
            'export class CueSession {',
            '    flush(): void {}',
            '}',
            'export function lookupCue(id: string): SampleCue {',
            '    return { alias: id, gain: 0.8 };',
            '}',
            'export function notifyOnly(id: string): void {',
            '    void id;',
            '}',
            'export async function notifyAsync(id: string): Promise<void> {',
            '    void id;',
            '}',
            'export function anyLookup(id: string): any {',
            '    return id;',
            '}',
            'export function openSession(id: string): CueSession {',
            '    void id;',
            '    return new CueSession();',
            '}',
            '',
        ].join('\n'),
        'src/caller.ts': [
            "import { anyLookup, lookupCue, notifyAsync, notifyOnly, openSession, type SampleCue } from './callee';",
            'export async function handleEvent(id: string, flag: boolean): Promise<SampleCue> {',
            '    const cue = lookupCue(id);',
            '    lookupCue(id);',
            '    notifyOnly(id);',
            '    flag && lookupCue(id);',
            '    flag ? lookupCue(id) : null;',
            '    (0, lookupCue(id));',
            '    const condCue = flag ? lookupCue(id) : cue;',
            '    const castVoid = notifyOnly(id) as unknown as SampleCue;',
            '    const castAny = anyLookup(id) as SampleCue;',
            '    const awaitedVoid = (await notifyAsync(id)) as unknown as SampleCue;',
            '    const awaitedNonNull = await notifyAsync(id)!;',
            '    const awaitedInnerCast = await (notifyAsync(id) as Promise<void>);',
            '    const awaitedWideCast = await (notifyAsync(id) as unknown as Promise<SampleCue>);',
            '    const castValid = lookupCue(id) as SampleCue;',
            '    openSession(id).flush();',
            '    void [condCue, castVoid, castAny, awaitedVoid, awaitedNonNull, awaitedInnerCast, awaitedWideCast, castValid];',
            '    return cue;',
            '}',
            '',
        ].join('\n'),
    };
    const baseSnap = { ...snapshotFromText(files, 'Base'), revision: 'a'.repeat(40) };
    const headSnap = { ...snapshotFromText(files, 'Head'), revision: 'b'.repeat(40) };
    const data = await assembleReviewBundle(baseSnap, headSnap, {
        config: validateConfig({}),
        title: 'Call and return wires',
    });

    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: ${data.review.base.revision}`,
            `headRevision: ${data.review.head.revision}`,
            `fingerprint: ${data.review.fingerprint}`,
            'title: Call and return separation',
            'types:',
            '  sample-cue:',
            '    label: SampleCue',
            '    kind: ts',
            '    anchor: { at: head, file: src/callee.ts, lines: "1-4", quote: "export interface SampleCue" }',
            'lanes:',
            '  - id: caller-lane',
            '    label: Caller',
            '    anchor: { at: head, file: src/caller.ts, lines: "2" }',
            '  - id: callee-lane',
            '    label: Callee',
            '    anchor: { at: head, file: src/callee.ts, lines: "8" }',
            'pictures:',
            '  - id: after',
            '    side: head',
            '    title: Separate call and data return',
            '    boxes:',
            '      - id: caller',
            '        lane: caller-lane',
            '        row: 0',
            '        title: handleEvent()',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "2-20" }]',
            '        inputs:',
            '          - { id: cue-in, name: cue, typeRef: sample-cue }',
            '      - id: callee',
            '        lane: callee-lane',
            '        row: 0',
            '        title: lookupCue()',
            '        anchors: [{ at: head, file: src/callee.ts, lines: "5-23" }]',
            '        outputs:',
            '          - { id: cue-out, name: cue, typeRef: sample-cue }',
            '    arrows:',
            '      - id: call-lookup',
            '        from: caller',
            '        to: callee',
            '        kind: call',
            '        label: lookupCue',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "3", quote: "lookupCue(id)" }]',
            '      - id: ret-received',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: returns SampleCue',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "3", quote: "const cue = lookupCue(id)" }]',
            '      - id: ret-discarded',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: ignored return',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "4", quote: "lookupCue(id);" }]',
            '      - id: ret-discarded-and',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: logical rhs ignored',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "6", quote: "flag && lookupCue(id);" }]',
            '      - id: ret-discarded-cond',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: conditional ignored',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "7", quote: "flag ? lookupCue(id) : null;" }]',
            '      - id: ret-discarded-comma',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: comma rhs ignored',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "8", quote: "(0, lookupCue(id));" }]',
            '      - id: ret-cond-received',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: conditional assigned',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "9", quote: "const condCue = flag ? lookupCue(id) : cue;" }]',
            '      - id: ret-cast-any',
            '        from: callee',
            '        to: caller',
            '        kind: return',
            '        label: cast any return',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "11", quote: "const castAny = anyLookup(id) as SampleCue;" }]',
            '      - id: ret-cast-valid',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: cast valid return',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "16", quote: "const castValid = lookupCue(id) as SampleCue;" }]',
            '      - id: ret-chained-receiver',
            '        from: callee',
            '        to: caller',
            '        kind: return',
            '        label: chained receiver session',
            '        anchors: [{ at: head, file: src/caller.ts, lines: "17", quote: "openSession(id).flush();" }]',
            '      - id: ret-overlap-dedup',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: deduplicated overlap',
            '        anchors:',
            '          - { at: head, file: src/caller.ts, lines: "3", quote: "const cue = lookupCue(id)" }',
            '          - { at: head, file: src/caller.ts, lines: "2-4", quote: "const cue = lookupCue(id)" }',
            '      - id: ret-unanchored',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: port-only return',
            '      - id: ret-callee-only',
            '        from: callee',
            '        to: caller',
            '        kind: return',
            '        label: callee return line',
            '        anchors: [{ at: head, file: src/callee.ts, lines: "9", quote: "return { alias: id" }]',
        ].join('\n'),
    );

    const res = resolveReport(doc, data);
    assert.equal(res.ok, true);
    const pic = res.model.pictures[0];
    const head = openReportEngine(data, 'head', { cache: false });
    const injected = resolveReport(doc, data, { engines: { head } });
    assert.equal(injected.ok, true);
    assert.deepEqual(injected.findings, res.findings);
    const proofs = (picture) => picture.elements.map(({ id, arrowProof }) => [id, arrowProof]);
    assert.deepEqual(proofs(injected.model.pictures[0]), proofs(pic));
    const arrow = (id) => pic.elements.find((e) => e.id === id);

    assert.equal(arrow('call-lookup').arrowProof.proof, 'verified-ts');

    const received = arrow('ret-received');
    assert.equal(received.arrowKind, 'return');
    assert.equal(received.backward, undefined);
    assert.equal(received.arrowProof.proof, 'verified-ts');
    assert.equal(received.arrowProof.typeCheck.proof, 'verified-ts');
    assert.equal(received.arrowProof.flowCheck.proof, 'verified-ts');

    const discarded = arrow('ret-discarded');
    assert.equal(discarded.arrowProof.proof, 'not-checked');
    assert.equal(discarded.arrowProof.flowCheck.proof, 'not-checked');
    assert.equal(discarded.arrowProof.flowCheck.reason, 'not-received');

    for (const id of ['ret-discarded-and', 'ret-discarded-cond', 'ret-discarded-comma']) {
        const a = arrow(id);
        assert.equal(a.arrowProof.proof, 'not-checked');
        assert.equal(a.arrowProof.flowCheck.reason, 'not-received');
    }

    assert.equal(arrow('ret-cond-received').arrowProof.proof, 'verified-ts');

    const castAny = arrow('ret-cast-any');
    assert.equal(castAny.arrowProof.proof, 'not-checked');
    assert.equal(castAny.arrowProof.reason, 'unresolved-type');

    assert.equal(arrow('ret-cast-valid').arrowProof.proof, 'verified-ts');

    const chainedReceiver = arrow('ret-chained-receiver');
    assert.equal(chainedReceiver.arrowProof.proof, 'verified-ts');

    const overlapDedup = arrow('ret-overlap-dedup');
    assert.equal(overlapDedup.arrowProof.proof, 'verified-ts');
    assert.equal(overlapDedup.arrowProof.matchedSites, 1);
    assert.match(overlapDedup.arrowProof.flowCheck.detail, /\b1 received return from callee\b/);

    const unanchored = arrow('ret-unanchored');
    assert.equal(unanchored.arrowProof.proof, 'not-checked');
    assert.equal(unanchored.arrowProof.flowCheck.reason, 'unanchored');

    const calleeOnly = arrow('ret-callee-only');
    assert.equal(calleeOnly.arrowProof.proof, 'not-checked');
    assert.equal(calleeOnly.arrowProof.reason, 'no-receipt-anchor');

    const txt = renderReportText(res.model);
    assert.match(txt, /arrow ret-received callee -> caller return/);
    assert.doesNotMatch(txt, /arrow ret-received[^\n]*\[backward\]/);

    const pairDoc = structuredClone(doc);
    pairDoc.pictures[0].arrows = pairDoc.pictures[0].arrows.filter(
        (a) => a.id === 'call-lookup' || a.id === 'ret-received',
    );
    const pairRes = resolveReport(pairDoc, data);
    assert.equal(pairRes.ok, true);
    const g = await layoutPicture(pairRes.model, pairRes.model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.equal(g.wires.length, 2);
    assert.notDeepEqual(g.wires[0].points, g.wires[1].points);
    const svg = pictureSvg(g);
    assert.match(svg, /class="wire call proof-verified"/);
    assert.match(svg, /class="wire return proof-verified"/);
    const { page } = await renderReportPages(pairRes.model);
    assert.match(page, /<span class="return">.*?data return<\/span>/);

    const voidDoc = structuredClone(pairDoc);
    voidDoc.pictures[0].boxes[1].anchors = [{ at: 'head', file: 'src/callee.ts', lines: '11-16' }];
    voidDoc.pictures[0].arrows = [
        {
            id: 'ret-void',
            from: 'callee',
            to: 'caller',
            kind: 'return',
            anchors: [{ at: 'head', file: 'src/caller.ts', lines: '5', quote: 'notifyOnly(id);' }],
        },
    ];
    const voidRes = resolveReport(voidDoc, data);
    assert.equal(voidRes.ok, false);
    assert.ok(voidRes.findings.some((f) => f.level === 'fail' && /returns void/.test(f.message)));

    const voidCastDoc = structuredClone(voidDoc);
    voidCastDoc.pictures[0].arrows = [
        {
            id: 'ret-void-cast',
            from: 'callee',
            to: 'caller',
            kind: 'return',
            anchors: [
                {
                    at: 'head',
                    file: 'src/caller.ts',
                    lines: '10',
                    quote: 'const castVoid = notifyOnly(id) as unknown as SampleCue;',
                },
            ],
        },
    ];
    const voidCastRes = resolveReport(voidCastDoc, data);
    assert.equal(voidCastRes.ok, false);
    assert.ok(voidCastRes.findings.some((f) => f.level === 'fail' && /returns void/.test(f.message)));

    for (const [line, quote] of [
        ['12', 'const awaitedVoid = (await notifyAsync(id)) as unknown as SampleCue;'],
        ['13', 'const awaitedNonNull = await notifyAsync(id)!;'],
        ['14', 'const awaitedInnerCast = await (notifyAsync(id) as Promise<void>);'],
        ['15', 'const awaitedWideCast = await (notifyAsync(id) as unknown as Promise<SampleCue>);'],
    ]) {
        const awaitedVoidDoc = structuredClone(voidDoc);
        awaitedVoidDoc.pictures[0].arrows = [
            {
                id: 'ret-awaited-void',
                from: 'callee',
                to: 'caller',
                kind: 'return',
                anchors: [{ at: 'head', file: 'src/caller.ts', lines: line, quote }],
            },
        ];
        const awaitedVoidRes = resolveReport(awaitedVoidDoc, data);
        assert.equal(awaitedVoidRes.ok, false);
        assert.ok(awaitedVoidRes.findings.some((f) => f.level === 'fail' && /returns void/.test(f.message)));
    }

    const backDoc = structuredClone(pairDoc);
    backDoc.pictures[0].arrows[1].backward = true;
    const backRes = resolveReport(backDoc, data);
    assert.equal(backRes.ok, false);
    assert.ok(backRes.findings.some((f) => f.level === 'fail' && /cannot set backward: true/.test(f.message)));
});

test('Rust data return sharing a call anchor stays not-checked and renders as a separate wire', async () => {
    const rustParser = await getRustParser();
    const files = {
        'crates/app/src/table.rs': [
            'pub struct Cue { pub volume: f32 }',
            'pub fn lookup_cue(id: u32) -> Cue {',
            '    Cue { volume: (id as f32) * 0.1 }',
            '}',
            '',
        ].join('\n'),
        'crates/app/src/lib.rs': [
            'pub mod table;',
            'use crate::table::lookup_cue;',
            'pub fn play_event(id: u32) -> f32 {',
            '    let cue = lookup_cue(id);',
            '    cue.volume',
            '}',
            '',
        ].join('\n'),
    };
    const baseSnap = { ...snapshotFromText(files, 'Base'), revision: 'c'.repeat(40) };
    const headSnap = { ...snapshotFromText(files, 'Head'), revision: 'd'.repeat(40) };
    const data = await assembleReviewBundle(baseSnap, headSnap, {
        config: validateConfig({}),
        title: 'Rust shared call and return anchor',
    });

    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: ${data.review.base.revision}`,
            `headRevision: ${data.review.head.revision}`,
            `fingerprint: ${data.review.fingerprint}`,
            'title: Rust call and return on same line',
            'types:',
            '  cue:',
            '    label: Cue',
            '    kind: rust',
            '    anchor: { at: head, file: crates/app/src/table.rs, lines: "1", quote: "pub struct Cue" }',
            'lanes:',
            '  - id: main',
            '    label: Main',
            '    anchor: { at: head, file: crates/app/src/lib.rs, lines: "3" }',
            '  - id: table',
            '    label: Table',
            '    anchor: { at: head, file: crates/app/src/table.rs, lines: "2" }',
            'pictures:',
            '  - id: after',
            '    side: head',
            '    title: Rust call and return',
            '    boxes:',
            '      - id: caller',
            '        lane: main',
            '        row: 0',
            '        title: play_event()',
            '        anchors: [{ at: head, file: crates/app/src/lib.rs, lines: "3-6" }]',
            '        inputs:',
            '          - { id: cue-in, name: play_event, typeRef: cue, anchor: { at: head, file: crates/app/src/lib.rs, lines: "3", quote: "pub fn play_event" } }',
            '      - id: callee',
            '        lane: table',
            '        row: 0',
            '        title: lookup_cue()',
            '        anchors: [{ at: head, file: crates/app/src/table.rs, lines: "2-4" }]',
            '        outputs:',
            '          - { id: cue-out, name: lookup_cue, typeRef: cue, anchor: { at: head, file: crates/app/src/table.rs, lines: "2", quote: "pub fn lookup_cue" } }',
            '    arrows:',
            '      - id: rust-call',
            '        from: caller',
            '        to: callee',
            '        kind: call',
            '        label: lookup_cue',
            '        anchors: [{ at: head, file: crates/app/src/lib.rs, lines: "4", quote: "lookup_cue(id)" }]',
            '      - id: rust-return',
            '        from: callee.cue-out',
            '        to: caller.cue-in',
            '        kind: return',
            '        label: returns Cue',
            '        anchors: [{ at: head, file: crates/app/src/lib.rs, lines: "4", quote: "lookup_cue(id)" }]',
        ].join('\n'),
    );

    const res = resolveReport(doc, data, { rustParser });
    assert.equal(res.ok, true);
    const pic = res.model.pictures[0];
    const rustCall = pic.elements.find((e) => e.id === 'rust-call');
    const rustReturn = pic.elements.find((e) => e.id === 'rust-return');
    assert.equal(rustCall.arrowProof.proof, 'syntactic-rust');
    assert.equal(rustReturn.arrowProof.proof, 'not-checked');
    assert.equal(rustReturn.arrowProof.flowCheck.proof, 'not-checked');
    assert.match(rustReturn.arrowProof.proofDetail, /types match, flow not checked/);

    const g = await layoutPicture(res.model, pic);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.equal(g.wires.length, 2);
});

test('in-lane unported call and return wires between adjacent boxes route side-by-side without overlap', async () => {
    const model = {
        lanes: [{ id: 'main', label: 'Main' }],
        pictures: [
            {
                id: 'same-lane',
                side: 'head',
                title: 'Same-lane call and return',
                elements: [
                    {
                        id: 'caller',
                        kind: 'box',
                        title: 'caller()',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'p-caller',
                    },
                    {
                        id: 'callee',
                        kind: 'box',
                        title: 'callee()',
                        lane: 'main',
                        row: 1,
                        refs: [],
                        panelId: 'p-callee',
                    },
                    {
                        id: 'call-down',
                        kind: 'arrow',
                        title: 'fetch()',
                        from: 'caller',
                        to: 'callee',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'p-call',
                    },
                    {
                        id: 'ret-up',
                        kind: 'arrow',
                        title: 'returns Cue',
                        from: 'callee',
                        to: 'caller',
                        arrowKind: 'return',
                        arrowProof: { proof: 'not-checked', proofDetail: 'not checked' },
                        refs: [],
                        panelId: 'p-ret',
                    },
                ],
            },
        ],
    };
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.equal(g.wires.length, 2);
    assert.notEqual(g.wires[0].points[0].x, g.wires[1].points[0].x);
});

test('cross-crate qualified Rust calls resolve across snake_case/kebab-case Cargo crate boundaries', async () => {
    const files = {
        'Cargo.toml': '[workspace]\nmembers = ["crates/crate-a", "crates/crate-b"]\nresolver = "2"\n',
        'crates/crate-a/Cargo.toml':
            '[package]\nname = "crate-a"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\ncrate-b = { path = "../crate-b" }\n',
        'crates/crate-a/src/lib.rs': 'pub fn caller() -> u32 {\n    crate_b::bar::baz()\n}\n',
        'crates/crate-b/Cargo.toml': '[package]\nname = "crate-b"\nversion = "0.1.0"\nedition = "2021"\n',
        'crates/crate-b/src/lib.rs': 'pub mod bar;\n',
        'crates/crate-b/src/bar.rs': 'pub fn baz() -> u32 {\n    42\n}\n',
    };
    const rustParser = await getRustParser();
    const engine = openEngine(snapshotFromFiles(files, { label: 'head' }), {
        providers: [rust({ parser: rustParser })],
    });
    const index = buildCallSideIndex(engine, 'head');
    const boxes = [
        {
            id: 'box-a',
            lane: 'l',
            title: 'caller',
            anchors: [{ at: 'head', file: 'crates/crate-a/src/lib.rs', lines: '1-3' }],
        },
        {
            id: 'box-b',
            lane: 'l',
            title: 'baz',
            anchors: [{ at: 'head', file: 'crates/crate-b/src/bar.rs', lines: '1-3' }],
        },
    ];
    const resolved = new Map([
        ['box-a', [anchor('crates/crate-a/src/lib.rs', 1, 3)]],
        ['box-b', [anchor('crates/crate-b/src/bar.rs', 1, 3)]],
    ]);
    const picture = { id: 'cross-pic', side: 'head', boxes, arrows: [] };
    const scopes = buildBoxScopes(picture, resolved, index);
    const result = checkPictureArrowCall(
        { id: 'cross', from: 'box-a', to: 'box-b', kind: 'call' },
        'box-a',
        'box-b',
        [anchor('crates/crate-a/src/lib.rs', 2, 2)],
        index,
        scopes,
    );
    assert.equal(result.proof.proof, 'syntactic-rust', result.findingMessage);
    assert.equal(result.findingLevel, 'pass');
});
