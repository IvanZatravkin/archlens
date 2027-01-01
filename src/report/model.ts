// @feature checked-change-reports

import type {
    FrameAccessMode,
    FrameLoadOp,
    FrameStepKind,
    FrameStoreOp,
    GpuFrameMeasuredFlags,
    GpuFrameScenario,
    RevisionCheckStatus,
} from '../connectors/model';
import type { OmittedLink } from '../diagram/model';
import type { FlowSide } from '../review/model';
import type { DependencyKind, RustLimit } from '../rust/model';

export const REPORT_FORMAT = 'archlens-report/1';
export const MARKERS = ['added', 'modified', 'moved'] as const;
export const ARROW_KINDS = ['call', 'return', 'message', 'transfer', 'gpu', 'render', 'channel'] as const;
export const TIMING_UNITS = ['us', 'ms', 's'] as const;
export const OUTCOME_SOURCES = ['test-results', 'gates'] as const;
export const CRATE_MARKERS = ['added', 'removed', 'modified', 'unchanged'] as const;
export const CRATE_NODE_MARKERS = ['added', 'removed', 'unchanged'] as const;
export const SYNTACTIC_LANGUAGES = ['rust', 'python'] as const;
export type SyntacticLanguage = (typeof SYNTACTIC_LANGUAGES)[number];
export type SyntacticProofLevel = `syntactic-${SyntacticLanguage}`;
export const SYNTACTIC_LANGUAGE_LABELS: Record<SyntacticLanguage, string> = { rust: 'Rust', python: 'Python' };
export const SYNTACTIC_PROOF_LEVELS: readonly SyntacticProofLevel[] = SYNTACTIC_LANGUAGES.map(
    (lang) => `syntactic-${lang}` as const,
);

const SYNTACTIC_LANGUAGE_BY_PROOF = new Map<string, SyntacticLanguage>(
    SYNTACTIC_LANGUAGES.map((lang) => [`syntactic-${lang}`, lang]),
);

// @topic report-claim-checking
/** Returns the syntactic proof level for a language in `SYNTACTIC_LANGUAGES`. */
export function syntacticProofFor(language: SyntacticLanguage): SyntacticProofLevel {
    return `syntactic-${language}`;
}

// @topic report-claim-checking
/** Returns the `SyntacticLanguage` for a proof level, or `undefined` when it is not syntactic. */
export function syntacticLanguageOf(level: string): SyntacticLanguage | undefined {
    return SYNTACTIC_LANGUAGE_BY_PROOF.get(level);
}

export const FRAME_PROOF_LEVELS = ['call-shape', 'consistency', 'measured', 'authored'] as const;
export const PROOF_LEVELS = [
    ...FRAME_PROOF_LEVELS,
    'verified-ts',
    'verified-message',
    'ir-wgsl',
    ...SYNTACTIC_PROOF_LEVELS,
    'not-checked',
    'fault',
] as const;
export type ProofLevel = (typeof PROOF_LEVELS)[number];
export type FrameProofLevel = Extract<ProofLevel, (typeof FRAME_PROOF_LEVELS)[number] | 'ir-wgsl' | 'fault'>;
export type PortProofLevel = Extract<
    ProofLevel,
    'verified-ts' | 'verified-message' | 'ir-wgsl' | SyntacticProofLevel | 'authored' | 'not-checked' | 'fault'
>;
export type ArrowProofLevel = PortProofLevel;
export const VISIBLE_WIRE_PROOF_TAGS: ReadonlySet<ArrowProofLevel> = new Set<ArrowProofLevel>([
    ...SYNTACTIC_PROOF_LEVELS,
    'not-checked',
    'authored',
    'fault',
]);

export interface ProofDisplayMeta {
    readonly label: string;
    readonly shortTag: string;
    readonly pillClass: string;
}

const SYNTACTIC_PROOF_DISPLAY = Object.fromEntries(
    SYNTACTIC_LANGUAGES.map((lang) => [
        syntacticProofFor(lang),
        {
            label: `syntactic (${SYNTACTIC_LANGUAGE_LABELS[lang]})`,
            shortTag: 'syntactic',
            pillClass: 'proof-syntactic',
        },
    ]),
) as Record<SyntacticProofLevel, ProofDisplayMeta>;

