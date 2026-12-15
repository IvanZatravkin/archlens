// Renders the synthetic report fixture (and diagnostic fault-preview HTML) for scripts/report-browser-tests.py.
const fs = require('node:fs');
const path = require('node:path');
const { parseReportFile } = require('../dist/report/file');
const { renderReportPages } = require('../dist/report/html');
const { resolveReport } = require('../dist/report/resolve');
const { renderReportText } = require('../dist/report/text');
const { pictureAuditFacts } = require('./audit-pages/run.cjs');
const { reportWithOutcomesFixture, reportWithTimingsAndOutcomesYaml } = require('../tests/fixtures/report.cjs');

function enrichContractModel(model) {
    const typeDef = {
        id: 'frame-cfg',
        label: 'FrameConfig',
        kind: 'ts',
        proof: 'verified-ts',
        proofDetail: 'TypeScript interface matched',
        definition: 'interface FrameConfig {\n  sampleRate: number;\n  channels: number;\n}',
        authoredDefinition: 'interface FrameConfig { sampleRate: number; }',
        caption: 'Shared audio frame configuration.',
        panelId: 'type-frame-cfg',
    };

    const hostPorts = {
        inputs: [
            {
                id: 'prev',
                direction: 'input',
                name: 'prev',
                displayType: 'State',
                sourceTag: '↺',
                proof: 'authored',
                proofDetail: 'authored feedback edge',
                panelId: 'port-host-prev',
            },
        ],
        outputs: [
            {
                id: 'cfg',
                direction: 'output',
                name: 'cfg',
                displayType: 'FrameCfg',
                typeRef: 'frame-cfg',
                toTag: '→',
                proof: 'verified-ts',
                proofDetail: 'exported signature verified by TypeScript',
                panelId: 'port-host-cfg',
                resolvedDefinitions: [
                    {
                        name: 'FrameConfig',
                        kind: 'ts',
                        definition: typeDef.definition,
                        authoredDefinition: typeDef.authoredDefinition,
                        source: 'main.ts:1',
                        panelId: 'type-frame-cfg',
                    },
                ],
            },
            {
                id: 'pcm',
                direction: 'output',
                name: 'pcm',
                displayType: 'f32[]',
                messageId: 'm1',
                proof: 'verified-message',
                proofDetail: 'm1 structured clone payload',
                panelId: 'port-host-pcm',
            },
        ],
    };

    const dspPorts = {
        inputs: [
            {
                id: 'cfg-in',
                direction: 'input',
                name: 'cfg',
                displayType: 'FrameCfg',
                typeRef: 'frame-cfg',
                sourceTag: 'CPU',
                proof: 'verified-ts',
                proofDetail: 'parameter matches FrameConfig',
                panelId: 'port-dsp-cfg',
            },
            {
                id: 'pcm-in',
                direction: 'input',
                name: 'pcm',
                displayType: 'f32[]',
                authoredType: 'number[]',
                derivedType: 'Float32Array',
                proof: 'not-checked',
                proofDetail: 'authored type text differs from derived signature; both shown',
                panelId: 'port-dsp-pcm',
            },
        ],
    };

    const overviewPic = {
        id: 'contracts-overview',
        side: 'head',
        title: 'Module contracts overview',
        level: 'overview',
        bundle: true,
        elements: [
            {
                id: 'host',
                kind: 'box',
                title: 'HostBridge',
                sub: 'prepares frame buffers',
                lane: 'page',
                row: 0,
                zoom: 'contracts-detail',
                refs: ['main.ts:2-6'],
                panelId: 'contracts-overview-host',
                ...hostPorts,
            },
            {
                id: 'dsp',
                kind: 'box',
                title: 'DSPWorker',
                sub: 'mixes audio blocks',
                lane: 'worker',
                row: 0,
                refs: ['draw.worker.ts:1-6'],
                panelId: 'contracts-overview-dsp',
                ...dspPorts,
            },
            {
                id: 'ov-cfg',
                kind: 'arrow',
                title: 'cfg',
                from: 'host',
                to: 'dsp',
                fromPort: 'cfg',
                toPort: 'cfg-in',
                arrowKind: 'call',
                arrowProof: {
                    proof: 'verified-ts',
                    proofDetail: 'direct call verified by TypeScript',
                    matchedSites: 1,
                },
                refs: ['main.ts:3'],
                panelId: 'contracts-overview-ov-cfg',
            },
            {
                id: 'ov-pcm',
                kind: 'arrow',
                title: 'pcm',
                from: 'host',
                to: 'dsp',
                fromPort: 'pcm',
                toPort: 'pcm-in',
                arrowKind: 'message',
                arrowProof: {
                    proof: 'not-checked',
                    proofDetail: 'authored type text differs from derived signature',
                    reason: 'type-text-divergence',
                },
                refs: ['main.ts:4'],
                panelId: 'contracts-overview-ov-pcm',
            },
        ],
        omittedLinks: [
            {
                from: 'host',
                to: 'dsp',
                sites: 1,
                samples: [{ file: 'main.ts', line: 3 }],
                changedSites: 1,
                changed: true,
            },
        ],
        omittedNotes: ['1 resolved link between drawn boxes is omitted in overview mode.'],
    };

    const detailMixOut = {
        id: 'mix-out',
        direction: 'output',
        name: 'mix',
        displayType: 'fn(&[f32])',
        proof: 'syntactic-rust',
        proofDetail: 'syntactic Rust signature',
        panelId: 'port-detail-rust',
    };

    const detailBinsIn = {
        id: 'bins-in',
        direction: 'input',
        name: 'bins',
        displayType: 'vec4<f32>',
        slot: '@group(0) @binding(1)',
        proof: 'ir-wgsl',
        proofDetail: 'Naga IR 30.0.2 binding verified',
        panelId: 'port-detail-wgsl',
    };

    const detailCallProof = {
        proof: 'syntactic-rust',
        proofDetail: 'syntactic Rust call match',
        matchedSites: 1,
        fromEndpoint: { boxId: 'entry', boxTitle: 'mixStep()', port: detailMixOut },
        toEndpoint: { boxId: 'sink', boxTitle: 'fftBins()', port: detailBinsIn },
        typeCheck: {
            proof: 'syntactic-rust',
            detail: 'syntactic Rust signature',
            outType: 'fn(&[f32])',
            inType: 'vec4<f32>',
        },
        flowCheck: {
            proof: 'syntactic-rust',
            detail: 'syntactic Rust call match',
            hostSite: 'main.ts:3',
        },
    };

    const postInPort = {
        id: 'post-in',
        direction: 'input',
        name: 'post',
        displayType: 'f32[]',
        proof: 'syntactic-rust',
        proofDetail: 'syntactic',
        panelId: 'port-detail-post',
    };

    const detailPic = {
        id: 'contracts-detail',
        side: 'head',
        title: 'Module contracts detail',
        level: 'detail',
        overview: 'contracts-overview',
        elements: [
            {
                id: 'entry',
                kind: 'box',
                title: 'mixStep()',
                lane: 'page',
                row: 0,
                refs: ['main.ts:2-5'],
                panelId: 'contracts-detail-entry',
                outputs: [detailMixOut],
            },
            {
                id: 'post',
                kind: 'box',
                title: 'postMix()',
                lane: 'page',
                row: 1,
                refs: ['main.ts:6-9'],
                panelId: 'contracts-detail-post',
                inputs: [postInPort],
            },
            {
                id: 'sink',
                kind: 'box',
                title: 'fftBins()',
                lane: 'worker',
                row: 0,
                refs: ['draw.worker.ts:2-5'],
                panelId: 'contracts-detail-sink',
                inputs: [detailBinsIn],
            },
            {
                id: 'detail-call',
                kind: 'arrow',
                title: 'mix -> bins',
                from: 'entry',
                to: 'sink',
                fromPort: 'mix-out',
                toPort: 'bins-in',
                arrowKind: 'call',
                arrowProof: detailCallProof,
                refs: ['main.ts:3'],
                panelId: 'contracts-detail-call',
            },
            {
                id: 'detail-turn',
                kind: 'arrow',
                title: 'after-mix-turn',
                from: 'entry',
                to: 'post',
                fromPort: 'mix-out',
                toPort: 'post-in',
                arrowKind: 'call',
                arrowProof: { proof: 'syntactic-rust', proofDetail: 'syntactic Rust call match', matchedSites: 1 },
                refs: ['main.ts:6'],
                panelId: 'contracts-detail-turn',
            },
        ],
    };

    const extraPanels = [
        {
            id: typeDef.panelId,
            kind: 'type',
            title: typeDef.label,
            typeDef,
            code: [],
            explore: [],
        },
        ...hostPorts.inputs.map((port) => ({
            id: port.panelId,
            kind: 'port',
            title: `HostBridge.${port.name}`,
            port,
            code: [],
            explore: [],
        })),
        ...hostPorts.outputs.map((port) => ({
            id: port.panelId,
            kind: 'port',
            title: `HostBridge.${port.name}`,
            port,
            code: [],
            explore: [],
        })),
        ...dspPorts.inputs.map((port) => ({
            id: port.panelId,
            kind: 'port',
            title: `DSPWorker.${port.name}`,
            port,
            code: [],
            explore: [],
        })),
        {
            id: 'port-detail-rust',
            kind: 'port',
            title: 'mixStep.mix',
            port: detailPic.elements[0].outputs[0],
            code: [],
            explore: [],
        },
        {
            id: 'port-detail-wgsl',
            kind: 'port',
            title: 'fftBins.bins',
            port: detailPic.elements[2].inputs[0],
            code: [],
            explore: [],
        },
        {
            id: 'port-detail-post',
            kind: 'port',
            title: 'postMix.post',
            port: postInPort,
            code: [],
            explore: [],
        },
        {
            id: 'contracts-overview-host',
            kind: 'box',
            title: 'HostBridge',
            authored: 'prepares frame buffers',
            code: [],
            explore: [],
        },
        {
            id: 'contracts-overview-dsp',
            kind: 'box',
            title: 'DSPWorker',
            authored: 'mixes audio blocks',
            code: [],
            explore: [],
        },
        {
            id: 'contracts-overview-bundle-host-dsp',
            kind: 'bundle',
            title: '2 ports: cfg, pcm',
            bundle: {
                fromTitle: 'HostBridge',
                toTitle: 'DSPWorker',
                items: [
                    {
                        arrowTitle: 'cfg',
                        fromPort: hostPorts.outputs[0],
                        toPort: dspPorts.inputs[0],
                        proof: 'verified-ts',
                        proofDetail: 'direct call verified by TypeScript',
                        typeCheck: {
                            proof: 'verified-ts',
                            detail: 'port typeRef matched (frame-cfg)',
                            outType: 'FrameCfg',
                            inType: 'FrameCfg',
                        },
                        flowCheck: {
                            proof: 'verified-ts',
                            detail: 'direct call verified by TypeScript',
                        },
                    },
                    {
                        arrowTitle: 'pcm',
                        fromPort: hostPorts.outputs[1],
                        toPort: dspPorts.inputs[1],
                        proof: 'not-checked',
                        proofDetail: 'authored type text differs from derived signature',
                        typeCheck: {
                            proof: 'not-checked',
                            detail: 'authored type text differs from derived signature',
                            outType: 'f32[]',
                            inType: 'Float32Array',
                        },
                        flowCheck: {
                            proof: 'verified-message',
                            detail: 'm1 structured clone payload',
                        },
                    },
                ],
            },
            code: [],
            explore: [],
        },
        {
            id: 'contracts-overview-ov-cfg',
            kind: 'arrow',
            title: 'cfg',
            arrowProof: { proof: 'verified-ts', proofDetail: 'direct call verified by TypeScript', matchedSites: 1 },
            code: [],
            explore: [],
        },
        {
            id: 'contracts-overview-ov-pcm',
            kind: 'arrow',
            title: 'pcm',
            arrowProof: {
                proof: 'not-checked',
                proofDetail: 'authored type text differs from derived signature',
                reason: 'type-text-divergence',
            },
            code: [],
            explore: [],
        },
        {
            id: 'contracts-detail-entry',
            kind: 'box',
            title: 'mixStep()',
            code: [],
            explore: [],
        },
        {
            id: 'contracts-detail-sink',
            kind: 'box',
            title: 'fftBins()',
            code: [],
            explore: [],
        },
        {
            id: 'contracts-detail-post',
            kind: 'box',
            title: 'postMix()',
            code: [],
            explore: [],
        },
        {
            id: 'contracts-detail-call',
            kind: 'arrow',
            title: 'mix -> bins',
            arrowProof: detailCallProof,
            code: [],
            explore: [],
        },
        {
            id: 'contracts-detail-turn',
            kind: 'arrow',
            title: 'after-mix-turn',
            arrowProof: { proof: 'syntactic-rust', proofDetail: 'syntactic Rust call match', matchedSites: 1 },
            code: [],
            explore: [],
        },
    ];

    return {
        ...model,
        types: [typeDef],
        pictures: [...model.pictures, overviewPic, detailPic],
        panels: [...model.panels, ...extraPanels],
    };
}

