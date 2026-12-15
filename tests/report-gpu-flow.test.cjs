const { test } = require('node:test');
const assert = require('node:assert/strict');

const { checkGpuFlow } = require('../dist/report/gpu-flow');
const { maskNonCode } = require('../dist/report/anchor-select');

const GPU_RS = 'rust/crates/engine-2d/src/gpu.rs';
// Host gpu.rs:2273-2275. The third line is shown up to its binding index; the rest is elided.
const HOST_LINES = {
    2273: 'texture_entry(0, &self.scene.display),',
    2274: 'texture_entry(1, offsets),',
    2275: 'BindGroupEntry { binding: 2, … },',
};

function hostTextFixture(anchor) {
    const lines = [];
    for (let n = anchor.line; n <= anchor.endLine; n++) lines.push(HOST_LINES[n]);
    return maskNonCode(lines.join('\n'), 'rust');
}

const rustAt = (line, endLine = line) => ({ side: 'head', file: GPU_RS, line, endLine });

/** One producer step writes `warp`; a consumer step reads `warp` at binding 1 and `display` at binding 0. */
function frame({ warpFormat = 'Rgba16Float', fsWritesDisplay = false } = {}) {
    const fsWrites = [{ resource: 'warp', mode: 'load-write' }];
    if (fsWritesDisplay) fsWrites.push({ resource: 'display', mode: 'load-write' });
    const fsStep = { id: 'fs_emitter', kind: 'render-pass', writes: fsWrites };
    const postStep = {
        id: 'post',
        kind: 'render-pass',
        reads: [
            { resource: 'warp', mode: 'sample', slot: '@group(0) @binding(1)' },
            { resource: 'display', mode: 'sample', slot: '@group(0) @binding(0)' },
        ],
    };
    return {
        spec: {
            resources: [
                { id: 'warp', format: warpFormat },
                { id: 'display', format: 'Rgba8Unorm' },
            ],
            steps: [fsStep, postStep],
        },
        state: {
            side: 'head',
            resourceAnchors: new Map(),
            stepAnchors: new Map([
                [fsStep, [{ side: 'head', file: 'distortion.wgsl', line: 1, endLine: 10 }]],
                [postStep, [rustAt(2271, 2280)]],
            ]),
            coalesceAnchors: new Map(),
            accesses: new Map(),
            hazards: [],
        },
    };
}

function port(name, direction, slot, type) {
    return { id: name, direction, name, slot, derivedType: type, proof: 'not-checked', proofDetail: '', panelId: name };
}

const OUT_PORT = port('fs-emitter-out', 'output', undefined, 'vec4<f32>');
const OUT_ANCHORS = [{ side: 'head', file: 'distortion.wgsl', line: 1, endLine: 10 }];
const IN_ANCHORS = [{ side: 'head', file: 'post.wgsl', line: 1, endLine: 2 }];
const SITE = (line) => `${GPU_RS}:${line}`;

