// @feature decision-and-execution-analysis

import type { MessageEvent } from './message-state';
import { MessageState, type Listener, type Send } from './message-state';
import type { ExecutionGap } from './model';
import type { Value, ValueKind, ValueState } from './value-state';

const DEFAULT_MAX_CLONE_DEPTH = 32;
const NONTRANSFERABLE_DIRECT_KINDS = new Set<ValueKind>(['shared-buffer', 'function', 'worker', 'channel', 'promise']);

// @topic points-to-execution
export interface DeliveryState {
    messages: MessageState;
    values: ValueState;
    events: Map<string, MessageEvent>;
    receive: (listener: Listener, incoming: Set<string>) => void;
    key: (...parts: (string | number)[]) => string;
    addGap?: (gap: ExecutionGap) => void;
    maxCloneDepth?: number;
}

function containsKind(values: ValueState, set: Set<string>, kind: ValueKind, seen = new Set<string>()): boolean {
    for (const id of set) {
        if (seen.has(id)) continue;
        seen.add(id);
        const value = values.values.get(id);
        if (!value) continue;
        if (value.kind === kind) return true;
        // Transferable platform objects are not ordinary enumerable payloads.
        // A port's listener is local state, not a function cloned with the port.
        if (value.kind === 'object' || value.kind === 'instance') {
            for (const children of value.fields.values()) {
                if (containsKind(values, children, kind, seen)) return true;
            }
        }
    }
    return false;
}

function emitGap(state: DeliveryState, code: string, detail: string, event: MessageEvent, sendId: string): void {
    const gap: ExecutionGap = {
        id: state.key(code, event.contextId, sendId, detail),
        code,
        detail,
        location: event.location,
        contextId: event.contextId,
        procedureId: event.procedureId,
    };
    state.messages.addGap(gap);
    state.addGap?.(gap);
}

function validateSend(state: DeliveryState, send: Send, event: MessageEvent): void {
    const { values } = state;
    if (containsKind(values, send.payload, 'function')) {
        emitGap(
            state,
            'noncloneable-payload',
            'Payload contains a known function value. Structured clone cannot transport it; no remote function identity is propagated.',
            event,
            send.eventId,
        );
    }
    if (containsKind(values, send.transfers, 'shared-buffer')) {
        emitGap(
            state,
            'invalid-transfer',
            'A SharedArrayBuffer is listed for transfer. Shared memory is not transferable; this source operation is not a successful-delivery claim.',
            event,
            send.eventId,
        );
    } else if (
        [...send.transfers].some((id) => {
            const kind = values.values.get(id)?.kind;
            return kind !== undefined && NONTRANSFERABLE_DIRECT_KINDS.has(kind);
        })
    ) {
        emitGap(
            state,
            'invalid-transfer',
            'A non-transferable value is listed for transfer; this source operation is not a successful-delivery claim.',
            event,
            send.eventId,
        );
    }
    const missingPortDetail =
        'Known MessagePort in payload without a resolved port transfer. No port identity is propagated into the receiving context.';
    const missingPortId = state.key('missing-port-transfer', event.contextId, send.eventId, missingPortDetail);
    const hasTransferredPort = [...send.transfers].some((id) => values.values.get(id)?.kind === 'port');
    if (containsKind(values, send.payload, 'port') && !hasTransferredPort) {
        emitGap(state, 'missing-port-transfer', missingPortDetail, event, send.eventId);
    } else {
        state.messages.gaps.delete(missingPortId);
    }
}

// @topic points-to-execution
export function clonePayload(
    state: DeliveryState,
    input: Set<string>,
    namespace: string,
    transferred: Set<string>,
    seen = new Map<string, string>(),
    depth = 0,
    onBound?: () => void,
): Set<string> {
    const { values, key } = state;
    const maxDepth = state.maxCloneDepth ?? DEFAULT_MAX_CLONE_DEPTH;
    if (depth > maxDepth) {
        onBound?.();
        return new Set();
    }
    const output = new Set<string>();
    for (const id of input) {
        const value = values.values.get(id);
        if (!value || value.kind === 'function' || value.kind === 'worker' || value.kind === 'channel') continue;
        if (value.kind === 'port') {
            if (!transferred.has(id)) continue;
            const original = value.originId ?? id;
            output.add(
                values.value(key('received-port', namespace, original), 'port', {
                    originId: original,
                    endpoint: value.endpoint,
                }).id,
            );
            continue;
        }
        if (value.kind === 'shared-buffer') {
            output.add(id);
            continue;
        }
        const existing = seen.get(id);
        if (existing) {
            output.add(existing);
            continue;
        }
        const original = value.originId ?? id;
        const copy = values.value(
            key('received', namespace, original),
            value.kind === 'instance' ? 'object' : value.kind,
            {
                originId: original,
            },
        );
        seen.set(id, copy.id);
        output.add(copy.id);
        for (const [name, children] of value.fields) {
            const cloned = clonePayload(state, children, namespace, transferred, seen, depth + 1, onBound);
            if (cloned.size) values.field(copy, name, cloned);
        }
    }
    return output;
}

// @topic points-to-execution
/** Connect only sends and listeners whose captured endpoint provenance identifies peers. */
export function deliverMessages(state: DeliveryState): void {
    const { messages, values, events, receive, key } = state;
    for (const send of messages.sends.values()) {
        const event = events.get(send.eventId);
        if (!event) continue;
        validateSend(state, send, event);
        const endpoint = messages.endpoints.get(send.endpoint);
        if (!endpoint) {
            emitGap(
                state,
                'message-endpoint-unresolved',
                'Send endpoint could not be resolved to a captured channel pair. No remote delivery is inferred.',
                event,
                send.eventId,
            );
            continue;
        }
        for (const listener of messages.listeners.values()) {
            if (listener.endpoint !== endpoint.peer) continue;
            const id = messages.deliveryKey(send.eventId, listener.eventId);
            messages.addMessage({
                id,
                sendId: send.eventId,
                receiveId: listener.eventId,
                sourceContext: send.context,
                targetContext: listener.context,
                channelId: endpoint.channel,
                movement: event.movement ?? 'unknown',
                evidence: 'endpoint-provenance',
            });

            let bounded = false;
            const onBound = () => {
                bounded = true;
            };
            let incoming = clonePayload(state, send.payload, id, send.transfers, new Map(), 0, onBound);
            if (!listener.rawPayload) {
                const messageEvent = values.value(key('message-event', send.eventId, listener.eventId), 'object');
                const ports = values.value(key('event-ports', send.eventId, listener.eventId), 'object');
                values.field(messageEvent, 'data', incoming);
                let index = 0;
                for (const transfer of send.transfers) {
                    if (values.values.get(transfer)?.kind !== 'port') continue;
                    const port = clonePayload(state, new Set([transfer]), id, send.transfers, new Map(), 0, onBound);
                    if (port.size) values.field(ports, String(index++), port);
                }
                values.field(messageEvent, 'ports', new Set([ports.id]));
                incoming = new Set([messageEvent.id]);
            }
            if (bounded) {
                emitGap(
                    state,
                    'analysis-limit',
                    `Structured-clone payload depth exceeded ${state.maxCloneDepth ?? DEFAULT_MAX_CLONE_DEPTH}. Nested values beyond this bound are omitted.`,
                    event,
                    send.eventId,
                );
            }
            receive(listener, incoming);
        }
    }
}

export type TransferKind = ValueKind;
export type MessageValue = Value;
export type MessageSend = Send;