function makeFaultPreviewModel(baseModel) {
    const faultPort = {
        id: 'tex-write',
        direction: 'input',
        name: 'tex',
        displayType: 'texture_2d<f32>',
        mode: 'storage-write',
        slot: '@group(0) @binding(0)',
        proof: 'fault',
        proofDetail: 'write mode contradicts read-only sampled texture in Naga IR',
        panelId: 'fault-port-tex',
    };
    const faultArrowProof = {
        proof: 'fault',
        proofDetail: 'clean parse found 0 call sites at explicit anchor',
        reason: 'zero-call-sites',
        matchedSites: 0,
    };
    return {
        title: `${baseModel.title} (diagnostic fault preview)`,
        baseRevision: baseModel.baseRevision,
        headRevision: baseModel.headRevision,
        terms: [],
        lanes: [
            { id: 'page', label: 'Page', context: 'main' },
            { id: 'worker', label: 'Worker', context: 'draw.worker' },
        ],
        pictures: [
            {
                id: 'fault-pic',
                side: 'head',
                title: 'Diagnostic fault preview picture',
                elements: [
                    {
                        id: 'src',
                        kind: 'box',
                        title: 'Caller',
                        lane: 'page',
                        row: 0,
                        refs: ['main.ts:3'],
                        panelId: 'fault-box-src',
                    },
                    {
                        id: 'dst',
                        kind: 'box',
                        title: 'ShaderPass',
                        lane: 'worker',
                        row: 0,
                        refs: ['draw.worker.ts:2'],
                        panelId: 'fault-box-dst',
                        inputs: [faultPort],
                    },
                    {
                        id: 'bad-call',
                        kind: 'arrow',
                        title: 'missingCall()',
                        from: 'src',
                        to: 'dst',
                        toPort: 'tex-write',
                        arrowKind: 'call',
                        arrowProof: faultArrowProof,
                        refs: ['main.ts:3'],
                        panelId: 'fault-arrow-bad',
                    },
                ],
            },
        ],
        panels: [
            { id: 'fault-box-src', kind: 'box', title: 'Caller', code: [], explore: [] },
            { id: 'fault-box-dst', kind: 'box', title: 'ShaderPass', code: [], explore: [] },
            { id: 'fault-port-tex', kind: 'port', title: 'ShaderPass.tex', port: faultPort, code: [], explore: [] },
            {
                id: 'fault-arrow-bad',
                kind: 'arrow',
                title: 'missingCall()',
                arrowProof: faultArrowProof,
                code: [],
                explore: [],
            },
        ],
        also: [],
        changedFiles: [],
        sources: { base: {}, head: {} },
        previewFaults: true,
    };
}

