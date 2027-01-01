// @feature workspace-review-viewer

import type { EdgeKind, Location, NodeDelta, Status } from '../core/model';
import type { Artifact } from '../review/model';

export type RelationFamily = 'calls' | 'types' | 'imports' | 'references' | 'inheritance' | 'jsx' | 'crates';
export const FAMILIES: RelationFamily[] = ['calls', 'types', 'imports', 'references', 'inheritance', 'jsx', 'crates'];
export function familyOf(kind: EdgeKind): RelationFamily {
    if (kind === 'call' || kind === 'construct') return 'calls';
    if (kind === 'type-reference' || kind === 'type-import') return 'types';
    if (kind === 'import' || kind === 'reexport') return 'imports';
    if (kind === 'heritage') return 'inheritance';
    if (kind === 'jsx') return 'jsx';
    if (kind === 'crate-dependency') return 'crates';
    return 'references';
}
export type HierarchyKind = NodeDelta['kind'] | 'root' | 'directory' | 'external-group' | 'unresolved-group';
export interface HierarchyNode {
    id: string;
    name: string;
    path: string;
    kind: HierarchyKind;
    parent?: string;
    children: string[];
    status: Status | 'unknown';
    before: boolean;
    after: boolean;
    node?: NodeDelta;
    artifact?: Artifact;
    packageRoot: boolean;
    /** Files present only in the history interval are not mistaken for net additions. */
    historyOnly?: boolean;
    descendants: number;
    files: number;
    changedFiles: number;
    changedDeclarations: number;
}
export interface RelationFilter {
    family: RelationFamily | 'all';
    tests: boolean;
    generated: boolean;
    /** Does not remove retained context nodes or delete evidence from the index. */
    changesOnly: boolean;
}
export type Measure = 'consumers' | 'files' | 'sites' | 'surface';
export type ViewMode = 'change' | 'comparison' | 'map' | 'matrix' | 'activity' | 'runtime';
export type ActivityMeasure = 'changesets' | 'lines' | 'relationships';
export type WorkspaceSelection =
    | { kind: 'node'; id: string }
    | { kind: 'bundle'; source: string; target: string; edgeIds?: string[] };
