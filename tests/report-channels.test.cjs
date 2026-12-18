'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig } = require('../dist/core/config');
const { readReviewDirectory } = require('../dist/review/snapshot');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { reportFacts } = require('../dist/report/facts');
const { checkReport } = require('../dist/report/check');
const { resolveReport } = require('../dist/report/resolve');
const { renderReportPages } = require('../dist/report/html');
const { summarizeReportProofs } = require('../dist/report/report-footer');
const { isVerifiedProof } = require('../dist/report/contract-proof');

const tsconfig = JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', noEmit: true } });

async function makeBundle(t, { base, head = base, config = {} }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-report-channels-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const resolvedConfig = validateConfig(config);

    const writeSnapshot = (name, files) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir, { recursive: true });
        for (const [file, text] of Object.entries({ 'tsconfig.json': tsconfig, ...files })) {
            const absolute = path.join(dir, file);
            fs.mkdirSync(path.dirname(absolute), { recursive: true });
            fs.writeFileSync(absolute, text);
        }
        return readReviewDirectory(dir, name, resolvedConfig);
    };

    return assembleReviewBundle(writeSnapshot('base', base), writeSnapshot('head', head), {
        config: resolvedConfig,
        title: 'Channel checker fixture',
    });
}

function anchor(file, text) {
    const lines = text.trimEnd().split('\n').length;
    return { at: 'head', file, lines: lines === 1 ? '1' : `1-${lines}` };
}

function box(id, file, text, lane = 'main') {
    return { id, lane, title: id, anchors: [anchor(file, text)] };
}

function channelArrow(id, from, to, sendFile, sendText, receiveFile, receiveText, fields = {}) {
    return {
        id,
        from,
        to,
        kind: 'channel',
        channel: 'test-bus',
        anchors: [anchor(sendFile, sendText), anchor(receiveFile, receiveText)],
        ...fields,
    };
}

function doc(data, boxes, arrows, lanes) {
    const laneIds = [...new Set(boxes.map((item) => item.lane))];
    return {
        format: 'archlens-report/1',
        baseRevision: data.review.base.revision || 'directory',
        headRevision: data.review.head.revision || 'directory',
        fingerprint: data.review.fingerprint,
        title: 'Channel bindings',
        lanes:
            lanes ??
            laneIds.map((id) => ({
                id,
                label: id,
                anchor: boxes.find((item) => item.lane === id).anchors[0],
            })),
        pictures: [{ id: 'flow', side: 'head', title: 'Channel bindings', boxes, arrows }],
    };
}

function channel(id = 'test-bus', sendCall = 'send', receiveCall = 'on') {
    return {
        id,
        send: {
            scope: ['src/**'],
            call: sendCall,
            keyArg: 0,
            ...(sendCall === 'send' ? { keyProp: 'type' } : {}),
        },
        receive: { scope: ['src/**'], call: receiveCall, keyArg: 0 },
    };
}

function checkProof(state, id) {
    const picture = state.doc.pictures.find((item) => item.id === 'flow');
    const arrow = picture.arrows.find((item) => item.id === id);
    return state.pictures.get(picture).arrowProofs.get(arrow);
}

function modelArrow(result, id) {
    assert.ok(result.model, 'report should resolve to a model');
    const arrow = result.model.pictures.flatMap((picture) => picture.elements).find((item) => item.id === id);
    assert.ok(arrow, `resolved arrow ${id} should be present`);
    return arrow;
}

function sourceFiles(root) {
    return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(root, entry.name);
        return entry.isDirectory() ? sourceFiles(file) : entry.isFile() ? [file] : [];
    });
}

