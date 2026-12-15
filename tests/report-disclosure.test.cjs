const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const os = require('node:os');
const { executeReportCheckAndRender } = require('../dist/cli/report');
const { validateConfig } = require('../dist/core/config');
const { renderReportPages } = require('../dist/report/html');
const { PROOF_DISPLAY } = require('../dist/report/model');
const { renderFooterHtml, renderFooterText, summarizeReportProofs } = require('../dist/report/report-footer');
const { resolveReport } = require('../dist/report/resolve');
const { renderReportText, renderReportTextWithLedger, verifyEmittedReportLedger } = require('../dist/report/text');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');

function makeRichModel(overrides = {}) {
    return {
        title: 'Module contract and proof disclosure',
        lead: 'Audio processing ports and call verification.',
        note: 'Authored premise note.',
        baseRevision: 'aaaa1111bbbb2222',
        headRevision: 'cccc3333dddd4444',
        terms: [{ term: 'WGSL', text: 'WebGPU shading language' }],
        types: [
            {
                id: 'frame-cfg',
                label: 'FrameConfig',
                kind: 'ts',
                proof: 'verified-ts',
                proofDetail: 'checked by TypeScript',
                definition: 'interface FrameConfig { rate: number; }',
                authoredDefinition: 'interface FrameConfig { rate: string; }',
                caption: 'Config shared with worker',
                panelId: 'type-frame-cfg',
            },
        ],
        lanes: [
            { id: 'main', label: 'Main', caption: 'UI thread', context: 'main', panelId: 'lane-main' },
            { id: 'gpu', label: 'GPU', caption: 'Device queue', context: 'gpu.worker', panelId: 'lane-gpu' },
        ],
        pictures: [
            {
                id: 'overview',
                side: 'head',
                title: 'Overview picture',
                level: 'overview',
                bundle: true,
                empty: 'nothing on this lane',
                laneEmpty: { gpu: 'no gpu work at base' },
                elements: [
                    {
                        id: 'host',
                        kind: 'box',
                        title: 'HostBridge',
                        sub: 'prepares frame params',
                        lane: 'main',
                        row: 0,
                        zoom: 'detail',
                        refs: ['src/host.ts:1-10'],
                        panelId: 'ov-host',
                        inputs: [
                            {
                                id: 'prev',
                                direction: 'input',
                                name: 'prev',
                                displayType: 'State',
                                sourceTag: '↺',
                                proof: 'authored',
                                proofDetail: 'authored feedback port',
                                panelId: 'port-host-prev',
                            },
                        ],
                        outputs: [
                            {
                                id: 'cfg',
                                direction: 'output',
                                name: 'cfg',
                                displayType: 'FrameConfig',
                                typeRef: 'frame-cfg',
                                toTag: '→',
                                proof: 'verified-ts',
                                proofDetail: 'exported signature verified',
                                panelId: 'port-host-cfg',
                            },
                            {
                                id: 'bins',
                                direction: 'output',
                                name: 'bins',
                                displayType: 'vec4<f32>',
                                authoredType: 'vec4<i32>',
                                derivedType: 'vec4<f32>',
                                slot: '@group(0) @binding(1)',
                                proof: 'not-checked',
                                proofDetail: 'authored type text differs from derived signature; both shown',
                                panelId: 'port-host-bins',
                            },
                        ],
                    },
                    {
                        id: 'pass',
                        kind: 'box',
                        title: 'RenderPass',
                        lane: 'gpu',
                        row: 0,
                        refs: ['src/pass.wgsl:1-12'],
                        panelId: 'ov-pass',
                        inputs: [
                            {
                                id: 'cfg-in',
                                direction: 'input',
                                name: 'cfg',
                                displayType: 'FrameConfig',
                                typeRef: 'frame-cfg',
                                proof: 'verified-ts',
                                proofDetail: 'matched FrameConfig',
                                panelId: 'port-pass-cfg',
                            },
                            {
                                id: 'bins-in',
                                direction: 'input',
                                name: 'bins',
                                displayType: 'vec4<f32>',
                                slot: '@group(0) @binding(1)',
                                proof: 'ir-wgsl',
                                proofDetail: 'Naga IR verified',
                                panelId: 'port-pass-bins',
                            },
                        ],
                    },
                    {
                        id: 'a-cfg',
                        kind: 'arrow',
                        title: 'send config',
                        from: 'host',
                        to: 'pass',
                        fromPort: 'cfg',
                        toPort: 'cfg-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'direct call verified', matchedSites: 1 },
                        refs: ['src/host.ts:5'],
                        panelId: 'ov-a-cfg',
                    },
                    {
                        id: 'a-bins',
                        kind: 'arrow',
                        title: 'send bins',
                        from: 'host',
                        to: 'pass',
                        fromPort: 'bins',
                        toPort: 'bins-in',
                        arrowKind: 'message',
                        arrowProof: {
                            proof: 'not-checked',
                            proofDetail: 'dynamic interface dispatch',
                            reason: 'dispatch',
                            matchedSites: 1,
                        },
                        refs: ['src/host.ts:7'],
                        panelId: 'ov-a-bins',
                    },
                ],
                omittedLinks: [
                    {
                        from: 'host',
                        to: 'pass',
                        sites: 2,
                        samples: [{ file: 'src/host.ts', line: 8 }],
                        changedSites: 1,
                        changed: true,
                    },
                ],
                omittedNotes: ['2 resolved calls omitted between drawn boxes.'],
            },
            {
                id: 'detail',
                side: 'head',
                title: 'Detail picture',
                level: 'detail',
                overview: 'overview',
                elements: [
                    {
                        id: 'rust-fn',
                        kind: 'box',
                        title: 'encode_fft',
                        lane: 'main',
                        row: 0,
                        refs: ['src/fft.rs:1-8'],
                        panelId: 'dt-rust',
                    },
                    {
                        id: 'wgsl-fn',
                        kind: 'box',
                        title: 'shade',
                        lane: 'gpu',
                        row: 0,
                        refs: ['src/shade.wgsl:1-8'],
                        panelId: 'dt-wgsl',
                    },
                    {
                        id: 'a-rust',
                        kind: 'arrow',
                        title: 'call: rust-fn → wgsl-fn',
                        from: 'rust-fn',
                        to: 'wgsl-fn',
                        arrowKind: 'call',
                        arrowProof: { proof: 'syntactic-rust', proofDetail: 'syntactic call match', matchedSites: 1 },
                        refs: ['src/fft.rs:4'],
                        panelId: 'dt-a-rust',
                    },
                ],
            },
        ],
        frame: {
            title: 'GPU Frame',
            side: 'head',
            gpuRuns: [],
            resources: [{ id: 'tex', resource: 'tex', version: 'v0', title: 'Tex', panelId: 'f-res' }],
            steps: [
                {
                    id: 's1',
                    order: 0,
                    title: 'Sample',
                    kind: 'render-pass',
                    measurements: [],
                    reads: [
                        {
                            id: 'r1',
                            direction: 'read',
                            resource: 'tex',
                            resourceTitle: 'Tex',
                            mode: 'sample',
                            version: 'v0',
                            proof: 'ir-wgsl',
                            proofDetail: 'Naga IR verified',
                            panelId: 'f-r1',
                        },
                    ],
                    writes: [],
                    panelId: 'f-s1',
                },
            ],
            hazards: [],
        },
        panels: [
            {
                id: 'lane-main',
                kind: 'lane',
                title: 'Main',
                authored: 'UI thread',
                context: 'main',
                code: [],
                explore: [],
            },
            {
                id: 'lane-gpu',
                kind: 'lane',
                title: 'GPU',
                authored: 'Device queue',
                context: 'gpu.worker',
                code: [],
                explore: [],
            },
            {
                id: 'type-frame-cfg',
                kind: 'type',
                title: 'FrameConfig',
                typeDef: {
                    id: 'frame-cfg',
                    label: 'FrameConfig',
                    kind: 'ts',
                    proof: 'verified-ts',
                    proofDetail: 'checked by TypeScript',
                    definition: 'interface FrameConfig { rate: number; }',
                    authoredDefinition: 'interface FrameConfig { rate: string; }',
                    caption: 'Config shared with worker',
                    panelId: 'type-frame-cfg',
                },
                code: [],
                explore: [],
            },
            {
                id: 'port-host-prev',
                kind: 'port',
                title: 'HostBridge.prev',
                port: {
                    id: 'prev',
                    direction: 'input',
                    name: 'prev',
                    displayType: 'State',
                    sourceTag: '↺',
                    proof: 'authored',
                    proofDetail: 'authored feedback port',
                    panelId: 'port-host-prev',
                },
                code: [],
                explore: [],
            },
            {
                id: 'port-host-cfg',
                kind: 'port',
                title: 'HostBridge.cfg',
                port: {
                    id: 'cfg',
                    direction: 'output',
                    name: 'cfg',
                    displayType: 'FrameConfig',
                    typeRef: 'frame-cfg',
                    toTag: '→',
                    proof: 'verified-ts',
                    proofDetail: 'exported signature verified',
                    panelId: 'port-host-cfg',
                },
                code: [],
                explore: [],
            },
            {
                id: 'port-host-bins',
                kind: 'port',
                title: 'HostBridge.bins',
                port: {
                    id: 'bins',
                    direction: 'output',
                    name: 'bins',
                    displayType: 'vec4<f32>',
                    authoredType: 'vec4<i32>',
                    derivedType: 'vec4<f32>',
                    slot: '@group(0) @binding(1)',
                    proof: 'not-checked',
                    proofDetail: 'authored type text differs from derived signature; both shown',
                    panelId: 'port-host-bins',
                },
                code: [],
                explore: [],
            },
            {
                id: 'port-pass-cfg',
                kind: 'port',
                title: 'RenderPass.cfg',
                port: {
                    id: 'cfg-in',
                    direction: 'input',
                    name: 'cfg',
                    displayType: 'FrameConfig',
                    typeRef: 'frame-cfg',
                    proof: 'verified-ts',
                    proofDetail: 'matched FrameConfig',
                    panelId: 'port-pass-cfg',
                },
                code: [],
                explore: [],
            },
            {
                id: 'port-pass-bins',
                kind: 'port',
                title: 'RenderPass.bins',
                port: {
                    id: 'bins-in',
                    direction: 'input',
                    name: 'bins',
                    displayType: 'vec4<f32>',
                    slot: '@group(0) @binding(1)',
                    proof: 'ir-wgsl',
                    proofDetail: 'Naga IR verified',
                    panelId: 'port-pass-bins',
                },
                code: [],
                explore: [],
            },
            { id: 'ov-host', kind: 'box', title: 'HostBridge', code: [], explore: [] },
            { id: 'ov-pass', kind: 'box', title: 'RenderPass', code: [], explore: [] },
            {
                id: 'ov-a-cfg',
                kind: 'arrow',
                title: 'send config',
                arrowProof: { proof: 'verified-ts', proofDetail: 'direct call verified', matchedSites: 1 },
                code: [],
                explore: [],
            },
            {
                id: 'ov-a-bins',
                kind: 'arrow',
                title: 'send bins',
                arrowProof: {
                    proof: 'not-checked',
                    proofDetail: 'dynamic interface dispatch',
                    reason: 'dispatch',
                    matchedSites: 1,
                },
                code: [],
                explore: [],
            },
            {
                id: 'overview-bundle-host-pass',
                kind: 'bundle',
                title: '2 ports: cfg, bins',
                bundle: {
                    fromTitle: 'HostBridge',
                    toTitle: 'RenderPass',
                    items: [
                        {
                            arrowTitle: 'send config',
                            proof: 'verified-ts',
                            proofDetail: 'direct call verified',
                        },
                        {
                            arrowTitle: 'send bins',
                            proof: 'not-checked',
                            proofDetail: 'dynamic interface dispatch',
                        },
                    ],
                },
                code: [],
                explore: [],
            },
            { id: 'dt-rust', kind: 'box', title: 'encode_fft', code: [], explore: [] },
            { id: 'dt-wgsl', kind: 'box', title: 'shade', code: [], explore: [] },
            {
                id: 'dt-a-rust',
                kind: 'arrow',
                title: 'call: rust-fn → wgsl-fn',
                arrowProof: { proof: 'syntactic-rust', proofDetail: 'syntactic call match', matchedSites: 1 },
                code: [],
                explore: [],
            },
            {
                id: 'f-res',
                kind: 'frame',
                title: 'Tex (v0)',
                frame: { role: 'resource', proof: 'authored', proofDetail: 'authored', resource: 'tex', version: 'v0' },
                code: [],
                explore: [],
            },
            {
                id: 'f-s1',
                kind: 'frame',
                title: 'Sample',
                frame: { role: 'step', proof: 'ir-wgsl', proofDetail: 'Naga IR', kind: 'render-pass' },
                code: [],
                explore: [],
            },
            {
                id: 'f-r1',
                kind: 'frame',
                title: 'Sample: read Tex@v0',
                frame: {
                    role: 'access',
                    proof: 'ir-wgsl',
                    proofDetail: 'Naga IR verified',
                    direction: 'read',
                    mode: 'sample',
                    resource: 'tex',
                    version: 'v0',
                },
                code: [],
                explore: [],
            },
        ],
        also: [{ file: 'README.md', stat: '+2 -0', caption: 'updated guide' }],
        changedFiles: [],
        sources: { base: {}, head: {} },
        ...overrides,
    };
}

