// @feature local-source-review

/** Versioned, serialization-safe API. Never store compiler nodes in exported reports. */
export type Status = 'added' | 'removed' | 'modified' | 'unchanged';
export type EdgeKind =
    | 'import'
    | 'type-import'
    | 'reexport'
    | 'call'
    | 'construct'
    | 'reference'
    | 'type-reference'
    | 'heritage'
    | 'jsx'
    | 'crate-dependency';
export type NodeKind =
    | 'file'
    | 'function'
    | 'class'
    | 'method'
    | 'constructor'
    | 'variable'
    | 'interface'
    | 'type'
    | 'enum'
    | 'property'
    | 'namespace'
    | 'package'
    | 'unresolved';
export interface Location {
    file: string;
    line: number;
    endLine: number;
    column: number;
    endColumn?: number;
    start?: number;
    end?: number;
}
export interface ImportRoute {
    specifier: string;
    entryFile?: string;
    implementationFile?: string;
    via: 'local' | 'direct' | 'reexport' | 'external' | 'unknown';
}
export interface Occurrence {
    location: Location;
    ownerId: string;
    text: string;
    fingerprint: string;
    route?: ImportRoute;
}
export interface SourceNode {
    id: string;
    file: string;
    name: string;
    qualifiedName: string;
    kind: NodeKind;
    location: Location;
    fingerprint: string;
    signature: string;
    /** Per-declaration provenance, including members of class and overload summaries. Absent in older captures. */
    signatureEvidence?: SignatureEvidence[];
    exported: boolean;
    test: boolean;
    generated: boolean;
    ownerId?: string;
    component?: boolean;
    /** AST-observed function/method or function-valued initializer, including class fields. */
    callable?: boolean;
    /** Declaration erased at runtime; its consumers may be executable. */
    typeOnly?: boolean;
    packageName?: string;
    /** Unresolved import nodes have an import site, not an invented declaration. */
    importResolution?: 'local-missing' | 'external' | 'unclassified';
    importCandidates?: string[];
    /** External package names referenced inside an exported declaration's AST body. Absent in older captures. */
    externalPackages?: string[];
}
export interface SignatureEvidence {
    location: Location;
    basis: 'declared' | 'compiler';
    status: 'available' | 'unavailable';
    detail?: string;
}
export interface Edge {
    id: string;
    source: string;
    target: string;
    kind: EdgeKind;
    evidence: Location[];
    certainty: 'compiler' | 'syntax';
    occurrences?: Occurrence[];
}
export interface Unknown {
    file: string;
    line: number;
    kind:
        | 'unresolved-import'
        | 'external-import'
        | 'dynamic-import'
        | 'dynamic-boundary'
        | 'unresolved-call'
        | 'unresolved-reference'
        | 'signature-unavailable';
    detail: string;
    /** A selected signature describes a call's type even when several implementations are possible. */
    selectedSignature?: Location;
    location?: Location;
    candidates?: Location[];
    reason?: string;
    /** Parsed module-relative Worker URL and owner. Null means the examined site names no entry. */
    workerEntry?: { owner: string; specifier: string } | null;
}
export interface FileInfo {
    path: string;
    hash: string;
    semanticHash: string;
    lines: number;
    /** Null retains an export's presence when its signature cannot be rendered. */
    exports: Record<string, string | null>;
    test: boolean;
    generated: boolean;
}
export interface Snapshot {
    label: string;
    revision?: string;
    files: Record<string, string>;
    inventory?: string[];
    scope: 'repository' | 'subset' | 'fixture';
    scopeNote?: string;
}
export interface Analysis {
    label: string;
    revision?: string;
    nodes: SourceNode[];
    edges: Edge[];
    files: FileInfo[];
    unknowns: Unknown[];
    diagnostics: string[];
    baseUrlCompatibility?: 'typescript-5.9';
    scope: Snapshot['scope'];
    scopeNote?: string;
    inventory: string[];
    metrics: {
        files: number;
        nodes: number;
        edges: number;
        calls: number;
        resolvedCalls: number;
        elapsedMs: number;
    };
}
export interface Rule {
    name: string;
    from: string;
    to: string;
    kinds?: EdgeKind[];
    severity?: 'warning' | 'error';
}
export interface FrameCallShapeConfig {
    mode?: import('../connectors/model').FrameAccessMode;
    direction?: 'read' | 'write';
    pattern: string;
    match?: 'substring' | 'regex';
    loadOp?: import('../connectors/model').FrameLoadOp;
    label?: string;
}
export interface FrameConfig {
    callShapes?: FrameCallShapeConfig[];
}
export type WgslPreambleSource =
    | string
    | {
          file: string;
          rustConst?: string;
      };