test('matching literals on separate sockets remain unverified and become unknown only in strict mode', async (t) => {
    const sendText = [
        'const wsA: any = {};',
        'const wsB: any = {};',
        "wsA.send({ type: 'ping' });",
        "wsB.send({ type: 'ping' });",
    ].join('\n');
    const receiveText = ['const bus: any = {};', 'function h() {}', "bus.on('ping', h);"].join('\n');
    const data = await makeBundle(t, {
        base: { 'src/send.ts': sendText, 'src/receive.ts': receiveText },
    });
    const config = channel();
    const report = doc(
        data,
        [box('sender', 'src/send.ts', sendText), box('receiver', 'src/receive.ts', receiveText)],
        [channelArrow('same-key', 'sender', 'receiver', 'src/send.ts', sendText, 'src/receive.ts', receiveText)],
    );

    const checked = checkReport(report, reportFacts(data), { channels: [config] });
    const proof = checkProof(checked, 'same-key');
    assert.equal(proof.proof, 'not-checked');
    assert.equal(proof.reason, 'channel-pattern');
    assert.deepEqual(proof.corroboration.keys, ['ping']);
    assert.equal(isVerifiedProof(proof.proof), false);
    assert.equal(
        checked.findings.some((finding) => finding.level === 'pass' && finding.what === 'flow/arrow same-key'),
        false,
    );

    const resolved = resolveReport(report, data, { channels: [config] });
    assert.equal(resolved.ok, true);
    const resolvedProof = modelArrow(resolved, 'same-key').arrowProof;
    assert.equal(resolvedProof.reason, 'channel-pattern');
    const summary = summarizeReportProofs(resolved.model);
    assert.equal(summary.arrows['not-checked'], 1);
    assert.equal(
        summary.arrows['verified-ts'] +
            summary.arrows['verified-message'] +
            summary.arrows['ir-wgsl'] +
            summary.arrows['syntactic-rust'],
        0,
    );

    const strict = resolveReport(report, data, { channels: [config], strict: true });
    assert.equal(strict.ok, false);
    assert.ok(strict.findings.some((finding) => finding.level === 'unknown' && finding.what === 'flow/arrow same-key'));
});

test('a bound sender and receiver with disjoint keys produce a fault', async (t) => {
    const sendText = "const ws: any = {}; ws.send({ type: 'ping' });";
    const receiveText = "const bus: any = {}; function h() {} bus.on('pong', h);";
    const data = await makeBundle(t, { base: { 'src/send.ts': sendText, 'src/receive.ts': receiveText } });
    const config = channel();
    const report = doc(
        data,
        [box('sender', 'src/send.ts', sendText), box('receiver', 'src/receive.ts', receiveText)],
        [channelArrow('wrong-key', 'sender', 'receiver', 'src/send.ts', sendText, 'src/receive.ts', receiveText)],
    );

    const checked = checkReport(report, reportFacts(data), { channels: [config] });
    assert.equal(checkProof(checked, 'wrong-key').proof, 'fault');
    assert.ok(checked.findings.some((finding) => finding.level === 'fail' && finding.what === 'flow/arrow wrong-key'));
    assert.equal(resolveReport(report, data, { channels: [config] }).ok, false);
});

