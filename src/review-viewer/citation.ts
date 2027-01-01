// @feature workspace-review-viewer

import type { WorkspaceState as AppState } from './app';
import type { WorkspaceState } from '../workspace/model';
import type { InspectionTarget } from './inspection';
import type { ReviewViewsData } from '../review/model';
import { WorkspaceIndex } from '../workspace/index';
import { projectWorkspace } from '../workspace/projection';
import { CHANCE_CUTOFFS } from '../workspace/history';
import { structuralAreas, structureTopology } from '../workspace/guide';
import { modules, boundaries, usages } from '../review/queries';
import { runtimeDeltas } from '../execution/queries';

// @topic viewer-dom-inspection
export interface ReportIdentity {
    model: string;
    renderer: string;
}
// @topic viewer-dom-inspection
export interface Citation {
    schemaVersion: 1;
    identity: ReportIdentity;
    state: AppState;
    inspection?: InspectionTarget;
    membership: { entities: string[]; edges: string[] };
    inspectionScroll: number;
}
type Check = (value: unknown) => boolean;
type Shape<T> = { [K in keyof T]-?: Check };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text: Check = (v) => typeof v === 'string';
const bool: Check = (v) => typeof v === 'boolean';
const number: Check = (v) => typeof v === 'number' && Number.isFinite(v);
const natural: Check = (v) => Number.isSafeInteger(v) && Number(v) >= 0;
const offset: Check = (v) => number(v) && Number(v) >= 0;
const optional =
    (check: Check): Check =>
    (v) =>
        v === undefined || check(v);
const list =
    (check: Check): Check =>
    (v) =>
        Array.isArray(v) && v.every(check);
const one =
    (...values: unknown[]): Check =>
    (v) =>
        values.includes(v);
const object =
    (shape: Record<string, Check>): Check =>
    (v) =>
        record(v) &&
        Object.keys(v).every((key) => Object.hasOwn(shape, key)) &&
        Object.entries(shape).every(([key, check]) => check(Object.hasOwn(v, key) ? v[key] : undefined));
const point = object({ x: number, y: number });
const location = object({
    file: text,
    line: (v) => natural(v) && Number(v) > 0,
    endLine: (v) => natural(v) && Number(v) > 0,
    column: (v) => natural(v) && Number(v) > 0,
    endColumn: optional(natural),
    start: optional(natural),
    end: optional(natural),
});
const selection: Check = (v) =>
    record(v) &&
    (v.kind === 'node'
        ? object({ kind: one('node'), id: text })(v)
        : object({ kind: one('bundle'), source: text, target: text, edgeIds: list(text) })(v));
