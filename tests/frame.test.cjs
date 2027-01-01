const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseGpuFrame } = require('../dist/connectors/gpu-frame');
const { validateConfig } = require('../dist/core/config');
const { parseReportFile } = require('../dist/report/file');
const { frameSvg } = require('../dist/report/frame-picture');
const { renderReportPages } = require('../dist/report/html');
const { resolveReport } = require('../dist/report/resolve');
const { renderFindingsText, renderReportText } = require('../dist/report/text');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');

const AUDIO_FILES = {
    'src/audio/spectrum.rs': [
        'pub fn upload_bins(queue: &wgpu::Queue, tex: &wgpu::Texture, data: &[u8]) {',
        '    queue.write_texture(tex.as_image_copy(), data, layout, size);',
        '}',
        'pub fn encode_spectrum(encoder: &mut wgpu::CommandEncoder, view: &wgpu::TextureView) {',
        '    let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {',
        '        load_op: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),',
        '    });',
        '}',
        'pub fn record_peaks(pass: &mut FrameRecorder, target: TargetHandle) {',
        '    pass.custom_peak_write(target);',
        '}',
        'pub fn encode_overlay(encoder: &mut wgpu::CommandEncoder, view: &wgpu::TextureView) {',
        '    let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {',
        '        load_op: wgpu::LoadOp::Load,',
        '    });',
        '}',
    ].join('\n'),
    'shaders/waterfall.wgsl': [
        '@group(1) @binding(2) var spectrum_tex: texture_2d<f32>;',
        '@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {',
        '    return textureSample(spectrum_tex, samp, in.uv);',
        '}',
    ].join('\n'),
};

async function makeAudioBundle({
    allowMismatch = false,
    frameConfig = undefined,
    passExtra = {},
    measuredExtra = {},
} = {}) {
    const base = { ...snapshotFromText(AUDIO_FILES, 'Before'), revision: '111111111111' };
    const head = { ...snapshotFromText(AUDIO_FILES, 'After'), revision: '222222222222' };
    const gpuJson = JSON.stringify({
        schemaVersion: 1,
        revision: allowMismatch ? 'old000000000' : '222222222222',
        backend: 'webgpu',
        scope: 'partial',
        scenario: { fixture: 'synth-pad-48khz', width: 1024, height: 256, dpr: 1, frameIndex: 0 },
        measured: { passCounts: true, timestamps: false, resourceAccesses: false, ...measuredExtra },
        passes: [
            {
                id: 'fft-spectrum',
                kind: 'render-pass',
                recordedOps: 64,
                encodedPasses: 1,
                target: 'spectrum-tex',
                loadOp: 'clear',
                anchor: { file: 'src/audio/spectrum.rs', line: 5 },
                ...passExtra,
            },
        ],
    });
    const gpuRes = parseGpuFrame(
        { raw: gpuJson, sourcePath: 'evidence/synth-gpu-frame.json' },
        {
            headRevision: head.revision,
            capturedFiles: head.files,
            allowRevisionMismatch: allowMismatch,
        },
    );
    const config = validateConfig({
        ...(frameConfig ? { frame: frameConfig } : {}),
    });
    return assembleReviewBundle(base, head, {
        config,
        gpuFrame: { head: gpuRes },
        title: 'Audio visualizer frame graph',
    });
}