test('mixed receivers, dynamic keys, dynamic callees, and switch dispatch stay unverified', async (t) => {
    const sources = {
        'src/send-ping.ts': "const ws: any = {}; ws.send({ type: 'ping' });",
        'src/send-mixed.ts': [
            'const ws: any = {};',
            'const dynamic: any = {};',
            "ws.send({ type: 'ping' });",
            'ws.send(dynamic);',
        ].join('\n'),
        'src/send-dynamic-callee.ts': [
            'const ws: any = {};',
            'const fn: any = "send";',
            'ws[fn]({ type: "ping" });',
        ].join('\n'),
        'src/recv-mixed.ts': [
            'const bus: any = {};',
            'function h1() {}',
            'function h2() {}',
            "bus.on('ping', h1);",
            "bus.on('pong', h2);",
        ].join('\n'),
        'src/recv-dynamic.ts': [
            'const bus: any = {};',
            'const kind: any = getKind();',
            'function h1() {}',
            'function h2() {}',
            "bus.on('pong', h1);",
            'bus.on(kind, h2);',
        ].join('\n'),
        'src/recv-pong.ts': "const bus: any = {}; function h() {} bus.on('pong', h);",
        'src/recv-switch.ts': [
            'declare const msg: any;',
            'function handlePing() {}',
            'function handlePong() {}',
            'switch (msg.type) {',
            "  case 'ping': handlePing(); break;",
            "  case 'pong': handlePong(); break;",
            '}',
        ].join('\n'),
    };
    const data = await makeBundle(t, { base: sources });
    const boxes = Object.entries(sources).map(([file, text]) => box(path.basename(file, '.ts'), file, text));
    const arrows = [
        channelArrow(
            'mixed-registration',
            'send-ping',
            'recv-mixed',
            'src/send-ping.ts',
            sources['src/send-ping.ts'],
            'src/recv-mixed.ts',
            sources['src/recv-mixed.ts'],
        ),
        channelArrow(
            'dynamic-registration',
            'send-ping',
            'recv-dynamic',
            'src/send-ping.ts',
            sources['src/send-ping.ts'],
            'src/recv-dynamic.ts',
            sources['src/recv-dynamic.ts'],
        ),
        channelArrow(
            'dynamic-send',
            'send-mixed',
            'recv-pong',
            'src/send-mixed.ts',
            sources['src/send-mixed.ts'],
            'src/recv-pong.ts',
            sources['src/recv-pong.ts'],
        ),
        channelArrow(
            'switch-dispatch',
            'send-ping',
            'recv-switch',
            'src/send-ping.ts',
            sources['src/send-ping.ts'],
            'src/recv-switch.ts',
            sources['src/recv-switch.ts'],
        ),
        channelArrow(
            'dynamic-callee',
            'send-dynamic-callee',
            'recv-mixed',
            'src/send-dynamic-callee.ts',
            sources['src/send-dynamic-callee.ts'],
            'src/recv-mixed.ts',
            sources['src/recv-mixed.ts'],
        ),
    ];
    const report = doc(data, boxes, arrows);
    const resolved = resolveReport(report, data, { channels: [channel()] });

    for (const id of [
        'mixed-registration',
        'dynamic-registration',
        'dynamic-send',
        'switch-dispatch',
        'dynamic-callee',
    ]) {
        assert.equal(modelArrow(resolved, id).arrowProof.proof, 'not-checked', id);
    }
    assert.equal(modelArrow(resolved, 'mixed-registration').arrowProof.reason, 'channel-pattern');
    assert.equal(modelArrow(resolved, 'dynamic-registration').arrowProof.reason, 'dynamic-key');
    assert.equal(modelArrow(resolved, 'dynamic-send').arrowProof.reason, 'dynamic-key');
    assert.equal(modelArrow(resolved, 'switch-dispatch').arrowProof.reason, 'no-channel-site');
    assert.equal(modelArrow(resolved, 'dynamic-callee').arrowProof.reason, 'dynamic-callee');
});

test('wrapped JSON keys and switch-only receivers never produce a channel fault', async (t) => {
    const sendText = "const ws: any = {}; ws.send(JSON.stringify({ type: 'ping' }));";
    const receivers = {
        'src/recv-ping-switch.ts': [
            'declare const msg: any;',
            'function handlePing() {}',
            "switch (msg.type) { case 'ping': handlePing(); break; }",
        ].join('\n'),
        'src/recv-pong-switch.ts': [
            'declare const msg: any;',
            'function handlePong() {}',
            "switch (msg.type) { case 'pong': handlePong(); break; }",
        ].join('\n'),
        'src/recv-pong-log.ts': [
            'declare const msg: any;',
            'function handlePong() {}',
            "switch (msg.type) { case 'pong': handlePong(); break; }",
            "console.log('pong');",
        ].join('\n'),
    };
    const sources = { 'src/send-wrapped.ts': sendText, ...receivers };
    const data = await makeBundle(t, { base: sources });
    const boxes = [
        box('sender', 'src/send-wrapped.ts', sendText),
        ...Object.entries(receivers).map(([file, text]) => box(path.basename(file, '.ts'), file, text)),
    ];
    const arrows = Object.entries(receivers).map(([file, text]) =>
        channelArrow(
            `wire-${path.basename(file, '.ts')}`,
            'sender',
            path.basename(file, '.ts'),
            'src/send-wrapped.ts',
            sendText,
            file,
            text,
        ),
    );
    const resolved = resolveReport(doc(data, boxes, arrows), data, { channels: [channel()] });

    for (const id of Object.keys(receivers).map((file) => `wire-${path.basename(file, '.ts')}`)) {
        const proof = modelArrow(resolved, id).arrowProof;
        assert.equal(proof.proof, 'not-checked', id);
        assert.notEqual(proof.proof, 'fault');
    }
});