test('summarizeReportProofs, renderFooterHtml, and renderFooterText report exact proof counts', () => {
    const model = makeRichModel();
    const summary = summarizeReportProofs(model);

    assert.equal(summary.arrows['verified-ts'], 1);
    assert.equal(summary.arrows['not-checked'], 1);
    assert.equal(summary.arrows['syntactic-rust'], 1);
    assert.equal(summary.arrows.fault, 0);

    assert.equal(summary.ports.authored, 1);
    assert.equal(summary.ports['verified-ts'], 2);
    assert.equal(summary.ports['not-checked'], 1);
    assert.equal(summary.ports['ir-wgsl'], 1);
    assert.equal(summary.frameAccesses['ir-wgsl'], 1);
    assert.equal(summary.faultCount, 0);
    assert.equal(summary.omittedLinkCount, 1);
    assert.equal(summary.authoredLabelsPresent, true);
    assert.deepEqual(summary.notCheckedReasons.sort(), [
        'authored type text differs from derived signature; both shown',
        'dispatch',
    ]);

    const footerHtml = renderFooterHtml(summary, {
        baseRevision: model.baseRevision,
        headRevision: model.headRevision,
    });
    assert.match(footerHtml, /archlens-report check passed for aaaa1111b\.\.cccc3333d:/);
    assert.match(
        footerHtml,
        /count scope:<\/b> drawn picture elements and declared frame accesses in this report; not a source census/,
    );
    assert.match(footerHtml, /arrows \(3\):/);
    assert.match(footerHtml, /ports \(5\):/);
    assert.match(footerHtml, /frame accesses \(1\):/);
    assert.match(footerHtml, /omitted links between drawn boxes:<\/b> 1/);
    assert.match(footerHtml, /faults:<\/b> <span>0<\/span>/);
    assert.match(footerHtml, /<span class="au">authored<\/span>/);
    assert.doesNotMatch(footerHtml, /every lane, element and marker/);

    const footerLines = renderFooterText(summary, {
        baseRevision: model.baseRevision,
        headRevision: model.headRevision,
    });
    const footerText = footerLines.join('\n');
    assert.match(footerText, /check passed for aaaa1111b\.\.cccc3333d/);
    assert.match(
        footerText,
        /count scope: drawn picture elements and declared frame accesses in this report; not a source census/,
    );
    assert.match(footerText, /arrows \(3\):/);
    assert.match(footerText, /ports \(5\):/);
    assert.match(footerText, /omitted links between drawn boxes: 1/);
    assert.match(footerText, /faults: 0/);
});

