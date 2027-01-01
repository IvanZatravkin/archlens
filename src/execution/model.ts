// @feature decision-and-execution-analysis

import type { Location } from '../core/model';

// @topic points-to-execution
/** Portable facts, not compiler nodes or executable adapters. All paths are revision-local. */
export type RuntimeKind =
    | 'browser-main'
    | 'node-main'
    | 'dedicated-worker'
    | 'shared-worker'
    | 'node-worker'
    | 'unknown';
// @topic points-to-execution
export interface ExecutionEntry {
    file: string;
    /** Qualified declaration name. Omit to seed module initialization, not every export. */
    symbol?: string;
    kind: RuntimeKind;
    label?: string;
    mode?: string;
}
// @topic points-to-execution
export interface CallbackRule {
    /** Import origin and export, not a free-form method name. */
    module: string;
    export: string;
    argument: number;
    trigger: string;
}
export type ExecutionCallbackPreset = 'react';
// @topic points-to-execution
export interface ExecutionConfig {
    entries?: ExecutionEntry[];
    /** HTML module scripts are evidence of browser entry, never of every exported body. */
    discoverHtml?: boolean;
    callbacks?: CallbackRule[];
    callbackPresets?: ExecutionCallbackPreset[];
    maxContexts?: number;
    maxPasses?: number;
}
// @topic points-to-execution
export interface ExecutionContext {
    id: string;
    label: string;
    kind: RuntimeKind;
    mode: string;
    entryFile: string;
    parentId?: string;
    entrySource: 'configuration' | 'html-script' | 'worker-construction';
    location?: Location;
    /** A spawn site may create several actual workers. This is a site/context family. */
    family: boolean;
}
// @topic points-to-execution
export interface ExecutionProcedure {
    id: string;
    symbolId?: string;
    name: string;
    file: string;
    kind: 'module' | 'callable' | 'callback' | 'initializer';
    location: Location;
}
// @topic points-to-execution
export interface Reachability {
    id: string;
    contextId: string;
    procedureId: string;
    fromProcedure?: string;
    via: 'entry' | 'module-load' | 'call' | 'constructor' | 'callback' | 'initializer';
    trigger: string;
    location: Location;
    policy?: boolean;
}
// @topic points-to-execution
export interface ExecutionBinding {
    id: string;
    contextId: string;
    targetId: string;
    callerId: string;
    parameter: string;
    argument: string;
    location: Location;
    valueKinds: string[];
}
// @topic points-to-execution
export interface RuntimeEvent {
    id: string;
    contextId: string;
    procedureId: string;
    kind: 'spawn' | 'send' | 'receive' | 'terminate' | 'close' | 'await' | 'schedule';
    location: Location;
    text: string;
    targetContextId?: string;
    endpoint?: string;
    channelId?: string;
    payload?: string;
    transfer?: string[];
    movement?: 'structured-clone-request' | 'transfer-request' | 'shared-memory-reference' | 'unknown';
    callbackId?: string;
    trigger?: string;
}
// @topic points-to-execution
export interface MessageLink {
    id: string;
    sendId: string;
    receiveId: string;
    sourceContext: string;
    targetContext: string;
    channelId: string;
    movement: NonNullable<RuntimeEvent['movement']>;
    /** Endpoint provenance supports a possible route, not observed delivery or branch feasibility. */
    evidence: 'endpoint-provenance';
}
// @topic points-to-execution
export interface ExecutionGap {
    id: string;
    code: string;
    detail: string;
    location?: Location;
    contextId?: string;
    procedureId?: string;
}
// @topic points-to-execution
export interface ExecutionSnapshot {
    contexts: ExecutionContext[];
    procedures: ExecutionProcedure[];
    reachable: Reachability[];
    bindings: ExecutionBinding[];
    events: RuntimeEvent[];
    messages: MessageLink[];
    gaps: ExecutionGap[];
    complete: false;
    converged: boolean;
    passes: number;
}
// @topic points-to-execution
export interface ExecutionData {
    schemaVersion: 1;
    base: ExecutionSnapshot;
    head: ExecutionSnapshot;
}