test('overridable or shifted send keys stay unverified while a direct disjoint key still faults', async (t) => {
    const senders = {
        spread: "declare const overrides: any; const ws: any = {}; ws.send({ type: 'pong', ...overrides });",
        computed: "declare const k: string; const ws: any = {}; ws.send({ type: 'pong', [k]: 'ping' });",
        shifted: "declare const args: any[]; const ws: any = {}; ws.send(...args, 'pong');",
        direct: "const ws: any = {}; ws.send({ type: 'pong' });",
    };
    const receiveText = "const bus: any = {}; function h() {} bus.on('ping', h);";
    const sources = Object.fromEntries(Object.entries(senders).map(([id, text]) => [`src/${id}.ts`, text]));
    const data = await makeBundle(t, { base: { ...sources, 'src/receive.ts': receiveText } });
    // The key follows the spread, so only an argument-shifting misread could take it for argument 1.
    const shiftedChannel = { ...channel('shifted-bus'), send: { scope: ['src/**'], call: 'send', keyArg: 1 } };
    const report = doc(
        data,
        [
            box('receiver', 'src/receive.ts', receiveText),
            ...Object.entries(senders).map(([id, text]) => box(id, `src/${id}.ts`, text)),
        ],
        Object.entries(senders).map(([id, text]) =>
            channelArrow(`${id}-wire`, id, 'receiver', `src/${id}.ts`, text, 'src/receive.ts', receiveText, {
                channel: id === 'shifted' ? shiftedChannel.id : 'test-bus',
            }),
        ),
    );
    const checked = checkReport(report, reportFacts(data), { channels: [channel(), shiftedChannel] });

    for (const id of ['spread', 'computed', 'shifted']) {
        const proof = checkProof(checked, `${id}-wire`);
        assert.equal(proof.proof, 'not-checked', id);
        assert.equal(proof.corroboration, undefined, id);
    }
    assert.equal(checkProof(checked, 'direct-wire').proof, 'fault');
});

test('custom channel behavior comes only from options and renders a declared channel wire', async (t) => {
    const sendText = "const bus: any = {}; bus.emit('created', order);";
    const receiveText = "const bus: any = {}; function handle() {} bus.subscribe('created', handle);";
    const data = await makeBundle(t, { base: { 'src/send.ts': sendText, 'src/receive.ts': receiveText } });
    const orderChannel = {
        id: 'order-bus',
        send: { scope: ['src/send.ts'], call: 'emit', keyArg: 0 },
        receive: { scope: ['src/receive.ts'], call: 'subscribe', keyArg: 0 },
    };
    const report = doc(
        data,
        [box('sender', 'src/send.ts', sendText), box('receiver', 'src/receive.ts', receiveText)],
        [
            channelArrow('order-wire', 'sender', 'receiver', 'src/send.ts', sendText, 'src/receive.ts', receiveText, {
                channel: orderChannel.id,
            }),
        ],
    );
    const resolved = resolveReport(report, data, { channels: [orderChannel] });
    const arrow = modelArrow(resolved, 'order-wire');
    assert.equal(arrow.arrowProof.proof, 'not-checked');
    assert.equal(arrow.arrowProof.reason, 'channel-pattern');
    assert.deepEqual(arrow.arrowProof.corroboration.keys, ['created']);

    const { page } = await renderReportPages(resolved.model);
    assert.match(page, /class="[^"]*\bchannel\b[^"]*"/);
    assert.ok(page.includes(orderChannel.id));
    for (const file of sourceFiles(path.resolve(__dirname, '../src'))) {
        assert.equal(fs.readFileSync(file, 'utf8').includes(orderChannel.id), false, file);
    }
});