function validFrameYaml(bundle, extraNote = '') {
    return `format: archlens-report/1
baseRevision: '${bundle.review.base.revision}'
headRevision: '${bundle.review.head.revision}'
fingerprint: '${bundle.review.fingerprint}'
title: Audio visualizer frame passes
${extraNote}frame:
  title: Audio DSP to waterfall passes
  source: evidence/synth-gpu-frame.json
  resources:
    - { id: raw-bins, title: Raw FFT bins, format: R32Float, size: 1024x1 }
    - { id: spectrum-tex, title: Spectrum texture, format: RGBA16Float, size: 1024x256 }
    - { id: peak-buf, title: Peak hold buffer, format: RGBA8Unorm, size: 256x1 }
  steps:
    - id: upload-bins
      title: Upload FFT bins
      kind: upload
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '1-3', quote: 'write_texture' }]
      writes:
        - { resource: raw-bins, mode: cpu-upload, version: v0,
            anchor: { at: head, file: src/audio/spectrum.rs, lines: '2', quote: 'write_texture' } }
    - id: fft-spectrum
      title: Render spectrum pass
      kind: render-pass
      coalesces: { caption: Contiguous spectrum slices encode into one pass }
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '4-8', quote: 'begin_render_pass' }]
      reads:
        - { resource: raw-bins, mode: sample, version: v0 }
      writes:
        - { resource: spectrum-tex, mode: clear-write, loadOp: clear, version: v0,
            anchor: { at: head, file: src/audio/spectrum.rs, lines: '6', quote: 'LoadOp::Clear' } }
    - id: peak-hold
      title: Record peak hold
      kind: render-pass
      guard: when peaks enabled
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '9-11', quote: 'custom_peak_write' }]
      writes:
        - { resource: peak-buf, mode: clear-write, version: v0,
            anchor: { at: head, file: src/audio/spectrum.rs, lines: '10', quote: 'custom_peak_write' } }
    - id: waterfall
      title: Draw waterfall
      kind: render-pass
      anchors: [{ at: head, file: shaders/waterfall.wgsl, lines: '2-4', quote: 'textureSample(' }]
      reads:
        - { resource: spectrum-tex, mode: sample, slot: '@binding(2)', version: v0,
            anchor: { at: head, file: shaders/waterfall.wgsl, lines: '3', quote: 'textureSample(' } }
        - { resource: peak-buf, mode: sample, version: v0 }
`;
}

