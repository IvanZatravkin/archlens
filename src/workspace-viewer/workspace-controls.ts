// @feature workspace-review-viewer

import { element as el } from '../atlas-viewer/dom';
import { LayoutService } from '../atlas-viewer/layout';
import { selectedEvents } from '../workspace/history';
import { projectWorkspace, projectionConservation } from '../workspace/projection';
import type { ReviewViewsData } from '../review/model';
import type { Inspect } from '../review-viewer/inspection';
import type { WorkspaceIndex } from '../workspace/index';
import {
    type ActivitySummary,
    type ProjectedNode,
    type RelationshipBundle,
    type WorkspaceProjection,
    type WorkspaceState,
} from '../workspace/model';
import { dependencyMatrix, type MatrixHandle } from './matrix';
import { hierarchyMap, type CrateFitTargets, type MapHandle } from './map';
import { changeView } from './change-view';
import { structuralComparison } from './comparison';
import { runtimeFlowView, type RuntimeFlowHandle } from './runtime-flow';

// @topic viewer-dom-inspection
export type WorkspaceFilterKey = 'tests' | 'generated' | 'changesOnly';

// @topic viewer-dom-inspection
export type WorkspaceShell = {
    root: HTMLElement;
    navigation: HTMLElement;
    stage: HTMLElement;
    detail: HTMLElement;
    footer: HTMLElement;
    searchResults: HTMLElement;
    viewButtons: Map<string, HTMLButtonElement>;
    search: HTMLInputElement;
    family: HTMLSelectElement;
    measure: HTMLSelectElement;
    layoutChoice: HTMLSelectElement;
    filterInputs: Record<WorkspaceFilterKey, HTMLInputElement>;
    guidebar: HTMLElement;
    historyControls: HTMLElement;
    back: HTMLButtonElement;
    forward: HTMLButtonElement;
    trail: HTMLElement;
    center: HTMLButtonElement;
};

// @topic viewer-dom-inspection
export function syncWorkspaceLayoutChoice(state: WorkspaceState, layoutChoice: HTMLSelectElement): void {
    const crates = state.filter.family === 'crates';
    layoutChoice.value = crates ? 'hierarchy' : (state.layout ?? 'cluster');
    layoutChoice.disabled = crates;
}

// @topic viewer-dom-inspection
export function choose(options: [string, string][], value: string, label: string): HTMLSelectElement {
    const select = el('select');
    select.setAttribute('aria-label', label);
    for (const [optionValue, text] of options) {
        const option = el('option', '', text);
        option.value = optionValue;
        select.append(option);
    }
    select.value = value;
    return select;
}

// @topic viewer-dom-inspection
export function renderWorkspaceStatus(
    footer: HTMLElement,
    root: HTMLElement,
    state: WorkspaceState,
    projection: WorkspaceProjection,
): ReturnType<typeof projectionConservation> {
    footer.replaceChildren();
    const stats = projectionConservation(projection);
    footer.append(
        el(
            'span',
            '',
            `Map/Matrix: ${projection.leaves.length} groups · ${projection.bundles.reduce((n, bundle) => n + bundle.edgeIds.length, 0)} between groups · ${projection.internal.reduce((n, bundle) => n + bundle.edgeIds.length, 0)} internal · ${projection.filteredRelations} filtered · ${projection.unknownEndpoints.length} unmapped (indexed relationships only)`,
        ),
    );
    const legend = el('span', 'ws-legend');
    legend.append(
        el('span', 'unchanged', '· retained'),
        el('span', 'added', '+ new'),
        el('span', 'removed', '− removed'),
    );
    footer.append(legend);
    if (!stats.valid || projection.unknownEndpoints.length)
        footer.append(el('strong', 'warning', `${projection.unknownEndpoints.length} unmapped endpoints`));
    root.dataset.projectionConserved = String(stats.valid);
    root.dataset.eligible = String(projection.eligibleRelations);
    root.dataset.visibleLeaves = String(projection.leaves.length);
    root.dataset.selected = JSON.stringify(state.selected ?? null);
    root.dataset.representation = state.view;
    return stats;
}

// @topic viewer-dom-inspection
export function workspaceDiagnostics(
    index: WorkspaceIndex,
    getState: () => WorkspaceState,
    getProjection: () => WorkspaceProjection,
    getMap: () => MapHandle | undefined,
    getRuntimeFlow: () => RuntimeFlowHandle | undefined,
    stats: ReturnType<typeof projectionConservation>,
): () => unknown {
    return () => {
        const state = getState();
        const projection = getProjection();
        return {
            state: structuredClone(state),
            projection: {
                nodes: projection.nodes.map((node) => ({
                    id: node.id,
                    entityId: node.entityId,
                    kind: node.kind,
                    parent: node.parent,
                    expanded: node.expanded,
                })),
                bundles: projection.bundles.map((bundle) => ({
                    id: bundle.id,
                    source: bundle.source,
                    target: bundle.target,
                    edgeIds: bundle.edgeIds,
                    metrics: bundle.metrics,
                })),
                internal: projection.internal.map((bundle) => ({ id: bundle.id, edgeIds: bundle.edgeIds })),
                ...stats,
            },
            geometry: getMap()?.geometry(),
            runtime: getRuntimeFlow()?.diagnostics(),
            history: {
                count: index.history?.events.length ?? 0,
                selected: selectedEvents(index.history, state).map((event) => event.id),
            },
        };
    };
}

