// @feature local-source-review

/**
 * Versioned, JSON-serializable connector result and input manifest contracts.
 * Connectors read inert project-produced files only and never execute analysed code.
 */

export type RevisionCheckStatus = 'matched' | 'mismatch' | 'unchecked' | 'missing';

// @topic external-input-connectors
export interface RevisionCheck {
    status: RevisionCheckStatus;
    expectedRevision?: string;
    actualRevision?: string;
    expectedSide?: 'head' | 'base';
    detail?: string;
}

export type ContentCheckStatus = 'matched' | 'mismatch' | 'not-available';
export type ContentCheckKind = 'embedded-source' | 'path-and-line-bounds' | 'not-available';

// @topic external-input-connectors
export interface ContentCheck {
    status: ContentCheckStatus;
    kind: ContentCheckKind;
    matchedFiles: number;
    mappedFiles: number;
    mismatchedFiles?: string[];
    missingFromCapture?: string[];
    detail?: string;
}

export type InputPresenceStatus = 'present' | 'missing' | 'unreadable';
export type InputSchemaStatus = 'accepted' | 'too-large' | 'unknown-format';
export type MissingInputReason = 'missing' | 'unreadable' | 'too-large' | 'unknown-format';

// @topic external-input-connectors
export interface InputCheckEntry {
    kind: string;
    path?: string;
    /** Explicit suite id from the manifest entry; pairs outcome sources across sides. */
    suite?: string;
    presence: InputPresenceStatus;
    schema?: InputSchemaStatus;
    bytes?: number;
    detail?: string;
}

// @topic external-input-connectors
export interface MissingInputReport {
    kind: string;
    path?: string;
    reason: MissingInputReason;
    impact: string;
}

// @topic external-input-connectors
export interface ConnectorChecks {
    revision: RevisionCheck;
    content: ContentCheck;
    presence: InputPresenceStatus;
    schema: InputSchemaStatus;
    inputs: InputCheckEntry[];
    missingInputs: MissingInputReport[];
}

// @topic external-input-connectors
export interface ConnectorResult<F = unknown> {
    schemaVersion: 1;
    connectorId: string;
    facts: F | null;
    checks: ConnectorChecks;
    statusLines: string[];
}

// @topic external-input-connectors
export interface RuntimeBundleEntry {
    bundlePath: string;
    sourceMapPath?: string;
    sha256?: string;
    sourceMapSha256?: string;
}

// @topic external-input-connectors
/** Shape of `runtime.json` written by a project's capture probe for inert ArchLens analysis. */
export interface RuntimeManifest {
    schemaVersion: 1;
    revision?: string;
    cpuProfilePath: string;
    cpuProfileSha256?: string;
    coveragePath?: string;
    coverageSha256?: string;
    bundles: RuntimeBundleEntry[];
    sourceRoot?: string;
    command?: string;
    toolVersions?: Record<string, string>;
    createdAt?: string;
}

// @topic external-input-connectors
/** Entry in the unified `archlens-inputs.json` manifest across connectors. */
export interface InputsManifestEntry {
    kind: string;
    path: string;
    sha256: string;
    /** Only for `gates` and `test-results`: the id that pairs this source across base and head. */
    suite?: string;
    revision?: string;
    command?: string;
    toolVersions?: Record<string, string>;
    createdAt?: string;
}

// @topic external-input-connectors
/** Unified `archlens-inputs.json` manifest pointing at inert project inputs. */
export interface InputsManifest {
    schemaVersion: 1;
    revision?: string;
    inputs: InputsManifestEntry[];
    command?: string;
    toolVersions?: Record<string, string>;
    createdAt?: string;
}

// @topic external-input-connectors
export interface IstanbulFileCoverage {
    path?: string;
    s?: Record<string, number>;
    f?: Record<string, number>;
    b?: Record<string, number[]>;
}

// @topic external-input-connectors
export interface CoverageInput {
    entries: Record<string, IstanbulFileCoverage>;
    coverageRoot?: string;
    revision?: string;
    sourcePath?: string;
}

export type TestFramework = 'jest' | 'playwright';
export type TestStatus = 'passed' | 'failed' | 'skipped';

// @topic external-input-connectors
export interface TestCaseFact {
    name: string;
    file: string;
    line?: number;
    status: TestStatus;
    durationMs: number;
    failureMessages: string[];
}

// @topic external-input-connectors
export interface TestSuiteFact {
    file: string;
    status: TestStatus;
    durationMs: number;
    totalTests: number;
    passedTests: number;
    failedTests: number;
    skippedTests: number;
    tests: TestCaseFact[];
    exercisedFiles?: string[];
}

