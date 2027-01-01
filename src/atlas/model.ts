// @feature standalone-code-atlas

import type { EdgeDelta, NodeDelta, Review, Status } from '../core/model';
export type Revision = 'base' | 'head' | 'delta';
export type Direction = 'in' | 'out' | 'both';
export type Preset = 'all' | 'consumers' | 'dependencies' | 'changes' | 'types' | 'components' | 'external';
export interface Entity {
    id: string;
    name: string;
    kind: NodeDelta['kind'] | 'directory' | 'root' | 'external-group';
    parentId?: string;
    file?: string;
    path: string;
    status: Status;
    node?: NodeDelta;
    children: string[];
    count: number;
    fileCount: number;
    base: boolean;
    head: boolean;
}
export interface AtlasData {
    schemaVersion: 2;
    title: string;
    review: Review;
    sourcePolicy: 'embedded' | 'omitted';
}
export interface QueryOptions {
    anchor?: string;
    revision: Revision;
    direction?: Direction;
    preset?: Preset;
    includeTests?: boolean;
    includeGenerated?: boolean;
    offset?: number;
    limit?: number;
}
export interface QueryPage {
    items: EdgeDelta[];
    total: number;
    occurrences: number;
    consumers: number;
    next?: number;
    groups: UsageGroup[];
}
export interface UsageGroup {
    id: string;
    name: string;
    relations: number;
    occurrences: number;
    consumers: number;
    edgeIds: string[];
}
export interface DisplayState {
    expanded: Set<string>;
    limits: Map<string, number>;
    selected?: string;
    inspected?: string[];
    focusEdge?: string;
    revealAll?: Set<string>;
    pins: Set<string>;
    budget?: number;
}
export interface VisualNode {
    id: string;
    parentId?: string;
    kind: Entity['kind'] | 'more';
    label: string;
    detail: string;
    status: Status;
    expanded: boolean;
    childIds: string[];
    hidden: number;
    internal: number;
    width: number;
    height: number;
    moreFor?: string;
}
export interface Bundle {
    id: string;
    source: string;
    target: string;
    memberIds: string[];
    depth: {
        min: number;
        max: number;
    };
}
export interface Projection {
    direction?: 'RIGHT' | 'DOWN';
    nodes: VisualNode[];
    roots: string[];
    bundles: Bundle[];
    omittedEntities: number;
    unrepresentedRelations: number;
    /** Layout only the investigation scope; all bundle evidence remains in the index/projection. */
    layoutBundleIds: string[];
    focusEdge?: string;
    key: string;
}
// @topic rect-geometry
export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}
// @topic elk-graph-layout
export interface LayoutResult {
    nodes: Record<string, Rect>;
    edgeLabels?: Record<string, Rect>;
    edges: Record<
        string,
        Array<{
            x: number;
            y: number;
        }>
    >;
    width: number;
    height: number;
}