export const PROOF_DISPLAY: Record<ProofLevel, ProofDisplayMeta> = {
    'verified-ts': { label: 'verified (TypeScript)', shortTag: 'verified-ts', pillClass: 'proof-verified' },
    'verified-message': { label: 'verified (message)', shortTag: 'message', pillClass: 'proof-verified' },
    'ir-wgsl': { label: 'Naga IR 30.0.2', shortTag: 'ir-wgsl', pillClass: 'proof-verified' },
    ...SYNTACTIC_PROOF_DISPLAY,
    'call-shape': { label: 'call-shape', shortTag: 'call-shape', pillClass: 'frame-call-shape' },
    consistency: { label: 'YAML consistency', shortTag: 'consistency', pillClass: 'frame-consistency' },
    measured: { label: 'measured', shortTag: 'measured', pillClass: 'frame-measured' },
    authored: { label: 'authored', shortTag: 'authored', pillClass: 'proof-authored' },
    'not-checked': { label: 'not checked', shortTag: 'not checked', pillClass: 'proof-unchecked' },
    fault: { label: 'fault', shortTag: 'fault', pillClass: 'proof-fault' },
};

// @topic report-claim-checking
/** A detail to print beside its proof label, without the copy of that label it opens with. */
export function besideLabel(proof: ProofLevel, detail: string): string {
    const prefix = `${PROOF_DISPLAY[proof].label}: `;
    return detail.startsWith(prefix) ? detail.slice(prefix.length) : detail;
}

export type ContractTypeKind = 'ts' | 'wgsl' | 'rust' | 'message' | 'authored';

export interface ReportTypeSpec {
    label?: string;
    kind?: ContractTypeKind;
    definition?: string;
    caption?: string;
    anchor?: ReportAnchorSpec;
    anchors?: ReportAnchorSpec[];
}

export interface ReportPortSpec {
    id?: string;
    name: string;
    type?: string;
    typeRef?: string;
    mode?: FrameAccessMode;
    slot?: string;
    version?: string;
    sourceTag?: string;
    toTag?: string;
    message?: string;
    caption?: string;
    anchor?: ReportAnchorSpec;
    anchors?: ReportAnchorSpec[];
}
/** Written by the page under every lane without a context. */
export const NOT_ANALYSED = 'anchored, not analysed';
export type Marker = (typeof MARKERS)[number];
export type ArrowKind = (typeof ARROW_KINDS)[number];
export type TimingUnit = (typeof TIMING_UNITS)[number];
export type OutcomeSource = (typeof OUTCOME_SOURCES)[number];
export type CrateMarker = (typeof CRATE_MARKERS)[number];
export type CrateNodeMarker = (typeof CRATE_NODE_MARKERS)[number];