// @topic external-input-connectors
export interface TestResultsFacts {
    schemaVersion: 1;
    framework: TestFramework;
    totalDurationMs: number;
    totalSuites: number;
    totalTests: number;
    passedTests: number;
    failedTests: number;
    skippedTests: number;
    mappingAvailable: boolean;
    suites: TestSuiteFact[];
    failures: TestCaseFact[];
    testToFiles: Record<string, string[]>;
}

export type TraceTrackId = number | string;

export interface TraceTrackProcess {
    pid: TraceTrackId;
    name?: string;
}

export interface TraceTrackThread {
    pid: TraceTrackId;
    tid: TraceTrackId;
    name?: string;
}

// @topic external-input-connectors
export interface TraceSpanFact {
    name: string;
    cat?: string;
    pid: TraceTrackId;
    tid: TraceTrackId;
    ts: number;
    dur: number;
    unmeasured?: boolean;
    resolutionUs?: number;
    file?: string;
    line?: number;
    args?: Record<string, unknown>;
}

// @topic external-input-connectors
export interface TraceInstantFact {
    name: string;
    cat?: string;
    pid: TraceTrackId;
    tid: TraceTrackId;
    ts: number;
    scope: 'g' | 'p' | 't';
    unmeasured?: boolean;
    resolutionUs?: number;
    file?: string;
    line?: number;
    args?: Record<string, unknown>;
}

// @topic external-input-connectors
export interface TraceSpansFacts {
    schemaVersion: 1;
    sourcePath?: string;
    revision?: string;
    displayTimeUnit?: 'ms' | 'ns';
    command?: string;
    minTsUs: number | null;
    maxTsUs: number | null;
    processes: TraceTrackProcess[];
    threads: TraceTrackThread[];
    spans: TraceSpanFact[];
    instants: TraceInstantFact[];
}

// @topic external-input-connectors
export interface GateEntryFact {
    id: string;
    label?: string;
    passed: boolean;
    detail?: string;
    source?: string;
}

// @topic external-input-connectors
export interface GatesFacts {
    schemaVersion: 1;
    sourcePath?: string;
    revision?: string;
    command?: string;
    totalGates: number;
    passedGates: number;
    failedGates: number;
    gates: GateEntryFact[];
}

export const FRAME_ACCESS_MODES = [
    'clear-write',
    'load-write',
    'sample',
    'storage-read',
    'storage-write',
    'cpu-upload',
    'blit-read',
] as const;
export type FrameAccessMode = (typeof FRAME_ACCESS_MODES)[number];

export const FRAME_LOAD_OPS = ['clear', 'load', 'dont-care'] as const;
export type FrameLoadOp = (typeof FRAME_LOAD_OPS)[number];

export const FRAME_STORE_OPS = ['store', 'discard'] as const;
export type FrameStoreOp = (typeof FRAME_STORE_OPS)[number];

export const FRAME_STEP_KINDS = ['render-pass', 'compute-pass', 'upload', 'copy', 'present'] as const;
export type FrameStepKind = (typeof FRAME_STEP_KINDS)[number];

// @topic external-input-connectors
export interface GpuFrameMeasuredFlags {
    passCounts: boolean;
    timestamps: boolean;
    resourceAccesses: boolean;
}

export type GpuFrameScenario = Record<string, string | number | boolean>;

// @topic external-input-connectors
export interface GpuFramePassAnchor {
    file: string;
    line: number;
    endLine?: number;
}

// @topic external-input-connectors
export interface GpuFrameAccessFact {
    resource: string;
    mode: FrameAccessMode;
    slot?: string;
    version?: string;
}

// @topic external-input-connectors
export interface GpuFramePassFact {
    id: string;
    kind: FrameStepKind;
    recordedOps?: number;
    encodedPasses?: number;
    target?: string;
    targets?: string[];
    loadOp?: FrameLoadOp;
    storeOp?: FrameStoreOp;
    executed?: boolean;
    durationUs?: number;
    accesses?: GpuFrameAccessFact[];
    anchor: GpuFramePassAnchor;
}

// @topic external-input-connectors
export interface GpuFrameFacts {
    schemaVersion: 1;
    sourcePath?: string;
    revision?: string;
    backend: string;
    scope: 'partial' | 'full-frame';
    scenario: GpuFrameScenario;
    measured: GpuFrameMeasuredFlags;
    command?: string;
    createdAt?: string;
    passes: GpuFramePassFact[];
}
