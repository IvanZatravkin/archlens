// @feature runtime-profile-attribution

/**
 * Versioned, JSON-serializable runtime facts schema emitted by `src/runtime`
 * and consumed by agent summaries, the workspace radial tab, and review delta.
 */

export interface RuntimeLandingFact {
    /** Callee sub-folder label (or `<calleeFolder>/(files)` when direct files mix with sub-folders). */
    folder: string;
    /** Union of sample durations (ms) containing callerFolder -> this callee sub-folder. */
    unionMs: number;
    /** Share of captured-file time in [0, 1]. */
    share: number;
}

// @topic source-map-runtime
export interface RuntimeRouteFact {
    callerFolder: string;
    calleeFolder: string;
    /** Union of sample durations (ms) containing caller -> callee; overlapping frames are counted once. */
    unionMs: number;
    /** Share of captured-file time in [0, 1]. */
    share: number;
    /** Call count from V8 precise coverage; null when coverage input is missing. */
    calls: number | null;
    /** True when no head import link connects any file in callerFolder to any file in calleeFolder. */
    noImport: boolean;
    filePairs?: number;
    /** Breakdown of union time across callee sub-folders. */
    landings?: RuntimeLandingFact[];
}

// @topic source-map-runtime
export interface RuntimeFolderFact {
    folder: string;
    /** Self time (ms) of samples whose top captured frame sits in this folder. */
    selfMs: number;
    /** Share of captured-file time in [0, 1]. */
    selfShare: number;
    stackMs?: number;
    stackShare?: number;
    calls?: number | null;
}

export interface RuntimeTimeBreakdown {
    totalMs: number;
    capturedMs: number;
    externalMs: number;
    unmappedMs: number;
    capturedShare: number;
    externalShare: number;
    unmappedShare: number;
}

export interface RuntimeFilePairFact {
    callerFile: string;
    calleeFile: string;
    callerFolder: string;
    calleeFolder: string;
    unionMs: number;
    share: number;
    calls: number | null;
    noImport: boolean;
    line?: number;
}

// @topic source-map-runtime
export interface RuntimeFacts {
    schemaVersion: 1;
    view: 'runtime-routes';
    headRevision?: string;
    profileRevision?: string;
    command?: string;
    chromeVersion?: string;
    folderDepth: number;
    coverageMissing: boolean;
    unmappedScripts: number;
    ambiguousSources: number;
    breakdown: RuntimeTimeBreakdown;
    routes: RuntimeRouteFact[];
    folders: RuntimeFolderFact[];
    /** Sub-folder self/stack breakdown one level deeper than `folderDepth`. */
    subfolders?: RuntimeFolderFact[];
    filePairs?: RuntimeFilePairFact[];
    statusLines: string[];
}

export type RuntimeDeltaPresence = 'both' | 'new' | 'gone' | 'snapshot';
export type RuntimeDeltaVerdict = 'hotter' | 'cooler' | 'within-noise' | 'snapshot';
export type RuntimeAncestryStatus = 'ancestor' | 'not-ancestor' | 'unchecked';
export type RuntimeScenarioStatus = 'matched' | 'mismatch' | 'unchecked';

// @topic source-map-runtime
export interface RuntimeDeltaThreshold {
    /** Minimum absolute share delta in [0, 1] inside max(absFloor, relativeFactor * max(base, head)). */
    absFloor: number;
    /** Relative share multiplier in [0, 1] applied to max(base, head) inside max(absFloor, relativeFactor * max(base, head)). */
    relativeFactor: number;
    /** Minimum max(baseShare, headShare) required before a route or folder can be marked hotter or cooler. */
    minShareFloor: number;
    /** Human-readable provenance of the measured noise threshold. */
    source: string;
}

export interface RuntimeDeltaRouteFact {
    callerFolder: string;
    calleeFolder: string;
    presence: RuntimeDeltaPresence;
    verdict: RuntimeDeltaVerdict;
    baseShare: number | null;
    headShare: number;
    /** headShare - baseShare when comparing two profiles; null in single-profile snapshot mode. */
    shareDelta: number | null;
    baseUnionMs: number | null;
    headUnionMs: number;
    baseCalls: number | null;
    headCalls: number | null;
    noImport: boolean;
}