type WorkspaceControllerOptions = {
    data: ReviewViewsData;
    index: WorkspaceIndex;
    structure: Parameters<typeof structuralComparison>[1];
    inspect: Inspect;
    onOpenFiles: (() => void) | undefined;
    shell: WorkspaceShell;
    layoutService: LayoutService;
    comparisonLayout: LayoutService;
    getState: () => WorkspaceState;
    setState: (state: WorkspaceState) => void;
    getProjection: () => WorkspaceProjection;
    setProjection: (projection: WorkspaceProjection) => void;
    setAllProjection: (projection: WorkspaceProjection) => void;
    layoutProjection: (state: WorkspaceState) => WorkspaceProjection;
    getMap: () => MapHandle | undefined;
    setMap: (map: MapHandle | undefined) => void;
    getMatrix: () => MatrixHandle | undefined;
    setMatrix: (matrix: MatrixHandle | undefined) => void;
    getChange: () => ReturnType<typeof changeView> | undefined;
    setChange: (change: ReturnType<typeof changeView> | undefined) => void;
    getRuntimeFlow: () => RuntimeFlowHandle | undefined;
    setRuntimeFlow: (flow: RuntimeFlowHandle | undefined) => void;
    getHeat: () => Map<string, ActivitySummary>;
    computeHeat: () => void;
    save: () => void;
    commit: (next: WorkspaceState, structure?: boolean, anchor?: string, revealId?: string) => void;
    selectEntity: (id: string) => void;
    selectNode: (node: ProjectedNode) => void;
    selectBundle: (bundle: Pick<RelationshipBundle, 'source' | 'target' | 'edgeIds'>) => void;
    expand: (node: ProjectedNode) => void;
    renderHistoryControls: () => void;
    renderGuidebar: () => void;
    renderDetail: () => void;
    renderTrail: () => void;
    crateFitTargets: (projection: WorkspaceProjection) => CrateFitTargets;
};

function updateQueries(options: WorkspaceControllerOptions): void {
    options.setProjection(projectWorkspace(options.index, options.getState()));
    options.computeHeat();
    options.getMap()?.update(options.getState(), options.getProjection(), options.getHeat());
    options.getMatrix()?.update(options.getState(), options.getProjection());
    options.renderGuidebar();
    options.renderDetail();
    options.renderTrail();
    renderStatus(options);
    renderComparison(options);
    renderRuntimeFlow(options);
}

function renderComparison(options: WorkspaceControllerOptions): void {
    const { comparisonLayout, shell } = options;
    comparisonLayout.cancel();
    const state = options.getState();
    const scroll = state.comparisonScroll ?? 0;
    shell.stage.querySelector('.ws-comparison')?.remove();
    shell.root.classList.toggle('ws-comparison-mode', state.view === 'comparison');
    if (state.view !== 'comparison') return;
    const draw = () => {
        const current = options.getState();
        if (!shell.root.isConnected || !shell.stage.clientWidth || current.view !== 'comparison') return;
        shell.stage.querySelector('.ws-comparison')?.remove();
        const comparison = structuralComparison(
            options.index,
            options.structure,
            current,
            (patch) => options.commit({ ...options.getState(), ...patch, comparisonCamera: undefined }),
            options.selectBundle,
            options.selectEntity,
            options.inspect,
            comparisonLayout,
            (x, y) => {
                options.getState().comparisonCamera = { x, y };
                options.save();
            },
            shell.stage.clientWidth,
        );
        comparison.addEventListener('comparison-layout', () => (shell.stage.scrollTop = scroll), { once: true });
        shell.stage.append(comparison);
        shell.stage.scrollTop = scroll;
    };
    if (shell.stage.clientWidth) draw();
    else requestAnimationFrame(draw);
}

function renderStatus(options: WorkspaceControllerOptions): void {
    const stats = renderWorkspaceStatus(
        options.shell.footer,
        options.shell.root,
        options.getState(),
        options.getProjection(),
    );
    (window as any).archlensWorkspaceDiagnostics = workspaceDiagnostics(
        options.index,
        options.getState,
        options.getProjection,
        options.getMap,
        options.getRuntimeFlow,
        stats,
    );
}

function makeMatrix(options: WorkspaceControllerOptions): void {
    if (!options.getMatrix()) {
        const matrix = dependencyMatrix(
            options.getProjection(),
            options.getState(),
            options.index,
            options.selectNode,
            options.selectBundle,
            options.expand,
            (x, y) => {
                options.getState().matrixCamera = { x, y };
                options.save();
            },
            (scopeId) => options.commit({ ...options.getState(), matrixScope: scopeId, matrixCamera: undefined }),
            () => {
                options.setState({ ...options.getState(), view: 'map' });
                options.save();
                updateView(options);
            },
        );
        options.setMatrix(matrix);
        options.shell.stage.append(matrix.host);
    }
}

