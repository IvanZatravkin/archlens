const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { validateConfig } = require('../dist/core/config');
const { checkReport } = require('../dist/report/check');
const { canonicalizeArrowEndpoints, selectArrowBundles, worstProof } = require('../dist/report/contract-proof');
const { reportFacts } = require('../dist/report/facts');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');
const { openEngine, wgsl } = require('arch-engine/engine');
const { createSnapshot } = require('arch-engine/snapshot');
const { createNagaOnlyWgslParser } = require('arch-engine/wgsl');

function documentWith(boxIds, arrows) {
    return {
        format: 'archlens-report',
        pictures: [
            {
                id: 'wiring',
                boxes: boxIds.map((id) => ({ id, kind: 'box', title: id })),
                arrows,
            },
        ],
    };
}

function arrow(id, from, to, extra = {}) {
    return { id, kind: 'arrow', title: id, from, to, ...extra };
}

test('dotted endpoints canonicalize to box and port without mutating the input', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'cli.out', 'resolve.opts')]);
    const snapshot = structuredClone(input);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.deepEqual(problems, []);
    assert.deepEqual(doc.pictures[0].arrows[0], {
        id: 'a1',
        kind: 'arrow',
        title: 'a1',
        from: 'cli',
        fromPort: 'out',
        to: 'resolve',
        toPort: 'opts',
    });
    assert.deepEqual(input, snapshot);
});

test('a box id containing a dot is kept whole when the endpoint is that box', () => {
    const input = documentWith(['my.box', 'my'], [arrow('a1', 'my.box', 'my.box.port')]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.deepEqual(problems, []);
    assert.equal(doc.pictures[0].arrows[0].from, 'my.box');
    assert.equal(doc.pictures[0].arrows[0].fromPort, undefined);
    assert.equal(doc.pictures[0].arrows[0].to, 'my.box');
    assert.equal(doc.pictures[0].arrows[0].toPort, 'port');
});

test('a dotted endpoint beside an explicit port field is reported and left as written', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'cli.out', 'resolve', { fromPort: 'out' })]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.equal(problems.length, 1);
    assert.equal(problems[0].what, 'wiring/arrow a1');
    assert.equal(doc.pictures[0].arrows[0].from, 'cli.out');
});

test('a dotted endpoint with an empty port after its box is reported', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'cli.', 'resolve')]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.equal(problems.length, 1);
    assert.equal(problems[0].what, 'wiring/arrow a1');
    assert.equal(doc.pictures[0].arrows[0].from, 'cli.');
    assert.equal(doc.pictures[0].arrows[0].fromPort, undefined);
});

test('an endpoint that no declared box owns is left alone without a problem', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'ghost.out', 'resolve')]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.deepEqual(problems, []);
    assert.equal(doc.pictures[0].arrows[0].from, 'ghost.out');
    assert.equal(doc.pictures[0].arrows[0].fromPort, undefined);
});

function port(id, direction, name) {
    return { id, direction, name };
}

function box(id, outputs = [], inputs = []) {
    return { id, kind: 'box', title: id, outputs, inputs, refs: [], panelId: id };
}

function wire(id, fromPort, extra = {}) {
    return {
        id,
        kind: 'arrow',
        title: id,
        from: 'cli',
        to: 'resolve',
        fromPort,
        refs: [],
        panelId: id,
        ...extra,
    };
}

const CLI_OUTPUTS = ['alpha', 'beta', 'gamma', 'delta'].map((name, i) => port(`o${i + 1}`, 'output', name));
const BOXES = [box('cli', CLI_OUTPUTS), box('resolve', [], [port('opts', 'input', 'options')])];

test('overview pictures do not bundle a pair of forward arrows', () => {
    const arrows = [wire('w1', 'o1'), wire('w2', 'o2')];

    assert.deepEqual(selectArrowBundles({ level: 'overview' }, arrows, BOXES), []);
});

test('bundle false bundles nothing, even arrows that share a group', () => {
    const arrows = [wire('w1', 'o1', { group: 'cfg' }), wire('w2', 'o2', { group: 'cfg' })];

    assert.deepEqual(selectArrowBundles({ bundle: false }, arrows, BOXES), []);
});

