const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    contractCssRules,
    proofWireClasses,
    renderBadgePillSvg,
    renderBundleBracketSvg,
    renderPortRowSvg,
} = require('../dist/report/contract-svg');
const { frameSvg } = require('../dist/report/frame-picture');
const { renderReportPages } = require('../dist/report/html');
const { PROOF_DISPLAY } = require('../dist/report/model');
const { layoutPicture, PICTURE_FONTS, pictureSvg, wrap } = require('../dist/report/picture');
const { geometryProblems } = require('./fixtures/picture-geometry.cjs');

const overlaps = (a, b) =>
    a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;
const within = (outer, r) =>
    r.x >= outer.x - 0.5 &&
    r.y >= outer.y - 0.5 &&
    r.x + r.w <= outer.x + outer.w + 0.5 &&
    r.y + r.h <= outer.y + outer.h + 0.5;

function baseLanes() {
    return [
        { id: 'main', label: 'Main thread', context: 'main', panelId: 'lane-main' },
        { id: 'worker', label: 'DSP worker', context: 'dsp.worker', panelId: 'lane-worker' },
    ];
}

test('boxes without ports keep identical baseline geometry and SVG structure', async () => {
    const model = {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'plain',
                side: 'head',
                title: 'Plain picture',
                elements: [
                    {
                        id: 'a',
                        kind: 'box',
                        title: 'start()',
                        sub: 'launches worker',
                        lane: 'main',
                        row: 0,
                        marker: 'modified',
                        refs: ['src/main.ts:3-5'],
                        panelId: 'plain-a',
                    },
                    {
                        id: 'b',
                        kind: 'box',
                        title: 'helper()',
                        lane: 'main',
                        row: 1,
                        refs: ['src/main.ts:10'],
                        panelId: 'plain-b',
                    },
                    {
                        id: 'c',
                        kind: 'box',
                        title: 'onFrame()',
                        lane: 'worker',
                        row: 0,
                        marker: 'added',
                        refs: ['src/dsp.worker.ts:1-4'],
                        panelId: 'plain-c',
                    },
                    {
                        id: 'x1',
                        kind: 'arrow',
                        title: 'frame payload',
                        from: 'a',
                        to: 'c',
                        arrowKind: 'message',
                        refs: [],
                        panelId: 'plain-x1',
                    },
                    {
                        id: 'x2',
                        kind: 'arrow',
                        title: 'call: a → b',
                        from: 'a',
                        to: 'b',
                        arrowKind: 'call',
                        refs: [],
                        panelId: 'plain-x2',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.equal(g.bundles, undefined);
    for (const b of g.boxes) {
        assert.equal(b.frame.w, 250);
        assert.equal(b.ports, undefined);
        assert.equal(b.zoomLink, undefined);
    }

    const html = pictureSvg(g);
    assert.match(html, /<section class="picture" id="pic-plain"><h2>Plain picture<\/h2><svg class="pic"/);
    assert.match(html, /<g class="bx modified" data-open="plain-a"/);
    assert.match(html, /<g class="wire message" data-open="plain-x1"/);
    assert.equal(html.includes('port-row'), false);
    assert.equal(html.includes('bundle-wire'), false);
    assert.equal(html.includes('pic-nav'), false);
    assert.equal(html.includes('zoom-link'), false);
});

test('FIXED_POS module contract ports, tags, and displayType lay out with zero text overlaps', async () => {
    const model = {
        lanes: baseLanes(),
        types: [
            {
                id: 'frame-cfg',
                label: 'FrameConfig',
                kind: 'ts',
                proof: 'verified-ts',
                proofDetail: 'checked by TypeScript',
                definition: 'interface FrameConfig { width: number; }',
                panelId: 'type-frame-cfg',
            },
        ],
        pictures: [
            {
                id: 'contracts',
                side: 'head',
                title: 'Module contracts',
                elements: [
                    {
                        id: 'host',
                        kind: 'box',
                        title: 'HostBridge',
                        sub: 'dispatches render params',
                        lane: 'main',
                        row: 0,
                        refs: ['src/host.ts:1-20'],
                        panelId: 'contracts-host',
                        inputs: [
                            {
                                id: 'prev-state',
                                direction: 'input',
                                name: 'prevState',
                                displayType: 'StateBuffer',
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
                                name: 'config',
                                displayType: 'FrameConfig',
                                typeRef: 'frame-cfg',
                                toTag: '→',
                                proof: 'verified-ts',
                                proofDetail: 'verified export',
                                panelId: 'port-host-cfg',
                            },
                            {
                                id: 'audio-bus',
                                direction: 'output',
                                name: 'audioBus',
                                displayType: 'Float32Array',
                                proof: 'verified-message',
                                proofDetail: 'm1 structured clone',
                                panelId: 'port-host-bus',
                            },
                        ],
                    },
                    {
                        id: 'render',
                        kind: 'box',
                        title: 'PassRunner',
                        lane: 'worker',
                        row: 0,
                        refs: ['src/dsp.worker.ts:10-40'],
                        panelId: 'contracts-render',
                        inputs: [
                            {
                                id: 'cfg-in',
                                direction: 'input',
                                name: 'cfg',
                                displayType: 'FrameConfig',
                                typeRef: 'frame-cfg',
                                sourceTag: 'CPU',
                                proof: 'verified-ts',
                                proofDetail: 'parameter matches FrameConfig',
                                panelId: 'port-render-cfg',
                            },
                            {
                                id: 'bus-in',
                                direction: 'input',
                                name: 'bus',
                                displayType: 'Float32Array',
                                proof: 'syntactic-rust',
                                proofDetail: 'syntactic signature',
                                panelId: 'port-render-bus',
                            },
                        ],
                    },
                    {
                        id: 'e1',
                        kind: 'arrow',
                        title: 'config',
                        from: 'host',
                        to: 'render',
                        fromPort: 'cfg',
                        toPort: 'cfg-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'call verified' },
                        refs: [],
                        panelId: 'contracts-e1',
                    },
                    {
                        id: 'e2',
                        kind: 'arrow',
                        title: 'audio',
                        from: 'host',
                        to: 'render',
                        fromPort: 'audio-bus',
                        toPort: 'bus-in',
                        arrowKind: 'message',
                        arrowProof: { proof: 'verified-message', proofDetail: 'm1 verified' },
                        refs: [],
                        panelId: 'contracts-e2',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);

    for (const b of g.boxes) {
        assert.ok(b.ports && b.ports.length > 0);
        const boxRects = b.lines.map((t) => ({
            x: t.x,
            y: t.y - PICTURE_FONTS[t.cls].size,
            w: t.w,
            h: PICTURE_FONTS[t.cls].size * 1.25,
        }));
        for (const pr of b.ports) {
            assert.ok(within(b.frame, pr.rowRect), `port row ${pr.port.id} stays inside box frame`);
            const rowItems = [
                ...(pr.sourceTagRects ?? []),
                { x: pr.nameText.x, y: pr.nameText.y - 12, w: pr.nameText.w, h: 14 },
                ...(pr.typeText ? [{ x: pr.typeText.x, y: pr.typeText.y - 11, w: pr.typeText.w, h: 13 }] : []),
                ...(pr.toTagText ? [{ x: pr.toTagText.x, y: pr.toTagText.y - 11, w: pr.toTagText.w, h: 13 }] : []),
                ...(pr.proofPill ? [pr.proofPill] : []),
            ];
            for (let i = 0; i < rowItems.length; i++) {
                assert.ok(within(b.frame, rowItems[i]), `item ${i} in port ${pr.port.id} stays inside box`);
                for (let j = i + 1; j < rowItems.length; j++) {
                    assert.equal(
                        overlaps(rowItems[i], rowItems[j]),
                        false,
                        `port ${pr.port.id} items ${i}/${j} overlap`,
                    );
                }
                for (const hr of boxRects) {
                    assert.equal(overlaps(rowItems[i], hr), false, `port ${pr.port.id} item ${i} overlaps header`);
                }
            }
            boxRects.push(...rowItems);
        }
    }

    const hostBox = g.boxes.find((b) => b.element.id === 'host');
    const renderBox = g.boxes.find((b) => b.element.id === 'render');
    const w1 = g.wires.find((w) => w.element.id === 'e1');
    const cfgOutPin = hostBox.ports.find((p) => p.port.id === 'cfg').pin;
    const cfgInPin = renderBox.ports.find((p) => p.port.id === 'cfg-in').pin;
    assert.deepEqual(w1.ports[0], cfgOutPin);
    assert.deepEqual(w1.ports[1], cfgInPin);

    const svg = pictureSvg(g);
    assert.match(svg, /class="port-row proof-verified" data-open="port-host-cfg"/);
    assert.match(svg, /data-open="type-frame-cfg"/);
    assert.match(svg, />CPU</);
    assert.match(svg, />↺</);
    assert.match(svg, />→</);
    assert.match(svg, />FrameConfig</);
});

test('bundle: true collapses parallel arrows between the same boxes into one bracket', async () => {
    const model = {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'overview',
                side: 'head',
                title: 'Overview',
                bundle: true,
                elements: [
                    {
                        id: 'src',
                        kind: 'box',
                        title: 'PipelineSource',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'ov-src',
                        outputs: [
                            {
                                id: 'p1',
                                direction: 'output',
                                name: 'uniforms',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-p1',
                            },
                            {
                                id: 'p2',
                                direction: 'output',
                                name: 'vertices',
                                proof: 'syntactic-rust',
                                proofDetail: 'ok',
                                panelId: 'p-p2',
                            },
                            {
                                id: 'p3',
                                direction: 'output',
                                name: 'indices',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-p3',
                            },
                            {
                                id: 'p4',
                                direction: 'output',
                                name: 'aux',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-p4',
                            },
                        ],
                    },
                    {
                        id: 'dst',
                        kind: 'box',
                        title: 'PipelineSink',
                        lane: 'worker',
                        row: 0,
                        refs: [],
                        panelId: 'ov-dst',
                        inputs: [
                            {
                                id: 'q1',
                                direction: 'input',
                                name: 'uniforms',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-q1',
                            },
                            {
                                id: 'q2',
                                direction: 'input',
                                name: 'vertices',
                                proof: 'syntactic-rust',
                                proofDetail: 'ok',
                                panelId: 'p-q2',
                            },
                            {
                                id: 'q3',
                                direction: 'input',
                                name: 'indices',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-q3',
                            },
                        ],
                    },
                    {
                        id: 'other',
                        kind: 'box',
                        title: 'ControlSink',
                        lane: 'worker',
                        row: 1,
                        refs: [],
                        panelId: 'ov-other',
                        inputs: [
                            {
                                id: 'q4',
                                direction: 'input',
                                name: 'aux',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-q4',
                            },
                        ],
                    },
                    {
                        id: 'a1',
                        kind: 'arrow',
                        title: 'uniforms',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'p1',
                        toPort: 'q1',
                        arrowKind: 'transfer',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'ov-a1',
                    },
                    {
                        id: 'a2',
                        kind: 'arrow',
                        title: 'vertices',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'p2',
                        toPort: 'q2',
                        arrowKind: 'transfer',
                        arrowProof: { proof: 'syntactic-rust', proofDetail: 'syntactic' },
                        refs: [],
                        panelId: 'ov-a2',
                    },
                    {
                        id: 'a3',
                        kind: 'arrow',
                        title: 'indices',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'p3',
                        toPort: 'q3',
                        arrowKind: 'transfer',
                        arrowProof: { proof: 'fault', proofDetail: 'fault' },
                        refs: [],
                        panelId: 'ov-a3',
                    },
                    {
                        id: 'a4',
                        kind: 'arrow',
                        title: 'aux',
                        from: 'src',
                        to: 'other',
                        fromPort: 'p4',
                        toPort: 'q4',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'ov-a4',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.equal(g.wires.length, 1);
    assert.equal(g.wires[0].element.id, 'a4');
    assert.ok(g.bundles && g.bundles.length === 1);
    const b = g.bundles[0];
    assert.deepEqual(b.summary.arrowIds, ['a1', 'a2', 'a3']);
    assert.match(b.summary.label, /^3 ports: uniforms, vertices, indices$/);
    assert.equal(b.summary.proof, 'fault');
    assert.ok(b.bracketPaths.length >= 2);

    const svg = pictureSvg(g);
    assert.match(svg, /class="bundle-rail"/);
    assert.match(svg, /class="bundle-wire w"[^>]*stroke-width="3\.5"/);
    assert.match(svg, /3 ports: uniforms, vertices, indices/);
    assert.match(svg, /data-open="overview-bundle-src-dst"/);
    assert.match(svg, /data-proof-for="a2">[^<]*\(syntactic\)<\/text>/);
    assert.match(svg, /data-proof-for="a3">[^<]*\(fault\)<\/text>/);
    const broken = structuredClone(g);
    broken.bundles[0].lines = broken.bundles[0].lines.filter((line) => !line.text.endsWith('(syntactic)'));
    assert.ok(geometryProblems(broken, PICTURE_FONTS).some((p) => p.includes('a2') && p.includes('syntactic')));
});

/** `src` outputs o1 and o2 wired to `dst` inputs i1 and i2, one pair each; picture fields and elements merge in. */
function twoPortModel(pictureExtra = {}, extraElements = []) {
    return {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'pairs',
                side: 'head',
                title: 'Port pairs',
                ...pictureExtra,
                elements: [
                    {
                        id: 'src',
                        kind: 'box',
                        title: 'Source',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'pr-src',
                        outputs: [
                            {
                                id: 'o1',
                                direction: 'output',
                                name: 'uniforms',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-o1',
                            },
                            {
                                id: 'o2',
                                direction: 'output',
                                name: 'vertices',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-o2',
                            },
                        ],
                    },
                    {
                        id: 'dst',
                        kind: 'box',
                        title: 'Sink',
                        lane: 'worker',
                        row: 0,
                        refs: [],
                        panelId: 'pr-dst',
                        inputs: [
                            {
                                id: 'i1',
                                direction: 'input',
                                name: 'uniforms',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-i1',
                            },
                            {
                                id: 'i2',
                                direction: 'input',
                                name: 'vertices',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-i2',
                            },
                        ],
                    },
                    {
                        id: 'a1',
                        kind: 'arrow',
                        title: 'uniforms',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'o1',
                        toPort: 'i1',
                        arrowKind: 'transfer',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'pr-a1',
                    },
                    {
                        id: 'a2',
                        kind: 'arrow',
                        title: 'vertices',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'o2',
                        toPort: 'i2',
                        arrowKind: 'transfer',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'pr-a2',
                    },
                    ...extraElements,
                ],
            },
        ],
    };
}

test('overview draws each port-to-port arrow as its own wire on its own pins by default', async () => {
    const model = twoPortModel({ level: 'overview' });
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.equal(g.bundles, undefined);
    assert.deepEqual(g.wires.map((w) => w.element.id).sort(), ['a1', 'a2']);

    const pin = (portId, direction) =>
        g.boxes.flatMap((b) => b.ports ?? []).find((pr) => pr.port.id === portId && pr.port.direction === direction)
            .pin;
    const wire = (id) => g.wires.find((w) => w.element.id === id);
    assert.deepEqual(wire('a1').ports, [pin('o1', 'output'), pin('i1', 'input')]);
    assert.deepEqual(wire('a2').ports, [pin('o2', 'output'), pin('i2', 'input')]);

    const svg = pictureSvg(g);
    assert.match(svg, /class="wire transfer [^"]*" data-from-port="p-o1" data-to-port="p-i1"/);
    assert.match(svg, /class="wire transfer [^"]*" data-from-port="p-o2" data-to-port="p-i2"/);
});

test('moving a wire endpoint 3 px off its port centre is reported by geometryProblems', async () => {
    const model = twoPortModel({ level: 'overview' });
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);

    const moved = structuredClone(g);
    const wire = moved.wires.find((w) => w.element.id === 'a1');
    const shifted = { x: wire.points[0].x, y: wire.points[0].y + 3 };
    wire.points[0] = shifted;
    wire.ports[0] = shifted;
    const problems = geometryProblems(moved, PICTURE_FONTS);
    assert.ok(
        problems.some((p) => /wire a1 source endpoint does not equal its port centre/.test(p)),
        problems.join('\n'),
    );
});

test('backward arrow draws no wire and shows its ↺ chip on the input port it ends on', async () => {
    const model = {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'loop',
                side: 'head',
                title: 'Loop',
                elements: [
                    {
                        id: 'src',
                        kind: 'box',
                        title: 'Source',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'lp-src',
                        outputs: [
                            {
                                id: 'o',
                                direction: 'output',
                                name: 'state',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-o',
                            },
                        ],
                    },
                    {
                        id: 'dst',
                        kind: 'box',
                        title: 'Consumer',
                        lane: 'main',
                        row: 1,
                        refs: [],
                        panelId: 'lp-dst',
                        inputs: [
                            {
                                id: 'i',
                                direction: 'input',
                                name: 'prevState',
                                proof: 'authored',
                                proofDetail: 'ok',
                                panelId: 'p-i',
                                feedback: [{ arrowId: 'back', label: '↺ Source, last tick', proof: 'authored' }],
                            },
                        ],
                    },
                    {
                        id: 'back',
                        kind: 'arrow',
                        title: 'state',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'o',
                        toPort: 'i',
                        arrowKind: 'call',
                        backward: true,
                        arrowProof: { proof: 'authored', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'lp-back',
                    },
                ],
            },
        ],
    };
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.deepEqual(g.wires, []);
    assert.match(pictureSvg(g), /↺ Source, last tick/);
});

test('unwired and boundary port rows get their own row classes', async () => {
    const model = twoPortModel();
    model.pictures[0].elements = model.pictures[0].elements.filter((e) => e.kind === 'box');
    model.pictures[0].elements[1].inputs[0].wiring = 'unwired';
    model.pictures[0].elements[1].inputs[1].wiring = 'boundary';
    model.pictures[0].elements[1].inputs[1].sourceTag = 'CPU';
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const svg = pictureSvg(g);
    assert.match(svg, /class="port-row port-row-unwired /);
    assert.match(svg, /class="port-row port-row-boundary /);
    assert.match(svg, />CPU</);
});

test('a wire label shows the type mapping from the producer output to the consumer input', async () => {
    const model = twoPortModel({ level: 'overview' });
    const typeCheck = { proof: 'verified-ts', detail: 'assignable', outType: 'Float32Array', inType: 'Float32Array' };
    model.pictures[0].elements.find((e) => e.id === 'a1').arrowProof = {
        proof: 'verified-ts',
        proofDetail: 'ok',
        typeCheck,
    };
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.match(pictureSvg(g), /→ Float32Array</);
});

test('overview box renders zoom link and detail picture renders Back to overview nav', async () => {
    const model = {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'arch-overview',
                side: 'head',
                title: 'System overview',
                level: 'overview',
                elements: [
                    {
                        id: 'gpu-mod',
                        kind: 'box',
                        title: 'RendererModule',
                        lane: 'main',
                        row: 0,
                        zoom: 'pass-detail',
                        marker: 'modified',
                        refs: [],
                        panelId: 'ov-gpu',
                    },
                ],
            },
            {
                id: 'pass-detail',
                side: 'head',
                title: 'Renderer detail',
                level: 'detail',
                overview: 'arch-overview',
                elements: [
                    {
                        id: 'step-a',
                        kind: 'box',
                        title: 'encodePass()',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'dt-step',
                    },
                ],
            },
        ],
    };

    const gOverview = await layoutPicture(model, model.pictures[0]);
    const gDetail = await layoutPicture(model, model.pictures[1]);
    assert.deepEqual(geometryProblems(gOverview, PICTURE_FONTS), []);
    assert.deepEqual(geometryProblems(gDetail, PICTURE_FONTS), []);

    const box = gOverview.boxes[0];
    assert.ok(box.zoomLink);
    const zoomRect = { x: box.zoomLink.x - box.zoomLink.w, y: box.zoomLink.y - 11, w: box.zoomLink.w, h: 13 };
    assert.ok(within(box.frame, zoomRect));
    for (const t of box.lines) {
        assert.equal(overlaps(zoomRect, { x: t.x, y: t.y - 14, w: t.w, h: 17 }), false);
    }

    const overviewSvg = pictureSvg(gOverview);
    assert.match(overviewSvg, /id="pic-arch-overview"/);
    assert.match(overviewSvg, /<a class="zoom-link" href="#pic-pass-detail">/);
    assert.match(overviewSvg, /zoom ↗/);

    const detailSvg = pictureSvg(gDetail);
    assert.match(detailSvg, /id="pic-pass-detail"/);
    assert.match(detailSvg, /<p class="pic-nav"><a href="#pic-arch-overview">← Back to arch-overview<\/a><\/p>/);
});

test('proofWireClasses, PROOF_DISPLAY tags, contractCssRules, pictureSvg, and frameSvg share one proof grammar', async () => {
    assert.deepEqual(proofWireClasses('fault'), ['proof-fault']);
    assert.deepEqual(proofWireClasses('not-checked'), ['proof-unchecked']);
    assert.deepEqual(proofWireClasses('syntactic-rust'), ['proof-syntactic']);
    assert.deepEqual(proofWireClasses('authored'), ['proof-authored']);
    assert.deepEqual(proofWireClasses('verified-ts'), ['proof-verified']);
    assert.deepEqual(proofWireClasses('verified-message'), ['proof-verified']);
    assert.deepEqual(proofWireClasses('ir-wgsl'), ['proof-verified']);

    const css = contractCssRules();
    assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi), null);
    for (const selector of [
        '.port-row',
        '.port-pin',
        '.port-tag',
        '.bundle-rail',
        '.bundle-wire',
        '.proof-verified',
        '.proof-syntactic',
        '.proof-authored',
        '.proof-unchecked',
        '.proof-fault',
        '.zoom-link',
        '.pic-nav',
    ]) {
        assert.ok(css.includes(selector), `missing CSS selector ${selector}`);
    }

    const model = {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'proofs',
                side: 'head',
                title: 'Proof markers',
                elements: [
                    { id: 's0', kind: 'box', title: 'S0', lane: 'main', row: 0, refs: [], panelId: 'p-s0' },
                    { id: 's1', kind: 'box', title: 'S1', lane: 'main', row: 1, refs: [], panelId: 'p-s1' },
                    { id: 't0', kind: 'box', title: 'T0', lane: 'worker', row: 0, refs: [], panelId: 'p-t0' },
                    { id: 't1', kind: 'box', title: 'T1', lane: 'worker', row: 1, refs: [], panelId: 'p-t1' },
                    {
                        id: 'w-ver',
                        kind: 'arrow',
                        title: 'verified call',
                        from: 's0',
                        to: 't0',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ts' },
                        refs: [],
                        panelId: 'w-ver',
                    },
                    {
                        id: 'w-syn',
                        kind: 'arrow',
                        title: 'rust call',
                        from: 's0',
                        to: 't1',
                        arrowKind: 'call',
                        arrowProof: { proof: 'syntactic-rust', proofDetail: 'rust' },
                        refs: [],
                        panelId: 'w-syn',
                    },
                    {
                        id: 'w-unc',
                        kind: 'arrow',
                        title: 'dispatch call',
                        from: 's1',
                        to: 't0',
                        arrowKind: 'call',
                        arrowProof: { proof: 'not-checked', proofDetail: 'dispatch' },
                        refs: [],
                        panelId: 'w-unc',
                    },
                    {
                        id: 'w-flt',
                        kind: 'arrow',
                        title: 'broken call',
                        from: 's1',
                        to: 't1',
                        arrowKind: 'call',
                        arrowProof: { proof: 'fault', proofDetail: 'missing' },
                        refs: [],
                        panelId: 'w-flt',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    const svg = pictureSvg(g);
    assert.match(svg, /class="wire call proof-verified"/);
    assert.match(svg, /class="wire call proof-syntactic"/);
    assert.match(svg, /class="wire call proof-unchecked"/);
    assert.match(svg, /class="wire call proof-fault"/);
    assert.ok(svg.includes(`>${PROOF_DISPLAY['syntactic-rust'].shortTag}</text>`));
    assert.ok(svg.includes(`>${PROOF_DISPLAY['not-checked'].shortTag}</text>`));
    assert.ok(svg.includes(`>${PROOF_DISPLAY.fault.shortTag}</text>`));
    assert.match(svg, /id="proofs-tip-call-fault"/);
    assert.match(svg, /id="proofs-tip-call-unchecked"/);

    // Contract SVG primitives also render standalone cleanly.
    const pill = renderBadgePillSvg({ x: 10, y: 10, w: 60, h: 16 }, 'fault', 'proof-fault');
    assert.match(pill, /class="pill-r proof-fault"/);
    assert.match(pill, /class="t-badge pill-t proof-fault"/);
    const portSvg = renderPortRowSvg({
        port: {
            id: 'p',
            direction: 'input',
            name: 'tex',
            proof: 'ir-wgsl',
            proofDetail: 'naga',
            panelId: 'p-tex',
        },
        boxId: 'b',
        rowRect: { x: 10, y: 30, w: 200, h: 22 },
        pin: { x: 0, y: 41 },
        nameText: { text: 'tex', cls: 'port-name', x: 14, y: 45, w: 24 },
        proofPill: { x: 150, y: 33, w: 50, h: 16, text: 'ir-wgsl', cls: 'proof-verified' },
    });
    assert.match(portSvg, /class="port-row proof-verified"/);
    const bundleSvg = renderBundleBracketSvg({
        summary: {
            id: 'b',
            from: 's',
            to: 't',
            arrowIds: ['a', 'b'],
            portNames: ['p1', 'p2'],
            label: '2 ports: p1, p2',
            proof: 'not-checked',
            panelId: 'pb',
        },
        pictureId: 'p',
        arrowKind: 'call',
        bracketPaths: ['M0,10L10,10'],
        points: [
            { x: 10, y: 10 },
            { x: 100, y: 10 },
        ],
        lines: [{ text: '2 ports: p1, p2', cls: 'label', x: 30, y: 5, w: 80 }],
    });
    assert.match(bundleSvg, /class="wire bundle call proof-unchecked"/);

    // Frame SVG reuses proofWireClasses and PROOF_DISPLAY tags.
    const fSvg = await frameSvg({
        title: 'GPU Frame',
        side: 'head',
        gpuRuns: [],
        resources: [
            { id: 'r1', resource: 'tex', version: 'v0', title: 'Tex', seeded: true, panelId: 'f-r1' },
            { id: 'r2', resource: 'buf', version: 'v0', title: 'Buf', hazard: true, panelId: 'f-r2' },
        ],
        steps: [
            {
                id: 'pass1',
                order: 0,
                title: 'Draw',
                kind: 'render-pass',
                hazard: true,
                coalesces: { proof: 'measured', proofDetail: 'coalesced' },
                measurements: [],
                reads: [
                    {
                        id: 'a1',
                        direction: 'read',
                        resource: 'tex',
                        resourceTitle: 'Tex',
                        mode: 'sample',
                        version: 'v0',
                        proof: 'call-shape',
                        proofDetail: 'textureSample',
                        panelId: 'f-a1',
                    },
                    {
                        id: 'a2',
                        direction: 'read',
                        resource: 'tex',
                        resourceTitle: 'Tex',
                        mode: 'sample',
                        version: 'v0',
                        proof: 'ir-wgsl',
                        proofDetail: 'naga',
                        panelId: 'f-a2',
                    },
                ],
                writes: [
                    {
                        id: 'a3',
                        direction: 'write',
                        resource: 'buf',
                        resourceTitle: 'Buf',
                        mode: 'storage-write',
                        version: 'v0',
                        proof: 'authored',
                        proofDetail: 'hazard',
                        hazard: true,
                        panelId: 'f-a3',
                    },
                ],
                panelId: 'f-s1',
            },
        ],
        hazards: [],
    });
    assert.match(fSvg, /class="fedge f-read frame-call-shape"/);
    assert.match(fSvg, /class="fedge f-read proof-verified"/);
    assert.match(fSvg, /class="fedge f-write proof-fault fault"/);
    assert.match(fSvg, /\[call-shape\]/);
    assert.match(fSvg, /\[ir-wgsl\]/);
    assert.match(fSvg, /\[fault\]/);
    assert.match(fSvg, /coalesces \[measured\]/);
});

test('compact SVG port signatures bound 3-lane width while preserving full types in panel and tooltip', async () => {
    const longTsSig =
        '(engine: Engine, query: unknown) => { ok: true; file: string; line: number; endLine: number } | { ok: false; message: string }';
    const longRustSig =
        '(&mut self, input: S2cPointerDown, raw_seq: f64, out_push: impl FnMut(ClientPlayerCommand) -> Result<u64, String>, active: &mut Vec<ScreenAction>) -> Result<(), String>';
    const longOpts = '{ engines?: Partial<Record<FlowSide, Engine>>; rustParser?: RustParser; tsconfig?: string }';

    const model = {
        title: 'Wide 3-lane contracts',
        baseRevision: 'aaaa1111bbbb2222',
        headRevision: 'cccc3333dddd4444',
        terms: [],
        types: [
            {
                id: 'check-opts',
                label: 'ReportCheckOptions',
                kind: 'ts',
                proof: 'verified-ts',
                proofDetail: 'checked',
                definition: `interface ReportCheckOptions ${longOpts}`,
                panelId: 'type-check-opts',
            },
        ],
        lanes: [
            { id: 'cli', label: 'CLI', context: 'main' },
            { id: 'pipe', label: 'Pipeline', context: 'main' },
            { id: 'eng', label: 'Engine', context: 'main' },
        ],
        pictures: [
            {
                id: 'wide',
                side: 'head',
                title: 'Wide 3-lane diagram',
                bundle: true,
                elements: [
                    {
                        id: 'b1',
                        kind: 'box',
                        title: 'main()',
                        lane: 'cli',
                        row: 0,
                        refs: [],
                        panelId: 'pb1',
                        inputs: [
                            {
                                id: 'o1',
                                direction: 'input',
                                name: 'options',
                                displayType: longOpts,
                                typeRef: 'check-opts',
                                sourceTag: 'CLI',
                                proof: 'not-checked',
                                proofDetail: 'differ',
                                panelId: 'p-o1',
                            },
                        ],
                    },
                    {
                        id: 'b2',
                        kind: 'box',
                        title: 'forward_input()',
                        lane: 'pipe',
                        row: 0,
                        refs: [],
                        panelId: 'pb2',
                        outputs: [
                            {
                                id: 'f1',
                                direction: 'output',
                                name: 'forward_input',
                                displayType: longRustSig,
                                proof: 'syntactic-rust',
                                proofDetail: 'rust',
                                panelId: 'p-f1',
                            },
                        ],
                    },
                    {
                        id: 'b3',
                        kind: 'box',
                        title: 'engine-anchor.ts',
                        lane: 'eng',
                        row: 0,
                        refs: [],
                        panelId: 'pb3',
                        outputs: [
                            {
                                id: 'q1',
                                direction: 'output',
                                name: 'resolveQueryAnchor',
                                displayType: longTsSig,
                                proof: 'verified-ts',
                                proofDetail: 'ts',
                                panelId: 'p-q1',
                            },
                        ],
                    },
                ],
            },
        ],
        panels: [
            { id: 'type-check-opts', kind: 'type', title: 'ReportCheckOptions', code: [], explore: [] },
            { id: 'pb1', kind: 'box', title: 'main()', code: [], explore: [] },
            { id: 'pb2', kind: 'box', title: 'forward_input()', code: [], explore: [] },
            { id: 'pb3', kind: 'box', title: 'engine-anchor.ts', code: [], explore: [] },
            {
                id: 'p-o1',
                kind: 'port',
                title: 'main.options',
                port: {
                    id: 'o1',
                    direction: 'input',
                    name: 'options',
                    displayType: longOpts,
                    typeRef: 'check-opts',
                    proof: 'not-checked',
                    proofDetail: 'differ',
                    panelId: 'p-o1',
                },
                code: [],
                explore: [],
            },
            {
                id: 'p-f1',
                kind: 'port',
                title: 'forward_input',
                port: {
                    id: 'f1',
                    direction: 'output',
                    name: 'forward_input',
                    displayType: longRustSig,
                    proof: 'syntactic-rust',
                    proofDetail: 'rust',
                    panelId: 'p-f1',
                },
                code: [],
                explore: [],
            },
            {
                id: 'p-q1',
                kind: 'port',
                title: 'resolveQueryAnchor',
                port: {
                    id: 'q1',
                    direction: 'output',
                    name: 'resolveQueryAnchor',
                    displayType: longTsSig,
                    proof: 'verified-ts',
                    proofDetail: 'ts',
                    panelId: 'p-q1',
                },
                code: [],
                explore: [],
            },
        ],
        also: [],
        changedFiles: [],
        sources: { base: {}, head: {} },
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.ok(g.width <= 1350, `expected 3-lane width <= 1350, got ${g.width}`);

    const escHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const svg = pictureSvg(g);
    assert.match(svg, />ReportCheckOptions</);
    assert.equal(svg.includes(`>${escHtml(longTsSig)}<`), false);
    assert.equal(svg.includes(`>${escHtml(longRustSig)}<`), false);
    assert.ok(svg.includes('<title>'));
    assert.ok(svg.includes(escHtml(longTsSig)));

    const { page } = await renderReportPages(model);
    assert.ok(page.includes(escHtml(longTsSig)));
    assert.ok(page.includes(escHtml(longRustSig)));
});

test('wrap breaks snake_case and camelCase identifiers on natural boundaries without 2-char orphans', () => {
    const snakeW = 109;
    assert.deepEqual(wrap('record_map_click', 'label', snakeW), ['record_map_', 'click']);
    assert.deepEqual(wrap('draw_column_cues', 'label', snakeW), ['draw_column_', 'cues']);
    assert.deepEqual(wrap('openReportEngine', 'label', snakeW), ['openReport', 'Engine']);
    assert.deepEqual(wrap('src/cli/report.ts', 'label', snakeW), ['src/cli/', 'report.ts']);
    const fallback = wrap('abcdefghijklmnop', 'label', snakeW);
    assert.ok(fallback.every((line) => line.length >= 3));

    for (const width of [140, 180, 210, 230, 250, 260, 280]) {
        const lines = wrap('SceneRenderer::forward_input()', 'title', width);
        assert.ok(
            lines.every((line) => !/^[\s()[\],;.:]+$/.test(line)),
            `width=${width} emitted punctuation-only orphan line: ${JSON.stringify(lines)}`,
        );
        assert.equal(lines.join(''), 'SceneRenderer::forward_input()');
    }
    assert.deepEqual(wrap('SceneRenderer::forward_input()', 'title', 255), ['SceneRenderer::forward_', 'input()']);
    for (const sample of ['foo(a, )', 'foo []', 'foo::bar();']) {
        const lines = wrap(sample, 'title', 95);
        assert.ok(
            lines.every((line) => !/^[\s()[\],;.:]+$/.test(line)),
            `${sample} emitted punctuation-only orphan line: ${JSON.stringify(lines)}`,
        );
    }
});

test('multi-line bundle labels and shared-port parallel wires lay out with non-overlapping labels', async () => {
    const model = {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'shared',
                side: 'head',
                title: 'Shared port labels',
                bundle: false,
                elements: [
                    {
                        id: 'src',
                        kind: 'box',
                        title: 'checkReport()',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'p-src',
                        outputs: [
                            {
                                id: 'check-out',
                                direction: 'output',
                                name: 'checkReport',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-co',
                            },
                        ],
                    },
                    {
                        id: 'dst',
                        kind: 'box',
                        title: 'engine-anchor.ts',
                        lane: 'worker',
                        row: 0,
                        refs: [],
                        panelId: 'p-dst',
                        inputs: [
                            {
                                id: 'opts-in',
                                direction: 'input',
                                name: 'options',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-oi',
                            },
                        ],
                    },
                    {
                        id: 'a1',
                        kind: 'arrow',
                        title: 'openReportEngine',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'check-out',
                        toPort: 'opts-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'p-a1',
                    },
                    {
                        id: 'a2',
                        kind: 'arrow',
                        title: 'resolveQueryAnchor',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'check-out',
                        toPort: 'opts-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'p-a2',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const l1 = g.wires[0].lines[0];
    const l2 = g.wires[1].lines[0];
    assert.notEqual(l1.y, l2.y, 'parallel shared-port wire labels must separate vertically');

    const bundledModel = {
        ...model,
        pictures: [{ ...model.pictures[0], id: 'bundled', bundle: true }],
    };
    const gb = await layoutPicture(bundledModel, bundledModel.pictures[0]);
    assert.deepEqual(geometryProblems(gb, PICTURE_FONTS), []);
    assert.equal(gb.bundles.length, 1);
    const bLines = gb.bundles[0].lines;
    assert.equal(bLines.length, 2);
    assert.ok(bLines[1].y - bLines[0].y >= 17.5, `expected line pitch >= 17.5, got ${bLines[1].y - bLines[0].y}`);
});

test('eight unchecked wires bundled across a row keep all proof labels inside the picture', async () => {
    const lanes = baseLanes();
    const picture = {
        id: 'cross-lane-proof-bundle',
        side: 'head',
        title: 'Cross-lane proof bundle',
        bundle: true,
        elements: [
            ...lanes.map(({ id, label }) => ({
                id,
                kind: 'box',
                title: label,
                lane: id,
                row: 0,
                refs: [],
                panelId: id,
            })),
            ...Array.from({ length: 8 }, (_, i) => ({
                id: `draw-${i}`,
                kind: 'arrow',
                title: `branch ${i}`,
                from: 'main',
                to: 'worker',
                arrowKind: 'call',
                arrowProof: { proof: 'not-checked', proofDetail: 'unresolved' },
                refs: [],
                panelId: `p-draw-${i}`,
            })),
        ],
    };
    const g = await layoutPicture({ lanes, pictures: [picture], types: [] }, picture);
    assert.deepEqual(
        g.bundles?.map((bundle) => bundle.summary.arrowIds.length),
        [8],
    );
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
});

test('in-lane EAST-to-WEST turnaround wires separate vertically and never cross wire labels or box text', async () => {
    const model = {
        lanes: [{ id: 'pipe', label: 'Pipeline', context: 'main', panelId: 'lane-pipe' }],
        pictures: [
            {
                id: 'turnaround',
                side: 'head',
                title: 'Turnaround wires',
                bundle: false,
                elements: [
                    {
                        id: 'resolveReport',
                        kind: 'box',
                        title: 'resolveReport()',
                        lane: 'pipe',
                        row: 0,
                        refs: ['src/report/resolve.ts:10'],
                        panelId: 'box-resolve',
                        outputs: [
                            {
                                id: 'resolved',
                                direction: 'output',
                                name: 'resolved',
                                displayType: 'ResolvedReport',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-resolved',
                            },
                            {
                                id: 'opts-out',
                                direction: 'output',
                                name: 'opts',
                                displayType: 'CheckOpts',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-opts-out',
                            },
                        ],
                    },
                    {
                        id: 'checkReport',
                        kind: 'box',
                        title: 'checkReport()',
                        lane: 'pipe',
                        row: 1,
                        refs: ['src/report/port-check.ts:1'],
                        panelId: 'box-check',
                        inputs: [
                            {
                                id: 'doc',
                                direction: 'input',
                                name: 'doc',
                                displayType: 'ResolvedReport',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-doc',
                            },
                            {
                                id: 'opts-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'CheckOpts',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-opts-in',
                            },
                        ],
                    },
                    {
                        id: 'after-resolve-check',
                        kind: 'arrow',
                        title: 'after-resolve-check',
                        from: 'resolveReport',
                        to: 'checkReport',
                        fromPort: 'resolved',
                        toPort: 'doc',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-arc',
                    },
                    {
                        id: 'after-resolve-opts',
                        kind: 'arrow',
                        title: 'options check',
                        from: 'resolveReport',
                        to: 'checkReport',
                        fromPort: 'opts-out',
                        toPort: 'opts-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-aro',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);

    const fromBox = g.boxes.find((b) => b.element.id === 'resolveReport').frame;
    const toBox = g.boxes.find((b) => b.element.id === 'checkReport').frame;
    const horizYs = g.wires.map((w) => {
        const seg = [];
        for (let i = 1; i < w.points.length; i++) {
            const p = w.points[i - 1];
            const q = w.points[i];
            if (Math.abs(p.y - q.y) <= 0.5 && p.y > fromBox.y + fromBox.h && p.y < toBox.y) {
                seg.push(p.y);
            }
        }
        assert.equal(seg.length, 1, `wire ${w.element.id} should have one gap turnaround horizontal`);
        return seg[0];
    });
    assert.ok(Math.abs(horizYs[1] - horizYs[0]) >= 14, `turnaround channels ${horizYs[0]} and ${horizYs[1]} overlap`);

    const maxTurnY = Math.max(...horizYs);
    for (const w of g.wires) {
        for (const t of w.lines) {
            const topY = t.y - PICTURE_FONTS[t.cls].size;
            assert.ok(
                topY > maxTurnY,
                `label "${t.text}" (${topY}) must stay clear below turnaround wires (${maxTurnY})`,
            );
            assert.ok(t.y < toBox.y, `label "${t.text}" (${t.y}) must stay above target box (${toBox.y})`);
        }
    }
});

test('detail zoom pictures prune empty lanes, start row-0 boxes below headers, and hug lane content', async () => {
    const model = {
        lanes: [
            { id: 'cli', label: 'CLI', context: 'main', panelId: 'lane-cli' },
            { id: 'pipe', label: 'Pipeline', context: 'main', panelId: 'lane-pipe' },
            { id: 'eng', label: 'Engine', context: 'main', panelId: 'lane-eng' },
        ],
        pictures: [
            {
                id: 'detail-zoom',
                side: 'head',
                title: 'Engine anchor contract detail',
                level: 'detail',
                overview: 'overview-pic',
                elements: [
                    { id: 'p0', kind: 'box', title: 'checkReport()', lane: 'pipe', row: 0, refs: [], panelId: 'p0' },
                    { id: 'e0', kind: 'box', title: 'openEngine()', lane: 'eng', row: 0, refs: [], panelId: 'e0' },
                    { id: 'e1', kind: 'box', title: 'resolveAnchor()', lane: 'eng', row: 1, refs: [], panelId: 'e1' },
                    {
                        id: 'x1',
                        kind: 'arrow',
                        title: 'open',
                        from: 'p0',
                        to: 'e0',
                        arrowKind: 'call',
                        refs: [],
                        panelId: 'x1',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.deepEqual(
        g.lanes.map((l) => l.lane.id),
        ['pipe', 'eng'],
    );
    const pipeLane = g.lanes.find((l) => l.lane.id === 'pipe');
    const engLane = g.lanes.find((l) => l.lane.id === 'eng');
    const p0 = g.boxes.find((b) => b.element.id === 'p0').frame;
    assert.ok(
        p0.y - (pipeLane.header.y + pipeLane.header.h) <= 20,
        `expected no dead top gap, got ${p0.y - (pipeLane.header.y + pipeLane.header.h)}`,
    );
    assert.ok(pipeLane.frame.h < engLane.frame.h, 'short lane frame should hug its own content');
});

test('compactParamType elides param names, Rust receivers, WGSL attrs, and keeps return types intact', async () => {
    const model = {
        lanes: [
            { id: 'a', label: 'Caller', context: 'main' },
            { id: 'b', label: 'Callee', context: 'main' },
        ],
        pictures: [
            {
                id: 'sig-compact',
                side: 'head',
                title: 'Signature compacting',
                elements: [
                    {
                        id: 'box-a',
                        kind: 'box',
                        title: 'Signatures',
                        lane: 'a',
                        row: 0,
                        refs: [],
                        panelId: 'pa',
                        outputs: [
                            {
                                id: 's1',
                                direction: 'output',
                                name: 'fn',
                                displayType: '(a: Foo, b: Bar) => Baz',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'ps1',
                            },
                            {
                                id: 's2',
                                direction: 'output',
                                name: 'check',
                                displayType: '(doc: ReportDocument, f: ReportFacts) => ReportResult',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'ps2',
                            },
                            {
                                id: 's3',
                                direction: 'output',
                                name: 'input',
                                displayType: '(&mut self, input: S2cPointerDown, res: std::sync::Arc<Frame>) -> Result',
                                proof: 'syntactic-rust',
                                proofDetail: 'ok',
                                panelId: 'ps3',
                            },
                            {
                                id: 's4',
                                direction: 'output',
                                name: 'shade',
                                displayType: '(@location(0) uv: vec2<f32>) -> vec4<f32>',
                                proof: 'ir-wgsl',
                                proofDetail: 'ok',
                                panelId: 'ps4',
                            },
                            {
                                id: 's5',
                                direction: 'output',
                                name: 'opts',
                                displayType: '(options?: CheckOpts) => void',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'ps5',
                            },
                        ],
                    },
                    {
                        id: 'box-b',
                        kind: 'box',
                        title: 'Target',
                        lane: 'b',
                        row: 0,
                        refs: [],
                        panelId: 'pb',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const ports = g.boxes[0].ports;
    const textOf = (id) => ports.find((p) => p.port.id === id).typeText.text;

    assert.equal(textOf('s1'), '(Foo, Bar) → Baz');
    const s2Text = textOf('s2');
    assert.match(s2Text, /→ ReportResult$/);
    assert.equal(s2Text.includes('doc'), false);
    assert.equal(s2Text.includes('=…'), false);

    const s3Text = textOf('s3');
    assert.match(s3Text, /→ Result$/);
    assert.equal(s3Text.includes('&mut self'), false);
    assert.equal(s3Text.includes('std::'), false);
    assert.match(s3Text, /S2cPointerDown/);

    const s4Text = textOf('s4');
    assert.equal(s4Text.includes('@location'), false);
    assert.match(s4Text, /vec2<f32>/);
    assert.match(s4Text, /→ vec4<f32>$/);

    const s5Text = textOf('s5');
    assert.equal(s5Text, '(CheckOpts?) → void');
});

test('WGSL/Rust/TS signatures strip callable prefixes, elide lifetimes/param names, preserve -> (), and use 2-line layout for long-named ports', async () => {
    const model = {
        lanes: [
            { id: 'a', label: 'Pipeline', context: 'main' },
            { id: 'b', label: 'Engine & Shaders', context: 'main' },
            { id: 'c', label: 'Rust', context: 'main' },
        ],
        types: [
            {
                id: 'check-opts',
                label: 'ReportCheckOptions',
                kind: 'ts',
                proof: 'verified-ts',
                proofDetail: 'ok',
                definition: '{ engines?: Partial<Record<FlowSide, Engine>> }',
                panelId: 'type-check-opts',
            },
        ],
        pictures: [
            {
                id: 'readability',
                side: 'head',
                title: 'Port readability across WGSL, Rust, and TS',
                elements: [
                    {
                        id: 'pipe',
                        kind: 'box',
                        title: 'engine-anchor.ts',
                        lane: 'a',
                        row: 0,
                        refs: [],
                        panelId: 'p-pipe',
                        inputs: [
                            {
                                id: 'opts',
                                direction: 'input',
                                name: 'options',
                                displayType: '{ engines?: Partial<Record<FlowSide, Engine>>; tsconfig?: string }',
                                typeRef: 'check-opts',
                                sourceTag: 'cfg',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-opts',
                            },
                        ],
                        outputs: [
                            {
                                id: 'open',
                                direction: 'output',
                                name: 'openReportEngine',
                                displayType:
                                    '(data: ReviewViewsData, side: FlowSide, options?: Pick<ReportCheckOptions, "rustParser" | "tsconfig">) => Engine | undefined',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-open',
                            },
                            {
                                id: 'sides',
                                direction: 'output',
                                name: 'reportQueryAnchorSides',
                                displayType: '(doc: ReportDocument) => { base: boolean; head: boolean }',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-sides',
                            },
                            {
                                id: 'query',
                                direction: 'output',
                                name: 'resolveQueryAnchor',
                                displayType:
                                    '(engine: Engine, query: unknown) => { ok: true; file: string; line: number; endLine: number } | { ok: false; message: string }',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-query',
                            },
                        ],
                    },
                    {
                        id: 'wgsl',
                        kind: 'box',
                        title: 'panel_overlay.wgsl',
                        lane: 'b',
                        row: 0,
                        refs: [],
                        panelId: 'p-wgsl',
                        outputs: [
                            {
                                id: 'vs_panel',
                                direction: 'output',
                                name: 'vs_panel',
                                displayType: '@vertex fn vs_panel(v: VsIn) -> VsOut',
                                proof: 'ir-wgsl',
                                proofDetail: 'naga',
                                panelId: 'p-vs',
                            },
                            {
                                id: 'fs_panel',
                                direction: 'output',
                                name: 'fs_panel',
                                displayType: 'fn fs_panel(v: VsOut) -> @location(0) vec4<f32>',
                                proof: 'ir-wgsl',
                                proofDetail: 'naga',
                                panelId: 'p-fs',
                            },
                        ],
                    },
                    {
                        id: 'rust',
                        kind: 'box',
                        title: 'panel_overlay_world.rs',
                        lane: 'c',
                        row: 0,
                        refs: [],
                        panelId: 'p-rust',
                        outputs: [
                            {
                                id: 'col_route_simple',
                                direction: 'output',
                                name: 'column_route',
                                displayType: 'fn column_route(view: &RenderView) -> ColumnRoute',
                                proof: 'syntactic-rust',
                                proofDetail: 'rust',
                                panelId: 'p-crs',
                            },
                            {
                                id: 'col_route_lt',
                                direction: 'output',
                                name: 'column_route_lt',
                                displayType: "(view: &RenderView<'_>, site: Vec2) -> Option<ColumnRoute>",
                                proof: 'syntactic-rust',
                                proofDetail: 'rust',
                                panelId: 'p-crlt',
                            },
                            {
                                id: 'forward_input',
                                direction: 'output',
                                name: 'forward_input',
                                displayType:
                                    '(&mut self, input: &[PointerEvent], now_ms: f64, mut push: impl FnMut(&PlayerCommand) -> Result<u64, RingFull>, actions: &mut Vec<ScreenAction>)',
                                toTag: '→',
                                proof: 'syntactic-rust',
                                proofDetail: 'rust',
                                panelId: 'p-fwd',
                            },
                            {
                                id: 'unit_ret',
                                direction: 'output',
                                name: 'reset_panel',
                                displayType: 'pub fn reset_panel(&mut self, id: u32) -> ()',
                                proof: 'syntactic-rust',
                                proofDetail: 'rust',
                                panelId: 'p-unit',
                            },
                        ],
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.ok(g.width <= 1350, `expected 3-lane width <= 1350, got ${g.width}`);

    const portById = (boxId, portId) =>
        g.boxes.find((b) => b.element.id === boxId).ports.find((p) => p.port.id === portId);

    assert.equal(portById('wgsl', 'vs_panel').typeText.text, '(VsIn) → VsOut');
    assert.equal(portById('wgsl', 'fs_panel').typeText.text, '(VsOut) → vec4<f32>');
    assert.equal(portById('wgsl', 'fs_panel').twoLine, undefined);

    assert.equal(portById('rust', 'col_route_simple').typeText.text, '(&RenderView) → ColumnRoute');
    assert.equal(portById('rust', 'col_route_lt').typeText.text, '(&RenderView, Vec2) → Option<ColumnRoute>');
    assert.equal(portById('rust', 'unit_ret').typeText.text, '(u32) → ()');

    const fwd = portById('rust', 'forward_input');
    assert.match(fwd.typeText.text, /^\(&\[PointerEvent\]/);
    assert.equal(fwd.typeText.text.endsWith('→'), false);
    assert.equal(fwd.typeText.text.includes('(…)'), false);

    const open = portById('pipe', 'open');
    assert.equal(open.twoLine, true);
    assert.equal(open.typeText.text, '(ReviewViewsData, …) → Engine | undefined');

    const sides = portById('pipe', 'sides');
    assert.equal(sides.twoLine, true);
    assert.equal(sides.typeText.text, '(ReportDocument) → {…}');

    const query = portById('pipe', 'query');
    assert.equal(query.twoLine, true);
    assert.equal(query.typeText.text, '(Engine, unknown) → {…} | {…}');

    const opts = portById('pipe', 'opts');
    assert.equal(opts.typeText.text, 'ReportCheckOptions');

    const svg = pictureSvg(g);
    assert.match(svg, /class="port-row port-row-2l proof-verified"/);
    assert.doesNotMatch(svg, /\(\.\.\.\) →\s*</);
});

test('in-lane call label between stacked badged boxes with a cross-lane pass-through stays inside its lane near its wire', async () => {
    const model = {
        lanes: [
            { id: 'cli', label: 'CLI', context: 'main', panelId: 'l-cli' },
            { id: 'pipe', label: 'Pipeline', context: 'main', panelId: 'l-pipe' },
            { id: 'eng', label: 'Engine', context: 'main', panelId: 'l-eng' },
        ],
        pictures: [
            {
                id: 'stacked-passthrough',
                side: 'head',
                title: 'Stacked in-lane call with cross-lane pass-through',
                level: 'overview',
                bundle: true,
                elements: [
                    {
                        id: 'cli-box',
                        kind: 'box',
                        title: 'main()',
                        lane: 'cli',
                        row: 0,
                        marker: 'modified',
                        refs: ['src/cli.ts:10'],
                        panelId: 'b-cli',
                        inputs: [
                            {
                                id: 'cli-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'Options',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-cli-in',
                            },
                        ],
                    },
                    {
                        id: 'resolve-box',
                        kind: 'box',
                        title: 'resolveReport()',
                        lane: 'pipe',
                        row: 0,
                        marker: 'modified',
                        refs: ['src/resolve.ts:10'],
                        panelId: 'b-resolve',
                        inputs: [
                            {
                                id: 'res-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'Options',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-res-in',
                            },
                        ],
                        outputs: [
                            {
                                id: 'res-out',
                                direction: 'output',
                                name: 'resolveReport',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-res-out',
                            },
                        ],
                    },
                    {
                        id: 'check-box',
                        kind: 'box',
                        title: 'checkReport()',
                        lane: 'pipe',
                        row: 1,
                        marker: 'modified',
                        refs: ['src/check.ts:10'],
                        panelId: 'b-check',
                        inputs: [
                            {
                                id: 'chk-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'Options',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-chk-in',
                            },
                        ],
                        outputs: [
                            {
                                id: 'chk-out',
                                direction: 'output',
                                name: 'checkReport',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-chk-out',
                            },
                        ],
                    },
                    {
                        id: 'eng-box',
                        kind: 'box',
                        title: 'engine-anchor.ts',
                        lane: 'eng',
                        row: 0,
                        marker: 'added',
                        refs: ['src/anchor.ts:10'],
                        panelId: 'b-eng',
                        inputs: [
                            {
                                id: 'eng-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'Options',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-eng-in',
                            },
                        ],
                    },
                    {
                        id: 'cli-resolve',
                        kind: 'arrow',
                        title: 'resolveReport',
                        from: 'cli-box',
                        to: 'resolve-box',
                        toPort: 'res-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-cr',
                    },
                    {
                        id: 'cli-eng-1',
                        kind: 'arrow',
                        title: 'querySides',
                        from: 'cli-box',
                        to: 'eng-box',
                        toPort: 'eng-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-ce1',
                    },
                    {
                        id: 'cli-eng-2',
                        kind: 'arrow',
                        title: 'hasRust',
                        from: 'cli-box',
                        to: 'eng-box',
                        toPort: 'eng-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-ce2',
                    },
                    {
                        id: 'resolve-check',
                        kind: 'arrow',
                        title: 'checkReport',
                        from: 'resolve-box',
                        to: 'check-box',
                        fromPort: 'res-out',
                        toPort: 'chk-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-rc',
                    },
                    {
                        id: 'check-eng-1',
                        kind: 'arrow',
                        title: 'openEngine',
                        from: 'check-box',
                        to: 'eng-box',
                        fromPort: 'chk-out',
                        toPort: 'eng-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-ke1',
                    },
                    {
                        id: 'check-eng-2',
                        kind: 'arrow',
                        title: 'resolveQuery',
                        from: 'check-box',
                        to: 'eng-box',
                        fromPort: 'chk-out',
                        toPort: 'eng-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-ke2',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);

    const pipeLane = g.lanes.find((l) => l.lane.id === 'pipe');
    const resolveBox = g.boxes.find((b) => b.element.id === 'resolve-box').frame;
    const checkBox = g.boxes.find((b) => b.element.id === 'check-box').frame;
    const rcWire = g.wires.find((w) => w.element.id === 'resolve-check');
    assert.equal(rcWire.lines.length, 1);
    const label = rcWire.lines[0];
    const labelRect = {
        x: label.x,
        y: label.y - PICTURE_FONTS[label.cls].size,
        w: label.w,
        h: PICTURE_FONTS[label.cls].size * 1.25,
    };
    assert.ok(within(pipeLane.frame, labelRect), 'checkReport label must stay inside Pipeline lane frame');
    assert.ok(
        labelRect.y > resolveBox.y + resolveBox.h && labelRect.y + labelRect.h < checkBox.y,
        `expected checkReport label (${labelRect.y}..${labelRect.y + labelRect.h}) between resolve (${resolveBox.y + resolveBox.h}) and check (${checkBox.y})`,
    );

    const straddle = structuredClone(g);
    straddle.wires.find((w) => w.element.id === 'resolve-check').lines[0].y = pipeLane.frame.y + pipeLane.frame.h + 4;
    const probs = geometryProblems(straddle, PICTURE_FONTS);
    assert.ok(
        probs.some((m) => /crosses lane pipe border/.test(m)),
        `expected lane border crossing failure, got ${JSON.stringify(probs)}`,
    );
    assert.ok(
        probs.some((m) => /from its route \(> 40px\)/.test(m)),
        `expected > 40px route proximity failure, got ${JSON.stringify(probs)}`,
    );
});

test('multi-line wire label union box rejects wires passing between lines and keeps stacked labels clear', async () => {
    const model = {
        lanes: [
            { id: 'cli', label: 'CLI', context: 'main', panelId: 'l-cli' },
            { id: 'pipe', label: 'Pipeline', context: 'main', panelId: 'l-pipe' },
            { id: 'eng', label: 'Engine', context: 'main', panelId: 'l-eng' },
        ],
        pictures: [
            {
                id: 'fault-union',
                side: 'head',
                title: 'Fault label union obstacle',
                level: 'overview',
                bundle: false,
                elements: [
                    {
                        id: 'cli-box',
                        kind: 'box',
                        title: 'main()',
                        lane: 'cli',
                        row: 0,
                        marker: 'modified',
                        refs: [],
                        panelId: 'b-cli',
                        outputs: [
                            {
                                id: 'cli-opts',
                                direction: 'output',
                                name: 'options',
                                displayType: 'ReportCheckOptions',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-cli-opts',
                            },
                        ],
                    },
                    {
                        id: 'resolve-box',
                        kind: 'box',
                        title: 'resolveReport()',
                        lane: 'pipe',
                        row: 0,
                        marker: 'modified',
                        refs: [],
                        panelId: 'b-resolve',
                        inputs: [
                            {
                                id: 'res-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'ReportCheckOptions',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-res-in',
                            },
                        ],
                        outputs: [
                            {
                                id: 'res-out',
                                direction: 'output',
                                name: 'resolveReport',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-res-out',
                            },
                        ],
                    },
                    {
                        id: 'check-box',
                        kind: 'box',
                        title: 'checkReport()',
                        lane: 'pipe',
                        row: 1,
                        marker: 'modified',
                        refs: [],
                        panelId: 'b-check',
                        inputs: [
                            {
                                id: 'chk-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'ReportCheckOptions',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-chk-in',
                            },
                        ],
                        outputs: [
                            {
                                id: 'chk-out',
                                direction: 'output',
                                name: 'checkReport',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-chk-out',
                            },
                        ],
                    },
                    {
                        id: 'eng-box',
                        kind: 'box',
                        title: 'engine-anchor.ts',
                        lane: 'eng',
                        row: 0,
                        marker: 'added',
                        refs: [],
                        panelId: 'b-eng',
                        inputs: [
                            {
                                id: 'eng-in',
                                direction: 'input',
                                name: 'options',
                                displayType: 'ReportCheckOptions',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'p-eng-in',
                            },
                        ],
                    },
                    {
                        id: 'cli-resolve',
                        kind: 'arrow',
                        title: 'resolveReport',
                        from: 'cli-box',
                        to: 'resolve-box',
                        fromPort: 'cli-opts',
                        toPort: 'res-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-cr',
                    },
                    {
                        id: 'cli-eng-1',
                        kind: 'arrow',
                        title: 'querySides',
                        from: 'cli-box',
                        to: 'eng-box',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-ce1',
                    },
                    {
                        id: 'cli-eng-2',
                        kind: 'arrow',
                        title: 'hasRust',
                        from: 'cli-box',
                        to: 'eng-box',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-ce2',
                    },
                    {
                        id: 'resolve-check',
                        kind: 'arrow',
                        title: 'checkReport',
                        from: 'resolve-box',
                        to: 'check-box',
                        fromPort: 'res-out',
                        toPort: 'chk-in',
                        arrowKind: 'call',
                        arrowProof: {
                            proof: 'fault',
                            proofDetail: 'incompatible types',
                            typeCheck: {
                                proof: 'fault',
                                detail: 'mismatch',
                                outType: 'typeof resolveReport',
                                inType: 'ReportCheckOptions',
                            },
                        },
                        refs: [],
                        panelId: 'w-rc',
                    },
                    {
                        id: 'check-eng-1',
                        kind: 'arrow',
                        title: 'openEngine',
                        from: 'check-box',
                        to: 'eng-box',
                        fromPort: 'chk-out',
                        toPort: 'eng-in',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'w-ke1',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);

    const rcWire = g.wires.find((w) => w.element.id === 'resolve-check');
    assert.ok(rcWire.proofPill);
    assert.ok(rcWire.lines.length >= 2, `expected multi-line label, got ${rcWire.lines.length}`);

    const coveredProof = structuredClone(g);
    const { proofPill, lines } = coveredProof.wires.find((w) => w.element.id === 'resolve-check');
    proofPill.x = lines[0].x;
    proofPill.y = lines[0].y - PICTURE_FONTS[lines[0].cls].size;
    assert.ok(
        geometryProblems(coveredProof, PICTURE_FONTS).some((m) => /label .* and proof pill .* overlap/.test(m)),
        'a proof pill covering its own wire label must fail geometry validation',
    );

    // Route querySides horizontally right through the 3px gap between lines[0] and lines[1].
    const pipeLane = g.lanes.find((l) => l.lane.id === 'pipe').frame;
    const midY = rcWire.lines[0].y + 4.5;
    const betweenLines = structuredClone(g);
    const qWire = betweenLines.wires.find((w) => w.element.id === 'cli-eng-1');
    qWire.points = [
        { x: qWire.ports[0].x, y: qWire.ports[0].y },
        { x: pipeLane.x + 2, y: qWire.ports[0].y },
        { x: pipeLane.x + 2, y: midY },
        { x: pipeLane.x + pipeLane.w - 2, y: midY },
        { x: pipeLane.x + pipeLane.w - 2, y: qWire.ports[1].y },
        { x: qWire.ports[1].x, y: qWire.ports[1].y },
    ];
    const probs = geometryProblems(betweenLines, PICTURE_FONTS);
    assert.ok(
        probs.some((m) => /wire cli-eng-1 crosses label ".*" block/.test(m)),
        `expected union-block wire-through-label failure, got ${JSON.stringify(probs)}`,
    );
});

test('port-addressed vertical drops keep >= 10 pin clearance and >= 8 parallel separation', async () => {
    const model = {
        lanes: baseLanes(),
        pictures: [
            {
                id: 'clearance',
                side: 'head',
                title: 'Pin clearance and parallel separation',
                bundle: false,
                elements: [
                    {
                        id: 'src',
                        kind: 'box',
                        title: 'PassA',
                        lane: 'main',
                        row: 0,
                        refs: [],
                        panelId: 'b-src',
                        outputs: [
                            {
                                id: 'o1',
                                direction: 'output',
                                name: 'out1',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'po1',
                            },
                            {
                                id: 'o2',
                                direction: 'output',
                                name: 'out2',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'po2',
                            },
                            {
                                id: 'o3',
                                direction: 'output',
                                name: 'out3',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'po3',
                            },
                        ],
                    },
                    {
                        id: 'dst',
                        kind: 'box',
                        title: 'PassB',
                        lane: 'worker',
                        row: 0,
                        refs: [],
                        panelId: 'b-dst',
                        inputs: [
                            {
                                id: 'i1',
                                direction: 'input',
                                name: 'source',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'pi1',
                            },
                            {
                                id: 'i2',
                                direction: 'input',
                                name: 'warp',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'pi2',
                            },
                            {
                                id: 'i3',
                                direction: 'input',
                                name: 'mask',
                                proof: 'verified-ts',
                                proofDetail: 'ok',
                                panelId: 'pi3',
                            },
                        ],
                    },
                    {
                        id: 'w1',
                        kind: 'arrow',
                        title: 'o1',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'o1',
                        toPort: 'i3',
                        arrowKind: 'gpu',
                        arrowProof: { proof: 'ir-wgsl', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'pw1',
                    },
                    {
                        id: 'w2',
                        kind: 'arrow',
                        title: 'o2',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'o2',
                        toPort: 'i1',
                        arrowKind: 'gpu',
                        arrowProof: { proof: 'ir-wgsl', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'pw2',
                    },
                    {
                        id: 'w3',
                        kind: 'arrow',
                        title: 'o3',
                        from: 'src',
                        to: 'dst',
                        fromPort: 'o3',
                        toPort: 'i2',
                        arrowKind: 'gpu',
                        arrowProof: { proof: 'ir-wgsl', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'pw3',
                    },
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const srcFrame = g.boxes.find((b) => b.element.id === 'src').frame;
    const dstFrame = g.boxes.find((b) => b.element.id === 'dst').frame;

    const verts = [];
    for (const w of g.wires) {
        for (let i = 1; i < w.points.length; i++) {
            const p = w.points[i - 1];
            const q = w.points[i];
            if (Math.abs(p.x - q.x) <= 0.5 && Math.abs(p.y - q.y) > 0.5) {
                assert.ok(
                    p.x - (srcFrame.x + srcFrame.w) >= 10,
                    `wire ${w.element.id} drop at x=${p.x} too close to src pins`,
                );
                assert.ok(dstFrame.x - p.x >= 10, `wire ${w.element.id} drop at x=${p.x} too close to dst pins`);
                verts.push({ id: w.element.id, x: p.x, yMin: Math.min(p.y, q.y), yMax: Math.max(p.y, q.y) });
            }
        }
    }
    for (let i = 0; i < verts.length; i++) {
        for (let j = i + 1; j < verts.length; j++) {
            const a = verts[i];
            const b = verts[j];
            if (a.id !== b.id && a.yMin <= b.yMax && b.yMin <= a.yMax) {
                assert.ok(Math.abs(a.x - b.x) >= 8, `wires ${a.id} (${a.x}) and ${b.id} (${b.x}) closer than 8px`);
            }
        }
    }
});

test('wire mapping labels strip redundant name/ prefix and parenthesize internal signature arrows', async () => {
    const model = twoPortModel({ level: 'overview' });
    model.pictures[0].elements.find((e) => e.id === 'a1').arrowProof = {
        proof: 'ir-wgsl',
        proofDetail: 'ok',
        typeCheck: {
            proof: 'ir-wgsl',
            detail: 'ok',
            outType: 'encode_bend / (Screen) -> vec4<f32>',
            inType: '(Screen) -> vec4<f32>',
        },
    };
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    const a1 = g.wires.find((w) => w.element.id === 'a1');
    const texts = a1.lines.map((l) => l.text);
    assert.equal(
        texts.some((t) => t.includes('encode_bend /')),
        false,
    );
    assert.deepEqual(
        texts.filter((t) => t.includes('vec4<f32>')),
        ['((Screen) → vec4<f32>)', '→ ((Screen) → vec4<f32>)'],
    );
});

test('stacked cross-lane port wiring compacts every lane top to its header and shrinks short lanes to content', async () => {
    const port = (id, direction, name, proof, displayType, extra = {}) => ({
        id,
        direction,
        name,
        proof,
        proofDetail: 'ok',
        panelId: `p-${id}`,
        ...(displayType ? { displayType } : {}),
        ...extra,
    });
    const box = (id, title, lane, row, marker, ref, inputs = [], outputs = []) => ({
        id,
        kind: 'box',
        title,
        lane,
        row,
        marker,
        refs: [ref],
        panelId: `b-${id}`,
        inputs,
        outputs,
    });
    const arrow = (id, title, from, to, fromPort, toPort, proof, extra = {}) => ({
        id,
        kind: 'arrow',
        title,
        from,
        to,
        fromPort,
        toPort,
        arrowKind: 'gpu',
        arrowProof: proof,
        refs: [],
        panelId: `a-${id}`,
        ...extra,
    });
    const model = {
        lanes: [
            { id: 'vfx', label: 'VFX & Frame Prep', caption: 'game-render', panelId: 'l-vfx' },
            { id: 'shaders', label: 'WGSL Shaders', caption: 'ripple & post', panelId: 'l-shaders' },
            { id: 'backend', label: 'GPU Backend', caption: 'renderer', panelId: 'l-backend' },
        ],
        pictures: [
            {
                id: 'game-compact',
                side: 'head',
                title: 'Compacted three-lane GPU pipeline',
                bundle: false,
                elements: [
                    box(
                        'battle',
                        'BattleScreen::draw()',
                        'vfx',
                        0,
                        'modified',
                        'battle.rs:319',
                        [],
                        [port('draw', 'output', 'draw', 'syntactic-rust')],
                    ),
                    box(
                        'fx',
                        'RippleFx',
                        'vfx',
                        1,
                        'added',
                        'ripple.rs:123',
                        [port('fx-in', 'input', 'draw', 'syntactic-rust')],
                        [
                            port(
                                'fx-out',
                                'output',
                                'record',
                                'syntactic-rust',
                                '(&mut FrameEncoder, PipelineId, TargetId)',
                            ),
                        ],
                    ),
                    box(
                        'dist-wgsl',
                        'ripple.wgsl',
                        'shaders',
                        0,
                        'added',
                        'ripple.wgsl:97',
                        [
                            port('frame', 'input', 'frame', 'ir-wgsl', 'FrameUniforms'),
                            port('mat', 'input', 'material', 'ir-wgsl', 'Material'),
                            port('t0', 'input', 'mat_tex0', 'ir-wgsl', 'texture_2d<f32>'),
                        ],
                        [
                            port('vs', 'output', 'vs_sprite', 'ir-wgsl', 'SpriteVertex'),
                            port('fs', 'output', 'fs_sprite', 'ir-wgsl', '(SpriteVertex) -> vec4<f32>'),
                        ],
                    ),
                    box(
                        'post-wgsl',
                        'post.wgsl',
                        'shaders',
                        1,
                        'modified',
                        'post.wgsl:151',
                        [
                            port('src', 'input', 'source', 'ir-wgsl', 'texture_2d<f32>', {
                                sourceTag: '↺ Backend::render(), Display',
                            }),
                            port('bloom', 'input', 'bloom', 'ir-wgsl', 'texture_2d<f32>'),
                        ],
                        [port('fsw', 'output', 'fs_bend', 'ir-wgsl', '(Screen) -> vec4<f32>')],
                    ),
                    box(
                        'backend',
                        'Backend::render()',
                        'backend',
                        0,
                        'modified',
                        'gpu.rs:2421',
                        [port('warp-in', 'input', 'encode_bend', 'syntactic-rust')],
                        [port('hdr', 'output', 'encode_hdr_post', 'syntactic-rust', '(&mut CommandEncoder, bool)')],
                    ),
                    arrow(
                        'c1',
                        'ripple.draw',
                        'battle',
                        'fx',
                        'draw',
                        'fx-in',
                        { proof: 'not-checked', proofDetail: 'dispatch' },
                        { arrowKind: 'call' },
                    ),
                    arrow('g1', 'Material + textures', 'fx', 'dist-wgsl', 'fx-out', 'mat', {
                        proof: 'not-checked',
                        proofDetail: 'cross-lang',
                    }),
                    arrow('c2', 'Warp Rgba16Float', 'dist-wgsl', 'post-wgsl', 'fs', 'bloom', {
                        proof: 'syntactic-rust',
                        proofDetail: 'ok',
                    }),
                    arrow('g2', 'encode_bend', 'post-wgsl', 'backend', 'fsw', 'warp-in', {
                        proof: 'not-checked',
                        proofDetail: 'cross-lang',
                        typeCheck: {
                            proof: 'not-checked',
                            detail: 'cross-lang',
                            outType: 'encode_bend / (Screen) -> vec4<f32>',
                            inType: '(&mut CommandEncoder, TextureId)',
                        },
                    }),
                ],
            },
        ],
    };

    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
    assert.ok(g.width <= 1380, `expected 3-lane width <= 1380 for >= 9px zoomed text, got ${g.width}`);

    for (const lane of g.lanes) {
        const col = g.boxes.filter((b) => b.element.lane === lane.lane.id).sort((a, b) => a.frame.y - b.frame.y);
        const topGap = col[0].frame.y - (lane.header.y + lane.header.h);
        assert.ok(topGap <= 20, `expected lane ${lane.lane.id} first box near header, got ${topGap}px`);
    }
    const shaderLane = g.lanes.find((l) => l.lane.id === 'shaders');
    const backendLane = g.lanes.find((l) => l.lane.id === 'backend');
    assert.ok(backendLane.frame.h < shaderLane.frame.h * 0.6, 'single-box backend lane must shrink to content');

    const minRowH = Math.min(...g.boxes.map((b) => b.frame.h));
    const deadTop = structuredClone(g);
    deadTop.boxes.find((b) => b.element.id === 'backend').frame.y += minRowH + 20;
    const probsDead = geometryProblems(deadTop, PICTURE_FONTS);
    assert.ok(
        probsDead.some((m) => /lane backend top gap .* exceeds row height .* without wire constraint/.test(m)),
        `expected top-gap failure, got ${JSON.stringify(probsDead)}`,
    );

    const tooWide = structuredClone(g);
    tooWide.width = 1426;
    const probsWide = geometryProblems(tooWide, PICTURE_FONTS);
    assert.ok(
        probsWide.some((m) => /zoomed text shrinks to .* \(< 9px\)/.test(m)),
        `expected < 9px zoomed text failure, got ${JSON.stringify(probsWide)}`,
    );
});

test('bundle and cross-lane labels keep required clearance from all wires, and skipping wires explain row>0 top offsets', async () => {
    const model = twoPortModel({ level: 'overview', bundle: true });
    const g = await layoutPicture(model, model.pictures[0]);
    assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);

    // Labels shifted within < 6px of a bundle trunk must fail clearance.
    const closeBundle = structuredClone(g);
    for (const line of closeBundle.bundles[0].lines) line.y += 3;
    const probsBundle = geometryProblems(closeBundle, PICTURE_FONTS);
    assert.ok(
        probsBundle.some((m) => /bundle .* is .*px from .* block \(< 6px\)/.test(m)),
        `expected bundle wire clearance failure, got ${JSON.stringify(probsBundle)}`,
    );

    // A wire crossing above a row > 0 box explains its lane top offset when recorded.
    const port = (id, direction, name = id) => ({
        id,
        direction,
        name,
        proof: 'verified-ts',
        proofDetail: 'ok',
        panelId: `p-${id}`,
    });
    const tallPorts = Array.from({ length: 7 }, (_, i) => port(`p${i}`, 'input'));
    const skipArrows = [
        ['s1', 'top-1'],
        ['s2', 'call: a0 → c0'],
        ['s3', 'call: a0 → c0'],
        ['s4', 'call: a0 → c0'],
        ['s5', 'top-5'],
    ].map(([id, title]) => ({
        id,
        kind: 'arrow',
        title,
        from: 'a0',
        to: 'c0',
        fromPort: 'out',
        toPort: 'in',
        arrowKind: 'call',
        refs: [],
        panelId: id,
    }));
    const skipModel = {
        lanes: [
            { id: 'a', label: 'A', context: 'a' },
            { id: 'b', label: 'B', context: 'b' },
            { id: 'c', label: 'C', context: 'c' },
        ],
        pictures: [
            {
                id: 'top-skip',
                side: 'head',
                title: 'Skipping wire above row-1 box',
                bundle: false,
                elements: [
                    {
                        id: 'a0',
                        kind: 'box',
                        title: 'A0',
                        lane: 'a',
                        row: 0,
                        refs: [],
                        panelId: 'a0',
                        outputs: [port('out', 'output')],
                    },
                    {
                        id: 'b1',
                        kind: 'box',
                        title: 'B1',
                        sub: 'second row box',
                        lane: 'b',
                        row: 1,
                        refs: [],
                        panelId: 'b1',
                        inputs: tallPorts,
                    },
                    {
                        id: 'c0',
                        kind: 'box',
                        title: 'C0',
                        lane: 'c',
                        row: 0,
                        refs: [],
                        panelId: 'c0',
                        inputs: [port('in', 'input')],
                    },
                    ...skipArrows,
                ],
            },
        ],
    };
    const sg = await layoutPicture(skipModel, skipModel.pictures[0]);
    assert.deepEqual(geometryProblems(sg, PICTURE_FONTS), []);
    const bLane = sg.lanes.find((l) => l.lane.id === 'b');
    const b1 = sg.boxes.find((b) => b.element.id === 'b1');
    const minRowH = Math.min(...sg.boxes.map((b) => b.frame.h));
    assert.ok(
        b1.frame.y - (bLane.header.y + bLane.header.h) > minRowH,
        'expected top skipping wires to offset row-1 box',
    );
    assert.ok(bLane.topWireConstraint, 'recorded wire constraint must accompany large top gap');
    const stripped = structuredClone(sg);
    delete stripped.lanes.find((l) => l.lane.id === 'b').topWireConstraint;
    assert.ok(geometryProblems(stripped, PICTURE_FONTS).some((m) => /without wire constraint/.test(m)));

    // A wire label shifted within < 5px of another unrelated wire must fail all-wires clearance.
    const unbundledModel = twoPortModel({ level: 'overview', bundle: false });
    const unbundled = await layoutPicture(unbundledModel, unbundledModel.pictures[0]);
    assert.deepEqual(geometryProblems(unbundled, PICTURE_FONTS), []);
    const nearOther = structuredClone(unbundled);
    const w1 = nearOther.wires.find((w) => w.element.id === 'a1');
    const w2 = nearOther.wires.find((w) => w.element.id === 'a2');
    const lx = w1.lines[0].x;
    const w2HorizIdx = w2.points.findIndex(
        (p, i) =>
            i > 0 &&
            Math.abs(p.y - w2.points[i - 1].y) <= 0.5 &&
            Math.min(p.x, w2.points[i - 1].x) <= lx &&
            Math.max(p.x, w2.points[i - 1].x) >= lx,
    );
    assert.ok(w2HorizIdx > 0, 'expected a2 horizontal segment near a1 label');
    const shift = w2.points[w2HorizIdx].y - 6 - w1.lines[w1.lines.length - 1].y;
    for (const line of w1.lines) line.y += shift;
    const probsOther = geometryProblems(nearOther, PICTURE_FONTS);
    assert.ok(
        probsOther.some((m) => /wire a2 is .*px from .* block \(< 5px\)/.test(m)),
        `expected unrelated wire clearance failure, got ${JSON.stringify(probsOther)}`,
    );
});

test('outer-west and outer-east cross-lane wires stay inside [0, W] for single, multiple, bundled, and in-lane-mixed layouts', async () => {
    const port = (id, direction, name = id) => ({
        id,
        direction,
        name,
        proof: 'verified-ts',
        proofDetail: 'ok',
        panelId: `p-${id}`,
    });
    const buildModel = ({ bundle, withInLane, secondKind }) => ({
        lanes: [
            { id: 'left', label: 'Left', context: 'l' },
            { id: 'right', label: 'Right', context: 'r' },
        ],
        pictures: [
            {
                id: 'outer-rtl',
                side: 'head',
                title: 'Right-to-left non-gpu arrows on outer edges',
                bundle,
                elements: [
                    {
                        id: 'l0',
                        kind: 'box',
                        title: 'LeftTop',
                        lane: 'left',
                        row: 0,
                        refs: [],
                        panelId: 'b-l0',
                        inputs: [port('li1', 'input'), port('li2', 'input')],
                        outputs: withInLane ? [port('lo1', 'output')] : [],
                    },
                    ...(withInLane
                        ? [
                              {
                                  id: 'l1',
                                  kind: 'box',
                                  title: 'LeftBot',
                                  lane: 'left',
                                  row: 1,
                                  refs: [],
                                  panelId: 'b-l1',
                                  inputs: [port('li3', 'input')],
                              },
                              {
                                  id: 'in0',
                                  kind: 'arrow',
                                  title: 'in-lane',
                                  from: 'l0',
                                  to: 'l1',
                                  fromPort: 'lo1',
                                  toPort: 'li3',
                                  arrowKind: 'call',
                                  refs: [],
                                  panelId: 'a-in0',
                              },
                          ]
                        : []),
                    {
                        id: 'r0',
                        kind: 'box',
                        title: 'RightTop',
                        lane: 'right',
                        row: 0,
                        refs: [],
                        panelId: 'b-r0',
                        outputs: [port('ro1', 'output'), port('ro2', 'output')],
                    },
                    {
                        id: 'w1',
                        kind: 'arrow',
                        title: 'rtl-1',
                        from: 'r0',
                        to: 'l0',
                        fromPort: 'ro1',
                        toPort: 'li1',
                        arrowKind: 'call',
                        arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                        refs: [],
                        panelId: 'a-w1',
                    },
                    ...(secondKind
                        ? [
                              {
                                  id: 'w2',
                                  kind: 'arrow',
                                  title: 'rtl-2',
                                  from: 'r0',
                                  to: 'l0',
                                  fromPort: 'ro2',
                                  toPort: 'li2',
                                  arrowKind: secondKind,
                                  arrowProof: { proof: 'verified-ts', proofDetail: 'ok' },
                                  refs: [],
                                  panelId: 'a-w2',
                              },
                          ]
                        : []),
                ],
            },
        ],
    });

    for (const cfg of [
        { bundle: false, withInLane: false, secondKind: undefined },
        { bundle: false, withInLane: true, secondKind: 'message' },
        { bundle: true, withInLane: true, secondKind: 'call' },
    ]) {
        const model = buildModel(cfg);
        const g = await layoutPicture(model, model.pictures[0]);
        assert.deepEqual(geometryProblems(g, PICTURE_FONTS), []);
        for (const pts of [...g.wires.map((w) => w.points), ...(g.bundles ?? []).map((b) => b.points)]) {
            for (const pt of pts) {
                assert.ok(pt.x >= 0 && pt.x <= g.width, `point x=${pt.x} outside [0, ${g.width}]`);
            }
        }
        if (!cfg.withInLane) {
            const clipped = structuredClone(g);
            clipped.wires[0].points[1].x = clipped.width + 4;
            assert.ok(geometryProblems(clipped, PICTURE_FONTS).some((m) => /leaves the picture/.test(m)));
        }
    }
});
