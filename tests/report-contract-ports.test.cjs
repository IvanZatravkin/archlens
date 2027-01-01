const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { validateConfig } = require('../dist/core/config');
const {
    nagaAccessToFrameModes,
    normalizePortId,
    parseSignatureArity,
    parseWgslSlot,
} = require('../dist/report/contract-proof');
const { reportFacts } = require('../dist/report/facts');
const { renderReportPages } = require('../dist/report/html');
const { PROOF_DISPLAY } = require('../dist/report/model');
const { checkReportContracts } = require('../dist/report/port-check');
const { renderReportTextWithLedger, verifyEmittedReportLedger } = require('../dist/report/text');
const { elideParamNames, normalizeTypeDefForComparison, typesMatchSemantically } = require('../dist/report/port-types');
const { resolveReport } = require('../dist/report/resolve');
const { checkTsAssignability } = require('../dist/report/ts-assignability');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');
const { getRustParser } = require('../dist/rust/modules');
const { openEngine, rust, typescript, wgsl } = require('arch-engine/engine');
const { createSnapshot } = require('arch-engine/snapshot');
const { createNagaOnlyWgslParser } = require('arch-engine/wgsl');

const REV = 'a'.repeat(40);

async function makeBundle(baseFiles, headFiles = baseFiles, config = {}) {
    const baseSnap = { ...snapshotFromText({ 'tsconfig.json': '{}', ...baseFiles }, 'Base'), revision: REV };
    const headSnap =
        headFiles === baseFiles
            ? baseSnap
            : { ...snapshotFromText({ 'tsconfig.json': '{}', ...headFiles }, 'Head'), revision: 'b'.repeat(40) };
    return assembleReviewBundle(baseSnap, headSnap, {
        config: validateConfig(config),
        title: 'Contract ports test',
    });
}

test('contract symbol anchors use their declared file when TypeScript twins exist', async () => {
    const data = await makeBundle({
        'src/selected.ts': 'export interface Payload { selected: true; }\n',
        'src/other.ts': 'export interface Payload { other: true; }\n',
    });
    const type = {
        kind: 'authored',
        label: 'Payload',
        anchor: { at: 'head', file: 'src/selected.ts', symbol: 'Payload' },
    };
    const doc = { format: 'archlens-report/1', types: { Payload: type } };
    const out = checkReportContracts(doc, reportFacts(data));

    assert.deepEqual(
        out.anchors.get(type).map((anchor) => anchor.file),
        ['src/selected.ts'],
    );
});

function loadNagaParser() {
    const wgslEntry = require.resolve('arch-engine/wgsl');
    const wasm = fs.readFileSync(path.join(path.dirname(wgslEntry), 'naga_bridge.wasm'));
    const parserKey = `naga-ir-30.0.2:${crypto.createHash('sha256').update(wasm).digest('hex')}`;
    return { parser: createNagaOnlyWgslParser(wasm, parserKey), parserKey };
}

test('contract-proof helpers parse port IDs, WGSL slots, multi-language arities, and Naga access modes', () => {
    assert.equal(PROOF_DISPLAY['verified-ts'].pillClass, 'proof-verified');
    assert.equal(PROOF_DISPLAY['ir-wgsl'].label, 'Naga IR 30.0.2');

    assert.equal(normalizePortId({ id: 'custom_id', name: 'Ignored Name' }), 'custom_id');
    assert.equal(normalizePortId({ name: 'Audio Frame Out' }), 'audio-frame-out');
    assert.equal(normalizePortId({ id: '  ', name: '@group(0) @binding(1)' }), 'group-0-binding-1');

    assert.deepEqual(parseWgslSlot('@group(1) @binding(2)'), { group: 1, binding: 2 });
    assert.deepEqual(parseWgslSlot('@compute @workgroup_size(64) @group(0) @binding(0)'), {
        group: 0,
        binding: 0,
        stage: 'compute',
    });
    assert.deepEqual(parseWgslSlot('@fragment'), { stage: 'fragment' });

    assert.deepEqual(parseSignatureArity('(a: T, b?: U, ...rest: V[]) => R'), { min: 1, max: Infinity });
    assert.deepEqual(parseSignatureArity('function foo(a: T, b: U = 1): R'), { min: 1, max: 2 });
    assert.deepEqual(
        parseSignatureArity(
            'export async function bar<T extends (x: number) => void>(a: Map<string, [T, (y: number, z: boolean) => void]>, b?: string): Promise<void>',
        ),
        { min: 1, max: 2 },
    );
    assert.deepEqual(parseSignatureArity('fn foo(a: vec3<f32>, b: u32) -> f32'), { min: 2, max: 2 });
    assert.deepEqual(
        parseSignatureArity('@compute @workgroup_size(64, 1, 1) fn main(@builtin(global_invocation_id) id: vec3<u32>)'),
        { min: 1, max: 1 },
    );
    assert.deepEqual(parseSignatureArity('fn foo(&self, a: i32, b: u32) -> usize'), { min: 2, max: 2 });
    assert.deepEqual(parseSignatureArity('pub fn bar(&mut self, x: T)'), { min: 1, max: 1 });
    assert.deepEqual(parseSignatureArity("pub fn baz<'a, 'b>(&'a mut self, x: &'b str) -> usize"), { min: 1, max: 1 });
    assert.deepEqual(parseSignatureArity('(self) -> usize'), { min: 0, max: 0 });
    assert.equal(parseSignatureArity('vec3<f32>'), undefined);
    assert.equal(parseSignatureArity('(string | number)'), undefined);
    assert.equal(parseSignatureArity('{ a: number; b: string }'), undefined);

    const sampled = nagaAccessToFrameModes('sampled-texture', null);
    assert.deepEqual(sampled.compatible, ['sample', 'blit-read']);
    assert.equal(sampled.contradicts('sample'), false);
    assert.equal(sampled.contradicts('blit-read'), false);
    assert.equal(sampled.contradicts('storage-write'), true);
    assert.equal(sampled.contradicts('clear-write'), true);
    assert.equal(sampled.contradicts('cpu-upload'), true);

    const uniform = nagaAccessToFrameModes('uniform-buffer', null);
    assert.deepEqual(uniform.compatible, ['sample']);
    assert.equal(uniform.contradicts('storage-write'), true);

    const storageLoad = nagaAccessToFrameModes('storage-buffer', 'load');
    assert.deepEqual(storageLoad.compatible, ['storage-read', 'sample']);
    assert.equal(storageLoad.contradicts('storage-write'), true);

    const storageStore = nagaAccessToFrameModes('storage-texture', 'store');
    assert.deepEqual(storageStore.compatible, ['storage-write']);
    assert.equal(storageStore.contradicts('storage-read'), true);
    assert.equal(storageStore.contradicts('storage-write'), false);
    assert.equal(storageStore.contradicts('blit-read'), false);

    const storageRw = nagaAccessToFrameModes('storage-buffer', 'load_store');
    assert.deepEqual(storageRw.compatible, ['storage-read', 'storage-write']);
    assert.equal(storageRw.contradicts('storage-read'), false);
    assert.equal(storageRw.contradicts('storage-write'), false);
});

