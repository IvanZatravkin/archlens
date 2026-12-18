const { test } = require('node:test');
const assert = require('node:assert/strict');

const { validateConfig } = require('../dist/core/config');
const { layoutPicture, pictureSvg, PICTURE_FONTS } = require('../dist/report/picture');
const { resolveReport } = require('../dist/report/resolve');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');
const { geometryProblems } = require('./fixtures/picture-geometry.cjs');

const REV = 'a'.repeat(40);

async function makeBundle(files) {
    const snap = { ...snapshotFromText(files, 'Head'), revision: REV };
    return assembleReviewBundle(snap, snap, {
        config: validateConfig({}),
        title: 'Arrow composition test',
    });
}

test('resolveReport composes TS type assignability with call flow and populates arrow panel endpoints', async () => {
    const data = await makeBundle({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'src/types.ts': [
            'export interface BasePayload {',
            '    id: string;',
            '}',
            'export interface RichPayload extends BasePayload {',
            '    priority: number;',
            '}',
            '',
        ].join('\n'),
        'src/consumer.ts': [
            "import type { BasePayload, RichPayload } from './types';",
            '',
            'export interface Dispatcher {',
            '    dispatch(payload: BasePayload): void;',
            '}',
            'export function acceptBase(payload: BasePayload): string {',
            '    return payload.id;',
            '}',
            'export function acceptRich(payload: RichPayload): number {',
            '    return payload.priority;',
            '}',
            '',
        ].join('\n'),
        'src/producer.ts': [
            "import { acceptRich, type Dispatcher } from './consumer';",
            "import type { BasePayload, RichPayload } from './types';",
            '',
            'export function sendViaDispatch(d: Dispatcher, payload: RichPayload): void {',
            '    d.dispatch(payload);',
            '}',
            'export function sendWrongType(payload: BasePayload): number {',
            '    return acceptRich(payload as unknown as RichPayload);',
            '}',
            '',
        ].join('\n'),
    });

    const baseDoc = {
        format: 'archlens-report/1',
        revision: REV,
        title: 'TS wire composition',
        lanes: [{ id: 'cpu', label: 'CPU', anchor: { at: 'head', file: 'src/producer.ts', lines: '1' } }],
        types: {
            BaseType: {
                kind: 'ts',
                label: 'BasePayload',
                anchor: { at: 'head', file: 'src/types.ts', lines: '1-3' },
            },
            RichType: {
                kind: 'ts',
                label: 'RichPayload',
                anchor: { at: 'head', file: 'src/types.ts', lines: '4-6' },
            },
        },
        pictures: [
            {
                id: 'comp',
                side: 'head',
                boxes: [
                    {
                        id: 'producer',
                        lane: 'cpu',
                        row: 0,
                        title: 'Producer',
                        anchors: [{ at: 'head', file: 'src/producer.ts', lines: '4-6' }],
                        outputs: [{ id: 'rich_out', name: 'richPayload', typeRef: 'RichType' }],
                    },
                    {
                        id: 'consumer',
                        lane: 'cpu',
                        row: 1,
                        title: 'Consumer',
                        anchors: [{ at: 'head', file: 'src/consumer.ts', lines: '6-8' }],
                        inputs: [{ id: 'base_in', name: 'basePayload', typeRef: 'BaseType' }],
                    },
                ],
                arrows: [
                    {
                        id: 'dispatch_wire',
                        from: 'producer.rich_out',
                        to: 'consumer.base_in',
                        kind: 'call',
                        anchors: [{ at: 'head', file: 'src/producer.ts', lines: '5', quote: 'd.dispatch(payload)' }],
                    },
                ],
            },
        ],
    };

    const resolved = resolveReport(baseDoc, data);
    assert.equal(resolved.ok, true);
    assert.ok(resolved.model);

    const pic = resolved.model.pictures.find((p) => p.id === 'comp');
    const dispatchWire = pic.elements.find((e) => e.id === 'dispatch_wire');
    assert.equal(dispatchWire.from, 'producer');
    assert.equal(dispatchWire.fromPort, 'rich_out');
    assert.equal(dispatchWire.to, 'consumer');
    assert.equal(dispatchWire.toPort, 'base_in');
    assert.equal(dispatchWire.arrowProof.proof, 'not-checked');
    assert.equal(dispatchWire.arrowProof.reason, 'dispatch');
    assert.match(dispatchWire.arrowProof.proofDetail, /^types match, flow not checked:/);
    assert.equal(dispatchWire.arrowProof.typeCheck.proof, 'verified-ts');
    assert.equal(dispatchWire.arrowProof.typeCheck.outType, 'RichPayload');
    assert.equal(dispatchWire.arrowProof.typeCheck.inType, 'BasePayload');
    assert.equal(dispatchWire.arrowProof.flowCheck.proof, 'not-checked');
    assert.equal(dispatchWire.arrowProof.flowCheck.reason, 'dispatch');

    const warnFindings = resolved.findings.filter((f) => f.level === 'warn' && f.what === 'comp/arrow dispatch_wire');
    assert.ok(warnFindings.some((f) => /^types match, flow not checked:/.test(f.message)));

    const dispatchPanel = resolved.model.panels.find((p) => p.kind === 'arrow' && p.id === dispatchWire.panelId);
    assert.ok(dispatchPanel);
    assert.equal(dispatchPanel.arrowProof.fromEndpoint.boxId, 'producer');
    assert.equal(dispatchPanel.arrowProof.fromEndpoint.boxTitle, 'Producer');
    assert.equal(dispatchPanel.arrowProof.fromEndpoint.port.id, 'rich_out');
    assert.equal(dispatchPanel.arrowProof.toEndpoint.boxId, 'consumer');
    assert.equal(dispatchPanel.arrowProof.toEndpoint.boxTitle, 'Consumer');
    assert.equal(dispatchPanel.arrowProof.toEndpoint.port.id, 'base_in');
    assert.equal(dispatchPanel.arrowProof.typeCheck.proof, 'verified-ts');
    assert.equal(dispatchPanel.arrowProof.typeCheck.outType, 'RichPayload');
    assert.equal(dispatchPanel.arrowProof.typeCheck.inType, 'BasePayload');
    assert.equal(dispatchPanel.arrowProof.flowCheck.proof, 'not-checked');

    // Non-assignable types with a verified call site must fault and still expose both checks on preview.
    const faultDoc = {
        ...baseDoc,
        pictures: [
            {
                id: 'comp',
                side: 'head',
                boxes: [
                    {
                        id: 'producer',
                        lane: 'cpu',
                        row: 0,
                        title: 'Producer',
                        anchors: [{ at: 'head', file: 'src/producer.ts', lines: '4-9' }],
                        outputs: [
                            { id: 'rich_out', name: 'richPayload', typeRef: 'RichType' },
                            { id: 'base_out', name: 'basePayload', typeRef: 'BaseType' },
                        ],
                    },
                    {
                        id: 'consumer',
                        lane: 'cpu',
                        row: 1,
                        title: 'Consumer',
                        anchors: [{ at: 'head', file: 'src/consumer.ts', lines: '6-11' }],
                        inputs: [
                            { id: 'base_in', name: 'basePayload', typeRef: 'BaseType' },
                            { id: 'rich_in', name: 'richPayload', typeRef: 'RichType' },
                        ],
                    },
                ],
                arrows: [
                    ...baseDoc.pictures[0].arrows,
                    {
                        id: 'mismatch_wire',
                        from: 'producer.base_out',
                        to: 'consumer.rich_in',
                        kind: 'call',
                        anchors: [{ at: 'head', file: 'src/producer.ts', lines: '8', quote: 'acceptRich(' }],
                    },
                ],
            },
        ],
    };

    const refused = resolveReport(faultDoc, data);
    assert.equal(refused.ok, false);
    assert.equal(refused.model, undefined);
    const mismatchFails = refused.findings.filter((f) => f.level === 'fail' && f.what === 'comp/arrow mismatch_wire');
    assert.equal(mismatchFails.length, 1);

    const preview = resolveReport(faultDoc, data, { previewOnFault: true });
    assert.equal(preview.ok, false);
    assert.ok(preview.model);
    assert.equal(preview.model.previewFaults, true);

    const previewPic = preview.model.pictures.find((p) => p.id === 'comp');
    const mismatchWire = previewPic.elements.find((e) => e.id === 'mismatch_wire');
    assert.equal(mismatchWire.arrowProof.proof, 'fault');
    assert.equal(mismatchWire.arrowProof.typeCheck.proof, 'fault');
    assert.equal(mismatchWire.arrowProof.typeCheck.outType, 'BasePayload');
    assert.equal(mismatchWire.arrowProof.typeCheck.inType, 'RichPayload');
    assert.equal(mismatchWire.arrowProof.flowCheck.proof, 'verified-ts');

    const mismatchPanel = preview.model.panels.find((p) => p.kind === 'arrow' && p.id === mismatchWire.panelId);
    assert.ok(mismatchPanel);
    assert.equal(mismatchPanel.arrowProof.fromEndpoint.port.id, 'base_out');
    assert.equal(mismatchPanel.arrowProof.toEndpoint.port.id, 'rich_in');
    assert.equal(mismatchPanel.arrowProof.typeCheck.proof, 'fault');
    assert.equal(mismatchPanel.arrowProof.flowCheck.proof, 'verified-ts');
});