export interface WgslComposeRule {
    shaders: string[];
    preamble: WgslPreambleSource[];
}
export interface WgslConfig {
    compose?: WgslComposeRule[];
}
export interface ChannelEndpointConfig {
    scope: string[];
    call: string;
    keyArg: number;
    keyProp?: string;
}
export interface ChannelConfig {
    id: string;
    label?: string;
    send: ChannelEndpointConfig;
    receive: ChannelEndpointConfig;
}
export interface Config {
    execution?: import('../execution/model').ExecutionConfig;
    diagrams?: import('../diagram/model').DiagramConfig;
    frame?: FrameConfig;
    wgsl?: WgslConfig;
    project?: string;
    include?: string[];
    exclude?: string[];
    generated?: string[];
    tests?: string[];
    channels?: ChannelConfig[];
    rules?: Rule[];
    maxFileBytes?: number;
    maxFiles?: number;
    maxTotalBytes?: number;
}
export interface NodeDelta extends SourceNode {
    status: Status;
    before?: SourceNode;
    after?: SourceNode;
    /** Null when either signature is unavailable; unknown is not unchanged. */
    apiChanged: boolean | null;
    impact: boolean;
    distance?: number;
}
export interface EdgeDelta extends Edge {
    status: Status;
    changes?: {
        topology: 'added' | 'removed' | 'retained';
        usage: boolean;
        context: boolean;
        contract: boolean | null;
        route: boolean;
        beforeSites: number;
        afterSites: number;
    };
    before?: Edge;
    after?: Edge;
}
export interface FileDelta {
    path: string;
    previousPath?: string;
    status: Status;
    formattingOnly: boolean;
    before?: FileInfo;
    after?: FileInfo;
    changedExports: string[];
}
export interface Finding {
    id: string;
    kind: 'boundary' | 'cycle' | 'public-contract' | 'removed-export' | 'caller' | 'unresolved' | 'dynamic';
    severity: 'error' | 'warning' | 'info';
    title: string;
    detail: string;
    nodeIds: string[];
    edgeIds: string[];
    evidence: Location[];
}
export interface Review {
    schemaVersion: 1;
    toolVersion: string;
    title: string;
    fingerprint: string;
    /** Actual trusted configuration passed to comparison; absent in historical reports. */
    policy?: { rules: Rule[] };
    base: Omit<Analysis, 'nodes' | 'edges' | 'files' | 'unknowns'>;
    head: Omit<Analysis, 'nodes' | 'edges' | 'files' | 'unknowns'>;
    nodes: NodeDelta[];
    edges: EdgeDelta[];
    files: FileDelta[];
    findings: Finding[];
    unknowns: {
        base: Unknown[];
        head: Unknown[];
    };
    sources: {
        base: Record<string, string>;
        head: Record<string, string>;
    };
    summary: {
        changedFiles: number;
        formattingOnly: number;
        changedSymbols: number;
        addedEdges: number;
        removedEdges: number;
        impactedUnchanged: number;
    };
    limitations: string[];
}
export interface DiagramNode {
    id: string;
    label: string;
    detail: string;
    status: Status;
    memberIds: string[];
    count: number;
    x: number;
    y: number;
    width: number;
    height: number;
}
export interface DiagramEdge {
    id: string;
    source: string;
    target: string;
    status: Status;
    kinds: EdgeKind[];
    memberIds: string[];
    points: {
        x: number;
        y: number;
    }[];
}
export interface Diagram {
    level: 'modules' | 'files' | 'symbols';
    nodes: DiagramNode[];
    edges: DiagramEdge[];
    width: number;
    height: number;
    omitted: number;
    layout: string;
}
export interface Report extends Review {
    diagrams: Diagram[];
}