test('bundle true bundles two forward arrows on one pair into one labelled bundle', () => {
    const arrows = [wire('w1', 'o1'), wire('w2', 'o2')];

    const bundles = selectArrowBundles({ bundle: true }, arrows, BOXES);

    assert.equal(bundles.length, 1);
    assert.deepEqual(bundles[0].arrowIds, ['w1', 'w2']);
    assert.deepEqual(bundles[0].portNames, ['alpha', 'beta']);
    assert.equal(bundles[0].label, '2 ports: alpha, beta');
});

test('auto bundles four forward arrows on one pair and truncates the label after three names', () => {
    const arrows = ['o1', 'o2', 'o3', 'o4'].map((p, i) => wire(`w${i + 1}`, p));

    const bundles = selectArrowBundles({ bundle: 'auto' }, arrows, BOXES);

    assert.equal(bundles.length, 1);
    assert.equal(bundles[0].label, '4 ports: alpha, beta, gamma, +1');
});

test('arrows sharing a group bundle from two, labelled with the group', () => {
    const arrows = [wire('w1', 'o1', { group: 'cfg' }), wire('w2', 'o2', { group: 'cfg' })];

    const bundles = selectArrowBundles({}, arrows, BOXES);

    assert.equal(bundles.length, 1);
    assert.deepEqual(bundles[0].arrowIds, ['w1', 'w2']);
    assert.equal(bundles[0].group, 'cfg');
    assert.equal(bundles[0].label, 'cfg · 2 ports: alpha, beta');
});

test('backward arrows are excluded from bundles', () => {
    const arrows = [wire('w1', 'o1', { backward: true }), wire('w2', 'o2'), wire('w3', 'o3'), wire('w4', 'o4')];

    assert.deepEqual(selectArrowBundles({ bundle: 'auto' }, arrows, BOXES), []);
});

test('worstProof returns the most severe verdict of its inputs', () => {
    assert.equal(worstProof(['verified-ts', 'syntactic-rust', 'ir-wgsl', 'fault']), 'fault');
    assert.equal(worstProof(['verified-ts', 'not-checked', 'authored']), 'not-checked');
});

const REV = 'a'.repeat(40);

async function makeReportBundle(baseFiles, headFiles = baseFiles, config = {}, extras = {}) {
    const baseSnap = { ...snapshotFromText({ 'tsconfig.json': '{}', ...baseFiles }, 'Base'), revision: REV };
    const headSnap =
        headFiles === baseFiles
            ? baseSnap
            : { ...snapshotFromText({ 'tsconfig.json': '{}', ...headFiles }, 'Head'), revision: 'b'.repeat(40) };
    return assembleReviewBundle(baseSnap, headSnap, {
        config: validateConfig(config),
        title: 'Wiring rules test',
        ...extras,
    });
}

function loadNagaParser() {
    const wgslEntry = require.resolve('arch-engine/wgsl');
    const wasm = fs.readFileSync(path.join(path.dirname(wgslEntry), 'naga_bridge.wasm'));
    const parserKey = `naga-ir-30.0.2:${crypto.createHash('sha256').update(wasm).digest('hex')}`;
    return { parser: createNagaOnlyWgslParser(wasm, parserKey), parserKey };
}