function updateView(options: WorkspaceControllerOptions): void {
    const { shell } = options;
    syncWorkspaceLayoutChoice(options.getState(), shell.layoutChoice);
    for (const [view, button] of shell.viewButtons) {
        button.classList.toggle('active', options.getState().view === view);
        button.setAttribute('aria-pressed', String(options.getState().view === view));
    }
    if (options.getState().view === 'matrix') makeMatrix(options);
    const state = options.getState();
    const map = options.getMap();
    if (map) map.host.hidden = state.view !== 'map' && state.view !== 'activity';
    shell.root.classList.toggle('ws-change-mode', state.view === 'change');
    let change = options.getChange();
    if (state.view === 'change' && !change) {
        change = changeView(options.data, options.inspect, options.onOpenFiles);
        options.setChange(change);
        shell.stage.append(change.host);
    } else if (state.view !== 'change' && change) {
        change.dispose();
        change.host.remove();
        options.setChange(undefined);
    }
    const matrix = options.getMatrix();
    if (matrix) matrix.host.hidden = state.view !== 'matrix';
    options.renderHistoryControls();
    options.computeHeat();
    options.getMap()?.update(options.getState(), options.getProjection(), options.getHeat());
    options.getMatrix()?.update(options.getState());
    options.renderGuidebar();
    options.renderDetail();
    renderStatus(options);
    renderComparison(options);
    renderRuntimeFlow(options);
}

function renderRuntimeFlow(options: WorkspaceControllerOptions): void {
    const { shell, data } = options;
    const state = options.getState();
    shell.root.classList.toggle('ws-runtime-mode', state.view === 'runtime');
    shell.stage.querySelector('.ws-rf-empty')?.remove();
    const runtimeFlow = options.getRuntimeFlow();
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
        shell.stage.append(empty);
        return;
    }
    if (!runtimeFlow) {
        const flow = runtimeFlowView(
            data,
            data.runtime,
            state.runtimeOrigin,
            state.runtimeMode ?? 'table',
            (nextOrigin) => {
                if (options.getState().runtimeOrigin === nextOrigin) return;
                options.commit({ ...options.getState(), runtimeOrigin: nextOrigin });
            },
            (nextMode) => {
                if ((options.getState().runtimeMode ?? 'table') === nextMode) return;
                options.commit({ ...options.getState(), runtimeMode: nextMode });
            },
        );
        options.setRuntimeFlow(flow);
        shell.stage.append(flow.host);
    } else {
        if (!runtimeFlow.host.isConnected) shell.stage.append(runtimeFlow.host);
        runtimeFlow.host.hidden = false;
        runtimeFlow.update(state.runtimeOrigin, state.runtimeMode ?? 'table');
    }
}

function rebuild(options: WorkspaceControllerOptions, anchor?: string, revealId?: string): void {
    const { shell } = options;
    const oldMap = options.getMap();
    const previous = anchor ? oldMap?.geometry()[anchor] : undefined;
    const offset =
        previous && oldMap
            ? { x: previous.x - oldMap.host.scrollLeft, y: previous.y - oldMap.host.scrollTop }
            : undefined;
    const allProjection = options.layoutProjection(options.getState());
    options.setAllProjection(allProjection);
    options.setProjection(projectWorkspace(options.index, options.getState()));
    options.getMap()?.dispose();
    options.getMatrix()?.dispose();
    options.getChange()?.dispose();
    options.setChange(undefined);
    shell.stage.replaceChildren();
    options.setMatrix(undefined);
    const map = hierarchyMap(
        allProjection,
        options.getState(),
        options.layoutService,
        options.selectNode,
        options.selectBundle,
        options.expand,
        (x, y, scale) => {
            const state = options.getState();
            if (state.filter.family === 'crates') return;
            state.camera = { x, y, scale };
            options.save();
        },
        options.crateFitTargets(allProjection),
    );
    options.setMap(map);
    shell.stage.append(map.host);
    if (revealId) map.reveal(options.getProjection().representatives.get(revealId) ?? revealId);
    if (anchor && offset)
        map.host.addEventListener(
            'workspace-layout',
            () => {
                requestAnimationFrame(() => {
                    const currentMap = options.getMap();
                    const rectangle = currentMap?.geometry()[anchor];
                    if (rectangle && currentMap)
                        currentMap.host.scrollTo(
                            Math.max(0, rectangle.x - offset.x),
                            Math.max(0, rectangle.y - offset.y),
                        );
                });
            },
            { once: true },
        );
    updateView(options);
    options.renderTrail();
}

// @topic viewer-dom-inspection
export function createWorkspaceController(options: WorkspaceControllerOptions) {
    return {
        updateQueries: () => updateQueries(options),
        updateView: () => updateView(options),
        rebuild: (anchor?: string, revealId?: string) => rebuild(options, anchor, revealId),
    };
}