function makeWideThreeLaneModel(baseModel) {
    const longTsSig =
        '(engine: Engine, query: unknown) => { ok: true; file: string; line: number; endLine: number } | { ok: false; message: string }';
    const longRustSig =
        '(&mut self, input: S2cPointerDown, raw_seq: f64, out_push: impl FnMut(ClientPlayerCommand) -> Result<u64, String>, active: &mut Vec<ScreenAction>) -> Result<(), String>';
    const longOpts = '{ engines?: Partial<Record<FlowSide, Engine>>; rustParser?: RustParser; tsconfig?: string }';
    const checkOutPort = {
        id: 'check-out',
        direction: 'output',
        name: 'checkReport',
        displayType: '(doc: ReportDocument, f: ReportFacts, options?: ReportCheckOptions) => CheckState',
        toTag: '→',
        proof: 'verified-ts',
        proofDetail: 'verified export',
        panelId: 'wide-p-check',
    };
    const optsInPort = {
        id: 'opts-in',
        direction: 'input',
        name: 'options',
        displayType: longOpts,
        typeRef: 'check-opts',
        sourceTag: 'cfg',
        proof: 'not-checked',
        proofDetail: 'authored type text differs from derived signature; both shown',
        panelId: 'wide-p-opts',
        resolvedDefinitions: [
            {
                name: 'ReportCheckOptions',
                kind: 'ts',
                definition: `interface ReportCheckOptions ${longOpts}`,
                source: 'src/report/contracts/validators/very-long-shader-or-module-path/port-check.ts:1',
                panelId: 'type-check-opts',
            },
        ],
    };
    const queryOutPort = {
        id: 'query-out',
        direction: 'output',
        name: 'resolveQueryAnchor',
        displayType: longTsSig,
        proof: 'verified-ts',
        proofDetail: 'verified export',
        panelId: 'wide-p-query',
    };
    const rustOutPort = {
        id: 'rust-out',
        direction: 'output',
        name: 'forward_input',
        displayType: longRustSig,
        proof: 'syntactic-rust',
        proofDetail: 'syntactic Rust signature',
        panelId: 'wide-p-rust',
    };

    return {
        title: `${baseModel.title} (3-lane wide contracts)`,
        baseRevision: baseModel.baseRevision,
        headRevision: baseModel.headRevision,
        terms: [],
        types: [
            {
                id: 'check-opts',
                label: 'ReportCheckOptions',
                kind: 'ts',
                proof: 'not-checked',
                proofDetail: 'authored type text differs from derived signature; both shown',
                definition: `interface ReportCheckOptions ${longOpts}`,
                panelId: 'type-check-opts',
            },
        ],
        lanes: [
            { id: 'cli', label: 'CLI', context: 'main' },
            { id: 'pipeline', label: 'Report pipeline', context: 'main' },
            { id: 'backends', label: 'Engine & Rust', context: 'main' },
        ],
        pictures: [
            {
                id: 'wide-after',
                side: 'head',
                title: 'After: 3-lane bundled ports with long signatures',
                level: 'overview',
                bundle: true,
                elements: [
                    {
                        id: 'cli',
                        kind: 'box',
                        title: 'main()',
                        lane: 'cli',
                        row: 0,
                        refs: ['src/cli/report.ts:142'],
                        panelId: 'wide-box-cli',
                        inputs: [optsInPort],
                    },
                    {
                        id: 'check',
                        kind: 'box',
                        title: 'checkReport()',
                        lane: 'pipeline',
                        row: 0,
                        refs: ['src/report/check.ts:369'],
                        panelId: 'wide-box-check',
                        outputs: [checkOutPort],
                    },
                    {
                        id: 'anchor',
                        kind: 'box',
                        title: 'engine-anchor.ts',
                        lane: 'backends',
                        row: 0,
                        refs: ['src/report/engine-anchor.ts:1'],
                        panelId: 'wide-box-anchor',
                        inputs: [optsInPort],
                        outputs: [queryOutPort, rustOutPort],
                    },
                    {
                        id: 'check-open',
                        kind: 'arrow',
                        title: 'openReportEngine',
                        from: 'check',
                        to: 'anchor',
                        fromPort: 'check-out',
                        toPort: 'opts-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'verified call' },
                        refs: [],
                        panelId: 'wide-a-open',
                    },
                    {
                        id: 'check-query',
                        kind: 'arrow',
                        title: 'resolveQueryAnchor',
                        from: 'check',
                        to: 'anchor',
                        fromPort: 'check-out',
                        toPort: 'opts-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'verified call' },
                        refs: [],
                        panelId: 'wide-a-query',
                    },
                ],
            },
            {
                id: 'wide-detail',
                side: 'head',
                title: 'Detail: unbundled parallel shared-port wires',
                level: 'detail',
                overview: 'wide-after',
                elements: [
                    {
                        id: 'd-check',
                        kind: 'box',
                        title: 'checkReport()',
                        lane: 'pipeline',
                        row: 0,
                        refs: [],
                        panelId: 'wide-box-check',
                        outputs: [checkOutPort],
                    },
                    {
                        id: 'd-anchor',
                        kind: 'box',
                        title: 'engine-anchor.ts',
                        lane: 'backends',
                        row: 0,
                        refs: [],
                        panelId: 'wide-box-anchor',
                        inputs: [optsInPort],
                    },
                    {
                        id: 'd-open',
                        kind: 'arrow',
                        title: 'openReportEngine',
                        from: 'd-check',
                        to: 'd-anchor',
                        fromPort: 'check-out',
                        toPort: 'opts-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'verified call' },
                        refs: [],
                        panelId: 'wide-a-open',
                    },
                    {
                        id: 'd-query',
                        kind: 'arrow',
                        title: 'resolveQueryAnchor',
                        from: 'd-check',
                        to: 'd-anchor',
                        fromPort: 'check-out',
                        toPort: 'opts-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'verified call' },
                        refs: [],
                        panelId: 'wide-a-query',
                    },
                ],
            },
        ],
        panels: [
            { id: 'type-check-opts', kind: 'type', title: 'ReportCheckOptions', code: [], explore: [] },
            { id: 'wide-box-cli', kind: 'box', title: 'main()', code: [], explore: [] },
            { id: 'wide-box-check', kind: 'box', title: 'checkReport()', code: [], explore: [] },
            { id: 'wide-box-anchor', kind: 'box', title: 'engine-anchor.ts', code: [], explore: [] },
            { id: 'wide-p-check', kind: 'port', title: 'checkReport', port: checkOutPort, code: [], explore: [] },
            { id: 'wide-p-opts', kind: 'port', title: 'options', port: optsInPort, code: [], explore: [] },
            {
                id: 'wide-p-query',
                kind: 'port',
                title: 'resolveQueryAnchor',
                port: queryOutPort,
                code: [],
                explore: [],
            },
            { id: 'wide-p-rust', kind: 'port', title: 'forward_input', port: rustOutPort, code: [], explore: [] },
            { id: 'wide-a-open', kind: 'arrow', title: 'openReportEngine', code: [], explore: [] },
            { id: 'wide-a-query', kind: 'arrow', title: 'resolveQueryAnchor', code: [], explore: [] },
            {
                id: 'wide-after-bundle-check-anchor',
                kind: 'bundle',
                title: '2 ports: checkReport',
                bundle: { fromTitle: 'checkReport()', toTitle: 'engine-anchor.ts', items: [] },
                code: [],
                explore: [],
            },
        ],
        also: [],
        changedFiles: [],
        sources: { base: {}, head: {} },
    };
}