test('TS exports and signatures verify unchanged nodes, downgrade null exports to not-checked, and never fault on type text', async () => {
    const data = await makeBundle({
        'src/dsp.ts': [
            'export type Gain = number;',
            'export function mixBlock(samples: readonly number[], gain: Gain = 1): number {',
            '    return samples.length * gain;',
            '}',
            '',
        ].join('\n'),
    });
    // Simulate an unavailable export signature (`null`) on a valid export without modifying core files.
    const dspFile = data.review.files.find((fd) => fd.path === 'src/dsp.ts');
    assert.ok(dspFile);
    dspFile.after.exports.opaqueThing = null;

    const facts = reportFacts(data);
    const exactSig = dspFile.after.exports.mixBlock;
    assert.ok(typeof exactSig === 'string' && exactSig.length > 0);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        pictures: [
            {
                id: 'mod',
                side: 'head',
                boxes: [
                    {
                        id: 'dsp',
                        title: 'DSP',
                        anchors: [{ at: 'head', file: 'src/dsp.ts', lines: '1-4' }],
                        outputs: [
                            { id: 'exact', name: 'mixBlock', type: exactSig },
                            { id: 'aliased', name: 'mixBlock', type: '(samples: Float32Array, gain?: Gain) => number' },
                            { id: 'null_sig', name: 'opaqueThing', type: 'OpaqueHandle' },
                        ],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts);
    const ports = out.boxPorts.get(doc.pictures[0].boxes[0]);
    assert.ok(ports);

    const exactPort = ports.outputs.find((p) => p.id === 'exact');
    assert.equal(exactPort.proof, 'verified-ts');
    assert.equal(exactPort.displayType, exactSig);

    // Differing authored type text with matching arity MUST be `not-checked` + expose both texts, NEVER `fault`.
    const aliasedPort = ports.outputs.find((p) => p.id === 'aliased');
    assert.equal(aliasedPort.proof, 'not-checked');
    assert.equal(aliasedPort.authoredType, '(samples: Float32Array, gain?: Gain) => number');
    assert.equal(aliasedPort.derivedType, exactSig);
    assert.equal(aliasedPort.displayType, exactSig);
    assert.match(aliasedPort.proofDetail, /authored type text differs from derived signature; both shown/);

    // `exports[name] === null` MUST be `not-checked`, NEVER `fault`.
    const nullPort = ports.outputs.find((p) => p.id === 'null_sig');
    assert.equal(nullPort.proof, 'not-checked');
    assert.equal(out.findings.filter((f) => f.level === 'fail').length, 0);
});

test('TS wrong export, wrong arity, and wrong symbol name emit fault', async () => {
    const data = await makeBundle({
        'src/dsp.ts': [
            'export function mixBlock(samples: readonly number[], gain: number): number {',
            '    return samples.length * gain;',
            '}',
            '',
        ].join('\n'),
    });
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        pictures: [
            {
                id: 'bad',
                side: 'head',
                boxes: [
                    {
                        id: 'dsp',
                        anchors: [{ at: 'head', file: 'src/dsp.ts', lines: '1-3' }],
                        inputs: [
                            {
                                id: 'wrong_sym',
                                name: 'otherName',
                                type: '(samples: readonly number[], gain: number) => number',
                                anchor: { at: 'head', symbol: 'src/dsp.ts#function:mixBlock' },
                            },
                        ],
                        outputs: [
                            { id: 'missing_exp', name: 'doesNotExist' },
                            { id: 'wrong_arity', name: 'mixBlock', type: '(samples: readonly number[]) => number' },
                        ],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts);
    const ports = out.boxPorts.get(doc.pictures[0].boxes[0]);
    assert.equal(ports.inputs[0].proof, 'fault');
    assert.equal(ports.outputs.find((p) => p.id === 'missing_exp').proof, 'fault');
    assert.equal(ports.outputs.find((p) => p.id === 'wrong_arity').proof, 'fault');
    assert.equal(out.findings.filter((f) => f.level === 'fail').length, 3);
});

test('Worker mN payload/transfer verifies to verified-message and mismatches emit fault', async () => {
    const data = await makeBundle(
        {
            'src/main.ts': [
                'export function startAudio() {',
                "    const dsp = new Worker(new URL('./dsp.worker.ts', import.meta.url));",
                '    const out = new Float32Array(128);',
                '    dsp.postMessage(out, [out.buffer]);',
                '    const second = new Float32Array(64);',
                '    dsp.postMessage(second, [second.buffer]);',
                '}',
                'startAudio();',
                '',
            ].join('\n'),
            'src/dsp.worker.ts': 'self.onmessage = (event) => { void event.data; };\n',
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
    assert.equal(facts.side.head.messages.length, 2);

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
            { id: 'main_lane', context: 'main' },
            { id: 'worker_lane', context: 'dsp.worker' },
        ],
        pictures: [
            {
                id: 'worker_flow',
                side: 'head',
                boxes: [
                    {
                        id: 'main_box',
                        lane: 'main_lane',
                        outputs: [
                            { id: 'ok_msg', name: 'audioOut', message: 'm1', type: 'Float32Array' },
                            { id: 'conflict_out', name: 'otherAudio', message: 'm1', typeRef: 'Payload' },
                            { id: 'half_out', name: 'halfAudio', message: 'm1', typeRef: 'Payload' },
                            { id: 'missing_msg', name: 'badMsg', message: 'm9' },
                            { id: 'clone_claim', name: 'wrongKind', message: 'm1', type: 'structured-clone payload' },
                        ],
                    },
                    {
                        id: 'worker_box',
                        lane: 'worker_lane',
                        inputs: [
                            { id: 'ok_in', name: 'audioIn', message: 'm1' },
                            { id: 'conflict_in', name: 'otherAudio', message: 'm2', typeRef: 'Payload' },
                            { id: 'half_in', name: 'halfAudio', typeRef: 'Payload' },
                        ],
                    },
                    {
                        id: 'wrong_ctx_box',
                        lane: 'worker_lane',
                        outputs: [{ id: 'ctx_mismatch', name: 'wrongSide', message: 'm1' }],
                    },
                ],
                arrows: [
                    {
                        id: 'ok_wire',
                        from: 'main_box',
                        to: 'worker_box',
                        fromPort: 'ok_msg',
                        toPort: 'ok_in',
                        kind: 'transfer',
                    },
                    {
                        id: 'conflicting_wire',
                        from: 'main_box',
                        to: 'worker_box',
                        fromPort: 'conflict_out',
                        toPort: 'conflict_in',
                        kind: 'transfer',
                    },
                    {
                        id: 'half_wire',
                        from: 'main_box',
                        to: 'worker_box',
                        fromPort: 'half_out',
                        toPort: 'half_in',
                        kind: 'transfer',
                    },
                    {
                        id: 'missing_endpoint',
                        from: 'main_box',
                        to: 'worker_box',
                        fromPort: 'half_out',
                        kind: 'transfer',
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts);
    const mainPorts = out.boxPorts.get(doc.pictures[0].boxes[0]);
    const workerPorts = out.boxPorts.get(doc.pictures[0].boxes[1]);
    const wrongCtxPorts = out.boxPorts.get(doc.pictures[0].boxes[2]);

    assert.equal(mainPorts.outputs.find((p) => p.id === 'ok_msg').proof, 'verified-message');
    assert.equal(workerPorts.inputs[0].proof, 'verified-message');
    assert.equal(out.types.find((type) => type.id === 'Payload').proof, 'verified-ts');
    assert.equal(mainPorts.outputs.find((p) => p.id === 'half_out').proof, 'verified-message');
    // The worker's `onmessage` names no `Payload`: the type exists, what the box takes is not checked.
    assert.equal(workerPorts.inputs.find((p) => p.id === 'half_in').proof, 'not-checked');
    assert.equal(out.arrowWiring.get(doc.pictures[0].arrows[0]).messageId, 'm1');
    assert.equal(out.arrowWiring.get(doc.pictures[0].arrows[1]).proof, 'fault');
    assert.match(
        out.arrowWiring.get(doc.pictures[0].arrows[1]).proofDetail,
        /output port message "m1" contradicts input port message "m2"/,
    );
    assert.equal(out.arrowWiring.get(doc.pictures[0].arrows[2]).messageId, 'm1');
    assert.equal(out.arrowWiring.get(doc.pictures[0].arrows[2]).proof, 'not-checked');
    assert.equal(out.arrowWiring.get(doc.pictures[0].arrows[2]).typeCheck.proof, 'not-checked');
    assert.equal(out.arrowWiring.get(doc.pictures[0].arrows[3]).messageId, 'm1');
    assert.equal(out.arrowWiring.get(doc.pictures[0].arrows[3]).proof, 'not-checked');
    assert.equal(mainPorts.outputs.find((p) => p.id === 'missing_msg').proof, 'fault');
    assert.equal(mainPorts.outputs.find((p) => p.id === 'clone_claim').proof, 'fault');
    assert.equal(wrongCtxPorts.outputs[0].proof, 'fault');
});

test('WGSL bindings, stage, doc.types structs via Naga IR verify to ir-wgsl and write-to-readonly emits fault', async () => {
    const wgslSource = [
        'struct Camera {',
        '    viewProj: mat4x4<f32>,',
        '};',
        '@group(0) @binding(0) var<uniform> camera: Camera;',
        '@group(0) @binding(1) var sceneTex: texture_2d<f32>;',
        '@group(0) @binding(2) var<storage, read_write> accum: array<f32>;',
        '@compute @workgroup_size(64)',
        'fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {',
        '    let c = camera.viewProj[0][0];',
        '    let t = textureDimensions(sceneTex);',
        '    accum[gid.x] = c + f32(t.x);',
        '}',
        '',
    ].join('\n');

    const files = { 'src/pass.wgsl': wgslSource };
    const { parser, parserKey } = loadNagaParser();
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [wgsl({ parser, parserKey })],
    });
    const data = await makeBundle(files);
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            Camera: {
                kind: 'wgsl',
                label: 'Camera',
                definition: 'struct Camera { viewProj: mat4x4<f32>; }',
                anchor: { at: 'head', file: 'src/pass.wgsl', lines: '1-3' },
            },
            CameraAlias: {
                kind: 'wgsl',
                label: 'Camera',
                definition: 'CameraMatrix4x4',
                anchor: { at: 'head', file: 'src/pass.wgsl', lines: '1-3' },
            },
        },
        pictures: [
            {
                id: 'gpu',
                side: 'head',
                boxes: [
                    {
                        id: 'compute_pass',
                        anchors: [{ at: 'head', file: 'src/pass.wgsl', lines: '1-12' }],
                        inputs: [
                            { id: 'cam_ok', name: 'camera', slot: '@group(0) @binding(0)', mode: 'sample' },
                            {
                                id: 'cam_unsupported',
                                name: 'camera',
                                slot: '@group(0) @binding(0)',
                                mode: 'storage-read',
                            },
                            { id: 'partial_slot', name: 'sceneTex', slot: '@binding(1)' },
                            {
                                id: 'tex_ro_write',
                                name: 'sceneTex',
                                slot: '@group(0) @binding(1)',
                                mode: 'storage-write',
                            },
                            { id: 'bad_slot', name: 'missing', slot: '@group(2) @binding(9)', mode: 'sample' },
                        ],
                        outputs: [
                            { id: 'accum_ok', name: 'accum', slot: '@group(0) @binding(2)', mode: 'storage-write' },
                            { id: 'entry_ok', name: 'cs_main', slot: '@compute' },
                            { id: 'bad_stage', name: 'cs_main', slot: '@fragment' },
                        ],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts, { engines: { head: engine } });
    const camType = out.types.find((t) => t.id === 'Camera');
    assert.equal(camType.proof, 'ir-wgsl');
    const camAlias = out.types.find((t) => t.id === 'CameraAlias');
    assert.equal(camAlias.proof, 'not-checked');
    assert.equal(camAlias.authoredDefinition, 'CameraMatrix4x4');

    const ports = out.boxPorts.get(doc.pictures[0].boxes[0]);
    assert.equal(ports.inputs.find((p) => p.id === 'cam_ok').proof, 'ir-wgsl');
    assert.equal(ports.inputs.find((p) => p.id === 'cam_unsupported').proof, 'not-checked');
    assert.deepEqual(out.resolvedSlots.get(ports.inputs.find((p) => p.id === 'partial_slot')), {
        group: 0,
        binding: 1,
    });
    assert.equal(ports.inputs.find((p) => p.id === 'tex_ro_write').proof, 'fault');
    assert.equal(ports.inputs.find((p) => p.id === 'bad_slot').proof, 'fault');
    assert.equal(ports.outputs.find((p) => p.id === 'accum_ok').proof, 'ir-wgsl');
    assert.equal(ports.outputs.find((p) => p.id === 'entry_ok').proof, 'ir-wgsl');
    assert.equal(ports.outputs.find((p) => p.id === 'bad_stage').proof, 'fault');

    const frameResult = resolveReport(
        {
            format: 'archlens-report/1',
            revision: REV,
            frame: {
                resources: [{ id: 'camera', seeded: true }],
                steps: [
                    {
                        id: 'draw',
                        kind: 'render-pass',
                        anchors: [{ at: 'head', file: 'src/pass.wgsl', lines: '7-12' }],
                        reads: [
                            {
                                resource: 'camera',
                                mode: 'storage-read',
                                slot: '@group(0) @binding(0)',
                                anchor: { at: 'head', file: 'src/pass.wgsl', lines: '4' },
                            },
                        ],
                    },
                ],
            },
        },
        data,
        { engines: { head: engine } },
    );
    assert.equal(frameResult.ok, true);
    assert.equal(frameResult.model.frame.steps[0].reads[0].proof, 'authored');
    assert.match(frameResult.model.frame.steps[0].reads[0].proofDetail, /unsupported by Naga/);
});

test('Rust type and port proofs stay unchecked when the anchored file has a parse error', async () => {
    const file = 'crates/dsp/src/lib.rs';
    const source = 'pub fn valid(samples: &[f32]) -> usize { samples.len() }\npub fn broken( {\n';
    const files = { [file]: source };
    const rustParser = await getRustParser();
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [rust({ parser: rustParser })],
    });
    const validDecl = engine.graph
        .entities('declaration')
        .find((entity) => entity.provider === 'rust' && entity.name === 'valid');
    assert.equal(validDecl?.attrs?.signature, '(samples: &[f32]) -> usize');

    const data = await makeBundle(files);
    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            Buffer: {
                kind: 'rust',
                label: 'Buffer',
                definition: '(samples: &[f32]) -> usize',
                anchor: { at: 'head', file, lines: '1' },
            },
        },
        pictures: [
            {
                id: 'rust',
                side: 'head',
                boxes: [
                    {
                        id: 'consumer',
                        inputs: [{ id: 'valid', name: 'valid', typeRef: 'Buffer' }],
                    },
                ],
            },
        ],
    };
    const out = checkReportContracts(doc, reportFacts(data), { engines: { head: engine } });
    const bufferType = out.types.find((type) => type.id === 'Buffer');
    assert.equal(bufferType.proof, 'not-checked');
    assert.equal(bufferType.proofDetail, `Rust parse limit in ${file}`);
    const consumerPorts = out.boxPorts.get(doc.pictures[0].boxes[0]);
    assert.equal(consumerPorts.inputs[0].proof, 'not-checked');
});

test('qualified Rust and WGSL port symbols resolve through the production report resolver', async () => {
    const file = 'crates/dsp/src/lib.rs';
    const wgslFile = 'shaders/pass.wgsl';
    const files = {
        [file]: 'pub fn mix(samples: &[f32]) -> usize { samples.len() }\n',
        [wgslFile]: '@compute @workgroup_size(1)\nfn cs_main() {}\n',
    };
    const rustParser = await getRustParser();
    const { parser, parserKey } = loadNagaParser();
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [rust({ parser: rustParser }), wgsl({ parser, parserKey })],
    });
    const data = await makeBundle(files);
    const resolved = resolveReport(
        {
            format: 'archlens-report/1',
            revision: REV,
            lanes: [
                {
                    id: 'rust_lane',
                    label: 'Rust',
                    anchor: { at: 'head', file, lines: '1' },
                },
                {
                    id: 'wgsl_lane',
                    label: 'WGSL',
                    anchor: { at: 'head', file: wgslFile, lines: '1-2' },
                },
            ],
            pictures: [
                {
                    id: 'rust',
                    side: 'head',
                    boxes: [
                        {
                            id: 'mixer',
                            lane: 'rust_lane',
                            anchors: [{ at: 'head', file, lines: '1' }],
                            outputs: [
                                {
                                    id: 'mix',
                                    name: 'mix',
                                    type: '(samples: &[f32]) -> usize',
                                    anchor: { at: 'head', symbol: `${file}#mix` },
                                },
                            ],
                        },
                    ],
                },
                {
                    id: 'wgsl',
                    side: 'head',
                    boxes: [
                        {
                            id: 'compute',
                            lane: 'wgsl_lane',
                            anchors: [{ at: 'head', file: wgslFile, lines: '1-2' }],
                            outputs: [
                                {
                                    id: 'dispatch',
                                    name: 'cs_main',
                                    slot: '@compute',
                                    anchor: { at: 'head', symbol: `${wgslFile}#cs_main` },
                                },
                            ],
                        },
                    ],
                },
            ],
        },
        data,
        { engines: { head: engine } },
    );

    assert.equal(resolved.ok, true, JSON.stringify(resolved.findings));
    const mixPort = resolved.model.panels.find((panel) => panel.port?.id === 'mix');
    assert.equal(mixPort.port.proof, 'syntactic-rust');
    const dispatchPort = resolved.model.panels.find((panel) => panel.port?.id === 'dispatch');
    assert.equal(dispatchPort.port.proof, 'ir-wgsl');
});

test('Rust fn signatures including &self receiver verify to syntactic-rust and bad arity emits fault', async () => {
    const rustSource = [
        'pub struct Mixer {',
        '    gain: f32,',
        '}',
        'impl Mixer {',
        '    pub fn apply(&self, samples: &[f32], scale: f32) -> usize {',
        '        let _ = (self.gain, scale);',
        '        samples.len()',
        '    }',
        '}',
        '',
    ].join('\n');
    const files = { 'crates/dsp/src/lib.rs': rustSource };
    const rustParser = await getRustParser();
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [rust({ parser: rustParser })],
    });
    const data = await makeBundle(files);
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        pictures: [
            {
                id: 'rust_mod',
                side: 'head',
                boxes: [
                    {
                        id: 'mixer',
                        outputs: [
                            {
                                id: 'apply_ok',
                                name: 'apply',
                                type: '(&self, samples: &[f32], scale: f32) -> usize',
                                anchor: { at: 'head', file: 'crates/dsp/src/lib.rs', lines: '5-8' },
                            },
                            {
                                id: 'apply_no_self',
                                name: 'apply',
                                type: '(samples: &[f32], scale: f32) -> usize',
                                anchor: { at: 'head', file: 'crates/dsp/src/lib.rs', lines: '5-8' },
                            },
                            {
                                id: 'apply_bad_arity',
                                name: 'apply',
                                type: '(samples: &[f32]) -> usize',
                                anchor: { at: 'head', file: 'crates/dsp/src/lib.rs', lines: '5-8' },
                            },
                        ],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts, { engines: { head: engine } });
    const ports = out.boxPorts.get(doc.pictures[0].boxes[0]);
    assert.equal(ports.outputs.find((p) => p.id === 'apply_ok').proof, 'syntactic-rust');
    // Stripping `&self` means 2 args matches 2 args -> `not-checked` (different type text), never `fault`.
    assert.equal(ports.outputs.find((p) => p.id === 'apply_no_self').proof, 'not-checked');
    // 1 arg when 2 required -> `fault`.
    assert.equal(ports.outputs.find((p) => p.id === 'apply_bad_arity').proof, 'fault');
});

test('unanchored ports stay authored and arrow fromPort/toPort/typeRef mismatches emit fault', async () => {
    const data = await makeBundle({ 'src/a.ts': 'export const x = 1;\n' });
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            AudioBuf: { definition: 'Float32Array' },
            VideoBuf: { definition: 'ImageData' },
        },
        pictures: [
            {
                id: 'wiring',
                side: 'head',
                boxes: [
                    {
                        id: 'producer',
                        outputs: [{ name: 'Audio Out', typeRef: 'AudioBuf' }],
                    },
                    {
                        id: 'consumer',
                        inputs: [
                            { name: 'Audio In', typeRef: 'AudioBuf' },
                            { name: 'Video In', typeRef: 'VideoBuf' },
                        ],
                    },
                ],
                arrows: [
                    {
                        id: 'ok_wire',
                        from: 'producer',
                        to: 'consumer',
                        fromPort: 'audio-out',
                        toPort: 'audio-in',
                        kind: 'call',
                    },
                    {
                        id: 'missing_port',
                        from: 'producer',
                        to: 'consumer',
                        fromPort: 'nope',
                        toPort: 'audio-in',
                        kind: 'call',
                    },
                    {
                        id: 'type_mismatch',
                        from: 'producer',
                        to: 'consumer',
                        fromPort: 'audio-out',
                        toPort: 'video-in',
                        kind: 'call',
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts);
    const prodPorts = out.boxPorts.get(doc.pictures[0].boxes[0]);
    assert.equal(prodPorts.outputs[0].id, 'audio-out');
    assert.equal(prodPorts.outputs[0].proof, 'authored');

    const okArrow = out.arrowWiring.get(doc.pictures[0].arrows[0]);
    assert.equal(okArrow.proof, 'authored');
    const missingArrow = out.arrowWiring.get(doc.pictures[0].arrows[1]);
    assert.equal(missingArrow.proof, 'fault');
    const mismatchArrow = out.arrowWiring.get(doc.pictures[0].arrows[2]);
    assert.equal(mismatchArrow.proof, 'fault');
});

test('same-name port identity survives multiline types and typeRef stays distinct beside differing types', async () => {
    const data = await makeBundle({ 'notes/state.md': 'State machine flow.\n' });
    const multilineType = '{\n    value: number;\n    state: "idle" | "ready";\n}';
    const result = resolveReport(
        {
            format: 'archlens-report/1',
            revision: REV,
            lanes: [{ id: 'main', anchor: { at: 'head', file: 'notes/state.md', lines: '1' } }],
            pictures: [
                {
                    id: 'states',
                    side: 'head',
                    title: 'State flow',
                    boxes: [
                        {
                            id: 'state-box',
                            lane: 'main',
                            title: 'State machine',
                            anchors: [{ at: 'head', file: 'notes/state.md', lines: '1', quote: 'State machine flow.' }],
                            outputs: [
                                { id: 'state', name: 'state', type: 'CurrentState' },
                                { id: 'next', name: 'state', type: multilineType },
                            ],
                        },
                    ],
                },
            ],
        },
        data,
    );

    assert.equal(
        result.ok,
        true,
        result.findings
            .filter((f) => f.level === 'fail')
            .map((f) => f.message)
            .join('\n'),
    );
    assert.ok(result.model);
    const model = result.model;
    const nextPort = model.pictures[0].elements
        .find((element) => element.kind === 'box')
        .outputs.find((port) => port.id === 'next');
    assert.ok(nextPort);
    // A checked port may carry three distinct values: its authored spelling, derived spelling, and type identity.
    nextPort.authoredType = 'AuthoredState';
    nextPort.derivedType = multilineType;
    nextPort.displayType = multilineType;
    nextPort.typeRef = 'state-contract';

    const { text, ledger } = renderReportTextWithLedger(model);
    const nextHeader = text.split('\n').find((line) => line.includes('(port id=next)'));
    assert.ok(nextHeader);
    assert.ok(nextHeader.startsWith('    output state: '));
    assert.ok(nextHeader.includes(JSON.stringify(multilineType)));
    assert.ok(
        text.split('\n').includes(`      authoredType=AuthoredState derivedType=${JSON.stringify(multilineType)}`),
    );
    assert.match(text, /typeRef=state-contract/);
    assert.deepEqual(verifyEmittedReportLedger(model, ledger), []);

    ledger.entries.delete('pic[0]:port:state-box:output:next');
    const deletionDrops = verifyEmittedReportLedger(model, ledger);
    assert.ok(deletionDrops.includes('missing port states/state-box.next'), deletionDrops.join('\n'));
});

test('authored-only port text preserves exact literal spaces and detects normalized output', async () => {
    const data = await makeBundle({ 'notes/spacing.md': 'Indent spacing is observable.\n' });
    const authoredType = '{ indent: "  " | "    " }';
    const result = resolveReport(
        {
            format: 'archlens-report/1',
            revision: REV,
            lanes: [{ id: 'main', anchor: { at: 'head', file: 'notes/spacing.md', lines: '1' } }],
            pictures: [
                {
                    id: 'spacing',
                    side: 'head',
                    title: 'Indent spacing',
                    boxes: [
                        {
                            id: 'spacing-box',
                            lane: 'main',
                            title: 'Indent declaration',
                            anchors: [
                                {
                                    at: 'head',
                                    file: 'notes/spacing.md',
                                    lines: '1',
                                    quote: 'Indent spacing is observable.',
                                },
                            ],
                            outputs: [{ id: 'indent', name: 'indent', type: authoredType }],
                        },
                    ],
                },
            ],
        },
        data,
    );

    assert.equal(
        result.ok,
        true,
        result.findings
            .filter((f) => f.level === 'fail')
            .map((f) => f.message)
            .join('\n'),
    );
    assert.ok(result.model);
    const model = result.model;
    const port = model.pictures[0].elements
        .find((element) => element.kind === 'box')
        .outputs.find((candidate) => candidate.id === 'indent');
    assert.ok(port);
    assert.equal(port.proof, 'authored');
    assert.equal(port.displayType, authoredType);

    const { text, ledger } = renderReportTextWithLedger(model);
    const expectedHeader = `    output indent: ${authoredType} [authored] — ${port.proofDetail} [unwired]`;
    assert.ok(text.split('\n').includes(expectedHeader), text);
    assert.deepEqual(verifyEmittedReportLedger(model, ledger), []);

    const normalizedType = authoredType.replace(/\s+/g, ' ').trim();
    const portKey = 'pic[0]:port:spacing-box:output:indent';
    ledger.entries.set(
        portKey,
        ledger.entries.get(portKey).map((line) => line.replace(authoredType, normalizedType)),
    );
    const regressionDrops = verifyEmittedReportLedger(model, ledger);
    assert.ok(
        regressionDrops.includes(`missing port spacing/spacing-box.indent: ${authoredType}`),
        regressionDrops.join('\n'),
    );
});

test('semantic type comparison matches wrapped interfaces and param-name-elided signatures while preserving Rust self strictness', async () => {
    const authoredOpts = '{ engines?: Partial<Record<FlowSide, Engine>>; tsconfig?: string }';
    const derivedOpts =
        'export interface ReportCheckOptions {\n    engines?: Partial<Record<FlowSide, Engine>>;\n    tsconfig?: string;\n}';
    assert.equal(normalizeTypeDefForComparison(authoredOpts), normalizeTypeDefForComparison(derivedOpts));
    assert.equal(typesMatchSemantically(authoredOpts, derivedOpts), true);
    assert.equal(typesMatchSemantically('interface WrongName { tsconfig?: string }', derivedOpts), false);

    assert.equal(
        elideParamNames('(doc: ReportDocument, f?: ReportFacts) => ReportResult'),
        '(ReportDocument, ReportFacts?) => ReportResult',
    );
    assert.equal(
        typesMatchSemantically(
            '(ReportDocument, ReportFacts?) => ReportResult',
            '(doc: ReportDocument, f?: ReportFacts) => ReportResult',
        ),
        true,
    );
    assert.equal(
        typesMatchSemantically(
            '(&self, samples: &[f32], scale: f32) -> usize',
            '(samples: &[f32], scale: f32) -> usize',
        ),
        false,
    );

    const data = await makeBundle({
        'src/types.ts': [
            'export type FlowSide = "base" | "head";',
            'export interface Engine { id: string; }',
            'export interface ReportDocument { format: string; }',
            'export interface ReportFacts { changed: string[]; }',
            'export interface ReportResult { ok: boolean; }',
            'export interface ReportCheckOptions {',
            '    engines?: Partial<Record<FlowSide, Engine>>;',
            '    tsconfig?: string;',
            '}',
            'export function checkReport(doc: ReportDocument, f: ReportFacts, opts?: ReportCheckOptions): ReportResult {',
            '    void doc; void f; void opts;',
            '    return { ok: true };',
            '}',
            '',
        ].join('\n'),
    });
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            CheckOpts: {
                kind: 'ts',
                label: 'ReportCheckOptions',
                definition: authoredOpts,
                anchor: { at: 'head', file: 'src/types.ts', lines: '6-9' },
            },
        },
        pictures: [
            {
                id: 'semantic',
                side: 'head',
                boxes: [
                    {
                        id: 'checker',
                        anchors: [{ at: 'head', file: 'src/types.ts', lines: '10-13' }],
                        outputs: [
                            {
                                id: 'check_report',
                                name: 'checkReport',
                                type: '(ReportDocument, ReportFacts, ReportCheckOptions?) => ReportResult',
                            },
                        ],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts);
    assert.equal(out.findings.filter((f) => f.level === 'fail').length, 0);
    const optsType = out.types.find((t) => t.id === 'CheckOpts');
    assert.equal(optsType.proof, 'verified-ts');

    const port = out.boxPorts.get(doc.pictures[0].boxes[0]).outputs[0];
    assert.equal(port.proof, 'verified-ts');
    assert.ok(port.resolvedDefinitions && port.resolvedDefinitions.length >= 3);
    const names = port.resolvedDefinitions.map((d) => d.name);
    assert.ok(names.includes('ReportDocument'));
    assert.ok(names.includes('ReportFacts'));
    assert.ok(names.includes('ReportCheckOptions'));
    assert.ok(names.includes('ReportResult'));
});

test('PortModel.resolvedDefinitions resolves TS, WGSL, and Rust structs and renders them inside #p-... port panels', async () => {
    const tsFile = [
        'export interface FrameBudget {',
        '    targetMs: number;',
        '}',
        'export function planFrame(budget: FrameBudget): FrameBudget {',
        '    return budget;',
        '}',
        '',
    ].join('\n');
    const wgslFile = [
        'struct PassParams {',
        '    scale: f32,',
        '};',
        '@group(0) @binding(0) var<uniform> params: PassParams;',
        '@compute @workgroup_size(1)',
        'fn cs_step() {',
        '    let _s = params.scale;',
        '}',
        '',
    ].join('\n');
    const rustFile = [
        'pub struct AudioStats {',
        '    pub peak: f32,',
        '}',
        'pub fn measure_audio(stats: &AudioStats) -> f32 {',
        '    stats.peak',
        '}',
        '',
    ].join('\n');

    const files = {
        'src/plan.ts': tsFile,
        'src/step.wgsl': wgslFile,
        'crates/dsp/src/lib.rs': rustFile,
    };
    const { parser, parserKey } = loadNagaParser();
    const rustParser = await getRustParser();
    const { typescript } = require('arch-engine/engine');
    const engine = openEngine(createSnapshot({ files: { 'tsconfig.json': '{}', ...files }, label: 'head' }), {
        providers: [
            typescript({ tsconfig: 'tsconfig.json' }),
            wgsl({ parser, parserKey }),
            rust({ parser: rustParser }),
        ],
    });
    const data = await makeBundle(files);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        title: 'Resolved port defs',
        lanes: [{ id: 'main', label: 'Main', anchor: { at: 'head', file: 'src/plan.ts', lines: '1' } }],
        types: {
            PassParamsType: {
                kind: 'wgsl',
                label: 'PassParams',
                definition: 'struct PassParams { scale: f32; }',
                anchor: { at: 'head', file: 'src/step.wgsl', lines: '1-3' },
            },
        },
        pictures: [
            {
                id: 'defs',
                side: 'head',
                boxes: [
                    {
                        id: 'ts_box',
                        lane: 'main',
                        row: 0,
                        anchors: [{ at: 'head', file: 'src/plan.ts', lines: '4-6' }],
                        outputs: [{ id: 'plan_out', name: 'planFrame' }],
                    },
                    {
                        id: 'wgsl_box',
                        lane: 'main',
                        row: 1,
                        anchors: [{ at: 'head', file: 'src/step.wgsl', lines: '4-8' }],
                        inputs: [
                            {
                                id: 'params_in',
                                name: 'params',
                                slot: '@group(0) @binding(0)',
                                typeRef: 'PassParamsType',
                            },
                        ],
                    },
                    {
                        id: 'rust_box',
                        lane: 'main',
                        row: 2,
                        anchors: [{ at: 'head', file: 'crates/dsp/src/lib.rs', lines: '4-6' }],
                        outputs: [
                            {
                                id: 'measure_out',
                                name: 'measure_audio',
                                anchor: { at: 'head', file: 'crates/dsp/src/lib.rs', lines: '4-6' },
                            },
                        ],
                    },
                ],
            },
        ],
    };

    const resolved = resolveReport(doc, data, { engines: { head: engine } });
    assert.equal(resolved.ok, true);

    const tsPortPanel = resolved.model.panels.find((p) => p.id === 'defs-ts_box-out-plan_out');
    const wgslPortPanel = resolved.model.panels.find((p) => p.id === 'defs-wgsl_box-in-params_in');
    const rustPortPanel = resolved.model.panels.find((p) => p.id === 'defs-rust_box-out-measure_out');
    assert.ok(tsPortPanel && wgslPortPanel && rustPortPanel);

    assert.equal(tsPortPanel.port.resolvedDefinitions[0].name, 'FrameBudget');
    assert.equal(tsPortPanel.port.resolvedDefinitions[0].kind, 'ts');
    assert.match(tsPortPanel.port.resolvedDefinitions[0].definition, /targetMs: number/);

    assert.equal(wgslPortPanel.port.resolvedDefinitions[0].name, 'PassParams');
    assert.equal(wgslPortPanel.port.resolvedDefinitions[0].kind, 'wgsl');
    assert.match(wgslPortPanel.port.resolvedDefinitions[0].definition, /scale: f32/);

    assert.equal(rustPortPanel.port.resolvedDefinitions[0].name, 'AudioStats');
    assert.equal(rustPortPanel.port.resolvedDefinitions[0].kind, 'rust');
    assert.match(rustPortPanel.port.resolvedDefinitions[0].definition, /pub struct AudioStats/);

    const { page } = await renderReportPages(resolved.model);
    assert.match(
        page,
        /id="p-defs-ts_box-out-plan_out"[\s\S]*?FrameBudget \(ts, src\/plan\.ts:1\)[\s\S]*?targetMs: number/,
    );
    assert.match(page, /id="p-defs-wgsl_box-in-params_in"[\s\S]*?PassParams \(wgsl\)[\s\S]*?open type panel/);
    assert.match(
        page,
        /id="p-defs-rust_box-out-measure_out"[\s\S]*?AudioStats \(rust, crates\/dsp\/src\/lib\.rs:1\)[\s\S]*?pub struct AudioStats/,
    );
});

test('per-file WGSL not-collected limit does not mark other valid WGSL files unavailable and stage matching skips preamble-only entries', async () => {
    const goodWgsl = [
        '@fragment',
        'fn fs_good() -> @location(0) vec4<f32> {',
        '    return vec4<f32>(1.0, 0.0, 0.0, 1.0);',
        '}',
        '',
    ].join('\n');
    const files = {
        'src/good.wgsl': goodWgsl,
        'src/broken.wgsl': 'fn broken( {',
    };
    const { parser, parserKey } = loadNagaParser();
    const baseWgslProvider = wgsl({ parser, parserKey });
    const perFileLimitProvider = {
        ...baseWgslProvider,
        collect(fsInput) {
            const res = baseWgslProvider.collect(fsInput);
            const brokenFact = res.catalog.read(require('arch-engine/wgsl').wgslFactsKey)[0];
            // Inject a preamble entry point (`start: undefined`) on good.wgsl alongside a per-file limit on broken.wgsl.
            const goodEntry = brokenFact.files.find((f) => f.filePath === 'src/good.wgsl');
            const entryList = goodEntry?.irOnly?.entryPoints ?? goodEntry?.entryPoints;
            if (entryList) {
                entryList.unshift({
                    name: 'vs_preamble',
                    stage: 'vertex',
                    inputs: [],
                    outputs: [],
                    accesses: [],
                });
            }
            return {
                ...res,
                output: {
                    ...res.output,
                    limits: [
                        ...res.output.limits,
                        {
                            kind: 'not-collected',
                            provider: 'wgsl',
                            location: { file: 'src/broken.wgsl' },
                            detail: 'WGSL preamble unavailable for src/broken.wgsl',
                        },
                    ],
                },
            };
        },
    };
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [perFileLimitProvider],
        cache: false,
    });
    const data = await makeBundle(files);
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        pictures: [
            {
                id: 'wgsl_scope',
                side: 'head',
                boxes: [
                    {
                        id: 'good_box',
                        anchors: [{ at: 'head', file: 'src/good.wgsl', lines: '1-4' }],
                        outputs: [
                            { id: 'frag_stage', name: '@fragment', slot: '@fragment' },
                            { id: 'vert_stage', name: '@vertex', slot: '@vertex' },
                            { id: 'vert_explicit', name: 'vs_preamble', slot: '@vertex' },
                        ],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts, { engines: { head: engine } });
    const ports = out.boxPorts.get(doc.pictures[0].boxes[0]);
    assert.equal(ports.outputs.find((p) => p.id === 'frag_stage').proof, 'ir-wgsl');
    assert.equal(ports.outputs.find((p) => p.id === 'vert_stage').proof, 'fault');
    assert.equal(ports.outputs.find((p) => p.id === 'vert_explicit').proof, 'ir-wgsl');
});

test('composed WGSL entry points vs_panel(VsIn)->VsOut and vs_sprite(VsIn)->SpriteVertex verify and resolve preamble structs', async () => {
    const { parser, parserKey } = loadNagaParser();
    const { createComposedWgslProvider } = require('../dist/report/wgsl-compose');
    const files = {
        'crates/engine/src/shader.rs': `
pub const PRELUDE: &str = r#"
struct FrameUniforms {
    viewport: vec2<f32>,
    time_s: f32,
};
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
struct VsIn {
    @location(0) pos: vec2<f32>,
    @location(1) uv: vec2<f32>,
};
struct VsOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) uv: vec2<f32>,
};
"#;
`,
        'shaders/panel_overlay.wgsl': [
            'struct Material { bounds: vec4<f32>, color: vec4<f32>, };',
            '@group(1) @binding(0) var<uniform> mat: Material;',
            '@vertex',
            'fn vs_panel(v: VsIn) -> VsOut {',
            '    var o: VsOut;',
            '    o.clip = vec4<f32>(v.pos + frame.viewport, 0.0, 1.0);',
            '    o.uv = v.uv;',
            '    return o;',
            '}',
            '@fragment',
            'fn fs_panel(v: VsOut) -> @location(0) vec4<f32> {',
            '    return vec4<f32>(v.uv, mat.color.b, frame.time_s);',
            '}',
            '',
        ].join('\n'),
        'shaders/vfx/ripple.wgsl': [
            'struct SpriteVertex {',
            '    @builtin(position) clip: vec4<f32>,',
            '    @location(0) local: vec2<f32>,',
            '};',
            '@vertex',
            'fn vs_sprite(v: VsIn) -> SpriteVertex {',
            '    var o: SpriteVertex;',
            '    o.clip = vec4<f32>(v.pos, 0.0, 1.0);',
            '    o.local = v.uv;',
            '    return o;',
            '}',
            '',
        ].join('\n'),
    };

    const wgslConfig = {
        compose: [
            {
                shaders: ['shaders/*.wgsl', 'shaders/vfx/*.wgsl'],
                preamble: [{ file: 'crates/engine/src/shader.rs', rustConst: 'PRELUDE' }],
            },
        ],
    };
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [createComposedWgslProvider({ parser, parserKey, wgslConfig })],
        cache: false,
    });
    const data = await makeBundle(files, files, { wgsl: wgslConfig });
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            FrameUniformsType: {
                kind: 'wgsl',
                label: 'FrameUniforms',
                anchor: { at: 'head', file: 'crates/engine/src/shader.rs', lines: '3-6' },
            },
        },
        pictures: [
            {
                id: 'wgsl_structs',
                side: 'head',
                boxes: [
                    {
                        id: 'hud',
                        anchors: [{ at: 'head', file: 'shaders/panel_overlay.wgsl', lines: '1-13' }],
                        inputs: [{ id: 'frame_in', name: 'frame', slot: '@group(0) @binding(0)' }],
                        outputs: [
                            { id: 'vs_out', name: 'vs_panel', slot: '@vertex', type: '(VsIn) -> VsOut' },
                            { id: 'fs_out', name: 'fs_panel', slot: '@fragment', type: 'VsOut -> vec4<f32>' },
                        ],
                    },
                    {
                        id: 'dist',
                        anchors: [{ at: 'head', file: 'shaders/vfx/ripple.wgsl', lines: '1-11' }],
                        outputs: [{ id: 'emit_out', name: 'vs_sprite', slot: '@vertex' }],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts, { engines: { head: engine } });
    assert.equal(out.findings.filter((f) => f.level === 'fail').length, 0);
    assert.equal(out.types.find((t) => t.id === 'FrameUniformsType').proof, 'ir-wgsl');

    const hudPorts = out.boxPorts.get(doc.pictures[0].boxes[0]);
    const frameIn = hudPorts.inputs.find((p) => p.id === 'frame_in');
    assert.equal(frameIn.proof, 'ir-wgsl');
    assert.deepEqual(
        frameIn.resolvedDefinitions.map((d) => d.name),
        ['FrameUniforms'],
    );

    const vsOut = hudPorts.outputs.find((p) => p.id === 'vs_out');
    assert.equal(vsOut.proof, 'ir-wgsl');
    assert.equal(vsOut.derivedType, 'fn vs_panel(v: VsIn) -> VsOut');
    assert.deepEqual(
        vsOut.resolvedDefinitions.map((d) => d.name),
        ['VsIn', 'VsOut'],
    );

    const fsOut = hudPorts.outputs.find((p) => p.id === 'fs_out');
    assert.equal(fsOut.proof, 'ir-wgsl');
    assert.deepEqual(
        fsOut.resolvedDefinitions.map((d) => d.name),
        ['VsOut'],
    );

    const distPorts = out.boxPorts.get(doc.pictures[0].boxes[1]);
    const emitOut = distPorts.outputs.find((p) => p.id === 'emit_out');
    assert.equal(emitOut.proof, 'ir-wgsl');
    assert.equal(emitOut.derivedType, 'fn vs_sprite(v: VsIn) -> SpriteVertex');
    assert.deepEqual(
        emitOut.resolvedDefinitions.map((d) => d.name),
        ['VsIn', 'SpriteVertex'],
    );
});

test('TS port pairs with different typeRef declarations batch through the real compiler', async () => {
    const data = await makeBundle({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'src/types.ts': [
            'export interface BaseConfig {',
            '    id: string;',
            '}',
            'export interface SubConfig {',
            '    id: string;',
            '    strict: boolean;',
            '}',
            '',
        ].join('\n'),
    });
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            BaseCfg: {
                kind: 'ts',
                label: 'BaseConfig',
                anchor: { at: 'head', file: 'src/types.ts', lines: '1-3' },
            },
            SubCfg: {
                kind: 'ts',
                label: 'SubConfig',
                anchor: { at: 'head', file: 'src/types.ts', lines: '4-7' },
            },
        },
        pictures: [
            {
                id: 'ts_pairs',
                side: 'head',
                boxes: [
                    {
                        id: 'producer',
                        anchors: [{ at: 'head', file: 'src/types.ts', lines: '1-7' }],
                        outputs: [
                            { id: 'sub_out', name: 'options', typeRef: 'SubCfg' },
                            { id: 'base_out', name: 'baseOptions', typeRef: 'BaseCfg' },
                        ],
                    },
                    {
                        id: 'consumer',
                        anchors: [{ at: 'head', file: 'src/types.ts', lines: '1-7' }],
                        inputs: [
                            { id: 'base_in', name: 'options', typeRef: 'BaseCfg' },
                            { id: 'sub_in', name: 'strictOptions', typeRef: 'SubCfg' },
                        ],
                    },
                ],
                arrows: [
                    {
                        id: 'sub_to_base',
                        from: 'producer',
                        to: 'consumer',
                        fromPort: 'sub_out',
                        toPort: 'base_in',
                        kind: 'call',
                    },
                    {
                        id: 'base_to_sub',
                        from: 'producer',
                        to: 'consumer',
                        fromPort: 'base_out',
                        toPort: 'sub_in',
                        kind: 'call',
                    },
                    {
                        id: 'message_base_to_sub',
                        from: 'producer',
                        to: 'consumer',
                        fromPort: 'base_out',
                        toPort: 'sub_in',
                        kind: 'transfer',
                        message: 'm1',
                    },
                ],
            },
        ],
    };

    const batchCalls = [];
    const out = checkReportContracts(doc, facts, {
        checkTsPairs: (side, checks) => {
            batchCalls.push({ side, count: checks.length });
            return checkTsAssignability(data, side, checks);
        },
    });

    assert.deepEqual(batchCalls, [{ side: 'head', count: 3 }]);

    const subToBase = out.arrowWiring.get(doc.pictures[0].arrows[0]);
    assert.equal(subToBase.proof, 'verified-ts');
    assert.equal(subToBase.typeCheck.proof, 'verified-ts');
    assert.equal(subToBase.typeCheck.outType, 'SubConfig');
    assert.equal(subToBase.typeCheck.inType, 'BaseConfig');

    const baseToSub = out.arrowWiring.get(doc.pictures[0].arrows[1]);
    assert.equal(baseToSub.proof, 'fault');
    assert.equal(baseToSub.typeCheck.proof, 'fault');
    assert.equal(baseToSub.typeCheck.outType, 'BaseConfig');
    assert.equal(baseToSub.typeCheck.inType, 'SubConfig');

    const messageBaseToSub = out.arrowWiring.get(doc.pictures[0].arrows[2]);
    assert.equal(messageBaseToSub.proof, 'fault');
    assert.equal(messageBaseToSub.typeCheck.proof, 'fault');
    assert.equal(messageBaseToSub.typeCheck.outType, 'BaseConfig');
    assert.equal(messageBaseToSub.typeCheck.inType, 'SubConfig');
    assert.equal(messageBaseToSub.messageId, 'm1');

    const arrowFails = out.findings.filter((f) => f.level === 'fail' && f.what === 'ts_pairs/arrow base_to_sub');
    assert.equal(arrowFails.length, 1);
});

test('WGSL fragment vec4<u32> into texture_2d<f32> emits fault while vec4<f32> verifies to ir-wgsl', async () => {
    const emitterWgsl = [
        '@fragment',
        'fn fs_ok() -> @location(0) vec4<f32> {',
        '    return vec4<f32>(1.0, 0.0, 0.0, 1.0);',
        '}',
        '@fragment',
        'fn fs_u32() -> @location(0) vec4<u32> {',
        '    return vec4<u32>(1u, 0u, 0u, 1u);',
        '}',
        '',
    ].join('\n');
    const postWgsl = [
        '@group(0) @binding(0) var srcTex: texture_2d<f32>;',
        '@group(0) @binding(1) var srcSampler: sampler;',
        '@fragment',
        'fn fs_post() -> @location(0) vec4<f32> {',
        '    return textureSample(srcTex, srcSampler, vec2<f32>(0.5, 0.5));',
        '}',
        '',
    ].join('\n');

    const files = {
        'src/emitter.wgsl': emitterWgsl,
        'src/post.wgsl': postWgsl,
    };
    const { parser, parserKey } = loadNagaParser();
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [wgsl({ parser, parserKey })],
    });
    const data = await makeBundle(files);
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        pictures: [
            {
                id: 'wgsl_pairs',
                side: 'head',
                boxes: [
                    {
                        id: 'emitter',
                        anchors: [{ at: 'head', file: 'src/emitter.wgsl', lines: '1-8' }],
                        outputs: [
                            { id: 'ok_out', name: 'fs_ok', slot: '@fragment' },
                            { id: 'u32_out', name: 'fs_u32', slot: '@fragment' },
                        ],
                    },
                    {
                        id: 'post',
                        anchors: [{ at: 'head', file: 'src/post.wgsl', lines: '1-6' }],
                        inputs: [{ id: 'src_tex', name: 'srcTex', slot: '@group(0) @binding(0)' }],
                    },
                ],
                arrows: [
                    {
                        id: 'ok_frag_to_tex',
                        from: 'emitter',
                        to: 'post',
                        fromPort: 'ok_out',
                        toPort: 'src_tex',
                        kind: 'gpu',
                    },
                    {
                        id: 'bad_frag_to_tex',
                        from: 'emitter',
                        to: 'post',
                        fromPort: 'u32_out',
                        toPort: 'src_tex',
                        kind: 'gpu',
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts, { engines: { head: engine } });

    const okWire = out.arrowWiring.get(doc.pictures[0].arrows[0]);
    assert.equal(okWire.proof, 'ir-wgsl');
    assert.equal(okWire.typeCheck.proof, 'ir-wgsl');
    assert.equal(okWire.typeCheck.outType, 'vec4<f32>');
    assert.equal(okWire.typeCheck.inType, 'texture_2d<f32>');

    const badWire = out.arrowWiring.get(doc.pictures[0].arrows[1]);
    assert.equal(badWire.proof, 'fault');
    assert.equal(badWire.typeCheck.proof, 'fault');
    assert.equal(badWire.typeCheck.outType, 'vec4<u32>');
    assert.equal(badWire.typeCheck.inType, 'texture_2d<f32>');

    const badFails = out.findings.filter((f) => f.level === 'fail' && f.what === 'wgsl_pairs/arrow bad_frag_to_tex');
    assert.equal(badFails.length, 1);
});

test('PortModel.wiring classifies wired, boundary, and unwired ports and warns on unwired ports', async () => {
    const data = await makeBundle({ 'src/a.ts': 'export const x = 1;\n' });
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        pictures: [
            {
                id: 'wiring_state',
                side: 'head',
                boxes: [
                    {
                        id: 'src_box',
                        outputs: [
                            { id: 'wired_out', name: 'wired', type: 'Float32Array' },
                            { id: 'boundary_out', name: 'exported', type: 'Float32Array', toTag: 'Host' },
                            { id: 'unwired_out', name: 'dangling', type: 'Float32Array' },
                        ],
                    },
                    {
                        id: 'dst_box',
                        inputs: [{ id: 'wired_in', name: 'wired', type: 'Float32Array' }],
                    },
                ],
                arrows: [
                    {
                        id: 'wire_1',
                        from: 'src_box',
                        to: 'dst_box',
                        fromPort: 'wired_out',
                        toPort: 'wired_in',
                        kind: 'call',
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts);
    const srcPorts = out.boxPorts.get(doc.pictures[0].boxes[0]);
    const dstPorts = out.boxPorts.get(doc.pictures[0].boxes[1]);

    assert.equal(srcPorts.outputs.find((p) => p.id === 'wired_out').wiring, 'wired');
    assert.equal(dstPorts.inputs.find((p) => p.id === 'wired_in').wiring, 'wired');
    assert.equal(srcPorts.outputs.find((p) => p.id === 'boundary_out').wiring, 'boundary');
    assert.equal(srcPorts.outputs.find((p) => p.id === 'unwired_out').wiring, 'unwired');

    const unwiredWarns = out.findings.filter(
        (f) => f.level === 'warn' && f.what === 'wiring_state/box src_box.outputs[unwired_out]',
    );
    assert.equal(unwiredWarns.length, 1);
    assert.equal(
        unwiredWarns[0].message,
        'unwired port: no wire in this picture and no sourceTag/toTag/message boundary',
    );
    assert.equal(out.findings.filter((f) => f.level === 'fail').length, 0);
});

test('typed or explicitly anchored TS/Rust outputs ports do not require module exports or matching enclosing fn name', async () => {
    const files = {
        'src/Dialog.tsx': [
            'export interface DraftPayload { name: string }',
            'export function Dialog(props: { onSaved: (d: DraftPayload) => void }) {',
            '    return props.onSaved({ name: "ok" });',
            '}',
            '',
        ].join('\n'),
        'crates/gpu/src/lib.rs': [
            'pub fn bind_resource_group(slot: u32) -> u32 {',
            '    let binding = slot;',
            '    binding',
            '}',
            '',
        ].join('\n'),
    };
    const rustParser = await getRustParser();
    const engine = openEngine(createSnapshot({ files, label: 'head' }), {
        providers: [typescript({ tsconfig: 'tsconfig.json' }), rust({ parser: rustParser })],
    });
    const data = await makeBundle(files);
    const facts = reportFacts(data);

    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        types: {
            draft: { label: 'DraftPayload', kind: 'ts', anchor: { at: 'head', file: 'src/Dialog.tsx', lines: '1' } },
            material: { label: 'BufferMaterial', kind: 'authored' },
        },
        pictures: [
            {
                id: 'ports',
                side: 'head',
                boxes: [
                    {
                        id: 'dialog',
                        anchors: [{ at: 'head', file: 'src/Dialog.tsx', lines: '2-4' }],
                        outputs: [
                            {
                                id: 'saved-out',
                                name: 'onSaved',
                                typeRef: 'draft',
                                toTag: 'parent',
                                anchor: { at: 'head', file: 'src/Dialog.tsx', lines: '2' },
                            },
                        ],
                    },
                    {
                        id: 'gpu',
                        anchors: [{ at: 'head', file: 'crates/gpu/src/lib.rs', lines: '1-4' }],
                        outputs: [
                            {
                                id: 'mat-out',
                                name: 'material',
                                typeRef: 'material',
                                toTag: 'shader',
                                anchor: { at: 'head', file: 'crates/gpu/src/lib.rs', lines: '2', quote: 'binding' },
                            },
                        ],
                    },
                ],
            },
        ],
    };

    const out = checkReportContracts(doc, facts, { engines: { head: engine } });
    assert.deepEqual(
        out.findings.filter((f) => f.level === 'fail'),
        [],
    );
    assert.equal(out.boxPorts.get(doc.pictures[0].boxes[0]).outputs[0].proof, 'verified-ts');
    assert.equal(out.boxPorts.get(doc.pictures[0].boxes[1]).outputs[0].proof, 'authored');
});

test('a port reads verified only when its box signature names the type, and only other ports carry a badge', async () => {
    const data = await makeBundle({
        'src/world.ts': 'export interface World { size: number }\n',
        'src/net.ts': [
            "import type { World } from './world';",
            'export function load(): World {',
            '    return { size: 1 };',
            '}',
            'export function listen(port: number): number {',
            '    return port;',
            '}',
            'export function draw(world: World): number {',
            '    return world.size;',
            '}',
            '',
        ].join('\n'),
    });
    const box = (id, row, lines, ports) => ({
        id,
        lane: 'main',
        row,
        title: id,
        anchors: [{ at: 'head', file: 'src/net.ts', lines }],
        ...ports,
    });
    const port = (id) => ({ id, name: id, typeRef: 'world' });
    const doc = {
        format: 'archlens-report/1',
        revision: REV,
        lanes: [{ id: 'main', label: 'Main', anchor: { at: 'head', file: 'src/net.ts', lines: '1' } }],
        types: {
            world: { label: 'World', kind: 'ts', anchor: { at: 'head', file: 'src/world.ts', symbol: 'World' } },
        },
        pictures: [
            {
                id: 'net',
                title: 'Net',
                side: 'head',
                boxes: [
                    box('load', 0, '2-4', { outputs: [port('loaded')] }),
                    box('listen', 1, '5-7', { outputs: [port('listened')] }),
                    box('draw', 2, '8-10', { inputs: [port('drawn')] }),
                ],
                arrows: [{ id: 'wire', from: 'load', to: 'draw', fromPort: 'loaded', toPort: 'drawn', kind: 'call' }],
            },
        ],
    };

    const facts = reportFacts(data);
    const [load, listen, draw] = doc.pictures[0].boxes;
    const out = checkReportContracts(doc, facts);
    assert.equal(out.boxPorts.get(load).outputs[0].proof, 'verified-ts');
    assert.equal(out.boxPorts.get(draw).inputs[0].proof, 'verified-ts');
    const listened = out.boxPorts.get(listen).outputs[0];
    assert.equal(listened.proof, 'not-checked');
    assert.equal(listened.proofDetail, 'type exists; whether this box produces it was not checked');

    const resolved = resolveReport(doc, data);
    assert.ok(resolved.model, resolved.findings.map((f) => `${f.level} ${f.what}: ${f.message}`).join('\n'));
    const report = resolved.model;
    const { page: html } = await renderReportPages(report);
    const row = (name) => html.slice(html.indexOf(`aria-label="output ${name}`)).split('class="port-row ', 1)[0];
    assert.doesNotMatch(row('loaded'), /pill-t/);
    assert.match(row('listened'), /pill-t [^>]*>not checked<\/text><\/g>/);
    assert.match(html, /a badge on a port means not checked, authored or fault/);
    assert.doesNotMatch(html, /(\(|<\/span>)verified \(TypeScript\): /);
    assert.doesNotMatch(
        renderReportTextWithLedger(report).text,
        /\(verified \(TypeScript\)\) \(verified \(TypeScript\): /,
    );
});