// @topic report-claim-checking
/** A symbol or file:line at one revision, with an optional quote that must appear in the anchored lines. */
export interface ReportAnchorSpec {
    /** Required in a two-revision report; a single-revision report defaults it to `head`. */
    at?: FlowSide;
    symbol?: string;
    file?: string;
    lines?: string;
    /** Header snippet of one brace-delimited block in `file`; selects that block's lines. */
    within?: string;
    /** Substring selecting one place in `file`, or in the `within` block; selects its lines. */
    match?: string;
    /** Engine query steps (`[[step, ...], ...]`); resolves via `.one()` to file, line, and endLine. */
    query?: unknown;
    quote?: string;
}
export interface ReportLaneSpec {
    id: string;
    label?: string;
    caption?: string;
    /** Execution context alias: `main` for a browser main thread, else the entry file name without extension. */
    context?: string;
    anchor?: ReportAnchorSpec;
}
export interface ReportElementSpec {
    id: string;
    title?: string;
    sub?: string;
    label?: string | string[];
    panel?: string;
    marker?: Marker;
    moved?: { from: string; to: string };
    anchors?: ReportAnchorSpec[];
    lane?: string;
    row?: number;
    inputs?: ReportPortSpec[];
    outputs?: ReportPortSpec[];
    zoom?: string;
    from?: string;
    to?: string;
    fromPort?: string;
    toPort?: string;
    group?: string;
    kind?: ArrowKind;
    /** Id of a configured channel; valid on arrows only. */
    channel?: string;
    /** `mN`: the Nth message of the picture side's execution snapshot, in bundle order. */
    message?: string;
    backward?: boolean;
    convert?: string;
}
export interface ReportPictureSpec {
    id: string;
    side: FlowSide;
    title?: string;
    level?: 'overview' | 'detail';
    overview?: string;
    bundle?: boolean | 'auto';
    /** Caption for a lane with no box in this picture, unless `laneEmpty` names that lane. */
    empty?: string;
    /** Lane id → caption for that lane when it has no box in this picture. */
    laneEmpty?: Record<string, string>;
    boxes?: ReportElementSpec[];
    arrows?: ReportElementSpec[];
}
export interface ReportTimingSideSpec {
    label?: string;
    run?: string;
    source?: string;
}
export interface ReportTimingTrackSpec {
    id: string;
    label?: string;
    lane?: string;
    pid?: number | string;
    tid?: number | string;
    thread_name?: string;
}
export interface ReportTimingsSpec {
    title?: string;
    caption?: string;
    axisLabel?: string;
    unit?: TimingUnit;
    ticks?: number[];
    base?: ReportTimingSideSpec;
    head?: ReportTimingSideSpec;
    tracks: ReportTimingTrackSpec[];
}
export interface ReportOutcomesSpec {
    title?: string;
    caption?: string;
    sources: OutcomeSource[];
    suites?: string[];
    gates?: string[];
}
export interface ReportCrateSpec {
    id: string;
    focus?: boolean;
    caption?: string;
    marker?: CrateNodeMarker;
}
export interface ReportCrateEdgeSpec {
    /** A crate id or a group id; a group stands for one edge per member. */
    from: string;
    to: string;
    /** Dependency kind; `normal` when omitted. */
    kind?: DependencyKind;
    /** The `[target.'…']` key exactly as the manifest writes it. */
    platform?: string;
    marker?: CrateMarker;
    caption?: string;
    /** A source line that uses `to`, resolved against parsed `use` facts. */
    evidence?: { at?: FlowSide; file: string; line: number };
}
export interface ReportCrateModuleSpec {
    /** Module id from Rust facts, e.g. `audio-render::layers::dsp`. */
    id: string;
    focus?: boolean;
    caption?: string;
    marker?: CrateMarker;
}
export interface ReportCrateUseSpec {
    /** Drawn module id or drawn crate id. */
    from: string;
    /** Drawn module id or drawn crate id. */
    to: string;
    /** Optional expanded `use` path to disambiguate multiple uses between the same endpoints. */
    path?: string;
    file?: string;
    line?: number;
    marker?: CrateMarker;
    caption?: string;
}
export interface ReportCrateGroupSpec {
    id: string;
    label: string;
    members: string[];
}
/** `from` reaches `to` through each of `through` (a group stands for each member), every hop a normal dependency. */
export interface ReportCratePathSpec {
    side: FlowSide;
    from: string;
    to: string;
    through: string[];
    /** Hops under a `[target.'…']` table count only when it equals this key. */
    platform?: string;
    /** Optional hops count only when one of their enabling features is listed here as `crate/feature`. */
    features?: string[];
    caption: string;
}
/** An authored crate picture bound to the review's Cargo and Rust module facts. */
export interface ReportCratesSpec {
    title?: string;
    caption?: string;
    /** Also require changed `use` edges from `#[cfg(test)]` modules and Cargo test targets behind a drawn crate edge. */
    testUses?: boolean;
    /** Labelled regions, drawn top-down in order; members are drawn crate or group ids. */
    bands?: Array<{ label: string; members: string[] }>;
    crates: ReportCrateSpec[];
    edges?: ReportCrateEdgeSpec[];
    groups?: ReportCrateGroupSpec[];
    modules?: ReportCrateModuleSpec[];
    uses?: ReportCrateUseSpec[];
    paths?: ReportCratePathSpec[];
}
export interface ReportFrameResourceSpec {
    id: string;
    title?: string;
    format?: string;
    size?: string;
    seeded?: boolean | string;
    caption?: string;
    anchor?: ReportAnchorSpec;
    anchors?: ReportAnchorSpec[];
}
export interface ReportFrameAccessSpec {
    resource: string;
    mode: FrameAccessMode;
    loadOp?: FrameLoadOp;
    storeOp?: FrameStoreOp;
    slot?: string;
    version?: string;
    caption?: string;
    anchor?: ReportAnchorSpec;
    anchors?: ReportAnchorSpec[];
}
export interface ReportFrameCoalescesSpec {
    anchor?: ReportAnchorSpec;
    anchors?: ReportAnchorSpec[];
    caption?: string;
}
export interface ReportFrameStepSpec {
    id: string;
    title?: string;
    kind: FrameStepKind;
    guard?: string;
    pass?: string;
    coalesces?: boolean | ReportFrameCoalescesSpec;
    caption?: string;
    anchor?: ReportAnchorSpec;
    anchors?: ReportAnchorSpec[];
    reads?: ReportFrameAccessSpec[];
    writes?: ReportFrameAccessSpec[];
}
export interface ReportFrameSpec {
    title?: string;
    caption?: string;
    side?: FlowSide;
    source?: string;
    resources: ReportFrameResourceSpec[];
    steps: ReportFrameStepSpec[];
}
// @topic report-claim-checking
/**
 * The authored `*.report.yaml`: bound either to base and head revisions with a fingerprint, or to one
 * `revision` (single-revision mode, where the fingerprint is optional); free text only in caption fields.
 */