test('send and receive anchors outside their declared scopes are faults', async (t) => {
    const sendText = "const ws: any = {}; ws.send({ type: 'ping' });";
    const receiveText = "const bus: any = {}; function h() {} bus.on('ping', h);";
    const data = await makeBundle(t, { base: { 'src/send.ts': sendText, 'src/receive.ts': receiveText } });
    const report = doc(
        data,
        [box('sender', 'src/send.ts', sendText), box('receiver', 'src/receive.ts', receiveText)],
        [channelArrow('scope-wire', 'sender', 'receiver', 'src/send.ts', sendText, 'src/receive.ts', receiveText)],
    );

    const baseConfig = channel();
    for (const config of [
        { ...baseConfig, send: { ...baseConfig.send, scope: ['src/other.ts'] } },
        { ...baseConfig, receive: { ...baseConfig.receive, scope: ['src/other.ts'] } },
    ]) {
        const checked = checkReport(report, reportFacts(data), { channels: [config] });
        assert.equal(checkProof(checked, 'scope-wire').proof, 'fault');
        assert.ok(
            checked.findings.some((finding) => finding.level === 'fail' && finding.what === 'flow/arrow scope-wire'),
        );
    }
});

test('undeclared channel ids and channel-plus-message arrows fail report checking', async (t) => {
    const sendText = "const ws: any = {}; ws.send({ type: 'ping' });";
    const receiveText = "const bus: any = {}; function h() {} bus.on('ping', h);";
    const data = await makeBundle(t, { base: { 'src/send.ts': sendText, 'src/receive.ts': receiveText } });
    const boxes = [box('sender', 'src/send.ts', sendText), box('receiver', 'src/receive.ts', receiveText)];
    const config = channel();
    const undeclared = doc(data, boxes, [
        channelArrow('missing-channel', 'sender', 'receiver', 'src/send.ts', sendText, 'src/receive.ts', receiveText, {
            channel: 'missing',
        }),
    ]);
    assert.ok(
        checkReport(undeclared, reportFacts(data), { channels: [config] }).findings.some(
            (finding) => finding.level === 'fail' && /channel missing is not declared/.test(finding.message),
        ),
    );

    const channelAndMessage = doc(data, boxes, [
        channelArrow('channel-message', 'sender', 'receiver', 'src/send.ts', sendText, 'src/receive.ts', receiveText, {
            message: 'm1',
        }),
    ]);
    assert.ok(
        checkReport(channelAndMessage, reportFacts(data), { channels: [config] }).findings.some(
            (finding) =>
                finding.level === 'fail' && /channel arrows cannot also name a message id/.test(finding.message),
        ),
    );
});

