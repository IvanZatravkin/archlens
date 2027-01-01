'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { deliverMessages } = require('../dist/execution/message-delivery');
const { MessageState } = require('../dist/execution/message-state');

function harness() {
    const values = new Map();
    const valueState = {
        values,
        value(id, kind, extra = {}) {
            let value = values.get(id);
            if (!value) values.set(id, (value = { id, kind, fields: new Map(), ...extra }));
            return value;
        },
        field(value, name, incoming) {
            let field = value.fields.get(name);
            if (!field) value.fields.set(name, (field = new Set()));
            for (const id of incoming) field.add(id);
            return field;
        },
    };
    let growth = 0;
    const messages = new MessageState(
        (...parts) => parts.join('|'),
        () => growth++,
    );
    const portValue = (id, endpoint) => valueState.value(id, 'port', { endpoint }).id;
    const loc = { file: 'main.ts', line: 1, column: 1, endLine: 1, endColumn: 2, start: 0, end: 1 };
    const makeEvent = (id, contextId, movement = 'structured-clone-request') => ({
        id,
        contextId,
        procedureId: contextId,
        kind: 'send',
        location: loc,
        text: 'postMessage',
        movement,
    });
    return { values, valueState, messages, portValue, makeEvent, growth: () => growth };
}

test('message delivery follows endpoint peers, preserves per-channel identity, and wraps MessageEvent', () => {
    const h = harness();
    const [sender, receiver] = h.messages.pair('channel-a', h.portValue);
    const [, unrelated] = h.messages.pair('channel-b', h.portValue);
    h.messages.listen({
        eventId: 'receive-a',
        context: 'worker-a',
        procedure: 'module-a',
        callback: 'handler-a',
        endpoint: receiver,
        rawPayload: false,
    });
    h.messages.listen({
        eventId: 'receive-b',
        context: 'worker-b',
        procedure: 'module-b',
        callback: 'handler-b',
        endpoint: unrelated,
        rawPayload: false,
    });
    const payload = h.valueState.value('payload', 'object');
    h.messages.send({
        eventId: 'send-a',
        context: 'main',
        endpoint: sender,
        payload: new Set([payload.id]),
        transfers: new Set(),
    });
    const events = new Map([['send-a', h.makeEvent('send-a', 'main')]]);
    const received = [];

    deliverMessages({
        messages: h.messages,
        values: h.valueState,
        events,
        receive: (listener, incoming) => received.push({ callback: listener.callback, incoming }),
        key: (...parts) => parts.join('|'),
    });

    assert.equal(received.length, 1);
    assert.equal(received[0].callback, 'handler-a');
    const eventValue = h.values.get([...received[0].incoming][0]);
    const clonedDataId = [...eventValue.fields.get('data')][0];
    assert.notEqual(clonedDataId, payload.id);
    assert.equal(h.values.get(clonedDataId).originId, payload.id);
    assert.ok(eventValue.fields.has('ports'));
    assert.deepEqual(
        [...h.messages.messages.values()].map((message) => [message.channelId, message.targetContext]),
        [['channel-a', 'worker-a']],
    );
});