export interface ReportDocument {
    format: string;
    baseRevision?: string;
    headRevision?: string;
    revision?: string;
    fingerprint?: string;
    title?: string;
    lead?: string;
    note?: string;
    terms?: Array<{ term: string; text: string }>;
    types?: Record<string, ReportTypeSpec>;
    lanes?: ReportLaneSpec[];
    pictures?: ReportPictureSpec[];
    timings?: ReportTimingsSpec;
    outcomes?: ReportOutcomesSpec;
    crates?: ReportCratesSpec;
    frame?: ReportFrameSpec;
    also?: Record<string, string>;
}

export interface Hunk {
    /** `git diff -U0` ranges: [start, count]; a zero count starts at the line before the change. */
    old: [number, number];
    new: [number, number];
    added: number[];
    deleted: number[];
}
export interface ChangedFile {
    file: string;
    previousPath?: string;
    status: 'added' | 'removed' | 'modified';
    hunks: Hunk[];
    /** `+added −deleted`, or the net line-count change when the lines themselves are not computable. */
    stat: string;
    /** Text unavailable on a side (binary, oversize, excluded): no line-level evidence. */
    uncaptured?: boolean;
    binary?: boolean;
    excluded?: boolean;
    /** The bounded line diff fell back to replacing the whole changed region. */
    coarse?: boolean;
    /** Changed lines with three lines of context, one section per nearby group of hunks. */
    sections: CodeRow[][];
}