const hierarchyShape: Shape<WorkspaceState> = {
    expanded: list(text),
    limits: (v) => record(v) && Object.values(v).every(natural),
    selected: optional(selection),
    view: one('change', 'comparison', 'map', 'matrix', 'activity', 'runtime'),
    layout: optional(one('cluster', 'hierarchy')),
    guideCategory: optional(one('boundaries', 'contracts', 'areas', 'inputs')),
    guideCursor: optional(natural),
    comparisonArea: optional(text),
    comparisonOwner: optional(text),
    comparisonLevel: optional(one('files', 'declarations')),
    comparisonPage: optional(natural),
    comparisonScroll: optional(offset),
    comparisonCamera: optional(object({ x: offset, y: offset })),
    comparisonScope: optional(one('interval', 'area', 'owner')),
    comparisonContainer: optional(text),
    comparisonContext: optional(bool),
    measure: one('consumers', 'files', 'sites', 'surface'),
    filter: object({
        family: one('all', 'calls', 'types', 'imports', 'references', 'inheritance', 'jsx'),
        tests: bool,
        generated: bool,
        changesOnly: bool,
    }),
    query: text,
    activity: one('changesets', 'lines', 'relationships'),
    historyFrom: natural,
    historyTo: natural,
    includeBroad: bool,
    historyCutoff: optional(one(...CHANCE_CUTOFFS)),
    detail: one('interactions', 'members', 'flow', 'history'),
    camera: object({ x: number, y: number, scale: (v) => number(v) && Number(v) > 0 }),
    pins: list(text),
    matrixCamera: optional(point),
    matrixScope: optional(text),
    detailScroll: optional(offset),
    runtimeOrigin: (v) => v === undefined || v === null || text(v),
    runtimeMode: optional(one('table', 'flow', 'flow-minimap')),
};
const appShape: Shape<AppState> = {
    view: one('composition', 'function', 'files'),
    selectedFunction: optional(text),
    selectedFile: optional(text),
    selectedModule: optional(text),
    selectedBoundary: optional(text),
    fileCategory: one('all', 'code', 'markdown', 'json', 'text', 'binary'),
    fileQuery: text,
    filePage: natural,
    onlyChanged: bool,
    usageMode: one('calls', 'all'),
    usageScope: text,
    usageQuery: text,
    usagePage: natural,
    showEveryUsage: bool,
    functionQuery: text,
    functionsAll: bool,
    composeAll: bool,
    modulePage: natural,
    filePinned: bool,
    project: object({ query: text, kind: text, all: bool, list: bool, limit: natural }),
    hierarchyState: object(hierarchyShape),
};
const inspection: Check = (v) => {
    if (!record(v)) return false;
    const shape: Record<string, Check> =
        v.kind === 'file' || v.kind === 'folder'
            ? { path: text }
            : v.kind === 'edge'
              ? { id: text, revision: optional(one('base', 'head')), site: optional(natural) }
              : v.kind === 'decision-evidence'
                ? {
                      id: text,
                      label: text,
                      before: optional(location),
                      after: optional(location),
                      fullDeclaration: optional(bool),
                  }
                : v.kind === 'uses'
                  ? {
                        id: text,
                        module: optional(text),
                        direction: optional(one('in', 'out')),
                        mode: optional(one('calls', 'all')),
                        query: optional(text),
                        page: optional(natural),
                        all: optional(bool),
                        positions: optional(
                            (v) =>
                                record(v) &&
                                Object.values(v).every(object({ revision: one('base', 'head'), site: natural })),
                        ),
                    }
                  : { id: text };
    return (
        one(
            'file',
            'folder',
            'edge',
            'symbol',
            'change-node',
            'uses',
            'module',
            'boundary',
            'decision-evidence',
            'execution',
            'execution-route',
        )(v.kind) && object({ kind: text, ...shape })(v)
    );
};
const shape: Shape<Citation> = {
    schemaVersion: one(1),
    identity: object({ model: text, renderer: text }),
    state: object(appShape),
    inspection: optional(inspection),
    membership: object({ entities: list(text), edges: list(text) }),
    inspectionScroll: offset,
};
function requireCitation(value: unknown): asserts value is Citation {
    if (!object(shape)(value)) throw new Error('Invalid or unsupported citation format. Investigation unchanged.');
}
const sameSet = (a: string[], b: string[]) => {
    const right = [...b].sort();
    return a.length === b.length && [...a].sort().every((id, i) => id === right[i]);
};

// @topic viewer-dom-inspection
/** Resolve projection-relative selections to an explicit canonical witness before saving. */
export function citationMembership(index: WorkspaceIndex, state: WorkspaceState): Citation['membership'] {
    const p = projectWorkspace(index, state),
        s = state.selected;
    if (!s) return { entities: [], edges: [] };
    if (s.kind === 'bundle') {
        const area = structuralAreas(index).find((a) => a.id === state.comparisonArea);
        const scope =
            state.comparisonScope === 'area'
                ? (state.comparisonContainer ?? (area?.name === 'Repository root' ? '' : area?.name))
                : undefined;
        const ids = new Set([...index.nodes.keys(), ...p.nodes.map((n) => n.id)]);
        if (!ids.has(s.source) || !ids.has(s.target))
            for (const side of ['before', 'after'] as const)
                for (const n of structureTopology(index, side, state.filter, scope).nodes) ids.add(n.id);
        for (const id of [s.source, s.target]) if (!ids.has(id)) throw new Error(`Missing aggregate endpoint: ${id}`);
        const edges =
            s.edgeIds ??
            [...p.bundles, ...p.internal].find((b) => b.source === s.source && b.target === s.target)?.edgeIds;
        if (!edges) throw new Error('Selected relationship group is unavailable.');
        return {
            entities: [
                ...new Set(
                    edges.flatMap((id) => {
                        const e = index.edges.get(id);
                        if (!e) throw new Error(`Missing canonical relationship: ${id}`);
                        return [e.source, e.target];
                    }),
                ),
            ],
            edges: [...edges],
        };
    }
    if (index.nodes.has(s.id))
        return { entities: [s.id], edges: index.relationships(s.id, 'both', state.filter).map((e) => e.id) };
    const node = p.nodes.find((n) => n.id === s.id);
    if (!node) throw new Error(`Missing selected group: ${s.id}`);
    return {
        entities: [...node.represented],
        edges: [...index.edges.values()]
            .filter(
                (e) =>
                    index.accepts(e, state.filter) &&
                    (p.representatives.get(e.source) === s.id || p.representatives.get(e.target) === s.id),
            )
            .map((e) => e.id),
    };
}

