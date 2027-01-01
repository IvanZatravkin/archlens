// @feature review-picture-generation

import type { EdgeKind, Status } from '../core/model';

export type PictureViewId = 'link-changes' | 'quiet-changes' | 'coverage' | 'co-change';
export type ViewId = PictureViewId | 'runtime-routes' | 'runtime-delta' | (string & {});
export type GateMode = 'auto' | 'picture' | 'text';
export type GateOutcome = 'picture' | 'text';
export type KindDeltaCounts = { added: number; removed: number; modified: number };

export interface CaptureAudit {
    schemaVersion: number;
    title: string;
    baseRevision?: string;
    headRevision?: string;
    commitsCount: number;
    filesTotal: number;
    nodesTotal: number;
    edgesTotal: number;
    findingsTotal: number;
    decisionsPresent: boolean;
    decisionsBaseFunctions: number;
    decisionsBaseCalls: number;
    decisionsHeadFunctions: number;
    decisionsHeadCalls: number;
    executionPresent: boolean;
    executionBaseProcedures: number;
    executionHeadProcedures: number;
}

export interface ChangedEdgeFact {
    srcFolder: string;
    dstFolder: string;
    status: Status;
    kind: EdgeKind;
    runtime: boolean;
    flags: string[];
    beforeSites: number;
    afterSites: number;
    srcSym: string;
    dstSym: string;
    file: string;
    line: number;
    dstFile: string;
    dstLine: number;
}

export interface LinkPairFact {
    src: string;
    dst: string;
    added: number;
    removed: number;
    modified: number;
    totalChanged: number;
    addedRuntime: number;
    addedType: number;
    removedRuntime: number;
    removedType: number;
    modifiedRuntime: number;
    modifiedType: number;
    contractModified: number;
    routeModified: number;
    usageModified: number;
    baseRuntime: number;
    headRuntime: number;
    upward: boolean;
    newCycle: boolean;
    coral: boolean;
    dominant: 'added' | 'removed' | 'modified' | 'both';
    bucket: 'a' | 'b' | 'c' | 'd';
    byKind: Partial<Record<EdgeKind, KindDeltaCounts>>;
}

export interface LinkFolderFact {
    label: string;
    area: string;
    tier: number;
    order: number;
    baseFiles: number;
    headFiles: number;
    changedFiles: number;
    outAdded: number;
    outRemoved: number;
    outModified: number;
    inAdded: number;
    inRemoved: number;
    inModified: number;
    added: number;
    addedRuntime: number;
    addedType: number;
    addedCoralRuntime: number;
    removed: number;
    removedRuntime: number;
    removedType: number;
    modified: number;
    totalChanged: number;
    coralPairs: number;
}

export interface LinkChangesFacts {
    view: 'RV1';
    baseRevision?: string;
    headRevision?: string;
    commitsCount: number;
    folderDepth: number;
    /** Production folders before filtering to those with link changes; `folders` lists only the filtered set unless all were requested. */
    totalFolders: number;
    captureAudit: CaptureAudit;
    edgeKinds: EdgeKind[];
    steps: { bucket: 'a' | 'b' | 'c' | 'd'; min: number }[];
    notes: string[];
    folders: LinkFolderFact[];
    pairs: LinkPairFact[];
    bipartite: {
        minChangedEdges: number;
        callers: string[];
        targets: string[];
        ribbonPairs: { src: string; dst: string }[];
    };
    edges: ChangedEdgeFact[];
}

export type UnitDetailFact = { kind: string; file: string; line: number; text: string };

export interface QuietUnitFact {
    id: string;
    name: string;
    unitKind: string;
    status: Status;
    exported: boolean;
    folder: string;
    file: string;
    startLine: number;
    endLine: number;
    gatesAdded: number;
    gatesRemoved: number;
    gatesModified: number;
    gatesChanged: number;
    guardedOpsChanged: number;
    writesChanged: number;
    throwsChanged: number;
    defaultsChanged: number;
    decisionShapeChanged: boolean;
    decisionChanged: boolean;
    apiChanged: boolean;
    removedExport: boolean;
    contractChanged: boolean;
    contractEdges: number;
    unchangedCallers: number;
    prodCallers: number;
    testCallers: number;
    details: UnitDetailFact[];
    changeClass: 'quiet' | 'both' | 'contract';
}

export interface QuietFolderFact {
    label: string;
    area: string;
    baseFiles: number;
    headFiles: number;
    changedFiles: number;
    changedLines: number;
    modifiedDecls: number;
    totalUnits: number;
    quietUnits: number;
    bothUnits: number;
    contractOnlyUnits: number;
    decisionUnits: number;
    contractUnits: number;
    gateThrowDefaultDeltas: number;
    writeDeltas: number;
    guardedOpDeltas: number;
    removedExports: number;
    unchangedCallers: number;
    untestedDecisionUnits: number;
}