test('strict worker arrow rejects a port message targeting another lane and conflicting message IDs sharing a type', async () => {
    const data = await makeReportBundle(
        {
            'src/main.ts': [
                'export function start() {',
                "    const dsp = new Worker(new URL('./dsp.worker.ts', import.meta.url));",
                "    const audio = new Worker(new URL('./audio.worker.ts', import.meta.url));",
                '    const first = new Float32Array(128);',
                '    dsp.postMessage(first, [first.buffer]);',
                '    const second = new Float32Array(64);',
                '    dsp.postMessage(second, [second.buffer]);',
                '    audio.postMessage(0);',
                '}',
                'start();',
                '',
            ].join('\n'),
            'src/dsp.worker.ts': 'self.onmessage = (event) => { void event.data; };\n',
            'src/audio.worker.ts': 'self.onmessage = (event) => { void event.data; };\n',
            'src/payload.ts': 'export type Payload = Float32Array;\n',
        },
        undefined,
        {
            execution: {
                entries: [{ file: 'src/main.ts', kind: 'browser-main', label: 'Main', mode: 'app' }],
            },
        },
    );
    const facts = reportFacts(data);
    const dspMessages = facts.side.head.messages.filter((m) => m.to === 'dsp.worker');
    assert.equal(dspMessages.length, 2);
    const [dspFirst, dspSecond] = dspMessages.map((m) => m.alias);
    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            Payload: {
                kind: 'ts',
                label: 'Payload',
                anchor: { at: 'head', file: 'src/payload.ts', lines: '1' },
            },
        },
        lanes: [
            { id: 'main_lane', context: 'main', anchor: { at: 'head', file: 'src/main.ts', lines: '1' } },
            { id: 'dsp_lane', context: 'dsp.worker', anchor: { at: 'head', file: 'src/dsp.worker.ts', lines: '1' } },
            {
                id: 'audio_lane',
                context: 'audio.worker',
                anchor: { at: 'head', file: 'src/audio.worker.ts', lines: '1' },
            },
        ],
        pictures: [
            {
                id: 'worker_flow',
                side: 'head',
                boxes: [
                    {
                        id: 'main_box',
                        lane: 'main_lane',
                        anchors: [{ at: 'head', file: 'src/main.ts', lines: '1-10' }],
                        outputs: [
                            { id: 'out_m1', name: 'audioOut', message: dspFirst, typeRef: 'Payload' },
                            { id: 'out_ok', name: 'okOut', message: dspFirst },
                        ],
                    },
                    {
                        id: 'dsp_box',
                        lane: 'dsp_lane',
                        anchors: [{ at: 'head', file: 'src/dsp.worker.ts', lines: '1' }],
                        inputs: [
                            { id: 'in_m2', name: 'otherIn', message: dspSecond, typeRef: 'Payload' },
                            { id: 'in_ok', name: 'okIn', message: dspFirst },
                        ],
                    },
                    {
                        id: 'audio_box',
                        lane: 'audio_lane',
                        anchors: [{ at: 'head', file: 'src/audio.worker.ts', lines: '1' }],
                    },
                ],
                arrows: [
                    {
                        id: 'a_to_c_half',
                        from: 'main_box',
                        to: 'audio_box',
                        fromPort: 'out_m1',
                        kind: 'transfer',
                    },
                    {
                        id: 'a_to_b_half',
                        from: 'main_box',
                        to: 'dsp_box',
                        fromPort: 'out_m1',
                        kind: 'transfer',
                    },
                    {
                        id: 'a_to_b_conflict',
                        from: 'main_box',
                        to: 'dsp_box',
                        fromPort: 'out_m1',
                        toPort: 'in_m2',
                        kind: 'transfer',
                    },
                    {
                        id: 'a_to_b_ok',
                        from: 'main_box',
                        to: 'dsp_box',
                        fromPort: 'out_ok',
                        toPort: 'in_ok',
                        kind: 'transfer',
                    },
                ],
            },
        ],
    };

    const state = checkReport(doc, facts, { strict: true });
    const pic = state.doc.pictures[0];
    const proofs = state.pictures.get(pic).arrowProofs;
    const arrows = pic.arrows;

    assert.equal(proofs.get(arrows[0]).proof, 'fault');
    assert.ok(
        state.findings.some(
            (f) =>
                f.level === 'fail' &&
                f.what === 'worker_flow/arrow a_to_c_half' &&
                f.message === `message ${dspFirst} goes main -> dsp.worker, arrow goes main -> audio.worker`,
        ),
    );
    assert.equal(proofs.get(arrows[1]).proof, 'not-checked');
    assert.ok(state.findings.some((f) => f.level === 'unknown' && f.what === 'worker_flow/arrow a_to_b_half'));
    assert.equal(proofs.get(arrows[2]).proof, 'fault');
    assert.equal(proofs.get(arrows[3]).proof, 'verified-message');
});

