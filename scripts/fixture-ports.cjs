const { makeContractOverviewPicture, makeContractDetailPicture } = require('./fixture-lanes.cjs');

function makeTypeDef() {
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
    return typeDef;
}

function makeHostPorts(typeDef) {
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
    return hostPorts;
}

function makeDspPorts() {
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
    return dspPorts;
}

function makeDetailPortData() {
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
    return { detailMixOut, detailBinsIn, detailCallProof, postInPort };
}

function makeTypeAndPortPanels({ typeDef, hostPorts, dspPorts, detailPic, postInPort }) {
    return [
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
    ];
}

function makeOverviewPanels({ hostPorts, dspPorts }) {
    return [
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
    ];
}

function makeDetailPanels({ detailCallProof }) {
    return [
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
}

function makeContractPanels(data) {
    return [...makeTypeAndPortPanels(data), ...makeOverviewPanels(data), ...makeDetailPanels(data)];
}

function enrichContractModel(model) {
    const typeDef = makeTypeDef();
    const hostPorts = makeHostPorts(typeDef);
    const dspPorts = makeDspPorts();
    const overviewPic = makeContractOverviewPicture(hostPorts, dspPorts);
    const detailPorts = makeDetailPortData();
    const detailPic = makeContractDetailPicture(detailPorts);
    const extraPanels = makeContractPanels({ typeDef, hostPorts, dspPorts, detailPic, ...detailPorts });

    return {
        ...model,
        types: [typeDef],
        pictures: [...model.pictures, overviewPic, detailPic],
        panels: [...model.panels, ...extraPanels],
    };
}

module.exports = { enrichContractModel };