test('Rust anchors and route-pattern receivers stay not checked', async (t) => {
    const sendText = "fetch('/accounts/42');";
    const routeText = "const app: any = {}; function h() {} app.get('/accounts/:id', h);";
    const rustText = 'pub fn receive() {}';
    const data = await makeBundle(t, {
        base: {
            'src/send.ts': sendText,
            'src/routes.ts': routeText,
            'crates/receiver.rs': rustText,
        },
    });
    const routeChannel = {
        id: 'routes',
        send: { scope: ['src/send.ts'], call: 'fetch', keyArg: 0 },
        receive: { scope: ['src/routes.ts'], call: 'get', keyArg: 0 },
    };
    const routeReport = doc(
        data,
        [box('sender', 'src/send.ts', sendText), box('routes', 'src/routes.ts', routeText)],
        [
            channelArrow('route-wire', 'sender', 'routes', 'src/send.ts', sendText, 'src/routes.ts', routeText, {
                channel: routeChannel.id,
            }),
        ],
    );
    const route = resolveReport(routeReport, data, { channels: [routeChannel] });
    assert.equal(modelArrow(route, 'route-wire').arrowProof.proof, 'not-checked');
    assert.equal(modelArrow(route, 'route-wire').arrowProof.reason, 'pattern-key');

    const rustChannel = {
        id: 'rust-endpoint',
        send: { scope: ['src/send.ts'], call: 'fetch', keyArg: 0 },
        receive: { scope: ['crates/receiver.rs'], call: 'receive', keyArg: 0 },
    };
    const rustReport = doc(
        data,
        [box('sender', 'src/send.ts', sendText), box('receiver', 'crates/receiver.rs', rustText)],
        [
            channelArrow('rust-wire', 'sender', 'receiver', 'src/send.ts', sendText, 'crates/receiver.rs', rustText, {
                channel: rustChannel.id,
            }),
        ],
    );
    const rust = resolveReport(rustReport, data, { channels: [rustChannel] });
    assert.equal(modelArrow(rust, 'rust-wire').arrowProof.proof, 'not-checked');
    assert.equal(modelArrow(rust, 'rust-wire').arrowProof.reason, 'no-channel-provider');
});

test('channel options do not change worker m1 message facts or proof', async (t) => {
    const base = {
        'main.ts': [
            "import { paint } from './paint';",
            'export function start() {',
            '    return paint(1);',
            '}',
            'start();',
        ].join('\n'),
        'paint.ts': 'export function paint(n: number) { return n + 1; }',
    };
    const head = {
        'main.ts': [
            "import { paint } from './paint';",
            'export function start() {',
            "    const w = new Worker(new URL('./draw.worker.ts', import.meta.url));",
            '    w.postMessage({ n: 1 });',
            '    return 0;',
            '}',
            'start();',
        ].join('\n'),
        'draw.worker.ts': [
            "import { paint } from './paint';",
            'export function onFrame(n: number) { return paint(n); }',
            'self.onmessage = (event) => { onFrame(event.data.n); };',
        ].join('\n'),
        'paint.ts': 'export function paint(n: number) { return n + 1; }',
        'src/send.ts': "const bus: any = {}; bus.emit('tick', 1);",
        'src/receive.ts': "const bus: any = {}; function h() {} bus.subscribe('tick', h);",
    };
    const data = await makeBundle(t, {
        base,
        head,
        config: { execution: { entries: [{ file: 'main.ts', kind: 'browser-main', label: 'Main', mode: 'app' }] } },
    });
    const report = doc(
        data,
        [
            { ...box('start', 'main.ts', head['main.ts'], 'page'), marker: 'modified' },
            { ...box('frame', 'draw.worker.ts', head['draw.worker.ts'], 'worker'), marker: 'added' },
        ],
        [{ id: 'worker-message', from: 'start', to: 'frame', kind: 'message', message: 'm1', marker: 'added' }],
        [
            {
                id: 'page',
                label: 'Page',
                context: 'main',
                anchor: { at: 'head', file: 'main.ts', lines: '2' },
            },
            {
                id: 'worker',
                label: 'Worker',
                context: 'draw.worker',
                anchor: { at: 'head', file: 'main.ts', lines: '3', quote: 'new Worker(' },
            },
        ],
    );
    const factsBefore = reportFacts(data).side.head.messages;
    assert.ok(factsBefore.some((message) => message.alias === 'm1'));
    const withoutChannels = resolveReport(report, data);
    const withChannels = resolveReport(report, data, { channels: [channel('configured-bus', 'emit', 'subscribe')] });
    assert.equal(withoutChannels.ok, true);
    assert.equal(withChannels.ok, true);
    assert.deepEqual(reportFacts(data).side.head.messages, factsBefore);
    const plainProof = modelArrow(withoutChannels, 'worker-message').arrowProof;
    const configuredProof = modelArrow(withChannels, 'worker-message').arrowProof;
    assert.equal(plainProof.proof, 'verified-message');
    assert.deepEqual(configuredProof, plainProof);
});