// @topic [viewer-dom-inspection, schema-validation]
/** A well-formed citation saved from a page of this identity. Its references are checked by readCitation. */
export function requireIdentity(value: unknown, identity: ReportIdentity): asserts value is Citation {
    requireCitation(value);
    if (value.identity.model !== identity.model)
        throw new Error(
            'Different complete report/model identity. Open the exact saved report. Investigation unchanged.',
        );
    if (value.identity.renderer !== identity.renderer)
        throw new Error(
            'Different renderer identity. Reopen the citation in the page it was saved from: the standalone review.html and the page archlens-serve shows are built differently, as are pages from another ArchLens version. Investigation unchanged.',
        );
}

function requireInspectionReferences(
    t: InspectionTarget | undefined,
    data: ReviewViewsData,
    filePaths: Set<string>,
    sourceIds: Set<string>,
    procedureIds: Set<string>,
    sourceEntity: (id: string) => void,
    occurrence: (id: string, position: { revision?: 'base' | 'head'; site?: number }) => void,
): void {
    if (t) {
        if (t.kind === 'file') {
            if (!filePaths.has(t.path)) throw new Error('Inspected file is unavailable.');
        } else if (t.kind === 'folder') {
            if (
                t.path !== '.' &&
                t.path !== 'Repository root' &&
                !data.artifacts.some((a) => a.path === t.path || a.path.startsWith(t.path + '/'))
            )
                throw new Error('Inspected folder is unavailable.');
        } else if (t.kind === 'edge') {
            occurrence(t.id, t);
        } else if (t.kind === 'module') {
            if (!modules(data).some((m) => m.id === t.id)) throw new Error('Inspected module is unavailable.');
        } else if (t.kind === 'boundary') {
            if (!boundaries(data).some((b) => b.id === t.id)) throw new Error('Inspected boundary is unavailable.');
        } else if (t.kind === 'execution-route') {
            if (!data.execution || !runtimeDeltas(data.execution).some((m) => m.id === t.id))
                throw new Error('Cited execution route is unavailable.');
        } else if (t.kind === 'decision-evidence') {
            if (!sourceIds.has(t.id) && (t.fullDeclaration || !procedureIds.has(t.id)))
                throw new Error(`Missing inspected source entity: ${t.id}`);
        } else if (t.kind === 'execution') {
            if (t.id !== '*' && !sourceIds.has(t.id) && !procedureIds.has(t.id))
                throw new Error('Cited execution source is unavailable.');
        } else if (t.kind !== 'source-lines') sourceEntity(t.id);
        if (
            t.kind === 'uses' &&
            t.module !== undefined &&
            t.module !== 'all' &&
            !modules(data).some((m) => m.id === t.module)
        )
            throw new Error('Cited consumer module is unavailable.');
        if (t.kind === 'uses' && t.positions) {
            const members = new Set(t.direction === 'out' ? [] : usages(data, t.id, 'all').map((u) => u.edge.id));
            for (const [id, position] of Object.entries(t.positions)) {
                if (!members.has(id)) throw new Error(`Missing consumer-card relationship: ${id}`);
                occurrence(id, position);
            }
        }
        if (t.kind === 'decision-evidence' || t.kind === 'source-lines')
            for (const [side, loc] of [
                ['base', t.before],
                ['head', t.after],
            ] as const) {
                if (!loc) continue;
                const source = data.review.sources[side][loc.file];
                if (
                    (!Object.hasOwn(data.review.sources[side], loc.file) &&
                        !data.artifacts.some((a) => a[side === 'base' ? 'before' : 'after']?.path === loc.file)) ||
                    loc.endLine < loc.line ||
                    (source !== undefined && loc.endLine > source.split('\n').length) ||
                    (loc.start !== undefined &&
                        loc.end !== undefined &&
                        (loc.end < loc.start || (source !== undefined && loc.end > source.length)))
                )
                    throw new Error('Cited source position is unavailable.');
            }
    }
}