export interface WorkspaceState {
    expanded: string[];
    limits: Record<string, number>;
    selected?: WorkspaceSelection;
    view: ViewMode;
    layout?: 'cluster' | 'hierarchy';
    guideCategory?: string;
    guideCursor?: number;
    comparisonArea?: string;
    comparisonOwner?: string;
    comparisonLevel?: 'files' | 'declarations';
    comparisonPage?: number;
    comparisonScroll?: number;
    comparisonCamera?: { x: number; y: number };
    comparisonScope?: 'interval' | 'area' | 'owner';
    comparisonContainer?: string;
    comparisonContext?: boolean;
    measure: Measure;
    filter: RelationFilter;
    query: string;
    activity: ActivityMeasure;
    /** Inclusive event indices, independent of fixed net-comparison endpoints. */
    historyFrom: number;
    historyTo: number;
    includeBroad: boolean;
    /** Chance level at or below which a co-changing partner counts as significant. */
    historyCutoff?: number;
    detail: 'interactions' | 'members' | 'flow' | 'history';
    camera: { x: number; y: number; scale: number };
    /** IDs pinned for exploration; pinning never excludes other evidence. */
    pins: string[];
    matrixCamera?: { x: number; y: number };
    matrixScope?: string;
    detailScroll?: number;
    runtimeOrigin?: string | null;
    runtimeMode?: 'table' | 'flow' | 'flow-minimap';
}
export interface SideMetrics {
    relations: number;
    sites: number;
    sources: number;
    files: number;
    targets: number;
    testTagged: number;
    untagged: number;
    tagUnknown: number;
}
export interface FamilyMetrics {
    before: SideMetrics;
    after: SideMetrics;
}
export interface BundleMetrics extends FamilyMetrics {
    added: number;
    removed: number;
    retained: number;
    modified: number;
    families: Partial<Record<RelationFamily, FamilyMetrics>>;
    /** Every relationship is a Cargo dev-dependency. */
    devOnly: boolean;
    /** Novel direct import routes, not claims of policy violations. */
    newDirectRoutes: number;
    configuredViolations: number;
}
export interface ProjectedNode {
    id: string;
    entityId?: string;
    parent?: string;
    label: string;
    path: string;
    kind: HierarchyKind | 'remainder' | 'scope';
    status: Status | 'unknown';
    children: string[];
    expanded: boolean;
    /** A leaf partition holds exactly these source entities and their subtrees. */
    represented: string[];
    hiddenChildren: number;
    revealParent?: string;
    files: number;
    changedFiles: number;
    changedDeclarations: number;
    internal: number;
    internalEdgeIds: string[];
    width: number;
    height: number;
}
export interface RelationshipBundle {
    id: string;
    source: string;
    target: string;
    edgeIds: string[];
    metrics: BundleMetrics;
    internal: boolean;
}
export interface WorkspaceProjection {
    nodes: ProjectedNode[];
    roots: string[];
    leaves: string[];
    bundles: RelationshipBundle[];
    internal: RelationshipBundle[];
    representatives: Map<string, string>;
    eligibleRelations: number;
    filteredRelations: number;
    unknownEndpoints: string[];
    hiddenEntities: number;
    key: string;
}
export interface ActivityFile {
    path: string;
    previousPath?: string;
    /** Set after rename chaining: the path Git recorded at this commit; `path` is then the file's newest name. */
    recordedPath?: string;
    added: number | null;
    removed: number | null;
    status: 'added' | 'removed' | 'modified' | 'renamed';
}
export interface HistoricalEndpoint {
    id: string;
    file: string;
    name: string;
    kind: string;
}
export interface StructuralEvent {
    /** Within-snapshot identity; not proof of a semantic move. */
    key: string;
    kind: EdgeKind;
    source: HistoricalEndpoint;
    target: HistoricalEndpoint;
    change: 'added' | 'removed' | 'modified';
    beforeSites: number;
    afterSites: number;
    evidence: { before?: Location[]; after?: Location[] };
}
export interface ChangeEvent {
    id: string;
    parent: string;
    order: number;
    subject: string;
    committedAt: string;
    files: ActivityFile[];
    /** Size-based classification only; never claim this proves formatting/mechanical intent. */
    broad: boolean;
    structural?: StructuralEvent[];
}
export interface HistoryData {
    schemaVersion: 1;
    base: string;
    head: string;
    policy: 'first-parent';
    unit: 'commit';
    events: ChangeEvent[];
    complete: boolean;
    structuralComplete: boolean;
    broadThreshold: number;
    limitations: string[];
}
export interface ActivitySummary {
    events: number;
    changedFiles: number;
    added: number;
    removed: number;
    binaryEvents: number;
    relationshipsAdded: number;
    relationshipsRemoved: number;
    relationshipsModified: number;
    eventIds: string[];
}
export interface CoChange {
    path: string;
    /** Commits that changed both the selection and this file. */
    joint: number;
    selectedEvents: number;
    otherEvents: number;
    allEvents: number;
    /** Shared commits expected if this file's commits fell at random among all commits. */
    expected: number;
    lift: number;
    /** One-sided hypergeometric tail P(shared >= joint), Fisher's exact test. Co-change is not causality. */
    chance: number;
    eventIds: string[];
}
/** Captured edges at the newest revision only. `none` does not prove independence. */
export type PartnerRelation = 'direct' | 'none' | 'not-analysable';
export interface ChangePartner extends CoChange {
    relation: PartnerRelation;
    /** Kept out of the ranked list by analyzer tag, or because every shared commit is broad. */
    fold?: 'generated' | 'test' | 'broad';
    /** Absent at the newest revision: deleted, or seen only in history. */
    deleted: boolean;
    significant: boolean;
}
export interface PartnerSlice {
    capture: string;
    /** Revision of the captured graph used for the link check. */
    graph: string;
    window: { first: string; last: string; commits: number; broadIncluded: boolean };
    selection: string;
    cutoff: number;
    partners: ChangePartner[];
}
export interface WorkspaceDataOptions {
    /** Only the optional local server can hydrate source lazily. Never a remote URL. */
    lazy?: boolean;
}
