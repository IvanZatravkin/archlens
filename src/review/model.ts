// @feature local-source-review

import type { Review, Snapshot, Status } from '../core/model';
export type Availability = 'embedded' | 'binary' | 'oversize' | 'excluded' | 'symlink' | 'submodule' | 'unavailable';
export interface Entry {
    path: string;
    oid?: string;
    size?: number;
    mode?: string;
    availability: Availability;
}
export interface RepositorySnapshot extends Snapshot {
    entries: Entry[];
}
export type FileCategory = 'code' | 'markdown' | 'json' | 'text' | 'binary';
export interface Artifact {
    /** Optional offline diff evidence; never treated as a complete compiler input. */
    patch?: import('./patch').PatchEvidence;
    path: string;
    previousPath?: string;
    category: FileCategory;
    status: Status | 'unknown';
    before?: Entry;
    after?: Entry;
    /** Unknown sides are different from an absent file at a revision. */
    presenceUncertain?: boolean;
}
export type FlowOrigin = 'decision-ir' | 'execution-ir' | 'source-text';
export type FlowCertainty = 'resolved' | 'possible' | 'inferred';
export type FlowSide = 'base' | 'head';

export interface FlowLocation {
    side: FlowSide;
    file: string;
    line: number;
    endLine?: number;
}

export interface FlowBindingSummary {
    parameter: string;
    argument: string;
    value?: string;
    unavailableReason?: string;
}

export type FlowInspectTarget =
    | { kind: 'change-node'; id: string }
    | { kind: 'symbol'; id: string }
    | {
          kind: 'decision-evidence';
          id: string;
          label: string;
          before?: import('../core/model').Location;
          after?: import('../core/model').Location;
      }
    | { kind: 'edge'; id: string; revision: FlowSide; site: number }
    | { kind: 'execution-route'; id: string }
    | { kind: 'file'; path: string };

export interface FlowAnchor {
    label: string;
    target: string;
    side: FlowSide;
    resolved: boolean;
    location?: FlowLocation;
    nodeId?: string;
    unresolvedReason?: string;
    inspect?: FlowInspectTarget;
}

export interface FlowBoxMark {
    kind: 'box';
    id: string;
    title: string;
    subtitle?: string;
    variant?: 'page' | 'new' | 'worker' | 'default';
    nodeId?: string;
    symbol?: { name: string; kind: import('../core/model').NodeKind; signature?: string };
    sourceLine?: string;
    location?: FlowLocation;
    unresolvedReason?: string;
    origin: FlowOrigin;
    certainty: FlowCertainty;
    inspect?: FlowInspectTarget;
}

export interface FlowArrowMark {
    kind: 'arrow';
    id: string;
    fromMarkId: string;
    toMarkId: string;
    caption?: string;
    evidence?: string;
    codeText?: string;
    callerLocation?: FlowLocation;
    calleeLocation?: FlowLocation;
    bindings?: FlowBindingSummary[];
    bindingUnavailableReason?: string;
    bidirectional?: boolean;
    unresolvedReason?: string;
    origin?: FlowOrigin;
    certainty?: FlowCertainty;
    inspect?: FlowInspectTarget;
}

export interface FlowLaneModel {
    side: FlowSide;
    label?: string;
    narrative?: string;
    narrativeOrigin: 'authored';
    witnessLinks: FlowAnchor[];
    anchors: FlowAnchor[];
    boxes: FlowBoxMark[];
    arrows: FlowArrowMark[];
}

export interface FlowModel {
    id: string;
    concern?: string;
    title: string;
    question?: string;
    origin: 'authored';
    before: FlowLaneModel;
    after: FlowLaneModel;
}

export interface RejectedFlowsNotice {
    status: 'rejected-flows';
    path: string;
    reason: string;
    expected: { baseRevision: string; headRevision: string; fingerprint: string };
    actual: { baseRevision?: string; headRevision?: string; fingerprint?: string };
}

export interface ObservationCallItem {
    id: string;
    side: FlowSide;
    kind: 'call-binding' | 'call' | 'construct' | 'write' | 'throw';
    ownerName: string;
    text: string;
    bindings?: FlowBindingSummary[];
    bindingUnavailableReason?: string;
    location: FlowLocation;
    origin: 'decision-ir';
    certainty: FlowCertainty;
    inspect: FlowInspectTarget;
}

export interface ObservationPropertyItem {
    id: string;
    side: FlowSide;
    ownerName: string;
    propertyPath: string;
    label: 'static observation';
    location: FlowLocation;
    inspect: FlowInspectTarget;
}

export interface ObservationSignatureItem {
    id: string;
    name: string;
    file: string;
    status: Status;
    signatureStatus: 'changed' | 'unavailable' | 'added' | 'removed';
    beforeSignature?: string;
    afterSignature?: string;
    location: FlowLocation;
    inspect: FlowInspectTarget;
}

export interface ObservationArtifactItem {
    path: string;
    previousPath?: string;
    category: FileCategory;
    kindLabel: 'doc' | 'test' | 'generated' | 'script' | 'artifact';
    status: Status | 'unknown';
    inspect: FlowInspectTarget;
}

export interface ChangeObservationsModel {
    executionEntryRequired: boolean;
    callsAndOps: { total: number; items: ObservationCallItem[] };
    staticObservations: { total: number; items: ObservationPropertyItem[] };
    collaboratorSignatures: { total: number; items: ObservationSignatureItem[] };
    nonCodeArtifacts: { total: number; items: ObservationArtifactItem[] };
}