test('message delivery preserves transferred port originId/endpoint across hops and drops functions and untransferred ports', () => {
    const h = harness();
    const [sender, receiver] = h.messages.pair('channel-1', h.portValue);
    const [hopSender, hopReceiver] = h.messages.pair('channel-2', h.portValue);
    const [transferredPort] = h.messages.pair('transferred', h.portValue);
    const [notTransferredPort] = h.messages.pair('local-only', h.portValue);
    const fnValue = h.valueState.value('function:localFn', 'function', { procedure: 'main.ts#function:localFn' });
    const object = h.valueState.value('payload', 'object');
    h.valueState.field(object, 'self', new Set([object.id]));
    h.valueState.field(object, 'sent', new Set([transferredPort]));
    h.valueState.field(object, 'local', new Set([notTransferredPort]));
    h.valueState.field(object, 'fn', new Set([fnValue.id]));

    h.messages.listen({
        eventId: 'receive-1',
        context: 'worker-1',
        procedure: 'module-1',
        callback: 'handler-1',
        endpoint: receiver,
        rawPayload: true,
    });
    h.messages.send({
        eventId: 'send-1',
        context: 'main',
        endpoint: sender,
        payload: new Set([object.id]),
        transfers: new Set([transferredPort]),
    });

    const events = new Map([
        ['send-1', h.makeEvent('send-1', 'main', 'transfer-request')],
        ['send-2', h.makeEvent('send-2', 'worker-1', 'transfer-request')],
    ]);
    const delivered = new Map();

    deliverMessages({
        messages: h.messages,
        values: h.valueState,
        events,
        receive: (listener, values) => delivered.set(listener.callback, values),
        key: (...parts) => parts.join('|'),
    });

    const cloneId = [...delivered.get('handler-1')][0];
    const clone = h.values.get(cloneId);
    assert.notEqual(cloneId, object.id);
    assert.equal(clone.originId, object.id);
    assert.deepEqual([...clone.fields.get('self')], [cloneId]);

    const clonedPortId = [...clone.fields.get('sent')][0];
    const clonedPort = h.values.get(clonedPortId);
    assert.notEqual(clonedPortId, transferredPort);
    assert.equal(clonedPort.originId, transferredPort);
    assert.equal(clonedPort.endpoint, 'transferred:1');

    assert.equal(clone.fields.has('local'), false);
    assert.equal(clone.fields.has('fn'), false);
    assert.ok([...h.messages.gaps.values()].some((gap) => gap.code === 'noncloneable-payload'));

    // Second hop transfer preserves original originId and endpoint identity and populates MessageEvent.ports
    h.messages.listen({
        eventId: 'receive-2',
        context: 'worker-2',
        procedure: 'module-2',
        callback: 'handler-2',
        endpoint: hopReceiver,
        rawPayload: false,
    });
    h.messages.send({
        eventId: 'send-2',
        context: 'worker-1',
        endpoint: hopSender,
        payload: new Set([clonedPortId]),
        transfers: new Set([clonedPortId]),
    });

    deliverMessages({
        messages: h.messages,
        values: h.valueState,
        events,
        receive: (listener, values) => delivered.set(listener.callback, values),
        key: (...parts) => parts.join('|'),
    });

    const hopEvent = h.values.get([...delivered.get('handler-2')][0]);
    const hopDataPortId = [...hopEvent.fields.get('data')][0];
    const hopPortsContainer = h.values.get([...hopEvent.fields.get('ports')][0]);
    const hopEventPortId = [...hopPortsContainer.fields.get('0')][0];
    assert.equal(hopDataPortId, hopEventPortId);
    assert.notEqual(hopDataPortId, clonedPortId);
    assert.equal(h.values.get(hopDataPortId).originId, transferredPort);
    assert.equal(h.values.get(hopDataPortId).endpoint, 'transferred:1');
});

test('invalid transfers, missing port transfers, and unresolved endpoints emit gaps', () => {
    const h = harness();
    const [sender, receiver] = h.messages.pair('channel', h.portValue);
    const [untransferredPort] = h.messages.pair('untransferred', h.portValue);
    const shared = h.valueState.value('shared:1', 'shared-buffer');
    const fn = h.valueState.value('function:bad', 'function', { procedure: 'main.ts#function:bad' });
    const withPort = h.valueState.value('with-port', 'object');
    h.valueState.field(withPort, 'port', new Set([untransferredPort]));

    h.messages.listen({
        eventId: 'receive',
        context: 'worker',
        procedure: 'worker.ts#file',
        callback: 'handler',
        endpoint: receiver,
        rawPayload: true,
    });
    h.messages.send({
        eventId: 'send-sab',
        context: 'main',
        endpoint: sender,
        payload: new Set([shared.id]),
        transfers: new Set([shared.id]),
    });
    h.messages.send({
        eventId: 'send-fn-transfer',
        context: 'main',
        endpoint: sender,
        payload: new Set([withPort.id]),
        transfers: new Set([fn.id]),
    });
    h.messages.send({
        eventId: 'send-missing-ep',
        context: 'main',
        endpoint: 'unknown:endpoint',
        payload: new Set([shared.id]),
        transfers: new Set(),
    });

    const events = new Map([
        ['send-sab', h.makeEvent('send-sab', 'main', 'transfer-request')],
        ['send-fn-transfer', h.makeEvent('send-fn-transfer', 'main', 'transfer-request')],
        ['send-missing-ep', h.makeEvent('send-missing-ep', 'main', 'structured-clone-request')],
    ]);
    const emitted = [];
    const delivered = new Map();

    deliverMessages({
        messages: h.messages,
        values: h.valueState,
        events,
        receive: (listener, incoming) => delivered.set(listener.eventId + ':' + [...incoming].join(','), incoming),
        key: (...parts) => parts.join('|'),
        addGap: (gap) => emitted.push(gap),
    });

    const codes = new Set([...h.messages.gaps.values()].map((gap) => gap.code));
    assert.ok(codes.has('invalid-transfer'));
    assert.ok(codes.has('missing-port-transfer'));
    assert.ok(codes.has('message-endpoint-unresolved'));
    assert.equal(emitted.filter((gap) => gap.code === 'invalid-transfer').length, 2);

    const sabDelivered = [...delivered.entries()].find(([k]) => k.includes('shared:1'));
    assert.ok(sabDelivered);
});