test('resolveReport checks frame before GPU wires, masks Rust comments, and validates arrow convert and backward keys', async () => {
    const data = await makeBundle({
        'src/gpu.rs': ['// texture_entry(0, commented_out),', 'texture_entry(1, offsets),', ''].join('\n'),
        'src/emit.wgsl': 'fn fs_emit() {}\n',
        'src/post.wgsl': 'fn fs_post() {}\n',
    });

    const gpuDoc = (slot, extraArrow = {}) => ({
        format: 'archlens-report/1',
        revision: REV,
        title: 'GPU flow composition',
        lanes: [{ id: 'gpu', label: 'GPU', anchor: { at: 'head', file: 'src/gpu.rs', lines: '2' } }],
        pictures: [
            {
                id: 'gpu_flow',
                side: 'head',
                boxes: [
                    {
                        id: 'emitter',
                        lane: 'gpu',
                        row: 0,
                        anchors: [{ at: 'head', file: 'src/emit.wgsl', lines: '1' }],
                        outputs: [{ id: 'warp_out', name: 'warp', type: 'vec4<f32>' }],
                    },
                    {
                        id: 'post',
                        lane: 'gpu',
                        row: 1,
                        anchors: [{ at: 'head', file: 'src/post.wgsl', lines: '1' }],
                        inputs: [{ id: 'bloom_in', name: 'bloom', slot, type: 'texture_2d<f32>' }],
                    },
                ],
                arrows: [
                    {
                        id: 'warp_wire',
                        from: 'emitter.warp_out',
                        to: 'post.bloom_in',
                        kind: 'gpu',
                        convert: 'rgba16f',
                        backward: false,
                        anchors: [{ at: 'head', file: 'src/gpu.rs', lines: '1-2' }],
                        ...extraArrow,
                    },
                ],
            },
        ],
        frame: {
            title: 'GPU frame',
            side: 'head',
            resources: [{ id: 'warp', format: 'Rgba16Float' }],
            steps: [
                {
                    id: 'emit_step',
                    kind: 'render-pass',
                    anchor: { at: 'head', file: 'src/emit.wgsl', lines: '1' },
                    writes: [{ resource: 'warp', mode: 'clear-write' }],
                },
                {
                    id: 'post_step',
                    kind: 'render-pass',
                    anchor: { at: 'head', file: 'src/gpu.rs', lines: '1-2' },
                    reads: [{ resource: 'warp', mode: 'sample', slot: '@group(0) @binding(1)' }],
                },
            ],
        },
    });

    const okRes = resolveReport(gpuDoc('@group(0) @binding(1)'), data);
    assert.equal(okRes.ok, true);
    const wire = okRes.model.pictures[0].elements.find((e) => e.id === 'warp_wire');
    assert.equal(wire.arrowProof.proof, 'authored');
    assert.equal(wire.arrowProof.typeCheck.proof, 'authored');
    assert.equal(wire.arrowProof.typeCheck.convert, 'rgba16f');
    assert.equal(wire.arrowProof.flowCheck.proof, 'syntactic-rust');
    assert.equal(wire.arrowProof.flowCheck.resource, 'warp');
    assert.equal(wire.arrowProof.flowCheck.hostSite, 'src/gpu.rs:2');

    // A mismatched host binding faults via faultFail, so previewOnFault renders it.
    const badSlotPreview = resolveReport(gpuDoc('@group(0) @binding(0)'), data, { previewOnFault: true });
    assert.equal(badSlotPreview.ok, false);
    assert.ok(badSlotPreview.model);
    assert.equal(badSlotPreview.model.previewFaults, true);
    const badWire = badSlotPreview.model.pictures[0].elements.find((e) => e.id === 'warp_wire');
    assert.equal(badWire.arrowProof.proof, 'fault');
    assert.equal(badWire.arrowProof.flowCheck.proof, 'fault');

    // Non-boolean backward and disallowed resource key fail structurally and refuse preview.
    const badBackward = resolveReport(gpuDoc('@group(0) @binding(1)', { backward: 'yes' }), data, {
        previewOnFault: true,
    });
    assert.equal(badBackward.ok, false);
    assert.equal(badBackward.model, undefined);

    const badResource = resolveReport(gpuDoc('@group(0) @binding(1)', { resource: 'warp' }), data, {
        previewOnFault: true,
    });
    assert.equal(badResource.ok, false);
    assert.equal(badResource.model, undefined);
});