export interface ReportFinding {
    level: 'pass' | 'fail' | 'warn' | 'unknown';
    what: string;
    message: string;
}
// @topic report-claim-checking
export interface ResolvedAnchor {
    side: FlowSide;
    file: string;
    line: number;
    endLine: number;
    symbol?: string;
    quote?: string;
}
export interface CodeRow {
    kind: 'add' | 'del' | 'ctx';
    side: FlowSide;
    line: number;
    focus?: boolean;
}
export interface CodeSnippet {
    side: FlowSide;
    file: string;
    line: number;
    endLine: number;
    rows: CodeRow[];
    /** Exact source quote checked inside this anchor, retained for report readers. */
    quote?: string;
    /** Head-side path of a changed file, for the full-diff link. */
    diffFile?: string;
    /** Set when the file has no line-level evidence; no row is then marked as changed. */
    limit?: string;
}
export interface ExploreItem {
    side: FlowSide;
    procedureId?: string;
    procedureName?: string;
    snippet: CodeSnippet;
    callers: Array<{ from: string; via: string; contexts: string[]; snippet: CodeSnippet }>;
    callersTotal: number;
}
export interface ReportTimingBar {
    id: string;
    name: string;
    cat?: string;
    startUs: number;
    durUs: number;
    rawTsUs: number;
    unmeasured: boolean;
    resolutionUs?: number;
    file?: string;
    line?: number;
    panelId: string;
}
export interface ReportTimingInstant {
    id: string;
    name: string;
    cat?: string;
    atUs: number;
    rawTsUs: number;
    scope: 'g' | 'p' | 't';
    resolutionUs?: number;
    file?: string;
    line?: number;
    panelId: string;
}
export interface ReportTimingTrack {
    id: string;
    label: string;
    lane?: string;
    missing: boolean;
    bars: ReportTimingBar[];
    instants: ReportTimingInstant[];
    panelId: string;
}
export interface ReportTimingSide {
    side: FlowSide;
    label: string;
    run?: string;
    sourcePath?: string;
    revisionStatus: RevisionCheckStatus | 'missing-input';
    revisionDetail?: string;
    missingReason?: string;
    resolutionUs?: number;
    panelId: string;
    tracks: ReportTimingTrack[];
}
export interface ReportTimings {
    title: string;
    caption?: string;
    axisLabel: string;
    unit: TimingUnit;
    /** Shared axis max in microseconds. */
    axisMaxUs: number;
    /** Tick positions in microseconds along `[0, axisMaxUs]`. */
    ticksUs: number[];
    base: ReportTimingSide;
    head: ReportTimingSide;
}
export type OutcomeSideState = 'pass' | 'fail' | 'not-measured';
export type OutcomeChangeKind = 'unchanged' | 'improved' | 'regressed' | 'not-measured';
export interface ReportOutcomeCell {
    state: OutcomeSideState;
    detail?: string;
    sourcePath?: string;
    revisionStatus: RevisionCheckStatus | 'missing-input';
    revisionDetail?: string;
    missingReason?: string;
}
export interface ReportOutcomeRow {
    id: string;
    kind: OutcomeSource;
    label: string;
    before: ReportOutcomeCell;
    after: ReportOutcomeCell;
    change: OutcomeChangeKind;
}
export interface ReportOutcomeMissingInput {
    side: FlowSide;
    kind: OutcomeSource;
    sourcePath?: string;
    revisionStatus: RevisionCheckStatus | 'missing-input';
    revisionDetail?: string;
    reason: string;
}
export interface ReportOutcomes {
    title: string;
    caption?: string;
    rows: ReportOutcomeRow[];
    missingInputs?: ReportOutcomeMissingInput[];
}
export interface CrateModuleNode {
    id: string;
    label: string;
    sub?: string;
    focus?: boolean;
    marker?: CrateMarker;
    panelId: string;
}
export interface CrateNode {
    id: string;
    label: string;
    sub?: string;
    focus?: boolean;
    collapsed?: boolean;
    marker?: CrateNodeMarker;
    panelId?: string;
    modules?: CrateModuleNode[];
}
export interface CrateEdge {
    id: string;
    from: string;
    to: string;
    marker: CrateMarker;
    dependencyKind: DependencyKind | 'mixed';
    optional: boolean | 'mixed';
    label?: string;
    panelId: string;
}
export interface CrateUseEdge {
    id: string;
    from: string;
    to: string;
    marker: CrateMarker;
    label?: string;
    panelId: string;
}
export interface CrateGraph {
    bands: Array<{ label: string; members: string[] }>;
    nodes: CrateNode[];
    edges: CrateEdge[];
    uses?: CrateUseEdge[];
}
export interface ReportCrates {
    title: string;
    caption?: string;
    /** Sides whose revision captured no Cargo workspace. */
    missing: Array<{ side: FlowSide; revision: string }>;
    picture: CrateGraph;
    /** Collapsed groups with no drawn edge, listed beside the picture. */
    aside: Array<{ label: string; members: string[] }>;
    paths: Array<{ caption: string; side: FlowSide; hops: string[] }>;
    evidence: Array<{
        from: string;
        to: string;
        side: FlowSide;
        file: string;
        line: number;
        text: string;
        target?: string;
    }>;
    undrawnBetween: string[];
    undrawnTotal: number;
    limits: Array<RustLimit & { sides: FlowSide[] }>;
    /** Every crate and parsed edge, for the on-demand full picture. */
    full: CrateGraph;
    agentText: string[];
}
export interface ReportTimingPanelInfo {
    side: FlowSide;
    kind: 'side' | 'track' | 'span' | 'instant';
    trackId?: string;
    trackLabel: string;
    spanName?: string;
    status: 'measured' | 'unmeasured' | 'not-measured' | 'instant';
    startUs?: number;
    durUs?: number;
    rawTsUs?: number;
    unit: TimingUnit;
    sourcePath?: string;
    run?: string;
    revisionStatus: RevisionCheckStatus | 'missing-input';
    revisionDetail?: string;
    resolutionUs?: number;
    missingReason?: string;
    file?: string;
    line?: number;
}
export interface FrameGpuRun {
    sourcePath?: string;
    backend: string;
    scope: 'partial' | 'full-frame';
    scenario: GpuFrameScenario;
    measured: GpuFrameMeasuredFlags;
    revisionStatus: RevisionCheckStatus | 'missing-input';
    revisionDetail?: string;
    missingReason?: string;
    command?: string;
    unmatchedPasses: string[];
}
export interface FrameStepMeasurement {
    sourcePath?: string;
    scenarioLabel: string;
    scope: 'partial' | 'full-frame';
    revisionStatus: RevisionCheckStatus | 'missing-input';
    revisionDetail?: string;
    recordedOps?: number;
    encodedPasses?: number;
    durationUs?: number;
    executed?: boolean;
    loadOp?: FrameLoadOp;
    storeOp?: FrameStoreOp;
}
export interface FrameAccessModel {
    id: string;
    direction: 'read' | 'write';
    resource: string;
    resourceTitle: string;
    mode: FrameAccessMode;
    version: string;
    loadOp?: FrameLoadOp;
    storeOp?: FrameStoreOp;
    slot?: string;
    proof: FrameProofLevel;
    proofDetail: string;
    caption?: string;
    hazard?: boolean;
    panelId: string;
}
export interface FrameResourceVersionNode {
    id: string;
    resource: string;
    version: string;
    title: string;
    sub?: string;
    seeded?: boolean;
    hazard?: boolean;
    panelId: string;
}
export interface FrameStepModel {
    id: string;
    order: number;
    title: string;
    kind: FrameStepKind;
    guard?: string;
    coalesces?: {
        proof: FrameProofLevel;
        proofDetail: string;
        caption?: string;
    };
    measurements: FrameStepMeasurement[];
    reads: FrameAccessModel[];
    writes: FrameAccessModel[];
    caption?: string;
    hazard?: boolean;
    panelId: string;
}
export interface FrameHazard {
    kind: 'same-pass-read-write' | 'unproduced-version';
    stepId: string;
    resource: string;
    version: string;
    proof: 'consistency';
    message: string;
}
export interface ReportFrame {
    title: string;
    caption?: string;
    side: FlowSide;
    gpuRuns: FrameGpuRun[];
    resources: FrameResourceVersionNode[];
    steps: FrameStepModel[];
    hazards: FrameHazard[];
}
export interface ReportFramePanelInfo {
    role: 'step' | 'resource' | 'access';
    proof: FrameProofLevel;
    proofDetail: string;
    kind?: FrameStepKind;
    direction?: 'read' | 'write';
    mode?: FrameAccessMode;
    resource?: string;
    version?: string;
    loadOp?: FrameLoadOp;
    storeOp?: FrameStoreOp;
    slot?: string;
    guard?: string;
    coalesces?: { proof: FrameProofLevel; proofDetail: string; caption?: string };
    measurements?: FrameStepMeasurement[];
    revisionStatus?: RevisionCheckStatus | 'missing-input';
    revisionDetail?: string;
    hazard?: string;
    format?: string;
    size?: string;
    seeded?: boolean;
}
export interface ReportTypeModel {
    id: string;
    label: string;
    kind: ContractTypeKind;
    proof: PortProofLevel;
    proofDetail: string;
    definition: string;
    authoredDefinition?: string;
    caption?: string;
    panelId: string;
}

