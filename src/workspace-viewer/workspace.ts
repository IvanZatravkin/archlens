import { ensureFlow, hasFlow } from '../review-viewer/lazy';
import { element as el, button } from '../atlas-viewer/dom';
import { LayoutService } from '../atlas-viewer/layout';
import { WorkspaceIndex, ROOT } from '../workspace/index';
import { projectWorkspace, revealEntity, projectionConservation } from '../workspace/projection';
import {
    DEFAULT_CHANCE_CUTOFF,
    selectedEvents,
    selectedPaths,
    activityForPaths,
    intervalChurn,
} from '../workspace/history';
import {
    FAMILIES,
    type ActivitySummary,
    type HierarchyNode,
    type ProjectedNode,
    type RelationshipBundle,
    type WorkspaceProjection,
    type WorkspaceState,
} from '../workspace/model';
import type { EdgeDelta } from '../core/model';
import type { ReviewViewsData } from '../review/model';
import type { Inspect } from '../review-viewer/inspection';
import { flowReview } from '../review-viewer/flow-comparison';
import { signatureDelta } from '../review-viewer/signature';
import { executionStrip } from '../review-viewer/execution';
import { callable } from '../review/queries';
import { dependencyMatrix, type MatrixHandle } from './matrix';
import { hierarchyMap, manifestDirectory, sharedDirectoryPrefix, type CrateFitTargets, type MapHandle } from './map';
import { deltaText, mark, sideText } from './format';
import { gridEndpointLabel, isBusyModule } from '../workspace/grid';
import { buildGuide, structuralAreas, type GuideItem, type GuideCategory } from '../workspace/guide';
import { changeView } from './change-view';
import { structuralComparison } from './comparison';
import { coChangeList } from './co-change';
import { runtimeFlowView, type RuntimeFlowHandle } from './runtime-flow';

const ALL = { family: 'all' as const, tests: true, generated: true, changesOnly: false };
function choose(options: [string, string][], value: string, label: string, update: (v: string) => void) {
    const s = el('select');
    s.setAttribute('aria-label', label);
    for (const [value, text] of options) {
        const o = el('option', '', text);
        o.value = value;
        s.append(o);
    }
    s.value = value;
    s.onchange = () => update(s.value);
    return s;
}
function summaryText(n: HierarchyNode) {
    return [
        n.files ? `${n.files} files` : n.kind,
        n.changedFiles ? `${n.changedFiles} changed files` : '',
        n.changedDeclarations ? `${n.changedDeclarations} changed declarations` : '',
    ]
        .filter(Boolean)
        .join(' · ');
}

export function crateFitTargets(
    data: ReviewViewsData,
    index: WorkspaceIndex,
    projection: WorkspaceProjection,
): CrateFitTargets {
    const crates = [data.rust?.base, data.rust?.head].flatMap(
        (side) =>
            side?.crates.map((crate) => {
                const entity = index.byPath.get(crate.manifest);
                const path = (entity ? index.nodes.get(entity)?.path : undefined) ?? crate.manifest;
                const file = entity
                    ? projection.nodes.find((node) => node.entityId === entity && node.kind === 'file')
                    : undefined;
                return {
                    entity,
                    path,
                    file,
                    root: side.workspaces.some((workspace) => workspace.manifest === crate.manifest),
                };
            }) ?? [],
    );
    const directories = crates.map(({ path }) => manifestDirectory(path));
    const shared = sharedDirectoryPrefix(directories);
    const frame = shared
        ? projection.nodes.find((node) => node.kind === 'directory' && node.path === shared)?.id
        : undefined;
    const boxes = crates.flatMap(({ entity, path, file, root }) => {
        const crateDir = manifestDirectory(path);
        const directory =
            !root && crateDir
                ? projection.nodes.find((node) => node.kind === 'directory' && node.path === crateDir)
                : undefined;
        const representative = entity ? projection.representatives.get(entity) : undefined;
        const id = directory?.id ?? file?.id ?? representative;
        return id ? [id] : [];
    });
    return { frame, boxes: [...new Set(boxes)] };
}