async function main() {
    const out = path.resolve(process.argv[2] ?? 'out/report');
    const data = reportWithOutcomesFixture();
    const { model: baseModel } = resolveReport(parseReportFile(reportWithTimingsAndOutcomesYaml(data)), data);
    const model = enrichContractModel(baseModel);
    const faultModel = makeFaultPreviewModel(baseModel);
    const wideModel = makeWideThreeLaneModel(baseModel);

    const [{ page, diffs }, { page: faultPage }, { page: widePage }] = await Promise.all([
        renderReportPages(model),
        renderReportPages(faultModel),
        renderReportPages(wideModel),
    ]);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'report.html'), page);
    // Per-picture audit facts from each resolved model, the same facts the CLI derives from report YAML.
    const auditFacts = (m) =>
        JSON.stringify({
            pictures: m.pictures.map((pic) =>
                pictureAuditFacts({
                    id: pic.id,
                    bundle: pic.bundle,
                    arrows: pic.elements.filter((el) => el.kind === 'arrow'),
                    boxes: pic.elements.filter((el) => el.kind === 'box'),
                }),
            ),
        });
    fs.writeFileSync(path.join(out, 'report.audit.json'), auditFacts(model));
    fs.writeFileSync(path.join(out, 'fault-preview.audit.json'), auditFacts(faultModel));
    fs.writeFileSync(path.join(out, 'wide-contracts.audit.json'), auditFacts(wideModel));
    fs.writeFileSync(path.join(out, 'diffs.html'), diffs);
    fs.writeFileSync(path.join(out, 'report.txt'), renderReportText(model));
    fs.writeFileSync(path.join(out, 'fault-preview.html'), faultPage);
    fs.writeFileSync(path.join(out, 'wide-contracts.html'), widePage);
    process.stdout.write(`Wrote ${path.join(out, 'report.html')} and ${path.join(out, 'fault-preview.html')}\n`);
}

main();