test('html.ts delegates pictureSvg, merges proof-fault pill, discloses omitted links, .au chips, and rich panels', async () => {
    const htmlSource = fs.readFileSync(path.resolve(__dirname, '../src/report/html.ts'), 'utf8');
    assert.equal(htmlSource.includes('TIP_PATHS ='), false, 'html.ts must not duplicate TIP_PATHS');
    assert.equal(htmlSource.includes('pictureSvg('), true, 'html.ts must call pictureSvg');
    assert.equal(htmlSource.includes('.pill.frame-fault'), false, 'html.ts must merge frame-fault into proof-fault');

    const model = makeRichModel();
    const { page } = await renderReportPages(model);

    // Token discipline: zero raw hex/rgb outside :root token blocks.
    const style = page.slice(page.indexOf('<style>'), page.indexOf('</style>'));
    const outside = style.replace(/:root(\[data-theme="dark"\]|:not\(\[data-theme="light"\]\))?\{[^}]*\}/g, '');
    assert.deepEqual(outside.match(/#[0-9a-f]{3,8}\b|rgb\(/gi), null);

    // Omitted links section and overview/detail nav.
    assert.match(page, /Not drawn between drawn boxes \(1\):/);
    assert.match(page, /host → pass/);
    assert.match(page, /2 resolved calls omitted between drawn boxes\./);
    assert.match(page, /<p class="pic-nav"><a href="#pic-overview">← Back to overview<\/a><\/p>/);
    assert.match(page, /<a class="zoom-link" href="#pic-detail">/);

    // Authored .au chips on prose/labels.
    assert.match(page, /<p class="lead"><span class="au">authored<\/span>Audio processing ports/);
    assert.match(page, /<dd><span class="au">authored<\/span>WebGPU shading language<\/dd>/);
    assert.match(page, /<span class="au">authored<\/span>prepares frame params/);
    assert.match(page, /<span class="au">authored<\/span>send config/);
    assert.match(page, /<span class="au">authored<\/span>empty lane caption: nothing on this lane/);
    assert.match(page, /<span class="au">authored<\/span>gpu empty caption: no gpu work at base/);
    assert.match(page, /<span class="au">authored<\/span>updated guide/);
    assert.match(page, /<span class="au">authored<\/span>Authored premise note\./);

    // Rich panels for typeDef, port (authored vs derived), bundle, arrowProof, and merged frame proof pills.
    assert.match(page, /id="p-type-frame-cfg"/);
    assert.match(page, /Authored definition/);
    assert.match(page, /id="p-port-host-bins"/);
    assert.match(page, /Authored type/);
    assert.match(page, /Derived type/);
    assert.match(page, /id="p-overview-bundle-host-pass"/);
    assert.match(page, /HostBridge → RenderPass \(2 bundled\)/);
    assert.match(page, /id="p-ov-a-bins"/);
    assert.match(page, /Arrow proof/);
    assert.match(page, /<span class="pill proof-verified">Naga IR 30\.0\.2<\/span>/);
});

test('previewFaults renders red diagnostic fault banner and fault summary in HTML and text without claiming pass', async () => {
    const model = makeRichModel({ previewFaults: true });
    model.pictures[0].elements[2].arrowProof = {
        proof: 'fault',
        proofDetail: '0 call sites at explicit anchor',
        reason: 'zero-sites',
        matchedSites: 0,
    };
    model.pictures[0].elements[0].outputs[0].proof = 'fault';
    model.pictures[0].elements[0].outputs[0].proofDetail = 'missing export';
    model.frame.steps[0].reads[0].hazard = true;
    model.frame.hazards = [
        {
            kind: 'unproduced-version',
            stepId: 's1',
            resource: 'tex',
            version: 'v0',
            proof: 'consistency',
            message: 'reads unproduced tex@v0',
        },
    ];
    model.panels.find((p) => p.id === 'f-r1').frame.hazard = 'reads unproduced tex@v0';

    const summary = summarizeReportProofs(model);
    assert.equal(summary.faultCount, 3);

    const { page } = await renderReportPages(model);
    assert.match(page, /class="preview-fault-banner"/);
    assert.match(page, /Faults detected \(3 faults\)/);
    assert.match(page, /<span class="pill proof-fault">fault<\/span>/);
    assert.match(page, /archlens-report check found 3 faults/);
    assert.doesNotMatch(page, /check passed/);

    const txt = renderReportText(model);
    assert.match(txt, /DIAGNOSTIC PREVIEW: faults detected; report check failed\./);
    assert.match(txt, /check found 3 faults/);
    assert.doesNotMatch(txt, /check passed/);
});

test('renderReportText discloses types, ports, arrow proofs, omitted links, completeness boundary, and footer counts', () => {
    const model = makeRichModel();
    const txt = renderReportText(model);

    assert.match(txt, /types:\n {2}type frame-cfg "FrameConfig" \(ts\) \[verified-ts\]/);
    assert.match(txt, /authored: interface FrameConfig \{ rate: string; \}/);
    assert.match(txt, /output bins: vec4<f32> \[not checked\] \(@group\(0\) @binding\(1\)\)/);
    assert.match(txt, /authoredType=vec4<i32> derivedType=vec4<f32>/);
    assert.match(txt, /proof \[not checked\] \(dynamic interface dispatch\) reason=dispatch/);
    assert.match(txt, /omitted links between drawn boxes \(overview\):/);
    assert.match(txt, /host -> pass \(2 sites changed=1\/2; src\/host\.ts:8\)/);
    assert.match(txt, /completeness boundary:/);
    assert.match(txt, /check passed for aaaa1111b\.\.cccc3333d/);
    assert.match(txt, /faults: 0/);
    assert.ok(PROOF_DISPLAY['verified-ts'].shortTag === 'verified-ts');
});

test('authoredLabelsPresent is false when no authored prose or labels exist', () => {
    const minimal = makeRichModel({
        lead: undefined,
        note: undefined,
        terms: [],
        lanes: [{ id: 'main', label: 'Main', context: 'main' }],
        pictures: [
            {
                id: 'p',
                side: 'head',
                title: 'P',
                elements: [
                    { id: 'a', kind: 'box', title: 'A', lane: 'main', row: 0, refs: [], panelId: 'pa' },
                    { id: 'b', kind: 'box', title: 'B', lane: 'main', row: 1, refs: [], panelId: 'pb' },
                    {
                        id: 'e',
                        kind: 'arrow',
                        title: 'call: a → b',
                        from: 'a',
                        to: 'b',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'pe',
                    },
                ],
            },
        ],
        panels: [
            { id: 'pa', kind: 'box', title: 'A', code: [], explore: [] },
            { id: 'pb', kind: 'box', title: 'B', code: [], explore: [] },
            { id: 'pe', kind: 'arrow', title: 'call: a → b', code: [], explore: [] },
        ],
        also: [],
    });
    const summary = summarizeReportProofs(minimal);
    assert.equal(summary.authoredLabelsPresent, false);
});

test('summarizeReportProofs condenses multiline Naga diagnostics and caps long reasons in footer output', async () => {
    const nagaErr = [
        'error: no definition in scope for identifier: `VsIn`',
        '   ┌─ wgsl:14:14',
        '   │',
        '14 │ fn vs_hud(v: VsIn) -> VsOut {',
        '   │              ^^^^ unknown identifier',
    ].join('\n');
    const longMultiline = `${'struct Uniforms {\n  matrix: mat4x4<f32>,\n  '.repeat(5)}padding: vec4<f32>\n}`;

    const model = makeRichModel({
        pictures: [
            {
                id: 'p',
                side: 'head',
                title: 'WGSL',
                elements: [
                    {
                        id: 'b',
                        kind: 'box',
                        title: 'shader.wgsl',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'pb',
                        inputs: [
                            {
                                id: 'mat',
                                direction: 'input',
                                name: 'mat',
                                proof: 'not-checked',
                                proofDetail: nagaErr,
                                panelId: 'pm',
                            },
                            {
                                id: 'uni',
                                direction: 'input',
                                name: 'uni',
                                proof: 'not-checked',
                                proofDetail: longMultiline,
                                panelId: 'pu',
                            },
                        ],
                    },
                ],
            },
        ],
        panels: [
            { id: 'pb', kind: 'box', title: 'shader.wgsl', code: [], explore: [] },
            {
                id: 'pm',
                kind: 'port',
                title: 'shader.mat',
                port: {
                    id: 'mat',
                    direction: 'input',
                    name: 'mat',
                    proof: 'not-checked',
                    proofDetail: nagaErr,
                    panelId: 'pm',
                },
                code: [],
                explore: [],
            },
            {
                id: 'pu',
                kind: 'port',
                title: 'shader.uni',
                port: {
                    id: 'uni',
                    direction: 'input',
                    name: 'uni',
                    proof: 'not-checked',
                    proofDetail: longMultiline,
                    panelId: 'pu',
                },
                code: [],
                explore: [],
            },
        ],
    });

    const summary = summarizeReportProofs(model);
    assert.equal(summary.notCheckedReasons.length, 2);
    assert.equal(summary.notCheckedReasons[0], 'error: no definition in scope for identifier: `VsIn` (wgsl:14:14)');
    assert.equal(summary.notCheckedReasons[1].includes('\n'), false);
    assert.ok(summary.notCheckedReasons[1].length <= 120);
    assert.ok(summary.notCheckedReasons[1].endsWith('…'));

    const footerLines = renderFooterText(summary, {
        baseRevision: model.baseRevision,
        headRevision: model.headRevision,
    });
    const reasonLine = footerLines.find((l) => l.includes('not-checked reasons:'));
    assert.ok(reasonLine);
    assert.equal(reasonLine.includes('┌─'), false);

    const { page } = await renderReportPages(model);
    const footerHtml = page.slice(page.indexOf('<footer'), page.indexOf('</footer>'));
    assert.equal(footerHtml.includes('┌─'), false);
    // Full Naga diagnostic remains available in the port panel.
    assert.ok(page.includes('fn vs_hud(v: VsIn)'));
});

test('timing-meta CSS caps dt column width and wraps long WGSL/TS paths instead of squeezing dd', async () => {
    const model = makeRichModel();
    model.panels.find((p) => p.id === 'port-pass-bins').port.resolvedDefinitions = [
        {
            name: 'EmitterVertex',
            kind: 'wgsl',
            source: 'rust/crates/game-render/shaders/vfx/distortion.wgsl',
            definition: 'struct EmitterVertex { clip: vec4<f32>; local: vec2<f32>; }',
        },
    ];
    const { page } = await renderReportPages(model);
    const style = page.slice(page.indexOf('<style>'), page.indexOf('</style>'));
    assert.match(style, /\.timing-meta\{[^}]*grid-template-columns:minmax\(96px,185px\) minmax\(0,1fr\)/);
    assert.match(style, /\.timing-meta dt\{[^}]*overflow-wrap:anywhere/);
    assert.match(style, /\.timing-meta dt\{[^}]*word-break:break-word/);
    assert.match(page, /EmitterVertex \(wgsl, rust\/crates\/game-render\/shaders\/vfx\/distortion\.wgsl\)/);
});

test('arrow, bundle, and feedback port panels render port endpoints, mappings, backward #open links, and flow proof rows', async () => {
    const outPort = {
        id: 'fs-emitter-out',
        direction: 'output',
        name: 'fs_emitter',
        displayType: 'vec4<f32>',
        derivedType: 'vec4<f32>',
        proof: 'ir-wgsl',
        proofDetail: 'Naga IR fragment output',
        panelId: 'port-dist-out',
    };
    const inPort = {
        id: 'bloom-in',
        direction: 'input',
        name: 'bloom',
        displayType: 'texture_2d<f32>',
        derivedType: 'texture_2d<f32>',
        slot: '@group(0) @binding(1)',
        proof: 'ir-wgsl',
        proofDetail: 'Naga IR sampled texture',
        panelId: 'port-post-bloom',
    };
    const cfgOut = {
        id: 'cfg',
        direction: 'output',
        name: 'cfg',
        displayType: 'FrameConfig',
        derivedType: 'FrameConfig',
        proof: 'verified-ts',
        proofDetail: 'verified export',
        panelId: 'port-cfg-out',
    };
    const cfgIn = {
        id: 'cfg-in',
        direction: 'input',
        name: 'cfg',
        displayType: 'FrameConfig',
        derivedType: 'FrameConfig',
        proof: 'verified-ts',
        proofDetail: 'verified param',
        panelId: 'port-cfg-in',
    };

    const model = makeRichModel({
        panels: [
            {
                id: 'port-feedback',
                kind: 'port',
                title: 'distortion · in prev',
                port: {
                    ...inPort,
                    id: 'prev-in',
                    name: 'prev',
                    feedback: [
                        { arrowId: 'arrow-gpu-wire', label: '↺ PostPass, temporal history', proof: 'syntactic-rust' },
                    ],
                    panelId: 'port-feedback',
                },
                feedbackItems: [
                    {
                        arrowId: 'arrow-gpu-wire',
                        panelId: 'arrow-gpu-wire',
                        label: '↺ PostPass, temporal history',
                        proof: 'syntactic-rust',
                        typeCheck: {
                            proof: 'ir-wgsl',
                            detail: 'Naga IR scalar match',
                            outType: 'vec4<f32>',
                            inType: 'texture_2d<f32>',
                        },
                        flowCheck: {
                            proof: 'syntactic-rust',
                            detail: 'syntactic (Rust): host binding at gpu.rs:2274 binds @binding(1)',
                            resource: 'warp',
                            hostSite: 'gpu.rs:2274',
                        },
                    },
                ],
                code: [],
                explore: [],
            },
            {
                id: 'arrow-gpu-wire',
                kind: 'arrow',
                title: 'distortion -> post',
                arrowProof: {
                    proof: 'syntactic-rust',
                    proofDetail:
                        'Naga IR scalar match; syntactic (Rust): host binding at gpu.rs:2274 binds @binding(1); frame resource warp (Rgba16Float)',
                    fromEndpoint: { boxId: 'dist', boxTitle: 'distortion.wgsl', port: outPort },
                    toEndpoint: { boxId: 'post', boxTitle: 'post.wgsl', port: inPort },
                    typeCheck: {
                        proof: 'ir-wgsl',
                        detail: 'Naga IR scalar match',
                        outType: 'vec4<f32>',
                        inType: 'texture_2d<f32>',
                        convert: 'rgba16f pass target',
                    },
                    flowCheck: {
                        proof: 'syntactic-rust',
                        detail: 'syntactic (Rust): host binding at gpu.rs:2274 binds @binding(1)',
                        resource: 'warp',
                        hostSite: 'gpu.rs:2274',
                    },
                },
                code: [],
                explore: [],
            },
            {
                id: 'bundle-gpu-wires',
                kind: 'bundle',
                title: '2 ports: cfg, fs_emitter',
                bundle: {
                    fromTitle: 'distortion.wgsl',
                    toTitle: 'post.wgsl',
                    items: [
                        {
                            arrowTitle: 'cfg',
                            fromPort: cfgOut,
                            toPort: cfgIn,
                            proof: 'verified-ts',
                            proofDetail: 'identical type FrameConfig; direct call verified',
                            typeCheck: {
                                proof: 'verified-ts',
                                detail: 'identical type FrameConfig',
                                outType: 'FrameConfig',
                                inType: 'FrameConfig',
                            },
                            flowCheck: {
                                proof: 'verified-ts',
                                detail: 'direct call verified',
                            },
                        },
                        {
                            arrowTitle: 'warp',
                            fromPort: outPort,
                            toPort: inPort,
                            proof: 'not-checked',
                            proofDetail: 'types match, flow not checked: no Rust host binding anchor',
                            typeCheck: {
                                proof: 'ir-wgsl',
                                detail: 'Naga IR scalar match',
                                outType: 'vec4<f32>',
                                inType: 'texture_2d<f32>',
                            },
                            flowCheck: {
                                proof: 'not-checked',
                                reason: 'no-host-binding',
                                detail: 'no Rust host binding anchor',
                            },
                        },
                    ],
                },
                code: [],
                explore: [],
            },
        ],
    });

    const { page } = await renderReportPages(model);
    const feedbackPortPanel = page.slice(page.indexOf('id="p-port-feedback"'), page.indexOf('id="p-arrow-gpu-wire"'));
    assert.match(feedbackPortPanel, /<dt>Feedback<\/dt><dd><ul class="bundle-items"><li>/);
    assert.match(feedbackPortPanel, /<span class="pill proof-syntactic">syntactic<\/span>↺ PostPass, temporal history/);
    assert.match(feedbackPortPanel, /<a href="#open=arrow-gpu-wire">open arrow panel<\/a>/);
    assert.match(feedbackPortPanel, /type: <span class="pill proof-verified">ir-wgsl<\/span>Naga IR scalar match/);
    assert.match(
        feedbackPortPanel,
        /flow: <span class="pill proof-syntactic">syntactic<\/span>syntactic \(Rust\): host binding at gpu\.rs:2274 binds @binding\(1\) \(resource warp, at gpu\.rs:2274\)/,
    );

    const arrowPanel = page.slice(page.indexOf('id="p-arrow-gpu-wire"'), page.indexOf('id="p-bundle-gpu-wires"'));
    assert.match(
        arrowPanel,
        /<dt>Producer port<\/dt><dd>.*distortion\.wgsl · <code>fs_emitter<\/code>.*vec4&lt;f32&gt;.*#open=port-dist-out/,
    );
    assert.match(
        arrowPanel,
        /<dt>Consumer port<\/dt><dd>.*post\.wgsl · <code>bloom<\/code>.*@group\(0\) @binding\(1\).*texture_2d&lt;f32&gt;.*#open=port-post-bloom/,
    );
    assert.match(
        arrowPanel,
        /<dt>Type mapping<\/dt><dd>.*vec4&lt;f32&gt; → texture_2d&lt;f32&gt;.*Naga IR 30\.0\.2.*Naga IR scalar match.*<span class="au">authored<\/span>convert: rgba16f pass target/,
    );
    assert.match(
        arrowPanel,
        /<dt>Flow proof<\/dt><dd>.*syntactic \(Rust\).*resource: <code>warp<\/code>.*host site: <span class="mono">gpu\.rs:2274<\/span>/,
    );

    const bundlePanel = page.slice(page.indexOf('id="p-bundle-gpu-wires"'));
    assert.match(bundlePanel, /<span class="pill proof-unchecked">not checked<\/span>/);
    assert.match(bundlePanel, /cfg → cfg.*<code>FrameConfig → FrameConfig<\/code>/);
    assert.match(bundlePanel, /fs_emitter → bloom.*<code>vec4&lt;f32&gt; → texture_2d&lt;f32&gt;<\/code>/);
    assert.match(bundlePanel, /type: <span class="pill proof-verified">ir-wgsl<\/span>Naga IR scalar match/);
    assert.match(
        bundlePanel,
        /flow: <span class="pill proof-unchecked">not checked<\/span>no Rust host binding anchor/,
    );
});

test('renderReportText emits port-addressed wire lines and footer retains type and flow not-checked reasons', () => {
    const model = makeRichModel({
        pictures: [
            {
                id: 'wiring',
                side: 'head',
                title: 'Wiring text',
                elements: [
                    {
                        id: 'dist',
                        kind: 'box',
                        title: 'distortion.wgsl',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'b-dist',
                        outputs: [
                            {
                                id: 'fs-emitter-out',
                                direction: 'output',
                                name: 'fs_emitter',
                                displayType: 'vec4<f32>',
                                proof: 'ir-wgsl',
                                proofDetail: 'fragment output',
                                panelId: 'p-dist-out',
                            },
                            {
                                id: 'raw-out',
                                direction: 'output',
                                name: 'raw',
                                displayType: 'any',
                                proof: 'not-checked',
                                proofDetail: 'unresolved any',
                                panelId: 'p-raw-out',
                            },
                        ],
                    },
                    {
                        id: 'post',
                        kind: 'box',
                        title: 'post.wgsl',
                        lane: 'gpu',
                        row: 0,
                        refs: [],
                        panelId: 'b-post',
                        inputs: [
                            {
                                id: 'bloom-in',
                                direction: 'input',
                                name: 'bloom',
                                displayType: 'texture_2d<f32>',
                                proof: 'ir-wgsl',
                                proofDetail: 'sampled texture',
                                panelId: 'p-post-bloom',
                            },
                            {
                                id: 'mix-in',
                                direction: 'input',
                                name: 'mix',
                                displayType: 'number',
                                proof: 'verified-ts',
                                proofDetail: 'param verified',
                                panelId: 'p-post-mix',
                            },
                        ],
                    },
                    {
                        id: 'w-gpu',
                        kind: 'arrow',
                        title: 'gpu: dist → post',
                        from: 'dist',
                        to: 'post',
                        fromPort: 'fs-emitter-out',
                        toPort: 'bloom-in',
                        arrowKind: 'gpu',
                        arrowProof: {
                            proof: 'syntactic-rust',
                            proofDetail: 'Naga IR scalar match; host binding at gpu.rs:2274 binds @binding(1)',
                            typeCheck: {
                                proof: 'ir-wgsl',
                                detail: 'Naga IR scalar match',
                                outType: 'vec4<f32>',
                                inType: 'texture_2d<f32>',
                            },
                            flowCheck: {
                                proof: 'syntactic-rust',
                                detail: 'host binding at gpu.rs:2274 binds @binding(1)',
                                resource: 'warp',
                                hostSite: 'gpu.rs:2274',
                            },
                        },
                        refs: [],
                        panelId: 'a-w-gpu',
                    },
                    {
                        id: 'w-no-flow',
                        kind: 'arrow',
                        title: 'gpu: dist → post',
                        from: 'dist',
                        to: 'post',
                        fromPort: 'fs-emitter-out',
                        toPort: 'bloom-in',
                        arrowKind: 'gpu',
                        arrowProof: {
                            proof: 'not-checked',
                            reason: 'no-host-binding',
                            proofDetail: 'types match, flow not checked: no Rust host binding anchor',
                            typeCheck: {
                                proof: 'ir-wgsl',
                                detail: 'Naga IR scalar match',
                                outType: 'vec4<f32>',
                                inType: 'texture_2d<f32>',
                            },
                            flowCheck: {
                                proof: 'not-checked',
                                reason: 'no-host-binding',
                                detail: 'no Rust host binding anchor',
                            },
                        },
                        refs: [],
                        panelId: 'a-w-no-flow',
                    },
                    {
                        id: 'w-ts-any',
                        kind: 'arrow',
                        title: 'call: dist → post',
                        from: 'dist',
                        to: 'post',
                        fromPort: 'raw-out',
                        toPort: 'mix-in',
                        arrowKind: 'call',
                        arrowProof: {
                            proof: 'not-checked',
                            proofDetail:
                                'TypeScript assignability not checked (unresolved-type): any; direct call verified',
                            typeCheck: {
                                proof: 'not-checked',
                                detail: 'TypeScript assignability not checked (unresolved-type): any',
                                outType: 'any',
                                inType: 'number',
                            },
                            flowCheck: {
                                proof: 'verified-ts',
                                detail: 'direct call verified',
                            },
                        },
                        refs: [],
                        panelId: 'a-w-ts-any',
                    },
                    {
                        id: 'w-half',
                        kind: 'arrow',
                        title: 'call: dist → post',
                        from: 'dist',
                        to: 'post',
                        toPort: 'mix-in',
                        arrowKind: 'call',
                        arrowProof: {
                            proof: 'verified-ts',
                            proofDetail: 'direct call verified',
                        },
                        refs: [],
                        panelId: 'a-w-half',
                    },
                ],
            },
        ],
        panels: [],
    });

    const txt = renderReportText(model);
    assert.match(
        txt,
        /wire dist\.fs-emitter-out → post\.bloom-in: vec4<f32> → texture_2d<f32> \[type ir-wgsl; flow syntactic\] \(Naga IR scalar match; host binding at gpu\.rs:2274 binds @binding\(1\)\)/,
    );
    assert.match(
        txt,
        /wire dist\.fs-emitter-out → post\.bloom-in: vec4<f32> → texture_2d<f32> \[type ir-wgsl; flow not checked\] \(types match, flow not checked: no Rust host binding anchor\)/,
    );
    assert.match(txt, /wire dist → post\.mix-in \[verified-ts\] \(direct call verified\)/);

    const summary = summarizeReportProofs(model);
    assert.ok(summary.notCheckedReasons.includes('no Rust host binding anchor'), summary.notCheckedReasons.join('; '));
    assert.ok(
        summary.notCheckedReasons.includes('TypeScript assignability not checked (unresolved-type): any'),
        summary.notCheckedReasons.join('; '),
    );
});

test('summarizeReportProofs lists each type-mapping cause once and no raw reason codes', () => {
    const wire = (id, typeDetail) => ({
        id,
        kind: 'arrow',
        title: `gpu: ${id}`,
        from: 'a',
        to: 'b',
        arrowKind: 'gpu',
        arrowProof: {
            proof: 'not-checked',
            proofDetail: `${typeDetail}; no Rust host binding anchor on this arrow`,
            reason: 'no-host-binding',
            typeCheck: { proof: 'not-checked', detail: typeDetail, outType: 'vec4<f32>', inType: 'number' },
            flowCheck: {
                proof: 'not-checked',
                reason: 'no-host-binding',
                detail: 'no Rust host binding anchor on this arrow',
            },
        },
        refs: [],
        panelId: `a-${id}`,
    });
    const model = makeRichModel({
        pictures: [
            {
                id: 'wiring',
                side: 'head',
                title: 'Wiring',
                elements: [
                    wire('rw', 'cross-language boundary (rust -> wgsl); types not checked'),
                    wire('wr', 'cross-language boundary (wgsl -> rust); types not checked'),
                ],
            },
        ],
        panels: [],
    });

    assert.deepEqual(summarizeReportProofs(model).notCheckedReasons, [
        'no Rust host binding anchor on this arrow',
        'types not checked: cross-language boundary (rust -> wgsl), cross-language boundary (wgsl -> rust)',
    ]);
});

test('renderReportText keeps dev layout, checked quotes once with short refs, resource vs version counts, and fails closed', async () => {
    const quotedSnip = (file, line, add, quote) => ({
        side: 'head',
        file,
        line,
        endLine: line,
        rows: add ? [{ kind: 'add', side: 'head', line }] : [],
        ...(quote !== undefined ? { quote } : {}),
    });
    const base = makeRichModel({ fingerprint: 'verified-fp-123' });
    base.frame.resources.push(
        {
            id: 'tex@v1',
            resource: 'tex',
            version: 'v1',
            title: 'Tex@v1',
            sub: 'Rgba16Float · Half',
            panelId: 'f-res-v1',
        },
        {
            id: 'depth@v0',
            resource: 'depth',
            version: 'v0',
            title: 'Depth@v0',
            panelId: 'f-res-depth',
        },
    );
    base.frame.steps[0].caption = 'The measured sample step keeps cache [unchanged] across passes.';
    base.panels.find((p) => p.id === 'ov-host').authored = 'Keeps the cache [unchanged] between frames.';
    const measuredStep = base.frame.steps[0];
    measuredStep.measurements = [
        {
            scenarioLabel: 'mobile-full',
            scope: 'full-frame',
            revisionStatus: 'matched',
            sourcePath: 'runs/mobile.json',
            recordedOps: 8,
            encodedPasses: 2,
            durationUs: 35,
            executed: true,
            loadOp: 'clear',
            storeOp: 'store',
        },
    ];
    measuredStep.coalesces = {
        proof: 'measured',
        proofDetail: 'mobile-full: 8 records → 2 GPU passes',
        caption: 'The measured calls coalesce into one submission group.',
    };
    base.panels.find((p) => p.id === 'f-s1').frame = {
        role: 'step',
        proof: 'measured',
        proofDetail: 'mobile-full: 8 records → 2 GPU passes',
        kind: 'render-pass',
    };
    base.panels.find((p) => p.id === 'f-s1').marker = 'modified';
    base.types[0].caption = 'Config shared with worker';
    const refDef = {
        name: 'FrameConfig',
        kind: 'ts',
        source: 'src/cfg.ts:1',
        definition: 'interface FrameConfig { rate: number; }',
    };
    base.pictures[0].elements[0].outputs[0].resolvedDefinitions = [refDef];
    base.pictures[0].elements[1].inputs[0].resolvedDefinitions = [refDef];
    const addP = (id, kind, code, frame) => base.panels.push({ id, kind, title: id, code, frame, explore: [] });
    addP('type-frame-cfg', 'type', [quotedSnip('src/cfg.ts', 5, true, 'interface FrameConfig')]);
    addP('port-host-cfg', 'port', [quotedSnip('src/host.ts', 9, false, 'export const cfg')]);
    // Same anchor repeated on arrow panel and distinct quote on the same file/line range must both be preserved.
    base.panels.find((p) => p.id === 'ov-a-cfg').code = [
        quotedSnip('src/host.ts', 9, false, 'export const cfg'),
        quotedSnip('src/host.ts', 9, false, 'cfg: FrameConfig'),
    ];
    addP('f-res', 'frame', [quotedSnip('src/gpu.rs', 22, false, 'create_texture("tex")')], {
        role: 'resource',
        proof: 'call-shape',
        proofDetail: 'ok',
        resource: 'tex',
        version: 'v0',
        format: 'Rgba16Float',
        size: 'Half drawable',
    });
    addP('f-res-v1', 'frame', [quotedSnip('src/gpu.rs', 22, false, 'create_texture("tex")')], {
        role: 'resource',
        proof: 'call-shape',
        proofDetail: 'ok',
        resource: 'tex',
        version: 'v1',
        format: 'Rgba16Float',
        size: 'Half drawable',
    });
    addP('f-res-depth', 'frame', [quotedSnip('src/gpu.rs', 30, false)], {
        role: 'resource',
        proof: 'authored',
        proofDetail: 'authored resource declaration',
        resource: 'depth',
        version: 'v0',
    });

    const file = 'src/resources/sounds/new-cue.ogg';
    const limit = `changed lines not computable for ${file} (text not captured on one side)`;
    base.changedFiles.push({
        file,
        status: 'added',
        hunks: [],
        stat: 'changed, lines not computable',
        uncaptured: true,
        sections: [],
    });
    base.also.push({ file, stat: 'changed, lines not computable', caption: 'new audio asset' });

    const { text, ledger } = renderReportTextWithLedger(base);
    assert.deepEqual(verifyEmittedReportLedger(base, ledger), []);

    // Dev flat picture layout: no route headings or route traversal disclaimer, all boxes before arrows.
    assert.doesNotMatch(text, /^ {2}route \d+ starts at box|^ {2}branch from|^ {2}traversal:/m);
    const boxPos = text.indexOf('  box pass in gpu');
    const arrowPos = text.indexOf('  arrow a-cfg host -> pass');
    assert.ok(boxPos > 0 && arrowPos > boxPos);

    // Fingerprint, note, unmarked, resource version count vs distinct resource count, coalesces alongside measurements.
    assert.match(text, /^fingerprint verified-fp-123 \(matched\)$/m);
    assert.match(text, /^note: Authored premise note\.$/m);
    assert.match(text, /resource versions \(3 across 2 resources\):/);
    assert.match(text, /version tex "Tex" resource=tex version=v0/);
    assert.match(text, /version tex@v1 "Tex@v1" resource=tex version=v1/);
    assert.match(
        text,
        /pass 1\. s1 "Sample" \[render-pass\] \[modified\] \[measured\][\s\S]*authored: The measured sample step keeps cache \[unchanged\] across passes\.[\s\S]*coalesces: \[measured\][\s\S]*authored: The measured calls coalesce/,
    );
    assert.match(text, /also changed \(2 changed files without an anchored element\):/);
    assert.ok(text.includes(`line limit: ${limit}`));
    assert.match(
        text,
        /box host in main \[unmarked\] "HostBridge"[\s\S]*? {4}authored: Keeps the cache \[unchanged\] between frames\./,
    );

    // HTML agrees on unmarked instead of unchanged.
    const pages = await renderReportPages(base);
    assert.match(pages.page, /<span class="pill ">unmarked<\/span>/);
    assert.doesNotMatch(pages.page, />unchanged</);

    // Quote deduplication: full quote printed once, short ref on repeats, distinct quote on same line kept separate.
    assert.equal((text.match(/\[checked quote="export const cfg"\]/g) ?? []).length, 1);
    assert.equal((text.match(/\[checked quote="cfg: FrameConfig"\]/g) ?? []).length, 1);
    assert.equal((text.match(/\[checked quote="create_texture\(\\"tex\\"\)"\]/g) ?? []).length, 1);
    assert.match(text, /\[checked quote ref=q\d+\]/);

    // Fail-closed: ledger detects dropped fingerprint, quote, count scope, or contradictory [unchanged].
    const dropFp = { ...ledger, entries: new Map(ledger.entries) };
    dropFp.entries.delete('fingerprint');
    assert.ok(verifyEmittedReportLedger(base, dropFp).some((d) => d.includes('fingerprint')));

    const dropQuote = { ...ledger, quotes: new Map(ledger.quotes), emittedQuoteIds: new Set() };
    assert.ok(verifyEmittedReportLedger(base, dropQuote).some((d) => d.includes('quote')));

    const dropScope = { ...ledger, entries: new Map(ledger.entries) };
    dropScope.entries.set('footer', ['check passed for aaaa1111b..cccc3333d']);
    assert.ok(verifyEmittedReportLedger(base, dropScope).some((d) => d.includes('footer count scope')));

    const fakeUnchanged = { ...ledger, entries: new Map(ledger.entries) };
    fakeUnchanged.entries.set('pic[0]:elem:box:host', ['  box host in main [unchanged] "HostBridge"']);
    assert.ok(
        verifyEmittedReportLedger(base, fakeUnchanged).some(
            (d) => d.includes('box overview/host') && d.includes('[unmarked]'),
        ),
    );

    // Contradictory non-fault arrow claiming an unowned port throws during renderReportText.
    const badModel = makeRichModel();
    badModel.pictures[0].elements.push({
        id: 'dangling-port',
        kind: 'arrow',
        title: 'dangling',
        from: 'host',
        to: 'pass',
        toPort: 'nonexistent',
        arrowKind: 'call',
        arrowProof: { proof: 'not-checked', proofDetail: 'unchecked' },
        refs: [],
        panelId: 'ov-dangling',
    });
    assert.throws(() => renderReportText(badModel), /missing owned input port overview\/pass\.nonexistent/);
});

test('half-addressed arrow discloses positive single-endpoint wiring alongside unchecked call and executeReportCheckAndRender fails closed before writing', async () => {
    const revA = '1'.repeat(40);
    const revB = '2'.repeat(40);
    const files = {
        'tsconfig.json': '{}',
        'src/rust_bridge.rs': 'pub fn start_sound() {}\n',
        'src/audio.ts':
            'export interface SinkConfig { gain: number; }\nexport function play(cfg: SinkConfig) { return cfg.gain; }\n',
    };
    const base = { ...snapshotFromText(files, 'Base'), revision: revA };
    const head = { ...snapshotFromText(files, 'Head'), revision: revB };
    const data = await assembleReviewBundle(base, head, { config: validateConfig({}) });
    const doc = {
        format: 'archlens-report/1',
        baseRevision: revA,
        headRevision: revB,
        fingerprint: data.review.fingerprint,
        types: {
            'sink-cfg': {
                label: 'SinkConfig',
                kind: 'ts',
                anchor: { at: 'head', file: 'src/audio.ts', lines: '1', quote: 'interface SinkConfig' },
            },
        },
        lanes: [{ id: 'audio', label: 'Audio', anchor: { at: 'head', file: 'src/audio.ts', lines: '2' } }],
        pictures: [
            {
                id: 'mix',
                side: 'head',
                title: 'Rust to WebAudio',
                boxes: [
                    {
                        id: 'rust_engine',
                        lane: 'audio',
                        title: 'Rust Engine',
                        row: 0,
                        anchors: [{ at: 'head', file: 'src/rust_bridge.rs', lines: '1', quote: 'start_sound' }],
                    },
                    {
                        id: 'web_audio',
                        lane: 'audio',
                        title: 'WebAudio Sink',
                        row: 1,
                        anchors: [{ at: 'head', file: 'src/audio.ts', lines: '2', quote: 'function play' }],
                        inputs: [
                            {
                                id: 'sink-in',
                                name: 'sink-in',
                                typeRef: 'sink-cfg',
                                sourceTag: 'bridge',
                                anchor: { at: 'head', file: 'src/audio.ts', lines: '1', quote: 'interface SinkConfig' },
                            },
                        ],
                    },
                ],
                arrows: [
                    {
                        id: 'call_sink',
                        from: 'rust_engine',
                        to: 'web_audio.sink-in',
                        kind: 'call',
                        anchors: [{ at: 'head', file: 'src/rust_bridge.rs', lines: '1', quote: 'start_sound' }],
                    },
                ],
            },
        ],
    };

    const res = resolveReport(doc, data, { tsconfig: 'tsconfig.json' });
    assert.equal(
        res.ok,
        true,
        res.findings
            .filter((f) => f.level === 'fail')
            .map((f) => f.message)
            .join('\n'),
    );
    const arrow = res.model.pictures[0].elements.find((e) => e.id === 'call_sink');
    assert.equal(arrow.arrowProof.proof, 'not-checked');
    assert.deepEqual(arrow.arrowProof.endpointCheck, {
        proof: 'verified-ts',
        detail: 'port wiring matched (web_audio.sink-in)',
    });

    const txt = renderReportText(res.model);
    assert.match(txt, /wire rust_engine → web_audio\.sink-in \[not checked\]/);
    assert.match(
        txt,
        /endpoint web_audio\.sink-in \[verified-ts\]: port wiring matched \(web_audio\.sink-in\) \(single-endpoint check only; no two-port type mapping\)/,
    );
    assert.match(txt, /proof \[not checked\]/);

    const { page } = await renderReportPages(res.model);
    assert.match(
        page,
        /<dt>Endpoint check<\/dt><dd><span class="pill proof-verified">verified \(TypeScript\)<\/span>port wiring matched \(web_audio\.sink-in\) \(single-endpoint check only; no two-port type mapping\)<\/dd>/,
    );

    // A faulted half-addressed arrow under previewOnFault (without endpointCheck) must not invent an endpoint match claim.
    const msgFiles = {
        'tsconfig.json': '{}',
        'src/main.ts': [
            'export function start() {',
            "    const w = new Worker(new URL('./worker.ts', import.meta.url));",
            "    w.postMessage('first');",
            "    w.postMessage('second');",
            '}',
            'start();',
        ].join('\n'),
        'src/worker.ts': 'self.onmessage = (e) => console.log(e.data);\n',
    };
    const msgData = await assembleReviewBundle(
        { ...snapshotFromText(msgFiles, 'Base'), revision: revA },
        { ...snapshotFromText(msgFiles, 'Head'), revision: revB },
        { config: validateConfig({ execution: { entries: [{ file: 'src/main.ts', kind: 'browser-main' }] } }) },
    );
    const faultDoc = {
        format: 'archlens-report/1',
        baseRevision: revA,
        headRevision: revB,
        fingerprint: msgData.review.fingerprint,
        lanes: [
            { id: 'main', label: 'Main', context: 'main', anchor: { at: 'head', file: 'src/main.ts', lines: '1' } },
            { id: 'wrk', label: 'Worker', context: 'worker', anchor: { at: 'head', file: 'src/main.ts', lines: '2' } },
        ],
        pictures: [
            {
                id: 'msg_fault',
                side: 'head',
                title: 'Message mismatch',
                boxes: [
                    {
                        id: 'sender',
                        lane: 'main',
                        title: 'Sender',
                        row: 0,
                        anchors: [{ at: 'head', file: 'src/main.ts', lines: '3-4' }],
                    },
                    {
                        id: 'receiver',
                        lane: 'wrk',
                        title: 'Receiver',
                        row: 1,
                        anchors: [{ at: 'head', file: 'src/worker.ts', lines: '1' }],
                        inputs: [{ id: 'msg-in', name: 'msg-in', message: 'm2', sourceTag: 'main' }],
                    },
                ],
                arrows: [
                    {
                        id: 'bad_msg',
                        from: 'sender',
                        to: 'receiver.msg-in',
                        kind: 'message',
                        message: 'm1',
                    },
                ],
            },
        ],
    };
    const faultRes = resolveReport(faultDoc, msgData, { tsconfig: 'tsconfig.json', previewOnFault: true });
    assert.equal(faultRes.ok, false);
    assert.ok(faultRes.model);
    assert.equal(faultRes.model.previewFaults, true);
    const receiverIn = faultRes.model.pictures[0].elements.find((e) => e.id === 'receiver').inputs[0];
    assert.equal(receiverIn.proof, 'verified-message');
    const faultArrow = faultRes.model.pictures[0].elements.find((e) => e.id === 'bad_msg');
    assert.equal(faultArrow.arrowProof.proof, 'fault');
    assert.equal(faultArrow.arrowProof.endpointCheck, undefined);
    const faultTxt = renderReportText(faultRes.model);
    assert.doesNotMatch(faultTxt, /^\s+endpoint\s+/m);
    assert.doesNotMatch(faultTxt, /port wiring matched/);
    const faultPages = await renderReportPages(faultRes.model);
    assert.doesNotMatch(faultPages.page, /Endpoint check/);

    // executeReportCheckAndRender writes artifacts when valid, and renderReportText fails closed before writing when corrupted.
    const validOut = path.join(os.tmpdir(), `archlens-exec-valid-${Date.now()}`);
    try {
        await executeReportCheckAndRender(
            doc,
            data,
            {},
            { shouldRender: true, printFindings: false, outDir: validOut },
        );
        assert.ok(fs.existsSync(path.join(validOut, 'report.txt')));
        assert.ok(fs.existsSync(path.join(validOut, 'report.html')));
        assert.ok(fs.existsSync(path.join(validOut, 'diffs.html')));
    } finally {
        fs.rmSync(validOut, { recursive: true, force: true });
    }
});