/** Persistent main workspace. Source/flow are optional evidence, not navigation destinations. */
export function hierarchyWorkspace(
    data: ReviewViewsData,
    saved: WorkspaceState,
    inspect: Inspect,
    onState: (s: WorkspaceState) => void,
): HTMLElement {
    const index = new WorkspaceIndex(data);
    const structure = structuralAreas(index);
    let state = structuredClone(saved),
        p: WorkspaceProjection,
        allProjection: WorkspaceProjection;
    let map: MapHandle | undefined, matrix: MatrixHandle | undefined, runtimeFlow: RuntimeFlowHandle | undefined;
    let change: ReturnType<typeof changeView> | undefined;
    let heat = new Map<string, ActivitySummary>();
    const layoutService = new LayoutService();
    const comparisonLayout = new LayoutService();
    const guideCache = new Map<string, ReturnType<typeof buildGuide>>();
    const history: WorkspaceState[] = [structuredClone(state)];
    let historyAt = 0;
    const root = el('section', 'ws-workspace');
    root.id = 'project-view';
    const toolbar = el('div', 'ws-toolbar');
    const navigation = el('div', 'ws-trailbar'),
        content = el('div', 'ws-content'),
        stage = el('div', 'ws-stage-host'),
        detail = el('aside', 'ws-detail');
    detail.setAttribute('aria-label', 'Selected interactions');
    detail.onscroll = () => {
        state.detailScroll = detail.scrollTop;
        save();
    };
    const footer = el('div', 'ws-status');
    stage.onscroll = () => {
        if (state.view === 'comparison') {
            state.comparisonScroll = stage.scrollTop;
            save();
        }
    };
    footer.setAttribute('role', 'status');
    root.append(toolbar, navigation, content, footer);
    content.append(stage, detail);
    const searchResults = el('div', 'ws-search-results');
    searchResults.hidden = true;
    const representations = el('div', 'ws-representations');
    representations.setAttribute('role', 'group');
    representations.setAttribute('aria-label', 'Representations of the same hierarchy');
    const viewButtons = new Map<string, HTMLButtonElement>();
    for (const [value, label, suffix] of [
        ['change', 'Change', ' view'],
        ['comparison', 'Compare'],
        ['map', 'Map'],
        ['matrix', 'Matrix'],
        ['activity', 'Activity'],
        ['runtime', 'Runtime', ' flow'],
    ] as const) {
        const b = button(
            label,
            () => {
                state = { ...state, view: value };
                save();
                updateView();
            },
            'ws-view',
        );
        if (suffix) {
            b.append(el('span', 'ws-view-suffix', suffix));
            b.setAttribute('aria-label', label + suffix);
        }
        b.dataset.representation = value;
        viewButtons.set(value, b);
        representations.append(b);
    }
    const search = el('input');
    search.type = 'search';
    search.value = state.query;
    search.placeholder = 'Find file, type or function';
    search.setAttribute('aria-label', 'Search full hierarchy');
    const searchWrap = el('div', 'ws-search');
    searchWrap.append(search, searchResults);
    search.oninput = () => {
        state.query = search.value;
        save();
        renderSearch();
    };
    const family = choose(
        [['all', 'All links'], ...FAMILIES.map((f) => [f, f[0]!.toUpperCase() + f.slice(1)] as [string, string])],
        state.filter.family,
        'Relationship family',
        (value) => {
            // The map picks its nested or clustered layout from the family, so crossing Crates rebuilds it
            // even when the projection's node key is unchanged.
            const crossesCrates = (state.filter.family === 'crates') !== (value === 'crates');
            state.filter.family = value as typeof state.filter.family;
            syncLayoutChoice();
            save();
            if (crossesCrates || layoutProjection(state).key !== allProjection.key) rebuild();
            else updateQueries();
        },
    );
    const measure = choose(
        [
            ['consumers', 'Width: sources'],
            ['files', 'Width: files'],
            ['sites', 'Width: sites per kind'],
            ['surface', 'Width: target surface'],
        ],
        state.measure,
        'Connection strength measure',
        (value) => {
            state.measure = value as typeof state.measure;
            save();
            updateQueries();
        },
    );
    const layoutChoice = choose(
        [
            ['cluster', 'Clustered'],
            ['hierarchy', 'Hierarchy'],
        ],
        state.layout ?? 'cluster',
        'Map layout',
        (value) => {
            state.layout = value as typeof state.layout;
            state.camera = { x: 0, y: 0, scale: 1 };
            save();
            rebuild();
        },
    );
    function syncLayoutChoice() {
        const crates = state.filter.family === 'crates';
        layoutChoice.value = crates ? 'hierarchy' : (state.layout ?? 'cluster');
        layoutChoice.disabled = crates;
    }
    syncLayoutChoice();
    const filters = el('details', 'ws-filters');
    filters.append(el('summary', '', 'Filters'));
    const check = (text: string, key: 'tests' | 'generated' | 'changesOnly') => {
        const label = el('label'),
            input = el('input');
        input.type = 'checkbox';
        input.checked = state.filter[key];
        input.setAttribute('aria-label', text);
        input.onchange = () => {
            state.filter[key] = input.checked;
            save();
            updateQueries();
        };
        label.append(input, document.createTextNode(text));
        filters.append(label);
    };
    check('Include tests', 'tests');
    check('Include generated', 'generated');
    check('Changed relationships only', 'changesOnly');
    filters.append(layoutChoice, family, measure);
    filters.append(
        el(
            'small',
            'muted',
            'Tests/generated use analyzer tags; untagged paths are not a certified product population.',
        ),
    );
    toolbar.append(representations, searchWrap, filters);
    const guidebar = el('div', 'ws-guidebar');
    root.insertBefore(guidebar, content);
    const historyControls = el('div', 'ws-history-controls');
    historyControls.hidden = true;
    root.insertBefore(historyControls, content);
    const back = button('←', () => undo(-1), 'ws-mini');
    back.setAttribute('aria-label', 'Previous investigation');
    const forward = button('→', () => undo(1), 'ws-mini');
    forward.setAttribute('aria-label', 'Next investigation');
    const trail = el('nav', 'ws-breadcrumbs');
    trail.setAttribute('aria-label', 'Hierarchy location');
    navigation.append(back, forward, trail);
    const center = button(
        'Locate selection',
        () => {
            if (state.selected?.kind === 'node') {
                const rep = p.representatives.get(state.selected.id) ?? state.selected.id;
                map?.focus(rep);
            }
        },
        'text-button',
    );
    navigation.append(center);
    function save() {
        onState(structuredClone(state));
    }
    function commit(next: WorkspaceState, structure = false, anchor?: string, revealId?: string) {
        history[historyAt] = structuredClone(state);
        if (JSON.stringify(state.selected) !== JSON.stringify(next.selected)) {
            next.detailScroll = 0;
            next.matrixCamera = undefined;
        }
        state = next;
        history.splice(historyAt + 1);
        history.push(structuredClone(state));
        historyAt++;
        if (history.length > 64) {
            history.shift();
            historyAt--;
        }
        save();
        if (structure) rebuild(anchor, revealId);
        else {
            updateQueries();
            renderTrail();
            if (revealId) map?.reveal(p.representatives.get(revealId) ?? revealId);
        }
        updateHistoryButtons();
    }
    function undo(offset: number) {
        const at = historyAt + offset;
        if (at < 0 || at >= history.length) return;
        history[historyAt] = structuredClone(state);
        historyAt = at;
        state = structuredClone(history[at]!);
        save();
        search.value = state.query;
        family.value = state.filter.family;
        measure.value = state.measure;
        rebuild();
        updateHistoryButtons();
    }
    function updateHistoryButtons() {
        back.disabled = historyAt === 0;
        forward.disabled = historyAt === history.length - 1;
    }
    function selectedEdges(): EdgeDelta[] {
        if (!state.selected) return [];
        if (state.selected.kind === 'bundle') {
            const selection = state.selected;
            const ids =
                selection.edgeIds ??
                [...p.bundles, ...p.internal].find(
                    (b) => b.source === selection.source && b.target === selection.target,
                )?.edgeIds ??
                [];
            return ids
                .map((id) => index.edges.get(id))
                .filter((e): e is EdgeDelta => !!e)
                .filter((e) => index.accepts(e, state.filter));
        }
        const id = state.selected.id,
            node = index.nodes.get(id);
        if (node) return index.relationships(id, 'both', state.filter);
        return [...index.edges.values()].filter(
            (e) =>
                index.accepts(e, state.filter) &&
                (p.representatives.get(e.source) === id || p.representatives.get(e.target) === id),
        );
    }
    function selectNode(n: ProjectedNode) {
        const id = n.entityId ?? n.id;
        commit({ ...state, guideCursor: undefined, selected: { kind: 'node', id }, detail: 'interactions' });
    }
    function selectEntity(id: string) {
        const next = revealEntity(
            index,
            {
                ...state,
                view: state.view === 'change' ? 'map' : state.view,
                guideCursor: undefined,
                detail: 'interactions',
            },
            id,
        );
        const projected = layoutProjection(next);
        commit(next, projected.key !== allProjection.key, undefined, id);
    }
    function selectBundle(b: Pick<RelationshipBundle, 'source' | 'target' | 'edgeIds'>) {
        const endpoints = [b.source, b.target].filter((id) => index.nodes.has(id));
        const next = {
            ...state,
            pins: [...new Set([...state.pins, ...endpoints])],
            expanded: [...new Set([...state.expanded, ...endpoints.flatMap((id) => index.ancestors.get(id) ?? [])])],
            selected: { kind: 'bundle' as const, source: b.source, target: b.target, edgeIds: [...b.edgeIds] },
            detail: 'interactions' as const,
        };
        commit(next, layoutProjection(next).key !== allProjection.key);
        map?.focusPair(b.source, b.target);
    }
    function toggleExpandedScope(next: WorkspaceState, id: string) {
        if (next.expanded.includes(id)) {
            // Collapse descendants too. They remain in the index and can be restored with Back.
            next.expanded = next.expanded.filter((x) => !index.within(x, id));
            if (next.selected?.kind === 'node' && index.within(next.selected.id, id))
                next.selected = { kind: 'node', id };
            if (next.matrixScope && index.within(next.matrixScope, id)) next.matrixScope = undefined;
            return;
        }
        next.expanded.push(id);
        if (isBusyModule(index, id, next.filter)) {
            const childCount = index.nodes.get(id)?.children.length ?? 0;
            next.limits[id] = Math.max(next.limits[id] ?? 7, Math.min(80, childCount));
            next.view = 'matrix';
            next.matrixScope = id;
            next.matrixCamera = undefined;
        }
    }
    function expand(n: ProjectedNode) {
        const next = structuredClone(state);
        if (n.kind === 'remainder' && n.revealParent)
            next.limits[n.revealParent] = (next.limits[n.revealParent] ?? (n.revealParent === ROOT ? 10 : 7)) + 12;
        else toggleExpandedScope(next, n.entityId ?? n.id);
        commit(next, true, n.id);
    }
    function renderSearch() {
        searchResults.replaceChildren();
        searchResults.hidden = !state.query.trim();
        if (searchResults.hidden) return;
        const found = index.search(state.query, 0, 30);
        searchResults.append(el('small', 'muted', `${found.total} matches · full index`));
        for (const n of found.rows) {
            const b = button(
                '',
                () => {
                    searchResults.hidden = true;
                    selectEntity(n.id);
                    requestAnimationFrame(() => map?.focus(p.representatives.get(n.id) ?? n.id));
                },
                'ws-search-row',
            );
            b.dataset.searchResult = n.id;
            b.append(
                el('strong', '', `${mark(n.status)} ${n.node?.qualifiedName ?? n.name}`),
                el('small', 'filepath', n.path),
            );
            searchResults.append(b);
        }
        if (found.total > found.rows.length)
            searchResults.append(
                el('small', 'muted', 'First 30 matches. Refine the search to reach any indexed path or declaration.'),
            );
    }
    search.onfocus = renderSearch;
    root.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') searchResults.hidden = true;
    });
    function renderTrail() {
        trail.replaceChildren();
        trail.append(button('Project', () => commit({ ...state, selected: undefined }), 'crumb'));
        if (state.selected?.kind === 'node') {
            const n = index.nodes.get(state.selected.id);
            if (n)
                for (const id of [...(index.ancestors.get(n.id) ?? []), n.id].filter((x) => x !== ROOT)) {
                    const c = index.nodes.get(id)!;
                    const b = button(c.name, () => selectEntity(id), 'crumb');
                    b.title = c.path;
                    if (id === n.id) b.setAttribute('aria-current', 'location');
                    trail.append(b);
                }
        } else if (state.selected?.kind === 'bundle') {
            const label = (id: string) =>
                p.nodes.find((n) => n.id === id)?.path ||
                p.nodes.find((n) => n.id === id)?.label ||
                index.nodes.get(id)?.path ||
                index.nodes.get(id)?.name ||
                'Grouped members';
            trail.append(el('span', 'ws-current', label(state.selected.source) + ' → ' + label(state.selected.target)));
        }
        center.hidden = state.selected?.kind !== 'node';
        updateHistoryButtons();
    }
    function computeHeat() {
        const events = selectedEvents(index.history, state);
        heat = new Map();
        for (const n of allProjection.nodes) {
            const paths = new Set<string>();
            const ids = n.entityId ? [n.entityId] : n.represented;
            for (const id of ids) for (const path of selectedPaths(index, id)) paths.add(path);
            if (index.history) heat.set(n.id, activityForPaths(events, paths));
        }
    }
    function updateQueries() {
        p = projectWorkspace(index, state);
        computeHeat();
        map?.update(state, p, heat);
        matrix?.update(state, p);
        renderGuidebar();
        renderDetail();
        renderTrail();
        renderStatus();
        renderComparison();
        renderRuntimeFlow();
    }
    function renderComparison() {
        comparisonLayout.cancel();
        const scroll = state.comparisonScroll ?? 0;
        stage.querySelector('.ws-comparison')?.remove();
        root.classList.toggle('ws-comparison-mode', state.view === 'comparison');
        if (state.view !== 'comparison') return;
        const draw = () => {
            if (!root.isConnected || !stage.clientWidth || state.view !== 'comparison') return;
            stage.querySelector('.ws-comparison')?.remove();
            const comparison = structuralComparison(
                index,
                structure,
                state,
                (patch) => commit({ ...state, ...patch, comparisonCamera: undefined }),
                selectBundle,
                selectEntity,
                inspect,
                comparisonLayout,
                (x, y) => {
                    state.comparisonCamera = { x, y };
                    save();
                },
                stage.clientWidth,
            );
            comparison.addEventListener(
                'comparison-layout',
                () => {
                    stage.scrollTop = scroll;
                },
                { once: true },
            );
            stage.append(comparison);
            stage.scrollTop = scroll;
        };
        if (stage.clientWidth) draw();
        else requestAnimationFrame(draw);
    }
    function renderStatus() {
        footer.replaceChildren();
        const stats = projectionConservation(p);
        footer.append(
            el(
                'span',
                '',
                `Map/Matrix: ${p.leaves.length} groups · ${p.bundles.reduce((n, b) => n + b.edgeIds.length, 0)} between groups · ${p.internal.reduce((n, b) => n + b.edgeIds.length, 0)} internal · ${p.filteredRelations} filtered · ${p.unknownEndpoints.length} unmapped (indexed relationships only)`,
            ),
        );
        const legend = el('span', 'ws-legend');
        legend.append(
            el('span', 'unchanged', '· retained'),
            el('span', 'added', '+ new'),
            el('span', 'removed', '− removed'),
        );
        footer.append(legend);
        if (!stats.valid || p.unknownEndpoints.length)
            footer.append(el('strong', 'warning', `${p.unknownEndpoints.length} unmapped endpoints`));
        root.dataset.projectionConserved = String(stats.valid);
        root.dataset.eligible = String(p.eligibleRelations);
        root.dataset.visibleLeaves = String(p.leaves.length);
        root.dataset.selected = JSON.stringify(state.selected ?? null);
        root.dataset.representation = state.view;
        (window as any).archlensWorkspaceDiagnostics = () => ({
            state: structuredClone(state),
            projection: {
                nodes: p.nodes.map((n) => ({
                    id: n.id,
                    entityId: n.entityId,
                    kind: n.kind,
                    parent: n.parent,
                    expanded: n.expanded,
                })),
                bundles: p.bundles.map((b) => ({
                    id: b.id,
                    source: b.source,
                    target: b.target,
                    edgeIds: b.edgeIds,
                    metrics: b.metrics,
                })),
                internal: p.internal.map((b) => ({ id: b.id, edgeIds: b.edgeIds })),
                ...stats,
            },
            geometry: map?.geometry(),
            runtime: runtimeFlow?.diagnostics(),
            history: {
                count: index.history?.events.length ?? 0,
                selected: selectedEvents(index.history, state).map((e) => e.id),
            },
        });
    }
    function makeMatrix() {
        if (!matrix) {
            matrix = dependencyMatrix(
                p,
                state,
                index,
                selectNode,
                selectBundle,
                expand,
                (x, y) => {
                    state.matrixCamera = { x, y };
                    save();
                },
                (scopeId) => commit({ ...state, matrixScope: scopeId, matrixCamera: undefined }),
                () => {
                    state = { ...state, view: 'map' };
                    save();
                    updateView();
                },
            );
            stage.append(matrix.host);
        }
    }
    function updateView() {
        syncLayoutChoice();
        for (const [v, b] of viewButtons) {
            b.classList.toggle('active', state.view === v);
            b.setAttribute('aria-pressed', String(state.view === v));
        }
        if (state.view === 'matrix') makeMatrix();
        if (map) map.host.hidden = state.view !== 'map' && state.view !== 'activity';
        root.classList.toggle('ws-change-mode', state.view === 'change');
        if (state.view === 'change' && !change) {
            change = changeView(data, inspect);
            stage.append(change.host);
        } else if (state.view !== 'change' && change) {
            change.dispose();
            change.host.remove();
            change = undefined;
        }
        if (matrix) matrix.host.hidden = state.view !== 'matrix';
        renderHistoryControls();
        computeHeat();
        map?.update(state, p, heat);
        matrix?.update(state);
        renderGuidebar();
        renderDetail();
        renderStatus();
        renderComparison();
        renderRuntimeFlow();
    }
    function renderRuntimeFlow() {
        root.classList.toggle('ws-runtime-mode', state.view === 'runtime');
        stage.querySelector('.ws-rf-empty')?.remove();
        if (runtimeFlow) runtimeFlow.host.hidden = state.view !== 'runtime';
        if (state.view !== 'runtime') return;
        if (!data.runtime) {
            const empty = el('div', 'ws-rf-empty');
            empty.append(
                el('h2', '', 'Runtime flow'),
                el(
                    'p',
                    'muted',
                    'No runtime profile loaded in this report. Run archlens-review with --inputs runtime.json to inspect runtime routes and self time.',
                ),
            );
            stage.append(empty);
            return;
        }
        if (!runtimeFlow) {
            runtimeFlow = runtimeFlowView(
                data,
                data.runtime,
                state.runtimeOrigin,
                state.runtimeMode ?? 'table',
                (nextOrigin) => {
                    if (state.runtimeOrigin === nextOrigin) return;
                    commit({ ...state, runtimeOrigin: nextOrigin });
                },
                (nextMode) => {
                    if ((state.runtimeMode ?? 'table') === nextMode) return;
                    commit({ ...state, runtimeMode: nextMode });
                },
            );
            stage.append(runtimeFlow.host);
        } else {
            if (!runtimeFlow.host.isConnected) stage.append(runtimeFlow.host);
            runtimeFlow.host.hidden = false;
            runtimeFlow.update(state.runtimeOrigin, state.runtimeMode ?? 'table');
        }
    }
    /** The layout carries every relationship; only the Crates family changes which nodes it shows. */
    function layoutProjection(s: WorkspaceState) {
        return projectWorkspace(index, { ...s, filter: ALL }, undefined, s.filter.family);
    }
    function rebuild(anchor?: string, revealId?: string) {
        const previous = anchor ? map?.geometry()[anchor] : undefined;
        const offset =
            previous && map ? { x: previous.x - map.host.scrollLeft, y: previous.y - map.host.scrollTop } : undefined;
        allProjection = layoutProjection(state);
        p = projectWorkspace(index, state);
        map?.dispose();
        matrix?.dispose();
        change?.dispose();
        change = undefined;
        stage.replaceChildren();
        matrix = undefined;
        map = hierarchyMap(
            allProjection,
            state,
            layoutService,
            selectNode,
            selectBundle,
            expand,
            (x, y, scale) => {
                if (state.filter.family === 'crates') return;
                state.camera = { x, y, scale };
                save();
            },
            crateFitTargets(data, index, allProjection),
        );
        stage.append(map.host);
        if (revealId) map.reveal(p.representatives.get(revealId) ?? revealId);
        if (anchor && offset)
            map.host.addEventListener(
                'workspace-layout',
                () => {
                    requestAnimationFrame(() => {
                        const r = map?.geometry()[anchor];
                        if (r && map) map.host.scrollTo(Math.max(0, r.x - offset.x), Math.max(0, r.y - offset.y));
                    });
                },
                { once: true },
            );
        updateView();
        renderTrail();
    }
    function renderHistoryControls() {
        historyControls.hidden = state.view !== 'activity';
        historyControls.replaceChildren();
        if (state.view !== 'activity') return;
        if (!index.history) {
            historyControls.append(
                el('span', 'muted', 'No history indexed. Use --history; source endpoint changes remain in Map.'),
            );
            return;
        }
        const events = index.history.events;
        historyControls.append(
            el('span', 'small', `${selectedEvents(index.history, state).length}/${events.length} first-parent commits`),
        );
        const items: [string, string][] = events.map((e, i) => [
            String(i),
            `${i + 1}. ${e.committedAt.slice(0, 10)} ${e.subject.slice(0, 38)}`,
        ]);
        const from = choose(items, String(state.historyFrom), 'Activity range start', (v) => {
            state.historyFrom = Number(v);
            state.historyTo = Math.max(state.historyFrom, state.historyTo);
            save();
            updateQueries();
            renderHistoryControls();
        });
        const to = choose(items, String(state.historyTo), 'Activity range end', (v) => {
            state.historyTo = Number(v);
            state.historyFrom = Math.min(state.historyFrom, state.historyTo);
            save();
            updateQueries();
            renderHistoryControls();
        });
        from.title = 'Activity starts here. Net comparison endpoints do not change.';
        to.title = 'Activity ends here. Net comparison endpoints do not change.';
        const metric = choose(
            [
                ['changesets', 'Heat: commits'],
                ['lines', 'Heat: line churn'],
                ['relationships', 'Heat: relationship changes'],
            ],
            state.activity,
            'Activity measure',
            (v) => {
                state.activity = v as typeof state.activity;
                save();
                updateQueries();
            },
        );
        historyControls.append(from, to, metric);
        const label = el('label', 'small'),
            broad = el('input');
        broad.type = 'checkbox';
        broad.checked = state.includeBroad;
        broad.setAttribute('aria-label', 'Include broad commits');
        broad.onchange = () => {
            state.includeBroad = broad.checked;
            save();
            updateQueries();
            renderHistoryControls();
        };
        label.append(broad, document.createTextNode(`Include broad commits (≥${index.history.broadThreshold} files)`));
        historyControls.append(label);
        if (!index.history.structuralComplete)
            historyControls.append(
                el('span', 'warning small', 'File activity only; intermediate relationships not indexed.'),
            );
    }
    function selectedNode(): HierarchyNode | undefined {
        return state.selected?.kind === 'node' ? index.nodes.get(state.selected.id) : undefined;
    }
    function itemButton(id: string, small = false) {
        const n = index.nodes.get(id);
        const b = button(
            n?.node?.qualifiedName ?? n?.name ?? id,
            () => selectEntity(id),
            small ? 'text-button' : 'ws-member',
        );
        b.dataset.memberEntity = id;
        return b;
    }
    function renderDetail() {
        const scroll = state.detailScroll ?? 0;
        detail.replaceChildren();
        const n = selectedNode();
        const es = selectedEdges();
        if (!state.selected) {
            renderOverview();
            detail.scrollTop = scroll;
            return;
        }
        const heading = el('div', 'ws-detail-head');
        const clear = button('×', () => commit({ ...state, selected: undefined }), 'ws-mini');
        clear.setAttribute('aria-label', 'Clear selection');
        const title =
            n?.node?.qualifiedName ??
            n?.path ??
            (state.selected.kind === 'bundle' ? 'Connection surface' : 'Grouped members');
        heading.append(el('h2', '', title || 'Project'), clear);
        detail.append(heading);
        if (n) {
            detail.append(el('div', 'small muted', summaryText(n)));
            if (state.detail !== 'flow' && n.node && !['file', 'package', 'unresolved'].includes(n.kind))
                detail.append(signatureDelta(data, n.node, inspect));
            if (n.node && n.kind !== 'unresolved' && n.kind !== 'package') {
                if (n.node.typeOnly || ['interface', 'type'].includes(n.kind))
                    detail.append(el('span', 'small muted', 'Type-only · consumers below'));
                else {
                    const runtime = executionStrip(data, n.node.id, inspect);
                    if (runtime) detail.append(runtime);
                }
            }
        }
        if (n?.children.length) {
            const expanded = state.expanded.includes(n.id);
            detail.append(
                button(
                    expanded ? 'Collapse this scope' : 'Expand this scope',
                    () => {
                        const next = structuredClone(state);
                        toggleExpandedScope(next, n.id);
                        commit(next, true, undefined, n.id);
                    },
                    'text-button',
                ),
            );
        }
        if (n?.kind === 'unresolved') {
            detail.append(el('div', 'warning small', n.node?.signature ?? 'Source unavailable'));
            for (const target of n.node?.importCandidates ?? []) detail.append(el('code', 'filepath', target));
        }
        if (state.selected?.kind === 'bundle') {
            const ends = el('div', 'ws-pair');
            for (const id of [state.selected.source, state.selected.target]) {
                const endpoint = p.nodes.find((x) => x.id === id) ?? index.nodes.get(id);
                ends.append(
                    el(
                        'code',
                        '',
                        endpoint?.path ||
                            ('label' in (endpoint ?? {}) ? (endpoint as ProjectedNode).label : undefined) ||
                            gridEndpointLabel(id) ||
                            id,
                    ),
                );
            }
            detail.append(ends);
        }
        if (es.length) {
            const m = index.metrics(es),
                metrics = el('div', 'ws-metrics');
            metrics.append(
                el('strong', '', deltaText(m)),
                el('span', '', sideText(m.after.relations ? m.after : m.before)),
            );
            for (const [kind, counts] of Object.entries(m.families))
                metrics.append(el('small', '', `${kind}: ${counts!.before.sites} → ${counts!.after.sites} sites`));
            for (const [label, side] of [
                ['Before', m.before],
                ['After', m.after],
            ] as const)
                metrics.append(
                    el(
                        'small',
                        'ws-test-contribution',
                        `${label} relationships by consumer tag: ${side.testTagged} test-tagged · ${side.untagged} untagged · ${side.tagUnknown} tag unknown`,
                    ),
                );
            metrics.append(
                el(
                    'small',
                    'muted',
                    'Observed source tags per relationship; untagged is not certified product. Inspect any member below.',
                ),
            );
            detail.append(metrics);
            if (m.newDirectRoutes)
                detail.append(
                    el(
                        'div',
                        'ws-novel',
                        `${m.newDirectRoutes} new direct file route${m.newDirectRoutes === 1 ? '' : 's'}`,
                    ),
                );
            if (m.configuredViolations)
                detail.append(el('div', 'warning', `${m.configuredViolations} configured boundary violations`));
        }
        const tabs = el('div', 'ws-detail-tabs');
        for (const [value, label] of [
            ['interactions', 'Interactions'],
            ['members', 'Members'],
            ['flow', 'Flow'],
            ['history', 'History'],
        ] as const) {
            if (
                value === 'members' &&
                !n?.children.length &&
                !p.nodes.find((x) => x.id === (state.selected?.kind === 'node' ? state.selected.id : ''))?.represented
                    .length
            )
                continue;
            if (value === 'flow' && (!n?.node || !callable(n.node))) continue;
            const b = button(
                label,
                () => {
                    state.detail = value;
                    state.detailScroll = 0;
                    save();
                    renderDetail();
                },
                state.detail === value ? 'active' : '',
            );
            b.dataset.detailTab = value;
            tabs.append(b);
        }
        detail.append(tabs);
        if (state.detail === 'flow' && n?.node && callable(n.node)) {
            if (!hasFlow(data, n.node.id)) {
                const loading = el('p', 'muted', 'Loading local flow evidence…');
                detail.append(loading);
                void ensureFlow(data, n.node.id)
                    .then(() => {
                        if (state.selected?.kind === 'node' && state.selected.id === n.id && state.detail === 'flow')
                            renderDetail();
                    })
                    .catch((error) => {
                        loading.textContent = String(error);
                    });
                return;
            }
            detail.append(signatureDelta(data, n.node, inspect));
            const flow = flowReview(data, n.node.id, inspect);
            detail.append(
                flow ??
                    el('div', 'muted', 'No indexed local control-flow change. Interactions may still have changed.'),
            );
        } else if (state.detail === 'history' || state.view === 'activity') renderHistory(n);
        else if (state.detail === 'members') renderMembers(n);
        else renderInteractions(n, es);
        const sources = el('div', 'ws-source-actions');
        if (n?.node && n.kind !== 'file' && n.kind !== 'package' && n.kind !== 'unresolved')
            sources.append(
                button(
                    'Source',
                    () =>
                        inspect({
                            kind: 'decision-evidence',
                            id: n.node!.id,
                            label: 'Declaration',
                            fullDeclaration: true,
                        }),
                    'text-button',
                ),
            );
        if (n?.kind === 'file' || (n?.node?.file && n.kind !== 'package' && n.kind !== 'unresolved'))
            sources.append(button('File diff', () => inspect({ kind: 'file', path: n!.path }), 'text-button'));
        detail.append(sources);
        detail.scrollTop = scroll;
    }
    function renderMembers(n?: HierarchyNode) {
        const grouped = p.nodes.find((x) => state.selected?.kind === 'node' && x.id === state.selected.id);
        const members = n?.children ?? grouped?.represented ?? [];
        const search = el('input');
        search.type = 'search';
        search.placeholder = 'Filter members';
        search.setAttribute('aria-label', 'Filter selected members');
        const rows = el('div', 'ws-member-list');
        let count = 30;
        const more = button(
            'More members',
            () => {
                count += 50;
                draw();
            },
            'text-button',
        );
        const draw = () => {
            rows.replaceChildren();
            const found = members.filter((id) => {
                const node = index.nodes.get(id)!;
                return (node.name + ' ' + node.path).toLowerCase().includes(search.value.toLowerCase());
            });
            for (const id of found.slice(0, count)) {
                const node = index.nodes.get(id)!,
                    row = el('div', 'ws-member-row');
                row.append(el('span', node.status, mark(node.status)), itemButton(id), el('small', 'muted', node.kind));
                rows.append(row);
            }
            more.hidden = found.length <= count;
        };
        search.oninput = () => {
            count = 30;
            draw();
        };
        detail.append(search, rows, more);
        draw();
    }
    function renderInteractions(n: HierarchyNode | undefined, edges: EdgeDelta[]) {
        if (n?.children.length) {
            const preview = el('div', 'ws-members-preview');
            for (const id of [...n.children]
                .sort(
                    (a, b) =>
                        Number(index.nodes.get(a)!.status === 'unchanged') -
                        Number(index.nodes.get(b)!.status === 'unchanged'),
                )
                .slice(0, 8))
                preview.append(itemButton(id, true));
            if (n.children.length > 8)
                preview.append(
                    button(
                        `${n.children.length} members`,
                        () => {
                            state.detail = 'members';
                            save();
                            renderDetail();
                        },
                        'text-button',
                    ),
                );
            detail.append(preview);
        }
        const search = el('input');
        search.type = 'search';
        search.placeholder = 'Filter interactions';
        search.setAttribute('aria-label', 'Search selected interactions');
        const list = el('div', 'ws-interactions');
        let count = 20;
        const more = button(
            'More interactions',
            () => {
                count += 30;
                draw();
            },
            'text-button',
        );
        const ordered = [...edges].sort(
            (a, b) =>
                Number(a.status === 'unchanged') - Number(b.status === 'unchanged') ||
                Number(a.status === 'modified') - Number(b.status === 'modified') ||
                a.id.localeCompare(b.id),
        );
        const draw = () => {
            list.replaceChildren();
            const q = search.value.toLowerCase();
            const matches = ordered.filter((e) =>
                `${index.nodes.get(e.source)?.node?.qualifiedName} ${index.file(e.source)} ${index.nodes.get(e.target)?.node?.qualifiedName} ${index.file(e.target)} ${e.kind}`
                    .toLowerCase()
                    .includes(q),
            );
            for (const e of matches.slice(0, count)) {
                const row = el('div', 'ws-interaction ' + e.status);
                row.dataset.relationship = e.id;
                const crate = index.rust.get(e.id);
                const line = el('div', 'ws-interaction-route');
                line.append(
                    el('span', 'ws-delta', mark(e.status)),
                    itemButton(crate ? (index.nodes.get(e.source)?.parent ?? e.source) : e.source, true),
                    el('span', 'muted', '→'),
                    itemButton(crate ? (index.nodes.get(e.target)?.parent ?? e.target) : e.target, true),
                );
                row.append(line);
                const from = index.nodes.get(e.source)!,
                    to = index.nodes.get(e.target)!;
                const counts = e.changes
                    ? `${e.changes.beforeSites} → ${e.changes.afterSites}`
                    : String(e.evidence.length);
                const metadata = el(
                    'div',
                    'small muted',
                    crate
                        ? `${e.kind} · ${crate.from} → ${crate.to} · ${crate.dependencyKind}${crate.platform ? ' · ' + crate.platform : ''}${crate.features ? ' · optional: ' + (crate.features.join(', ') || 'no feature') : ''}`
                        : `${e.kind} · ${counts} sites${n ? (index.within(e.source, n.id) && index.within(e.target, n.id) ? ' · internal' : index.within(e.target, n.id) ? ' · incoming' : ' · outgoing') : ''}`,
                );
                row.append(metadata, el('div', 'ws-interaction-paths', `${from?.path ?? '?'} → ${to?.path ?? '?'}`));
                if (!crate)
                    row.append(
                        el(
                            'small',
                            'ws-consumer-tags',
                            (['before', 'after'] as const)
                                .filter((side) => e[side])
                                .map((side) => {
                                    const tag = from?.node?.[side]?.test;
                                    return `${side}: ${tag === true ? 'test-tagged' : tag === false ? 'untagged' : 'tag unknown'}`;
                                })
                                .join(' · '),
                        ),
                    );
                const code = crate
                    ? button(
                          'Cargo.toml line',
                          () =>
                              inspect({
                                  kind: 'source-lines',
                                  label: `Cargo.toml · ${crate.from} → ${crate.to} (${crate.dependencyKind})`,
                                  before: e.before?.evidence[0],
                                  after: e.after?.evidence[0],
                              }),
                          'ws-evidence-button',
                      )
                    : button('Call / use', () => inspect({ kind: 'edge', id: e.id }), 'ws-evidence-button');
                code.setAttribute(
                    'aria-label',
                    crate
                        ? `Open Cargo.toml line of ${crate.from} depending on ${crate.to}`
                        : `Inspect evidence for ${from?.name} to ${to?.name}`,
                );
                row.append(code);
                const identity = el('details', 'ws-evidence-identity');
                identity.append(
                    el('summary', 'small muted', 'Canonical relationship ID'),
                    el('code', 'filepath', e.id),
                );
                row.append(identity);
                list.append(row);
            }
            more.hidden = matches.length <= count;
            if (!matches.length)
                list.append(
                    el(
                        'p',
                        'muted',
                        edges.length
                            ? 'No matching interactions.'
                            : 'No indexed interaction in this scope. Missing or unresolved source can hide consumers.',
                    ),
                );
        };
        search.oninput = () => {
            count = 20;
            draw();
        };
        detail.append(search, list, more);
        draw();
    }
    function guideItems() {
        const key = [state.filter.family, state.filter.tests, state.filter.generated].join('|');
        let guide = guideCache.get(key);
        if (!guide) {
            guide = buildGuide(index, state.filter);
            guideCache.set(key, guide);
        }
        const category = (state.guideCategory ?? 'boundaries') as GuideCategory;
        return { guide, category, items: guide.items.filter((i) => i.category === category) };
    }
    function activateGuide(item: GuideItem, position: number) {
        const next = structuredClone(state);
        next.guideCursor = position;
        next.guideCategory = item.category;
        next.detail = 'interactions';
        next.pins = [...new Set([...next.pins, ...item.entityIds])];
        for (const id of item.entityIds)
            next.expanded = [...new Set([...next.expanded, ...(index.ancestors.get(id) ?? [])])];
        next.selected = item.selection;
        const projection = layoutProjection(next);
        commit(next, projection.key !== allProjection.key);
        const focus = () => {
            if (item.selection.kind === 'bundle')
                map?.focusPair(
                    p.representatives.get(item.selection.source) ?? item.selection.source,
                    p.representatives.get(item.selection.target) ?? item.selection.target,
                );
            else map?.reveal(p.representatives.get(item.selection.id) ?? item.selection.id);
        };
        if (map?.host.dataset.ready === 'true') focus();
        else map?.host.addEventListener('workspace-layout', focus, { once: true });
    }
    function renderGuidebar() {
        guidebar.replaceChildren();
        if (state.view === 'change') return;
        const { guide, category, items } = guideItems();
        const choices = choose(
            [
                ['boundaries', `Connections (${guide.counts.boundaries})`],
                ['contracts', `Contracts (${guide.counts.contracts})`],
                ['areas', `Changed areas (${guide.counts.areas})`],
                ['inputs', `Missing inputs (${guide.counts.inputs})`],
            ],
            category,
            'Review entry points',
            (v) => {
                commit({ ...state, guideCategory: v, guideCursor: undefined, selected: undefined });
            },
        );
        const show = button('Change guide', () => commit({ ...state, selected: undefined }), 'ws-guide-home');
        const prev = button(
            '‹',
            () => {
                const pos = Math.max(0, (state.guideCursor ?? 1) - 1);
                if (items[pos]) activateGuide(items[pos]!, pos);
            },
            'ws-mini',
        );
        prev.setAttribute('aria-label', 'Previous review group');
        prev.disabled = state.guideCursor === undefined || state.guideCursor === 0;
        const next = button(
            '›',
            () => {
                const pos = (state.guideCursor ?? -1) + 1;
                if (items[pos]) activateGuide(items[pos]!, pos);
            },
            'ws-mini',
        );
        next.setAttribute('aria-label', 'Next review group');
        next.disabled = !items.length || (state.guideCursor ?? -1) >= items.length - 1;
        const position = el(
            'span',
            'small muted',
            state.guideCursor === undefined ? `${items.length} groups` : `${state.guideCursor + 1} / ${items.length}`,
        );
        guidebar.append(show, choices, prev, position, next);
    }
    function renderOverview() {
        const { guide, category, items } = guideItems();
        detail.append(
            el('h2', '', 'Review changes'),
            el(
                'div',
                'small muted',
                `${guide.changedFiles} changed files · ${items.length} ${category === 'inputs' ? 'input gaps' : 'review groups'}`,
            ),
        );
        const labels = {
            boundaries: 'Cross-module interaction changes',
            contracts: 'New, removed or edited contracts',
            areas: 'Change footprint by module',
            inputs: 'Missing input is not an external dependency',
        };
        detail.append(el('h3', '', labels[category]));
        const list = el('div', 'ws-boundary-list ws-guide-list');
        let limit = 16;
        const more = button(
            'More review groups',
            () => {
                limit += 24;
                draw();
            },
            'text-button',
        );
        const draw = () => {
            list.replaceChildren();
            items.slice(0, limit).forEach((item, i) => {
                const row = button('', () => activateGuide(item, i), 'ws-boundary ws-guide-item');
                row.dataset.guideId = item.id;
                if (item.selection.kind === 'bundle')
                    row.dataset.connection = JSON.stringify([item.selection.source, item.selection.target]);
                row.append(el('strong', '', item.title), el('span', '', item.facts));
                list.append(row);
            });
            more.hidden = items.length <= limit;
            if (!items.length)
                list.append(
                    el(
                        'p',
                        'muted',
                        'No indexed changes in this category. Other categories and all files remain available.',
                    ),
                );
        };
        detail.append(list, more);
        draw();
        const changed = [...index.nodes.values()].filter((n) => n.kind === 'file' && n.status !== 'unchanged');
        const files = el('details', 'ws-overview-files');
        files.append(el('summary', '', `All ${changed.length} changed files`));
        const search = el('input');
        search.type = 'search';
        search.placeholder = 'Find changed file';
        search.setAttribute('aria-label', 'Find changed file in overview');
        const rows = el('div');
        const render = () => {
            rows.replaceChildren();
            const matches = changed.filter((n) => n.path.toLowerCase().includes(search.value.toLowerCase()));
            for (const n of matches.slice(0, 60)) {
                const b = button(`${mark(n.status)} ${n.path}`, () => selectEntity(n.id), 'ws-changed-file');
                b.dataset.changedFile = n.path;
                rows.append(b);
            }
            if (matches.length > 60)
                rows.append(
                    el('small', 'muted', `${matches.length} matches; refine search or use Files for paged inventory.`),
                );
        };
        search.oninput = render;
        render();
        files.append(search, rows);
        detail.append(files);
        if (state.view === 'activity') renderHistory();
    }
    function renderHistory(n?: HierarchyNode) {
        if (!index.history) {
            detail.append(
                el(
                    'p',
                    'muted',
                    'History not indexed for this report. Generate with --history to distinguish activity from net changes.',
                ),
            );
            return;
        }
        const events = selectedEvents(index.history, state),
            paths = n ? selectedPaths(index, n.id) : new Set(index.byPath.keys());
        const summary = activityForPaths(events, paths);
        detail.append(
            el('div', 'ws-history-summary', `${summary.events} commits · +${summary.added} −${summary.removed} lines`),
        );
        if (n?.node && n.kind !== 'file')
            detail.append(
                el('small', 'muted', 'Activity for the containing file, not an inferred function-edit count.'),
            );
        if (n && events.length) {
            const list = coChangeList(
                index,
                events,
                paths,
                {
                    capture: data.title,
                    graph: data.review.head.revision ?? 'unknown',
                    window: {
                        first: index.history.events[state.historyFrom]!.id,
                        last: index.history.events[state.historyTo]!.id,
                        commits: events.length,
                        broadIncluded: state.includeBroad,
                    },
                    selection: n.path || n.name,
                    cutoff: state.historyCutoff ?? DEFAULT_CHANCE_CUTOFF,
                },
                (cutoff) => {
                    state.historyCutoff = cutoff;
                    save();
                },
                selectEntity,
            );
            if (list) detail.append(list);
        }
        const churn = intervalChurn(events).filter(
            (r) => paths.has(r.relation.source.file) || paths.has(r.relation.target.file),
        );
        if (churn.length) {
            const disclosure = el('details', 'ws-churn');
            disclosure.open = true;
            disclosure.append(el('summary', '', `${churn.length} relationships added and removed during interval`));
            const rows = el('div', 'ws-churn-rows');
            let shown = 30;
            const more = button(
                'More interval relationships',
                () => {
                    shown += 30;
                    draw();
                },
                'text-button',
            );
            const draw = () => {
                rows.replaceChildren();
                for (const r of churn.slice(0, shown)) {
                    const row = el('div', 'ws-transient');
                    row.dataset.transient = r.key;
                    row.append(
                        el('strong', '', `${r.relation.source.name} → ${r.relation.target.name}`),
                        el(
                            'small',
                            'muted',
                            `${r.relation.kind} · +${r.addedIn.length} −${r.removedIn.length} · ${r.relation.source.file}`,
                        ),
                    );
                    const ev = el('details');
                    ev.append(el('summary', '', 'Commits & locations'));
                    for (const id of r.events) {
                        const e = events.find((e) => e.id === id)!;
                        ev.append(el('div', 'small', `${e.id.slice(0, 8)} ${e.subject}`));
                    }
                    const locations = [...(r.relation.evidence.before ?? []), ...(r.relation.evidence.after ?? [])];
                    for (const l of locations) ev.append(el('div', 'filepath', `${l.file}:${l.line}`));
                    row.append(ev);
                    rows.append(row);
                }
                more.hidden = shown >= churn.length;
            };
            draw();
            disclosure.append(rows, more);
            detail.append(disclosure);
        }
        const list = el('div', 'ws-history-events');
        let limit = 24;
        const matched = events.filter((e) => e.files.some((f) => paths.has(f.path)));
        const more = button(
            'More commits',
            () => {
                limit += 40;
                draw();
            },
            'text-button',
        );
        const draw = () => {
            list.replaceChildren();
            for (const e of matched.slice(0, limit)) {
                const row = el('details', 'ws-history-event');
                row.dataset.event = e.id;
                row.append(
                    el('summary', '', `${e.id.slice(0, 8)} ${e.subject}${e.broad ? ' · broad' : ''}`),
                    el('div', 'small muted', e.committedAt),
                );
                for (const f of e.files) {
                    const file = el('div', 'ws-history-file');
                    const id = index.byPath.get(f.path);
                    file.append(
                        id ? button(f.path, () => selectEntity(id), 'text-button') : el('span', '', f.path),
                        el('span', 'small', f.added === null ? 'binary' : `+${f.added} −${f.removed}`),
                    );
                    if (f.recordedPath) file.title = `Recorded at this commit as ${f.recordedPath}`;
                    row.append(file);
                }
                list.append(row);
            }
            more.hidden = matched.length <= limit;
        };
        draw();
        detail.append(list, more);
    }
    rebuild();
    renderSearch();
    updateHistoryButtons();
    save();
    return root;
}