test('resolveReport runs checkGpuFlow for half-addressed gpu arrows and populates backward feedback on input port panels', async () => {
    const data = await makeBundle({
        'src/gpu.rs': ['// texture_entry(0, commented_out),', 'texture_entry(1, offsets),', ''].join('\n'),
        'src/emit.wgsl': 'fn fs_emit() {}\n',
        'src/post.wgsl': 'fn fs_post() {}\n',
    });

    const halfToDoc = (slot) => ({
        format: 'archlens-report/1',
        revision: REV,
        title: 'Half-addressed GPU flow',
        lanes: [{ id: 'gpu', label: 'GPU', anchor: { at: 'head', file: 'src/gpu.rs', lines: '2' } }],
        pictures: [
            {
                id: 'gpu_half',
                side: 'head',
                boxes: [
                    {
                        id: 'producer',
                        lane: 'gpu',
                        row: 0,
                        anchors: [{ at: 'head', file: 'src/emit.wgsl', lines: '1' }],
                    },
                    {
                        id: 'consumer',
                        lane: 'gpu',
                        row: 1,
                        anchors: [{ at: 'head', file: 'src/post.wgsl', lines: '1' }],
                        inputs: [{ id: 'bloom-in', name: 'bloom', slot, type: 'texture_2d<f32>' }],
                    },
                ],
                arrows: [
                    {
                        id: 'half_wire',
                        from: 'producer',
                        to: 'consumer.bloom-in',
                        kind: 'gpu',
                        anchors: [{ at: 'head', file: 'src/gpu.rs', lines: '1-2' }],
                    },
                ],
            },
        ],
    });

    const validHalf = resolveReport(halfToDoc('@group(0) @binding(1)'), data);
    assert.equal(validHalf.ok, true);
    const validWire = validHalf.model.pictures[0].elements.find((e) => e.id === 'half_wire');
    assert.equal(validWire.arrowProof.proof, 'not-checked');
    assert.equal(validWire.arrowProof.reason, 'no-frame-identity');
    assert.equal(
        validWire.arrowProof.proofDetail,
        'consumer slot bound at src/gpu.rs:2; producer output port not named',
    );
    assert.equal(validWire.arrowProof.typeCheck, undefined);
    assert.equal(validWire.arrowProof.flowCheck.proof, 'not-checked');
    assert.equal(validWire.arrowProof.flowCheck.reason, 'no-frame-identity');
    assert.equal(validWire.arrowProof.flowCheck.hostSite, 'src/gpu.rs:2');
    assert.ok(
        validHalf.findings.some(
            (f) =>
                f.level === 'warn' &&
                f.what === 'gpu_half/arrow half_wire' &&
                f.message === 'consumer slot bound at src/gpu.rs:2; producer output port not named',
        ),
    );

    const faultHalfRefused = resolveReport(halfToDoc('@group(0) @binding(0)'), data);
    assert.equal(faultHalfRefused.ok, false);
    assert.equal(faultHalfRefused.model, undefined);

    const faultHalfPreview = resolveReport(halfToDoc('@group(0) @binding(0)'), data, { previewOnFault: true });
    assert.equal(faultHalfPreview.ok, false);
    assert.ok(faultHalfPreview.model);
    const faultWire = faultHalfPreview.model.pictures[0].elements.find((e) => e.id === 'half_wire');
    assert.equal(faultWire.arrowProof.proof, 'fault');
    assert.equal(faultWire.arrowProof.flowCheck.proof, 'fault');
    assert.equal(faultWire.arrowProof.flowCheck.hostSite, 'src/gpu.rs:2');

    const halfFromDoc = {
        format: 'archlens-report/1',
        revision: REV,
        title: 'Output-only GPU arrow',
        lanes: [{ id: 'gpu', label: 'GPU', anchor: { at: 'head', file: 'src/gpu.rs', lines: '2' } }],
        pictures: [
            {
                id: 'gpu_out_only',
                side: 'head',
                boxes: [
                    {
                        id: 'producer',
                        lane: 'gpu',
                        row: 0,
                        anchors: [{ at: 'head', file: 'src/emit.wgsl', lines: '1' }],
                        outputs: [{ id: 'warp-out', name: 'warp', type: 'vec4<f32>' }],
                    },
                    {
                        id: 'consumer',
                        lane: 'gpu',
                        row: 1,
                        anchors: [{ at: 'head', file: 'src/post.wgsl', lines: '1' }],
                    },
                ],
                arrows: [
                    {
                        id: 'out_only_wire',
                        from: 'producer.warp-out',
                        to: 'consumer',
                        kind: 'gpu',
                        backward: true,
                        anchors: [{ at: 'head', file: 'src/gpu.rs', lines: '1-2' }],
                    },
                ],
            },
        ],
    };
    const outOnlyRes = resolveReport(halfFromDoc, data);
    assert.equal(outOnlyRes.ok, true);
    const outOnlyWire = outOnlyRes.model.pictures[0].elements.find((e) => e.id === 'out_only_wire');
    assert.equal(outOnlyWire.arrowProof.proof, 'not-checked');
    assert.equal(outOnlyWire.arrowProof.reason, 'no-consumer-slot');
    assert.equal(outOnlyWire.arrowProof.proofDetail, 'consumer input port not named');
    const outOnlyGeometry = await layoutPicture(outOnlyRes.model, outOnlyRes.model.pictures[0]);
    assert.deepEqual(geometryProblems(outOnlyGeometry, PICTURE_FONTS), []);

    // Backward gpu arrow attaches feedbackItems and arrow anchors onto the target input port panel.
    const backwardDoc = {
        format: 'archlens-report/1',
        revision: REV,
        title: 'Backward GPU feedback',
        lanes: [{ id: 'gpu', label: 'GPU', anchor: { at: 'head', file: 'src/gpu.rs', lines: '2' } }],
        pictures: [
            {
                id: 'fb_pic',
                side: 'head',
                boxes: [
                    {
                        id: 'emitter',
                        lane: 'gpu',
                        row: 0,
                        title: 'Emitter',
                        anchors: [{ at: 'head', file: 'src/emit.wgsl', lines: '1' }],
                        inputs: [
                            {
                                id: 'prev-in',
                                name: 'prev',
                                slot: '@group(0) @binding(1)',
                                type: 'texture_2d<f32>',
                                anchors: [{ at: 'head', file: 'src/emit.wgsl', lines: '1' }],
                            },
                        ],
                        outputs: [{ id: 'current-out', name: 'current', type: 'vec4<f32>' }],
                    },
                    {
                        id: 'post',
                        lane: 'gpu',
                        row: 1,
                        title: 'ScreenSpaceTemporalHistoryResolve',
                        anchors: [{ at: 'head', file: 'src/post.wgsl', lines: '1' }],
                        inputs: [{ id: 'current-in', name: 'current', type: 'texture_2d<f32>' }],
                        outputs: [{ id: 'hist-out', name: 'hist', type: 'vec4<f32>' }],
                    },
                ],
                arrows: [
                    {
                        id: 'back_wire',
                        from: 'post.hist-out',
                        to: 'emitter.prev-in',
                        kind: 'gpu',
                        label: 'temporal history',
                        anchors: [{ at: 'head', file: 'src/gpu.rs', lines: '1-2' }],
                    },
                    {
                        id: 'back_wire_2',
                        from: 'post.hist-out',
                        to: 'emitter.prev-in',
                        kind: 'gpu',
                        label: 'alternate temporal history',
                        anchors: [{ at: 'head', file: 'src/gpu.rs', lines: '1-2' }],
                    },
                    {
                        id: 'back_wire_3',
                        from: 'post.hist-out',
                        to: 'emitter.prev-in',
                        kind: 'gpu',
                        label: 'cached temporal history',
                        anchors: [{ at: 'head', file: 'src/gpu.rs', lines: '1-2' }],
                    },
                    { id: 'forward_wire', from: 'emitter.current-out', to: 'post.current-in', kind: 'gpu' },
                ],
            },
        ],
    };
    const fbRes = resolveReport(backwardDoc, data);
    assert.equal(fbRes.ok, true);
    const emitterBox = fbRes.model.pictures[0].elements.find((e) => e.id === 'emitter');
    const prevPort = emitterBox.inputs.find((p) => p.id === 'prev-in');
    assert.deepEqual(
        prevPort.feedback.map(({ arrowId }) => arrowId),
        ['back_wire', 'back_wire_2', 'back_wire_3'],
    );

    const prevPortPanel = fbRes.model.panels.find((p) => p.kind === 'port' && p.id === prevPort.panelId);
    assert.ok(prevPortPanel);
    assert.equal(prevPortPanel.feedbackItems.length, 3);
    assert.equal(prevPortPanel.feedbackItems[0].arrowId, 'back_wire');
    assert.equal(prevPortPanel.feedbackItems[0].panelId, 'fb_pic-back_wire');
    assert.equal(prevPortPanel.feedbackItems[0].label, '↺ ScreenSpaceTemporalHistoryResolve, temporal history');
    assert.equal(prevPortPanel.feedbackItems[0].proof, 'not-checked');
    assert.equal(prevPortPanel.feedbackItems[0].flowCheck.reason, 'no-frame-identity');
    assert.ok(prevPortPanel.code.some((c) => c.file === 'src/emit.wgsl'));
    assert.ok(prevPortPanel.code.some((c) => c.file === 'src/gpu.rs'));
    assert.ok(prevPortPanel.explore.some((x) => x.snippet.file === 'src/gpu.rs'));

    const geometry = await layoutPicture(fbRes.model, fbRes.model.pictures[0]);
    assert.deepEqual(geometryProblems(geometry, PICTURE_FONTS), []);
    const svg = pictureSvg(geometry);
    assert.match(svg, />↺ ScreenSpaceTemporalHistoryResolve, temporal history \(not checked\)<\/text>/);
    assert.match(svg, />↺ ScreenSpaceTemporalHistoryResolve, alternate temporal history \(not checked\)<\/text>/);
    assert.match(svg, />↺ ScreenSpaceTemporalHistoryResolve, cached temporal history \(not checked\)<\/text>/);
    const forward = svg.match(/data-wire-id="forward_wire"[^]*?<\/g>/)?.[0] ?? '';
    assert.match(forward, /class="t-badge pill-t proof-unchecked"[^>]*>not checked<\/text>/);

    const broken = structuredClone(geometry);
    const feedbackChip = broken.boxes.find((b) => b.element.id === 'emitter').ports[0].sourceTagRects[0];
    feedbackChip.text = '↺ ScreenSpaceTemporalHistoryResolve, temporal history';
    assert.ok(
        geometryProblems(broken, PICTURE_FONTS).some((p) => p.includes('back_wire') && p.includes('not checked')),
    );

    const missingInput = structuredClone(backwardDoc);
    missingInput.pictures[0].arrows[0].to = 'emitter.nonexistent';
    const preview = resolveReport(missingInput, data, { previewOnFault: true });
    assert.equal(preview.ok, false);
    const faultGeometry = await layoutPicture(preview.model, preview.model.pictures[0]);
    assert.deepEqual(geometryProblems(faultGeometry, PICTURE_FONTS), []);
    const fault = pictureSvg(faultGeometry).match(/data-wire-id="back_wire"[^]*?<\/g>/)?.[0] ?? '';
    assert.match(fault, /class="t-badge pill-t proof-fault"[^>]*>fault<\/text>/);
});

