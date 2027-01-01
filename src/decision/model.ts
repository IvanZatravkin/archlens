// @feature decision-and-execution-analysis

import type { Location, Status } from '../core/model';
// @topic decision-gate-extraction
/** Bounded, inert expression IR. It is not executable JavaScript. */
export interface Expression {
    kind: 'literal' | 'undefined' | 'input' | 'object' | 'array' | 'unary' | 'binary' | 'conditional' | 'unknown';
    text: string;
    refs: string[];
    location: Location;
    value?: string | number | boolean | null;
    parameter?: number;
    path?: string[];
    optionalAccess?: boolean;
    op?: string;
    operands?: Expression[];
    fields?: Record<string, Expression>;
    reason?: string;
}
// @topic decision-gate-extraction
export interface Input {
    origin: 'parameter' | 'declared-property' | 'observed-property';
    key: string;
    name: string;
    position: number;
    path: string[];
    type: string;
    optional: boolean;
    rest: boolean;
    defaultValue?: Expression;
    location: Location;
}
// @topic decision-gate-extraction
export interface GuardRef {
    id: string;
    arm: 'true' | 'false';
    origin?: 'branch' | 'continuation';
}
// @topic decision-gate-extraction
export interface Gate {
    id: string;
    kind: 'if' | 'conditional' | 'short-circuit';
    purpose: 'operations' | 'value';
    condition: Expression;
    location: Location;
    statement?: Location;
    parents: GuardRef[];
    region: string[];
    lexicalRegionId?: string;
}
// @topic decision-gate-extraction
export interface Operation {
    id: string;
    kind: 'call' | 'construct' | 'write' | 'return' | 'throw' | 'value' | 'opaque';
    label: string;
    text: string;
    /** Source notation for display; retains declaration kind and full argument expressions. */
    displayText?: string;
    location: Location;
    guards: GuardRef[];
    region: string[];
    lexicalRegionId?: string;
    refs: string[];
    targetId?: string;
    writtenSymbolId?: string;
    callbacks: { text: string; location: Location }[];
    /** A return-call is still a call, but has no normal successor after it. */
    terminal?: 'return' | 'throw';
}
// @topic decision-gate-extraction
export interface FlowFunction {
    id: string;
    name: string;
    location: Location;
    inputs: Input[];
    gates: Gate[];
    operations: Operation[];
    limits: string[];
}
// @topic decision-gate-extraction
export interface CallBinding {
    id: string;
    ownerId: string;
    targetId: string;
    text: string;
    location: Location;
    args: Expression[];
    spreadFrom?: number;
    deferred: boolean;
}
// @topic decision-gate-extraction
export interface FlowSnapshot {
    functions: Record<string, FlowFunction>;
    calls: CallBinding[];
}
// @topic decision-gate-extraction
export interface DecisionData {
    schemaVersion: 1;
    base: FlowSnapshot;
    head: FlowSnapshot;
}
// @topic decision-gate-extraction
export interface Delta<T> {
    id: string;
    status: Status;
    before?: T;
    after?: T;
}
// @topic decision-gate-extraction
export type Value =
    | { kind: 'unknown'; reason: string }
    | { kind: 'undefined' }
    | { kind: 'scalar'; value: string | number | boolean | null }
    | { kind: 'object'; fields: Record<string, Value>; unknownFields?: Value };
// @topic decision-gate-extraction
export interface Evaluation {
    result: 'true' | 'false' | 'unknown';
    explanation: string;
}