export interface ResolvedPortTypeDef {
    name: string;
    kind: ContractTypeKind;
    definition: string;
    authoredDefinition?: string;
    source?: string;
    panelId?: string;
}

export interface PortFeedback {
    readonly arrowId: string;
    readonly label: string;
    readonly proof: ArrowProofLevel;
}

// @topic report-claim-checking
export function feedbackLabel(entries: readonly PortFeedback[]): string {
    return entries
        .map(({ label, proof }) =>
            VISIBLE_WIRE_PROOF_TAGS.has(proof) ? `${label} (${PROOF_DISPLAY[proof].shortTag})` : label,
        )
        .join(' · ');
}

export interface PortModel {
    id: string;
    direction: 'input' | 'output';
    name: string;
    /** Compiler/Naga/syntax-derived signature when available; otherwise authored `type`. */
    displayType?: string;
    authoredType?: string;
    derivedType?: string;
    typeRef?: string;
    mode?: FrameAccessMode;
    slot?: string;
    version?: string;
    sourceTag?: string;
    toTag?: string;
    messageId?: string;
    wiring?: 'wired' | 'boundary' | 'unwired';
    feedback?: readonly PortFeedback[];
    proof: PortProofLevel;
    proofDetail: string;
    panelId: string;
    resolvedDefinitions?: ResolvedPortTypeDef[];
}