export interface ChangeFlowsModel {
    schemaVersion: 1;
    sourcePath?: string;
    title?: string;
    summary?: string;
    usable: boolean;
    executionEntryRequired: boolean;
    flows: FlowModel[];
    rejected?: RejectedFlowsNotice;
    observations: ChangeObservationsModel;
}

export interface AuthoredAnchorSpec {
    label?: string;
    symbol?: string;
    file?: string;
    line?: number;
    endLine?: number;
}

export interface AuthoredBoxSpec {
    id: string;
    title: string;
    subtitle?: string;
    variant?: 'page' | 'new' | 'worker' | 'default';
    symbol?: string;
    file?: string;
    line?: number;
    endLine?: number;
    origin?: FlowOrigin;
}

export interface AuthoredArrowSpec {
    id: string;
    fromMarkId: string;
    toMarkId: string;
    caption?: string;
    evidence?: string;
    file?: string;
    line?: number;
    endLine?: number;
    callee?: string;
    bidirectional?: boolean;
    origin?: FlowOrigin;
    certainty?: FlowCertainty;
}

export interface AuthoredFlowLaneSpec {
    label?: string;
    narrative?: string;
    witnessLinks?: Array<string | AuthoredAnchorSpec>;
    anchors?: Array<string | AuthoredAnchorSpec>;
    boxes: AuthoredBoxSpec[];
    arrows: AuthoredArrowSpec[];
}

export interface AuthoredFlowSpec {
    id: string;
    concern?: string;
    title: string;
    question?: string;
    before: AuthoredFlowLaneSpec;
    after: AuthoredFlowLaneSpec;
}

export interface AuthoredFlowsDocument {
    schemaVersion?: 1;
    sourcePath?: string;
    baseRevision: string;
    headRevision: string;
    fingerprint: string;
    title?: string;
    summary?: string;
    flows: AuthoredFlowSpec[];
}

export type MeasuredSideResult<F> =
    | import('../connectors/model').ConnectorResult<F>
    | import('../connectors/model').ConnectorResult<F>[];

// @topic external-input-connectors
export function asMeasuredList<F>(
    value: MeasuredSideResult<F> | undefined,
): import('../connectors/model').ConnectorResult<F>[] {
    if (!value) return [];
    return Array.isArray(value) ? value : [value];
}

export interface ReviewViewsData {
    schemaVersion: 3;
    /** Optional first-parent activity, separate from endpoint comparison. */
    history?: import('../workspace/model').HistoryData;
    workspace?: import('../workspace/model').WorkspaceDataOptions;
    /** Optional additive, compiler-derived decision index. Absent in historical reports. */
    decisions?: import('../decision/model').DecisionData;
    execution?: import('../execution/model').ExecutionData;
    /** Linked diagrams checked at the head revision; present only when diagrams were configured. */
    diagrams?: import('../diagram/model').DiagramsData;
    /** Optional runtime profile facts (routes, folder self-time, sub-folder landings) from --inputs. */
    runtime?: import('../runtime/model').RuntimeFacts;
    /** Optional runtime share delta or single-profile snapshot from --inputs / --inputs-base. */
    runtimeDelta?: import('../runtime/model').RuntimeDeltaFacts;
    /** Optional coverage input from --inputs (istanbul-coverage connector). */
    coverage?: import('../connectors/model').ConnectorResult<import('../connectors/model').CoverageInput>;
    /** Optional test results per side from --inputs / --inputs-base (test-results connector). */
    testResults?: {
        base?: MeasuredSideResult<import('../connectors/model').TestResultsFacts>;
        head?: MeasuredSideResult<import('../connectors/model').TestResultsFacts>;
    };
    /** Optional measured timing spans per side from --inputs / --inputs-base (trace-spans connector). */
    spans?: {
        base?: import('../connectors/model').ConnectorResult<import('../connectors/model').TraceSpansFacts>;
        head?: import('../connectors/model').ConnectorResult<import('../connectors/model').TraceSpansFacts>;
    };
    /** Optional pass/fail gates per side from --inputs / --inputs-base (gates connector). */
    gates?: {
        base?: MeasuredSideResult<import('../connectors/model').GatesFacts>;
        head?: MeasuredSideResult<import('../connectors/model').GatesFacts>;
    };
    /** Optional GPU frame measurements per side from --inputs / --inputs-base (gpu-frame connector). */
    gpuFrame?: {
        base?: MeasuredSideResult<import('../connectors/model').GpuFrameFacts>;
        head?: MeasuredSideResult<import('../connectors/model').GpuFrameFacts>;
    };
    /** Optional trusted frame call-shape configuration from --config. */
    frameConfig?: import('../core/model').FrameConfig;
    /** Optional trusted WGSL preamble composition configuration from --config. */
    wgslConfig?: import('../core/model').WgslConfig;
    /** Cargo crate graph per side from captured Cargo.toml text; absent when neither revision has a workspace. */
    rust?: import('../rust/model').RustGraphData;
    /** Pre-slimmed projection of authored before/after flows and bounded hidden IR observations. */
    changeFlows?: ChangeFlowsModel;
    initialFunction?: string;
    /** Captured package roots; presentation grouping, not runtime ownership. */
    moduleRoots?: string[];
    title: string;
    review: Review;
    artifacts: Artifact[];
    inventoryComplete: boolean;
    note: string;
}