export interface RuntimeDeltaFolderFact {
    folder: string;
    presence: RuntimeDeltaPresence;
    verdict: RuntimeDeltaVerdict;
    baseSelfShare: number | null;
    headSelfShare: number;
    /** headSelfShare - baseSelfShare when comparing two profiles; null in single-profile snapshot mode. */
    selfShareDelta: number | null;
    baseSelfMs: number | null;
    headSelfMs: number;
    baseStackShare?: number | null;
    headStackShare?: number;
    stackShareDelta?: number | null;
    baseCalls: number | null;
    headCalls: number | null;
}

export interface RuntimeDeltaProfileSummary {
    revision?: string;
    command?: string;
    coverageMissing: boolean;
    capturedShare: number;
    externalShare: number;
    unmappedShare: number;
    totalMs: number;
    statusLines: string[];
}

// @topic source-map-runtime
export interface RuntimeDeltaFacts {
    schemaVersion: 1;
    view: 'runtime-delta';
    mode: 'comparison' | 'snapshot';
    folderDepth: number;
    headRevision?: string;
    baseRevision?: string;
    ancestry: RuntimeAncestryStatus;
    scenario: RuntimeScenarioStatus;
    headProfile: RuntimeDeltaProfileSummary;
    baseProfile?: RuntimeDeltaProfileSummary;
    threshold: RuntimeDeltaThreshold;
    /** Explicit claim statement, e.g. "no base profile: no change claim" in snapshot mode. */
    claimNote: string;
    warnings: string[];
    routes: RuntimeDeltaRouteFact[];
    folders: RuntimeDeltaFolderFact[];
    statusLines: string[];
}

export interface SourceMapLookupEntry {
    originalSource: string;
    /** 0-based line number in originalSource, when provided by the source map. */
    originalLine?: number;
    originalColumn?: number;
}

// @topic source-map-runtime
/** Pure injected source-map lookup from generated (0-based line, 0-based column) to original source. */
export type SourceMapLookup = (scriptUrl: string, line0: number, column0: number) => SourceMapLookupEntry | null;

export interface CpuProfileCallFrame {
    functionName?: string;
    scriptId?: string;
    url?: string;
    lineNumber: number;
    columnNumber: number;
}

export interface CpuProfileNode {
    id: number;
    callFrame: CpuProfileCallFrame;
    children?: number[];
}

// @topic source-map-runtime
export interface CpuProfile {
    nodes: CpuProfileNode[];
    samples: number[];
    timeDeltas: number[];
    startTime?: number;
    endTime?: number;
}

export interface V8CoverageRange {
    startOffset: number;
    endOffset: number;
    count: number;
}

export interface V8CoverageFunction {
    functionName?: string;
    ranges: V8CoverageRange[];
    isBlockCoverage?: boolean;
}

export interface V8CoverageScript {
    scriptId?: string;
    url: string;
    functions: V8CoverageFunction[];
}

// @topic source-map-runtime
export interface V8Coverage {
    result: V8CoverageScript[];
}

export interface RuntimeBundleSpec {
    /** Script identifier or bundle path used to match profile/coverage URLs. */
    url: string;
    hasSourceMap: boolean;
    /** Bundle JavaScript text for V8 coverage offset-to-line/col conversion. */
    text?: string;
}

// @topic source-map-runtime
export interface RuntimeCapturedGraph {
    capturedFiles: ReadonlySet<string>;
    /** Directed file links (`${callerFile}\0${calleeFile}`) at the captured head revision. */
    fileImportLinks: ReadonlySet<string>;
    /** Optional folder resolver; defaults to `folderDepth`-segment path grouping under `src/`. */
    folderOf?: (file: string) => string;
    /** Optional sub-folder resolver one level deeper than `folderOf`. */
    subfolderOf?: (file: string) => string;
    headRevision?: string;
    /** Optional captured file contents or SHA-256 hashes for content-check reporting. */
    sourcesHead?: Readonly<Record<string, string>>;
    fileHashes?: Readonly<Record<string, string>>;
}

// @topic source-map-runtime
export interface RuntimeAnalyzeInput {
    cpuProfile: CpuProfile;
    coverage?: V8Coverage;
    bundles: readonly RuntimeBundleSpec[];
    sourceMapLookup: SourceMapLookup;
    graph: RuntimeCapturedGraph;
    sourceRoot?: string;
    profileRevision?: string;
    command?: string;
    chromeVersion?: string;
    folderDepth?: number;
    /** Additional check status lines (revision, content, missing inputs) prepended before window status. */
    statusLines?: readonly string[];
}