const CASES = [
    {
        name: 'host binding and frame resource agree: syntactic-rust with resource and host site',
        inPort: port('bloom-in', 'input', '@group(0) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame(),
        expect: {
            proof: 'syntactic-rust',
            detail: `syntactic (Rust): host binding at ${SITE(2274)} binds @binding(1); frame resource warp (Rgba16Float)`,
            resource: 'warp',
            hostSite: SITE(2274),
        },
    },
    {
        name: 'host binds another binding than the consumer slot: fault at the host line',
        inPort: port('source-in', 'input', '@group(0) @binding(0)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame(),
        expect: {
            proof: 'fault',
            detail: `host binding at ${SITE(2274)} binds @binding(1); consumer source-in is @group(0) @binding(0)`,
            hostSite: SITE(2274),
        },
    },
    {
        name: 'host binding matches but the producer writes a different resource: fault from the frame',
        inPort: port('source-in', 'input', '@group(0) @binding(0)', 'texture_2d<f32>'),
        host: [rustAt(2273)],
        frame: frame(),
        expect: {
            proof: 'fault',
            detail: 'producer writes warp, consumer slot reads display (step post)',
            hostSite: SITE(2273),
        },
    },
    {
        name: 'frame format class differs from the consumer texture scalar: fault',
        inPort: port('bloom-in', 'input', '@group(0) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame({ warpFormat: 'Rgba8Uint' }),
        expect: {
            proof: 'fault',
            detail: 'frame resource warp (Rgba8Uint) is u32; consumer bloom-in reads texture_*<f32>',
            resource: 'warp',
            hostSite: SITE(2274),
        },
    },
    {
        name: 'producer writes two frame resources: flow not checked',
        inPort: port('bloom-in', 'input', '@group(0) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame({ fsWritesDisplay: true }),
        expect: {
            proof: 'not-checked',
            reason: 'flow-unresolved',
            detail: 'producer fs-emitter-out does not resolve to one frame resource (warp, display)',
        },
    },
    {
        name: 'no host anchor: not checked, no-host-binding',
        inPort: port('source-in', 'input', '@group(0) @binding(0)', 'texture_2d<f32>'),
        host: [],
        frame: frame(),
        expect: { proof: 'not-checked', reason: 'no-host-binding' },
    },
    {
        name: 'only a TypeScript host anchor: not checked, host-binding-unsupported',
        inPort: port('source-in', 'input', '@group(0) @binding(0)', 'texture_2d<f32>'),
        host: [{ side: 'head', file: 'src/render.ts', line: 1, endLine: 1 }],
        frame: frame(),
        expect: { proof: 'not-checked', reason: 'host-binding-unsupported' },
    },
    {
        name: 'consumer port without a slot: not checked, no-consumer-slot',
        inPort: port('bloom-in', 'input', undefined, 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame(),
        expect: { proof: 'not-checked', reason: 'no-consumer-slot' },
    },
    {
        name: 'host anchor covering three bindings: not checked, listing each binding site',
        inPort: port('bloom-in', 'input', '@group(0) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2273, 2275)],
        frame: frame(),
        expect: {
            proof: 'not-checked',
            reason: 'ambiguous-host-binding',
            detail: `host anchor covers several bindings: @binding(0) at ${SITE(2273)}, @binding(1) at ${SITE(2274)}, @binding(2) at ${SITE(2275)}`,
        },
    },
    {
        name: 'host line without a binding index: not checked, no-binding-index',
        inPort: port('bloom-in', 'input', '@group(0) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame(),
        hostText: () => maskNonCode('let offsets = make_offsets();', 'rust'),
        expect: { proof: 'not-checked', reason: 'no-binding-index' },
    },
    {
        name: 'host sets a bind group that differs from the consumer group: fault',
        inPort: port('bloom-in', 'input', '@group(1) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame(),
        hostText: () => maskNonCode('pass.set_bind_group(0, &bg, &[]);\ntexture_entry(1, offsets),', 'rust'),
        expect: {
            proof: 'fault',
            detail: `host bind group at ${SITE(2274)} binds @group(0); consumer bloom-in is @group(1) @binding(1)`,
            hostSite: SITE(2274),
        },
    },
    {
        name: 'no frame: not checked, no-frame-identity at the consumer slot',
        inPort: port('bloom-in', 'input', '@group(0) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: undefined,
        expect: {
            proof: 'not-checked',
            reason: 'no-frame-identity',
            detail: `consumer slot bound at ${SITE(2274)}; producer resource not linked`,
        },
    },
    {
        name: 'no outPort with valid host _entry binding: not checked, no-frame-identity with hostSite',
        outPort: undefined,
        outAnchors: [],
        inPort: port('bloom-in', 'input', '@group(0) @binding(1)', 'texture_2d<f32>'),
        host: [rustAt(2274)],
        frame: frame(),
        expect: {
            proof: 'not-checked',
            reason: 'no-frame-identity',
            detail: `consumer slot bound at ${SITE(2274)}; producer output port not named`,
            hostSite: SITE(2274),
        },
    },
    {
        name: 'no outPort with wrong host struct-literal binding: fault at hostSite',
        outPort: undefined,
        outAnchors: [],
        inPort: port('source-in', 'input', '@group(0) @binding(0)', 'texture_2d<f32>'),
        host: [rustAt(2275)],
        frame: frame(),
        expect: {
            proof: 'fault',
            detail: `host binding at ${SITE(2275)} binds @binding(2); consumer source-in is @group(0) @binding(0)`,
            hostSite: SITE(2275),
        },
    },
];

for (const c of CASES) {
    test(`checkGpuFlow: ${c.name}`, () => {
        const result = checkGpuFlow({
            outPort: 'outPort' in c ? c.outPort : OUT_PORT,
            outAnchors: c.outAnchors ?? OUT_ANCHORS,
            inPort: c.inPort,
            inAnchors: IN_ANCHORS,
            hostAnchors: c.host,
            hostText: c.hostText ?? hostTextFixture,
            frame: c.frame,
        });
        for (const [key, value] of Object.entries(c.expect)) {
            assert.equal(result[key], value, `field ${key}`);
        }
    });
}