test('frame block resolves call-shape, trusted config patterns, authored, measured counts, ELK HTML and agent text', async () => {
    const bundle = await makeAudioBundle({
        allowMismatch: true,
        frameConfig: {
            callShapes: [{ mode: 'clear-write', pattern: 'custom_peak_write(', label: 'audio peak recorder' }],
        },
    });
    const result = resolveReport(parseReportFile(validFrameYaml(bundle)), bundle);
    assert.equal(result.ok, true, renderFindingsText(result.findings));
    assert.ok(result.model?.frame);

    const frame = result.model.frame;
    assert.equal(frame.gpuRuns[0].revisionStatus, 'mismatch');
    assert.equal(frame.steps[0].writes[0].proof, 'call-shape');
    assert.equal(frame.steps[1].reads[0].proof, 'authored');
    assert.equal(frame.steps[1].writes[0].proof, 'call-shape');
    assert.equal(frame.steps[1].coalesces.proof, 'measured');
    assert.equal(frame.steps[2].writes[0].proof, 'call-shape');
    assert.equal(frame.steps[3].reads[0].proof, 'call-shape');
    assert.equal(frame.steps[3].reads[1].proof, 'authored');

    const text = renderReportText(result.model);
    assert.match(text, /frame "Audio DSP to waterfall passes" \(head\)/);
    assert.match(text, /scope=partial revision=mismatch !/);
    assert.match(text, /64 records → 1 GPU pass \[measured\]/);
    assert.match(text, /timestamps=unmeasured/);
    assert.match(text, /\[call-shape\]/);
    assert.match(text, /\[authored\]/);
    assert.match(text, /hazards \(YAML consistency, not code proof\):/);
    assert.match(text, /none \[consistency\]/);
    assert.doesNotMatch(text, /timestamps=0/);

    const { page } = await renderReportPages(result.model);
    assert.match(page, /class="frame-pic"/);
    assert.match(page, /64 → 1 pass \[measured\]/);
    assert.match(page, /class="fedge f-upload\b/);
    assert.match(page, /class="fedge f-write\b/);
    assert.match(page, /class="fedge f-read\b/);
    assert.match(page, /<span class="caution">! <\/span>mismatch/);
    assert.match(page, /timestamps: unmeasured/);
    assert.match(page, /id="p-frame-step-fft-spectrum"/);
    assert.match(page, /id="p-frame-acc-waterfall-r-0"/);
    assert.doesNotMatch(page, /class="fedge[^"]*fault"/);
});

test('frame check fails on YAML consistency hazards and contradicting LoadOp', async () => {
    const bundle = await makeAudioBundle();
    const brokenYaml = `format: archlens-report/1
baseRevision: '${bundle.review.base.revision}'
headRevision: '${bundle.review.head.revision}'
fingerprint: '${bundle.review.fingerprint}'
title: Broken frame graph
frame:
  title: Broken frame
  resources:
    - { id: spectrum-tex, title: Spectrum texture }
    - { id: unseeded-tex, title: Unseeded texture }
  steps:
    - id: bad-pass
      title: Conflicting pass
      kind: render-pass
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '12-15', quote: 'LoadOp::Load' }]
      reads:
        - { resource: spectrum-tex, mode: sample, version: v0 }
        - { resource: unseeded-tex, mode: sample, version: v0 }
      writes:
        - { resource: spectrum-tex, mode: clear-write, loadOp: clear, version: v0,
            anchor: { at: head, file: src/audio/spectrum.rs, lines: '14', quote: 'LoadOp::Load' } }
`;
    const result = resolveReport(parseReportFile(brokenYaml), bundle);
    assert.equal(result.ok, false);
    const failMessages = result.findings.filter((f) => f.level === 'fail').map((f) => f.message);
    assert.ok(
        failMessages.some((m) => /LoadOp::Load, contradicting clear/.test(m)),
        failMessages.join('\n'),
    );
    assert.ok(
        failMessages.some((m) => /YAML consistency \(not code proof\).*reads "unseeded-tex@v0"/.test(m)),
        failMessages.join('\n'),
    );
    assert.ok(
        failMessages.some((m) =>
            /YAML consistency \(not code proof\).*both reads .* and writes .* "spectrum-tex@v0"/.test(m),
        ),
        failMessages.join('\n'),
    );
});

test('a gpu-frame document keeps its own revision, so a manifest that disagrees is a mismatch', () => {
    const raw = JSON.stringify({
        schemaVersion: 1,
        revision: '111111111111',
        backend: 'webgpu',
        scope: 'partial',
        scenario: {},
        measured: { passCounts: false, timestamps: false, resourceAccesses: false },
        passes: [{ id: 'fft-spectrum', kind: 'render-pass', anchor: { file: 'src/audio/spectrum.rs', line: 5 } }],
    });
    const result = parseGpuFrame(
        { raw, sourcePath: 'evidence/synth-gpu-frame.json', revision: '222222222222' },
        { headRevision: '222222222222' },
    );
    assert.equal(result.facts.revision, '111111111111');
    assert.equal(result.checks.revision.status, 'mismatch');
});

test('coalescing is measured only when the GPU encoded fewer passes than it recorded ops', async () => {
    const bundle = await makeAudioBundle({ passExtra: { encodedPasses: 64 } });
    const result = resolveReport(parseReportFile(validFrameYaml(bundle)), bundle);
    assert.equal(result.ok, true, renderFindingsText(result.findings));
    const step = result.model.frame.steps.find((s) => s.id === 'fft-spectrum');
    assert.equal(step.measurements[0].encodedPasses, 64);
    assert.notEqual(step.coalesces.proof, 'measured');
});

test('a measured access proof requires the slot to match when both the YAML and the trace give one', async () => {
    const bundle = await makeAudioBundle({
        measuredExtra: { resourceAccesses: true },
        passExtra: { accesses: [{ resource: 'spectrum-tex', mode: 'sample', slot: 'trace-slot', version: 'v0' }] },
    });
    const yamlFor = (slot) => `format: archlens-report/1
baseRevision: '${bundle.review.base.revision}'
headRevision: '${bundle.review.head.revision}'
fingerprint: '${bundle.review.fingerprint}'
title: Slot proof
frame:
  title: Slot proof
  source: evidence/synth-gpu-frame.json
  resources:
    - { id: spectrum-tex, title: Spectrum texture, seeded: true }
  steps:
    - id: fft-spectrum
      title: Render spectrum pass
      kind: render-pass
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '4-8', quote: 'begin_render_pass' }]
      reads:
        - { resource: spectrum-tex, mode: sample, slot: '${slot}', version: v0 }
`;
    const proofOf = (slot) => {
        const result = resolveReport(parseReportFile(yamlFor(slot)), bundle);
        assert.equal(result.ok, true, renderFindingsText(result.findings));
        return result.model.frame.steps[0].reads[0].proof;
    };
    assert.notEqual(proofOf('yaml-slot'), 'measured');
    assert.equal(proofOf('trace-slot'), 'measured');
});

test('call-shape needs a pattern on the anchored lines of a resource or step; otherwise the proof is authored', async () => {
    const bundle = await makeAudioBundle();
    const result = resolveReport(
        parseReportFile(`format: archlens-report/1
baseRevision: '${bundle.review.base.revision}'
headRevision: '${bundle.review.head.revision}'
fingerprint: '${bundle.review.fingerprint}'
title: Authored proofs
frame:
  title: Authored proofs
  resources:
    - { id: peak-buf, title: Peak hold buffer, anchor: { at: head, file: src/audio/spectrum.rs, lines: '9', quote: 'record_peaks' } }
  steps:
    - id: peak-hold
      title: Record peak hold
      kind: render-pass
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '9-11', quote: 'custom_peak_write' }]
      writes:
        - { resource: peak-buf, mode: clear-write, version: v0 }
`),
        bundle,
    );
    assert.equal(result.ok, true, renderFindingsText(result.findings));
    const panel = (id) => result.model.panels.find((p) => p.id === id);
    assert.equal(panel('frame-step-peak-hold').frame.proof, 'authored');
    assert.equal(panel('frame-res-peak-buf_v0').frame.proof, 'authored');
});

test('frame.source limits the frame to the gpu-frame input it names', async () => {
    const base = { ...snapshotFromText(AUDIO_FILES, 'Before'), revision: '111111111111' };
    const head = { ...snapshotFromText(AUDIO_FILES, 'After'), revision: '222222222222' };
    const gpuFor = (sourcePath, encodedPasses) =>
        parseGpuFrame(
            {
                raw: JSON.stringify({
                    schemaVersion: 1,
                    revision: '222222222222',
                    backend: 'webgpu',
                    scope: 'partial',
                    scenario: { fixture: sourcePath },
                    measured: { passCounts: true, timestamps: false, resourceAccesses: false },
                    passes: [
                        {
                            id: 'fft-spectrum',
                            kind: 'render-pass',
                            recordedOps: 64,
                            encodedPasses,
                            anchor: { file: 'src/audio/spectrum.rs', line: 5 },
                        },
                    ],
                }),
                sourcePath,
            },
            { headRevision: head.revision, capturedFiles: head.files },
        );
    const bundle = await assembleReviewBundle(base, head, {
        config: validateConfig({}),
        gpuFrame: { head: [gpuFor('evidence/a.json', 1), gpuFor('evidence/b.json', 64)] },
        title: 'Two gpu inputs',
    });
    const yaml = validFrameYaml(bundle).replace('source: evidence/synth-gpu-frame.json', 'source: evidence/a.json');
    const result = resolveReport(parseReportFile(yaml), bundle);
    assert.equal(result.ok, true, renderFindingsText(result.findings));
    assert.deepEqual(
        result.model.frame.gpuRuns.map((r) => r.sourcePath),
        ['evidence/a.json'],
    );
    const step = result.model.frame.steps.find((s) => s.id === 'fft-spectrum');
    assert.deepEqual(
        step.measurements.map((m) => m.encodedPasses),
        [1],
    );
});

test('a loadOp-scoped rule skips an access without loadOp, coalescing ignores config rules, and every write is checked', async () => {
    const bundle = await makeAudioBundle({
        frameConfig: {
            callShapes: [{ mode: 'clear-write', loadOp: 'clear', pattern: 'custom_peak_write(', label: 'peak' }],
        },
    });
    const scoped = resolveReport(
        parseReportFile(`format: archlens-report/1
baseRevision: '${bundle.review.base.revision}'
headRevision: '${bundle.review.head.revision}'
fingerprint: '${bundle.review.fingerprint}'
title: Scoped rule
frame:
  title: Scoped rule
  resources:
    - { id: peak-buf, title: Peak hold buffer }
  steps:
    - id: peak-hold
      title: Record peak hold
      kind: render-pass
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '9-11', quote: 'custom_peak_write' }]
      coalesces: { anchor: { at: head, file: src/audio/spectrum.rs, lines: '10', quote: 'custom_peak_write' } }
      writes:
        - { resource: peak-buf, mode: clear-write, version: v0,
            anchor: { at: head, file: src/audio/spectrum.rs, lines: '10', quote: 'custom_peak_write' } }
`),
        bundle,
    );
    assert.equal(scoped.ok, true, renderFindingsText(scoped.findings));
    const step = scoped.model.frame.steps.find((s) => s.id === 'peak-hold');
    assert.equal(step.writes[0].proof, 'authored');
    assert.notEqual(step.coalesces.proof, 'call-shape');

    const multiWrite = resolveReport(
        parseReportFile(`format: archlens-report/1
baseRevision: '${bundle.review.base.revision}'
headRevision: '${bundle.review.head.revision}'
fingerprint: '${bundle.review.fingerprint}'
title: Multi-write loadOp
frame:
  title: Multi-write loadOp
  resources:
    - { id: spectrum-tex, title: Spectrum texture }
    - { id: peak-buf, title: Peak hold buffer }
  steps:
    - id: fft-spectrum
      title: Render spectrum pass
      kind: render-pass
      anchors: [{ at: head, file: src/audio/spectrum.rs, lines: '4-8', quote: 'begin_render_pass' }]
      writes:
        - { resource: spectrum-tex, mode: clear-write, version: v0 }
        - { resource: peak-buf, mode: load-write, version: v0 }
`),
        bundle,
        { previewOnFault: true },
    );
    assert.equal(multiWrite.ok, false);
    assert.ok(
        multiWrite.findings.some(
            (f) => f.level === 'fail' && /write loadOp "load" contradicts gpu-frame loadOp "clear"/.test(f.message),
        ),
        renderFindingsText(multiWrite.findings),
    );
    const conflictingWrite = multiWrite.model.frame.steps.find((s) => s.id === 'fft-spectrum').writes[1];
    assert.equal(conflictingWrite.proof, 'fault');
    assert.equal(conflictingWrite.hazard, true);
    assert.match(conflictingWrite.proofDetail, /write loadOp "load" contradicts gpu-frame loadOp "clear"/);
});

test('multi-row frameSvg wraps rows dynamically to stay within the 2:1 aspect ratio ceiling', async () => {
    for (const stepCount of [4, 5]) {
        const steps = Array.from({ length: stepCount }, (_, idx) => ({
            id: `step-${idx}`,
            order: idx,
            title: `Render pass stage ${idx + 1} with wide label`,
            kind: 'render-pass',
            panelId: `p-${idx}`,
            reads:
                idx > 0
                    ? [
                          {
                              id: `r-${idx}`,
                              resource: 'tex',
                              resourceTitle: 'SceneColor',
                              version: `v${idx - 1}`,
                              mode: 'sample',
                              direction: 'read',
                              proof: 'authored',
                              panelId: `p-${idx}`,
                          },
                      ]
                    : [],
            writes: [
                {
                    id: `w-${idx}`,
                    resource: 'tex',
                    resourceTitle: 'SceneColor',
                    version: `v${idx}`,
                    mode: 'clear-write',
                    direction: 'write',
                    proof: 'authored',
                    panelId: `p-${idx}`,
                },
            ],
            measurements: [],
        }));
        const resources = Array.from({ length: stepCount }, (_, idx) => ({
            resource: 'tex',
            version: `v${idx}`,
            title: 'SceneColor',
            panelId: `res-${idx}`,
        }));
        const svg = await frameSvg({ title: `${stepCount}-step frame`, steps, resources });
        const match = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
        assert.ok(match, svg);
        const w = Number(match[1]);
        const h = Number(match[2]);
        const rowsCount = (svg.match(/class="frame-row"/g) ?? []).length;
        const limit = rowsCount <= 1 ? 4.5 : 2.0;
        assert.ok(w / h <= limit, `${stepCount}-step aspect ${w}x${h} (${(w / h).toFixed(2)}:1) exceeds ${limit}:1`);
        assert.ok(w / h >= 0.45, `${stepCount}-step aspect ${w}x${h} below 0.45:1`);
    }
});