export interface TrackSpec {
    key: 'decisionUnits' | 'gateThrowDefaultDeltas' | 'writeDeltas' | 'contractUnits';
    subKey?: 'quietUnits' | 'removedExports';
    label: string;
    scale: 'sqrt';
}

export interface QuietChangesFacts {
    view: 'RV2';
    baseRevision?: string;
    headRevision?: string;
    commitsCount: number;
    decisionsPresent: boolean;
    folderDepth: number;
    tracks: TrackSpec[];
    notes: string[];
    folders: QuietFolderFact[];
    allFolders: QuietFolderFact[];
    scatterFolders: string[];
    t2Labelled: string[];
    t3Labelled: string[];
    units: QuietUnitFact[];
}

export type CoverageRevisionStatus = 'matched' | 'mismatch' | 'unchecked' | 'missing';
export type FileCoverageStatus = 'loaded' | 'not-loaded' | 'missing';

export interface CoverageFileFact {
    path: string;
    folder: string;
    lines: number;
    status: FileCoverageStatus;
    hits: number | null;
    branchArms: number | null;
    unhitBranchArms: number | null;
    churn: number;
}

export interface CoverageFolderFact {
    label: string;
    files: number;
    notLoadedFiles: number;
    lines: number;
    untestedLines: number;
    notLoadedLines: number;
    coldBranches: number;
    churn: number;
}

export interface CoverageTrackSpec {
    key: 'lines' | 'untestedLines' | 'coldBranches' | 'churn';
    label: string;
    scale: 'sqrt' | 'linear';
}

export interface CoverageFacts {
    view: 'V2';
    headRevision?: string;
    coverageRevision?: string;
    coverageRevisionStatus: CoverageRevisionStatus;
    coverageMissing: boolean;
    sortKey: 'lines_desc_then_label';
    recentCommitsWindow: number;
    commitsCount: number;
    folderDepth: number;
    tracks: CoverageTrackSpec[];
    notes: string[];
    rows: CoverageFolderFact[];
    files: CoverageFileFact[];
}

// @topic cochange-statistics
export interface CoChangeCluster {
    start: number;
    end: number;
    folders: string[];
}

// @topic cochange-statistics
export interface CoChangeFolderFact {
    label: string;
    activeCommits: number;
}

// @topic cochange-statistics
export interface CoChangePairFact {
    a: string;
    b: string;
    cochange: number;
    runtimeLink: boolean;
    coral: boolean;
}

// @topic cochange-statistics
export interface CoChangeFacts {
    view: 'V1';
    baseRevision?: string;
    headRevision?: string;
    commitsCount: number;
    coralMinCommits: number;
    clusterCutoff: number;
    folderDepth: number;
    steps: { bucket: 'a' | 'b' | 'c' | 'd'; min: number }[];
    notes: string[];
    clusters: CoChangeCluster[];
    folders: CoChangeFolderFact[];
    pairs: CoChangePairFact[];
}

// @topic picture-verification
export interface SidecarText {
    text: string;
    role: string;
    x: number;
    y: number;
    size: number;
    rotate: boolean;
    box: [number, number, number, number];
}

// @topic picture-verification
export interface SidecarMark {
    kind: string;
    track?: string;
    folder?: string;
    area?: string;
    totalUnits?: number;
    box: [number, number, number, number];
    fill: string;
    stroke: string;
}

// @topic picture-verification
export interface SidecarTrack {
    key: string;
    label: string;
    spine?: number;
    x0?: number;
    dir?: 'left' | 'right';
    width: number;
    max: number;
    scale: 'sqrt' | 'linear';
}

// @topic [png-canvas-raster, picture-verification]
export interface PictureSidecar {
    width: number;
    height: number;
    texts: SidecarText[];
    marks: SidecarMark[];
    submarks: SidecarMark[];
    ribbons: never[];
    rows: { label: string; y: [number, number] }[];
    cols?: { label: string; x: [number, number] }[];
    tracks: SidecarTrack[];
    x0?: number;
    y0?: number;
    cell?: number;
    bx0?: number;
    bw?: number;
    maxActive?: number;
    labelledTiles?: string[];
}

// @topic [png-canvas-raster, picture-verification]
export type PictureRenderResult = { svg: string; sidecar: PictureSidecar };
export type CardBundle = { index: string; cards: Record<string, string> };

// @topic schema-validation
/** Serializable view registry metadata; a view may provide text and cards only with no picture. */
export interface ViewRegistryDescriptor {
    schemaVersion: 1;
    id: ViewId;
    description: string;
    defaultOutput: 'text';
    hasText: boolean;
    hasCards: boolean;
    hasPicture: boolean;
    defaultTechnique?: string;
    techniques: string[];
    interactiveTab?: string;
}