test('bounded structured clone stops at maxCloneDepth and records analysis-limit evidence', () => {
    const h = harness();
    const [sender, receiver] = h.messages.pair('channel-bounded', h.portValue);
    const n3 = h.valueState.value('n3', 'object');
    const n2 = h.valueState.value('n2', 'object');
    const n1 = h.valueState.value('n1', 'object');
    const n0 = h.valueState.value('n0', 'object');
    h.valueState.field(n2, 'next', new Set([n3.id]));
    h.valueState.field(n1, 'next', new Set([n2.id]));
    h.valueState.field(n0, 'next', new Set([n1.id]));

    h.messages.listen({
        eventId: 'receive-bounded',
        context: 'worker',
        procedure: 'worker.ts#file',
        callback: 'handler',
        endpoint: receiver,
        rawPayload: true,
    });
    h.messages.send({
        eventId: 'send-bounded',
        context: 'main',
        endpoint: sender,
        payload: new Set([n0.id]),
        transfers: new Set(),
    });

    let received = new Set();
    deliverMessages({
        messages: h.messages,
        values: h.valueState,
        events: new Map([['send-bounded', h.makeEvent('send-bounded', 'main')]]),
        receive: (listener, incoming) => {
            if (listener.callback === 'handler') received = incoming;
        },
        key: (...parts) => parts.join('|'),
        maxCloneDepth: 1,
    });

    assert.ok([...h.messages.gaps.values()].some((gap) => gap.code === 'analysis-limit'));
    const c0 = h.values.get([...received][0]);
    const c1 = h.values.get([...c0.fields.get('next')][0]);
    assert.equal(c1.fields.has('next'), false);
});

test('deliverMessages updates an existing message link when event movement changes during convergence', () => {
    const h = harness();
    const [sender, receiver] = h.messages.pair('channel-sab', h.portValue);
    h.messages.listen({
        eventId: 'receive-sab',
        context: 'worker',
        procedure: 'worker.ts#file',
        callback: 'handler',
        endpoint: receiver,
        rawPayload: true,
    });
    const payload = h.valueState.value('sab-payload', 'object');
    h.messages.send({
        eventId: 'send-sab',
        context: 'main',
        endpoint: sender,
        payload: new Set([payload.id]),
        transfers: new Set(),
    });
    const events = new Map([['send-sab', h.makeEvent('send-sab', 'main', 'structured-clone-request')]]);
    const run = () =>
        deliverMessages({
            messages: h.messages,
            values: h.valueState,
            events,
            receive: () => {},
            key: (...parts) => parts.join('|'),
        });

    run();
    assert.equal(h.messages.messages.size, 1);
    assert.equal([...h.messages.messages.values()][0].movement, 'structured-clone-request');

    const growthBeforeUpdate = h.growth();
    events.set('send-sab', h.makeEvent('send-sab', 'main', 'shared-memory-reference'));
    run();
    assert.equal(h.messages.messages.size, 1);
    assert.equal([...h.messages.messages.values()][0].movement, 'shared-memory-reference');
    assert.ok(h.growth() > growthBeforeUpdate);

    const growthAfterConverge = h.growth();
    run();
    assert.equal(h.growth(), growthAfterConverge);
});