test('typed port render and channel wires compose type proof with their own flow evidence', async () => {
    const data = await makeBundle({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx' } }),
        'src/types.ts': [
            'export interface BasePayload { id: string; }',
            'export interface RichPayload extends BasePayload { priority: number; }',
        ].join('\n'),
        'src/page.tsx': [
            "import type { RichPayload } from './types';",
            "import { Card } from './card';",
            'export function Page(payload: RichPayload) {',
            '    return <Card id={payload.id} />;',
            '}',
        ].join('\n'),
        'src/card.tsx': [
            "import type { BasePayload } from './types';",
            'export function Card(payload: BasePayload) { return <div>{payload.id}</div>; }',
        ].join('\n'),
        'src/send.ts': [
            "import type { RichPayload } from './types';",
            'export function publish(ws: any, payload: RichPayload): void {',
            "    ws.send({ type: 'ping', payload });",
            '}',
        ].join('\n'),
        'src/receive.ts': [
            "import type { BasePayload } from './types';",
            'export function listen(bus: any, handle: (payload: BasePayload) => void): void {',
            "    bus.on('ping', handle);",
            '}',
        ].join('\n'),
    });
    const at = (file, lines) => ({ at: 'head', file, lines });
    const box = (id, row, file, lines, ports) => ({
        id,
        lane: 'cpu',
        row,
        title: id,
        anchors: [at(file, lines)],
        ...ports,
    });
    const output = { outputs: [{ id: 'out', name: 'payload', typeRef: 'RichType' }] };
    const input = { inputs: [{ id: 'in', name: 'payload', typeRef: 'BaseType' }] };
    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        title: 'Render and channel wires',
        lanes: [{ id: 'cpu', label: 'CPU', anchor: at('src/page.tsx', '1') }],
        types: {
            BaseType: { kind: 'ts', label: 'BasePayload', anchor: at('src/types.ts', '1') },
            RichType: { kind: 'ts', label: 'RichPayload', anchor: at('src/types.ts', '2') },
        },
        pictures: [
            {
                id: 'comp',
                side: 'head',
                boxes: [
                    box('page', 0, 'src/page.tsx', '3-5', output),
                    box('card', 1, 'src/card.tsx', '2', input),
                    box('sender', 2, 'src/send.ts', '2-4', output),
                    box('receiver', 3, 'src/receive.ts', '2-4', input),
                ],
                arrows: [
                    {
                        id: 'render_wire',
                        from: 'page.out',
                        to: 'card.in',
                        kind: 'render',
                        anchors: [at('src/page.tsx', '4')],
                    },
                    {
                        id: 'channel_wire',
                        from: 'sender.out',
                        to: 'receiver.in',
                        kind: 'channel',
                        channel: 'bus',
                        anchors: [at('src/send.ts', '3'), at('src/receive.ts', '3')],
                    },
                ],
            },
        ],
    };
    const bus = {
        id: 'bus',
        send: { scope: ['src/**'], call: 'send', keyArg: 0, keyProp: 'type' },
        receive: { scope: ['src/**'], call: 'on', keyArg: 0 },
    };

    const resolved = resolveReport(doc, data, { channels: [bus] });
    assert.equal(resolved.ok, true);
    const elements = resolved.model.pictures.find((p) => p.id === 'comp').elements;

    const render = elements.find((e) => e.id === 'render_wire').arrowProof;
    assert.equal(render.typeCheck.proof, 'verified-ts');
    assert.equal(render.flowCheck.proof, 'verified-ts');
    assert.equal(render.proof, 'verified-ts');

    const channel = elements.find((e) => e.id === 'channel_wire').arrowProof;
    assert.equal(channel.typeCheck.proof, 'verified-ts');
    assert.equal(channel.flowCheck.proof, 'not-checked');
    assert.equal(channel.proof, 'not-checked');
    assert.deepEqual(channel.corroboration.keys, ['ping']);
});
