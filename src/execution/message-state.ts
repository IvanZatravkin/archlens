// @feature decision-and-execution-analysis

import type { ExecutionGap, MessageLink, RuntimeEvent } from './model';

// @topic points-to-execution
export interface Endpoint {
    id: string;
    peer: string;
    channel: string;
}

// @topic points-to-execution
export interface Listener {
    eventId: string;
    context: string;
    procedure: string;
    callback: string;
    endpoint: string;
    rawPayload: boolean;
}

// @topic points-to-execution
export interface Send {
    eventId: string;
    context: string;
    endpoint: string;
    payload: Set<string>;
    transfers: Set<string>;
}

// @topic points-to-execution
/** Holds the endpoint topology and the monotone registrations used during propagation. */
export class MessageState {
    readonly endpoints = new Map<string, Endpoint>();
    readonly listeners = new Map<string, Listener>();
    readonly sends = new Map<string, Send>();
    readonly messages = new Map<string, MessageLink>();
    readonly gaps = new Map<string, ExecutionGap>();

    constructor(
        private readonly key: (...parts: (string | number)[]) => string,
        private readonly onGrowth: () => void,
    ) {}

    pair(id: string, value: (id: string, endpoint: string) => string): [string, string] {
        if (!this.endpoints.has(id + ':1')) {
            this.endpoints.set(id + ':1', { id: id + ':1', peer: id + ':2', channel: id });
            this.endpoints.set(id + ':2', { id: id + ':2', peer: id + ':1', channel: id });
            this.onGrowth();
        }
        return [value(id + ':1', id + ':1'), value(id + ':2', id + ':2')];
    }

    listen(listener: Listener): void {
        const id = this.key(listener.eventId, listener.endpoint, listener.callback);
        if (this.listeners.has(id)) return;
        this.listeners.set(id, listener);
        this.onGrowth();
    }

    send(send: Send): void {
        const id = this.key(send.eventId, send.endpoint);
        let current = this.sends.get(id);
        if (!current) {
            current = { ...send, payload: new Set(), transfers: new Set() };
            this.sends.set(id, current);
            this.onGrowth();
        }
        for (const value of send.payload) {
            if (current.payload.has(value)) continue;
            current.payload.add(value);
            this.onGrowth();
        }
        for (const value of send.transfers) {
            if (current.transfers.has(value)) continue;
            current.transfers.add(value);
            this.onGrowth();
        }
    }

    deliveryKey(sendId: string, receiveId: string): string {
        return this.key(sendId, receiveId);
    }

    addMessage(message: MessageLink): boolean {
        const existing = this.messages.get(message.id);
        if (
            existing &&
            existing.sendId === message.sendId &&
            existing.receiveId === message.receiveId &&
            existing.sourceContext === message.sourceContext &&
            existing.targetContext === message.targetContext &&
            existing.channelId === message.channelId &&
            existing.movement === message.movement &&
            existing.evidence === message.evidence
        ) {
            return false;
        }
        this.messages.set(message.id, message);
        this.onGrowth();
        return true;
    }

    addGap(gap: ExecutionGap): boolean {
        if (this.gaps.has(gap.id)) return false;
        this.gaps.set(gap.id, gap);
        this.onGrowth();
        return true;
    }
}

export type MessageEvent = RuntimeEvent;