export interface ArrowTypeCheck {
    proof: PortProofLevel;
    detail: string;
    outType?: string;
    inType?: string;
    convert?: string;
}

export interface ArrowFlowCheck {
    proof: ArrowProofLevel;
    detail: string;
    reason?: string;
    resource?: string;
    hostSite?: string;
}

export interface ArrowEndpointEvidence {
    readonly boxId: string;
    readonly boxTitle: string;
    readonly port: PortModel;
}

export interface ArrowEndpointCheck {
    readonly proof: PortProofLevel;
    readonly detail: string;
}

export interface ChannelCorroboration {
    channel: string;
    keys: string[];
    send: Array<{ file: string; line: number }>;
    receive: Array<{ file: string; line: number }>;
}

export interface ArrowProofModel {
    proof: ArrowProofLevel;
    proofDetail: string;
    reason?: string;
    matchedSites?: number;
    typeCheck?: ArrowTypeCheck;
    flowCheck?: ArrowFlowCheck;
    /** Single-endpoint wiring verdict on a half-addressed arrow, kept alongside an unchecked or non-type flow verdict. */
    endpointCheck?: ArrowEndpointCheck;
    fromEndpoint?: ArrowEndpointEvidence;
    toEndpoint?: ArrowEndpointEvidence;
    corroboration?: ChannelCorroboration;
}

/** Reuses OmittedLink / Site (`src/diagram/model.ts`). */
export interface ReportOmittedLink extends Pick<OmittedLink, 'from' | 'to' | 'sites' | 'samples'> {
    changedSites: number;
    changed: boolean;
}

export interface PortBundleSummary {
    id: string;
    from: string;
    to: string;
    arrowIds: string[];
    portNames: string[];
    label: string;
    proof: ArrowProofLevel;
    panelId: string;
}

export interface ReportProofSummary {
    arrows: Record<ArrowProofLevel, number>;
    ports: Record<PortProofLevel, number>;
    frameAccesses: Partial<Record<FrameProofLevel, number>>;
    notCheckedReasons: string[];
    faultCount: number;
    omittedLinkCount: number;
    authoredLabelsPresent: boolean;
}

