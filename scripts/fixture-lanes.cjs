function makeWidePortData() {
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

    return { longOpts, checkOutPort, optsInPort, queryOutPort, rustOutPort };
}

function makeContractOverviewPicture(hostPorts, dspPorts) {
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
    return overviewPic;
}

function makeContractDetailPicture({ detailMixOut, detailBinsIn, detailCallProof, postInPort }) {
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
    return detailPic;
}

function makeWideOverviewPicture({ optsInPort, checkOutPort, queryOutPort, rustOutPort }) {
    return [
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
    ];
}

function makeWideDetailPicture({ optsInPort, checkOutPort }) {
    return [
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
    ];
}

function makeWidePanels({ checkOutPort, optsInPort, queryOutPort, rustOutPort }) {
    return [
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
    ];
}

module.exports = {
    makeWidePortData,
    makeContractOverviewPicture,
    makeContractDetailPicture,
    makeWideOverviewPicture,
    makeWideDetailPicture,
    makeWidePanels,
};
