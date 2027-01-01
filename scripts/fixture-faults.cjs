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

module.exports = { makeFaultPreviewModel };