export interface ReportPanel {
    id: string;
    kind: 'lane' | 'box' | 'arrow' | 'timing' | 'frame' | 'port' | 'type' | 'bundle';
    title: string;
    marker?: Marker | 'removed';
    moved?: { from: string; to: string };
    authored?: string;
    context?: string;
    message?: { id: string; from: string; to: string; movement: string };
    timing?: ReportTimingPanelInfo;
    frame?: ReportFramePanelInfo;
    port?: PortModel;
    /** Backward wires into this input port, listed in its click panel with their proof and checks. */
    feedbackItems?: readonly {
        readonly arrowId: string;
        readonly panelId: string;
        readonly label: string;
        readonly proof: ArrowProofLevel;
        readonly typeCheck?: ArrowTypeCheck;
        readonly flowCheck?: ArrowFlowCheck;
    }[];
    typeDef?: ReportTypeModel;
    arrowProof?: ArrowProofModel;
    bundle?: {
        fromTitle: string;
        toTitle: string;
        items: Array<{
            arrowTitle: string;
            fromPort?: PortModel;
            toPort?: PortModel;
            proof: ArrowProofLevel;
            proofDetail: string;
            typeCheck?: ArrowTypeCheck;
            flowCheck?: ArrowFlowCheck;
        }>;
    };
    code: CodeSnippet[];
    explore: ExploreItem[];
}
export interface ReportElement {
    id: string;
    kind: 'box' | 'arrow';
    title: string;
    sub?: string;
    lane?: string;
    /** Authored row: orders boxes top-down inside their lane. */
    row?: number;
    inputs?: PortModel[];
    outputs?: PortModel[];
    zoom?: string;
    from?: string;
    to?: string;
    fromPort?: string;
    toPort?: string;
    group?: string;
    backward?: boolean;
    convert?: string;
    arrowKind?: ArrowKind;
    channel?: string;
    channelLabel?: string;
    arrowProof?: ArrowProofModel;
    marker?: Marker;
    refs: string[];
    panelId: string;
}
/** Serializable, resolved report: presenters read only this, never the bundle or files. */
// @topic report-claim-checking
export interface ReportModel {
    title: string;
    lead?: string;
    note?: string;
    baseRevision: string;
    headRevision: string;
    /** Present only when the authored fingerprint matched the checked review bundle. */
    fingerprint?: string;
    /** Set for a single-revision report: the one revision both sides show; diffs are not shown. */
    revision?: string;
    terms: Array<{ term: string; text: string }>;
    types?: ReportTypeModel[];
    lanes: Array<{ id: string; label: string; caption?: string; context?: string; panelId?: string }>;
    pictures: Array<{
        id: string;
        side: FlowSide;
        title: string;
        level?: 'overview' | 'detail';
        overview?: string;
        bundle?: boolean | 'auto';
        empty?: string;
        laneEmpty?: Record<string, string>;
        elements: ReportElement[];
        bundles?: PortBundleSummary[];
        omittedLinks?: ReportOmittedLink[];
        omittedNotes?: string[];
    }>;
    timings?: ReportTimings;
    outcomes?: ReportOutcomes;
    crates?: ReportCrates;
    frame?: ReportFrame;
    panels: ReportPanel[];
    also: Array<{ file: string; stat: string; caption?: string }>;
    changedFiles: ChangedFile[];
    /** Captured texts of every file a snippet or diff row shows, per side. */
    sources: Record<FlowSide, Record<string, string>>;
    previewFaults?: boolean;
}
// @topic report-claim-checking
export interface ReportResult {
    findings: ReportFinding[];
    ok: boolean;
    model?: ReportModel;
    /** Present on strict checks, including failing ones that withhold `model`. */
    strictArrowCounts?: StrictArrowCounts;
}

export interface StrictArrowCounts {
    readonly verified: number;
    readonly syntactic: Partial<Record<SyntacticLanguage, number>>;
}