// @topic [viewer-dom-inspection, schema-validation]
/**
 * Validation is atomic: nothing is restored until identity, references and membership agree. A served page loads
 * the cited source first (ensureInspection), so source positions are checked against the text.
 */
export function readCitation(value: unknown, identity: ReportIdentity, data: ReviewViewsData): Citation {
    requireIdentity(value, identity);
    const index = new WorkspaceIndex(data),
        s = value.state,
        h = s.hierarchyState;
    const entity = (id: string) => {
        if (!index.nodes.has(id)) throw new Error(`Missing canonical entity: ${id}`);
    };
    const sourceIds = new Set(data.review.nodes.map((n) => n.id));
    const sourceEntity = (id: string) => {
        if (!sourceIds.has(id)) throw new Error(`Missing source entity: ${id}`);
    };
    const procedureIds = new Set(
        [...(data.execution?.base.procedures ?? []), ...(data.execution?.head.procedures ?? [])].map((p) => p.id),
    );
    const occurrence = (id: string, position: { revision?: 'base' | 'head'; site?: number }) => {
        const edge = index.edges.get(id);
        if (!edge) throw new Error(`Missing inspected relationship: ${id}`);
        if (!position.revision || position.site === undefined)
            throw new Error('Citation is missing its occurrence revision/site.');
        const side = position.revision === 'base' ? edge.before : edge.after;
        if (position.site >= Math.max(1, side?.evidence.length ?? 0))
            throw new Error('Cited occurrence is unavailable at this revision.');
    };
    for (const id of [...h.expanded, ...h.pins, ...Object.keys(h.limits), ...value.membership.entities]) entity(id);
    for (const id of value.membership.edges)
        if (!index.edges.has(id)) throw new Error(`Missing canonical relationship: ${id}`);
    const area = structuralAreas(index).find((a) => a.id === h.comparisonArea);
    if (h.comparisonArea !== undefined && !area) throw new Error('Cited source area is unavailable.');
    if (h.comparisonOwner !== undefined) {
        entity(h.comparisonOwner);
        if (h.comparisonScope === 'owner' && area) {
            const owner = index.nodes.get(h.comparisonOwner)!;
            const available =
                (h.comparisonLevel ?? 'files') === 'files'
                    ? area.fileIds.includes(owner.id)
                    : !!owner.node &&
                      !['file', 'package', 'unresolved'].includes(owner.kind) &&
                      area.fileIds.some((id) => index.within(owner.id, id));
            if (!available) throw new Error('Cited owner does not belong to this source scope/granularity.');
        }
    }
    const paths = new Set(data.artifacts.flatMap((a) => [a.path, ...(a.previousPath ? [a.previousPath] : [])]));
    const filePaths = new Set(data.artifacts.map((a) => a.path));
    const pathExists = (path: string) =>
        path === '.' || path === '' || [...paths].some((p) => p === path || p.startsWith(path + '/'));
    if (h.comparisonContainer !== undefined && !pathExists(h.comparisonContainer))
        throw new Error('Cited source container is unavailable.');
    if (h.historyFrom > h.historyTo || h.historyTo >= Math.max(1, data.history?.events.length ?? 0))
        throw new Error('Cited history interval is unavailable.');
    if (s.selectedFunction !== undefined) sourceEntity(s.selectedFunction);
    if (s.selectedFile !== undefined && !filePaths.has(s.selectedFile)) throw new Error('Cited file is unavailable.');
    if (s.selectedModule !== undefined && !modules(data).some((m) => m.id === s.selectedModule))
        throw new Error('Cited module is unavailable.');
    if (s.selectedBoundary !== undefined && !boundaries(data).some((b) => b.id === s.selectedBoundary))
        throw new Error('Cited boundary is unavailable.');
    const t = value.inspection;
    requireInspectionReferences(t, data, filePaths, sourceIds, procedureIds, sourceEntity, occurrence);
    const actual = citationMembership(index, h);
    if (!sameSet(actual.entities, value.membership.entities) || !sameSet(actual.edges, value.membership.edges))
        throw new Error('Canonical evidence membership differs from the citation. Investigation unchanged.');
    return structuredClone(value);
}