test('checkReport passes resolved WGSL binding groups to checkGpuFlow', async () => {
    const wgslSource = [
        '@group(2) @binding(1) var srcTex: texture_2d<f32>;',
        '@compute @workgroup_size(1)',
        'fn cs_main() {',
        '    _ = textureDimensions(srcTex);',
        '}',
        '',
    ].join('\n');
    const hostRs = [
        'pub fn bind_pass(pass: &mut RenderPass, bg: &BindGroup) {',
        '    pass.set_bind_group(3, bg, &[]);',
        '    let _ = BindGroupEntry { binding: 1 };',
        '}',
        '',
    ].join('\n');
    const files = { 'src/pass.wgsl': wgslSource, 'src/host.rs': hostRs };
    const { parser, parserKey } = loadNagaParser();
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [wgsl({ parser, parserKey })],
    });
    const data = await makeReportBundle(files);
    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        lanes: [
            { id: 'host', anchor: { at: 'head', file: 'src/host.rs', lines: '1' } },
            { id: 'gpu', anchor: { at: 'head', file: 'src/pass.wgsl', lines: '1' } },
        ],
        pictures: [
            {
                id: 'gpu_wire',
                side: 'head',
                boxes: [
                    { id: 'host_box', lane: 'host', anchors: [{ at: 'head', file: 'src/host.rs', lines: '1-4' }] },
                    {
                        id: 'gpu_box',
                        lane: 'gpu',
                        anchors: [{ at: 'head', file: 'src/pass.wgsl', lines: '1-5' }],
                        inputs: [
                            {
                                id: 'src_tex',
                                name: 'srcTex',
                                slot: '@binding(1)',
                                anchor: { at: 'head', file: 'src/pass.wgsl', lines: '1' },
                            },
                        ],
                    },
                ],
                arrows: [
                    {
                        id: 'bind_src',
                        from: 'host_box',
                        to: 'gpu_box',
                        toPort: 'src_tex',
                        kind: 'gpu',
                        anchors: [{ at: 'head', file: 'src/host.rs', lines: '2-3' }],
                    },
                ],
            },
        ],
    };

    const state = checkReport(doc, reportFacts(data), { engines: { head: engine } });
    const pic = state.doc.pictures[0];
    const proof = state.pictures.get(pic).arrowProofs.get(pic.arrows[0]);
    assert.equal(proof.proof, 'fault');
    assert.match(proof.proofDetail, /@group\(3\).*@group\(2\) @binding\(1\)/);
});

test('checkTimings reports declared tracks rather than claiming measured span matches', async () => {
    const data = await makeReportBundle(
        { 'src/main.ts': 'export const ok = 1;\n' },
        undefined,
        {},
        {
            spans: {
                head: {
                    facts: {
                        sourcePath: 'trace.json',
                        minTsUs: 0,
                        threads: [{ pid: 100, tid: 1, name: 'Main' }],
                        spans: [{ pid: 100, tid: 1, name: 'frame', ts: 0, dur: 10 }],
                        instants: [],
                    },
                    checks: {
                        inputs: [{ path: 'trace.json' }],
                        revision: { status: 'matched', actualRevision: REV, expectedRevision: REV },
                        missingInputs: [],
                    },
                    statusLines: [],
                },
            },
        },
    );
    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        timings: {
            tracks: [
                { id: 'main', pid: 100 },
                { id: 'missing', pid: 999 },
            ],
        },
    };

    const state = checkReport(doc, reportFacts(data));
    const timingPass = state.findings.find((f) => f.level === 'pass' && f.what === 'timings');
    assert.ok(timingPass);
    assert.equal(timingPass.message, '2 timing tracks declared');
});

test('checkReport validates file:line references in lane captions, terms, and also summaries', async () => {
    const data = await makeReportBundle(
        { 'src/main.ts': 'export const a = 1;\n', 'src/changed.ts': 'export const c = 1;\n' },
        { 'src/main.ts': 'export const a = 1;\n', 'src/changed.ts': 'export const c = 2;\n' },
    );
    const doc = {
        format: 'archlens-report/1',
        baseRevision: REV,
        headRevision: 'b'.repeat(40),
        fingerprint: data.review.fingerprint,
        lanes: [
            {
                id: 'main_lane',
                caption: 'See src/ghost-lane.ts:4 for setup',
                anchor: { at: 'head', file: 'src/main.ts', lines: '1' },
            },
        ],
        terms: [{ term: 'Foo', text: 'Defined at src/ghost-term.ts:7' }],
        also: { 'src/changed.ts': 'Matches src/ghost-also.ts:9' },
    };

    const state = checkReport(doc, reportFacts(data));
    for (const [what, file] of [
        ['lane main_lane', 'src/ghost-lane.ts'],
        ['term Foo', 'src/ghost-term.ts'],
        ['also src/changed.ts', 'src/ghost-also.ts'],
    ]) {
        assert.ok(
            state.findings.some(
                (f) =>
                    f.level === 'fail' &&
                    f.what === what &&
                    f.message === `caption names ${file}, which exists at neither revision`,
            ),
            `expected caption ref failure for ${what}`,
        );
    }
});
