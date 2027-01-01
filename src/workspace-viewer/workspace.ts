// @feature workspace-review-viewer

import { LayoutService } from '../atlas-viewer/layout';
import { WorkspaceIndex } from '../workspace/index';
import {
    type ActivitySummary,
    type ProjectedNode,
    type RelationshipBundle,
    type WorkspaceProjection,
    type WorkspaceState,
} from '../workspace/model';
import type { ReviewViewsData } from '../review/model';
import type { Inspect } from '../review-viewer/inspection';
import { manifestDirectory, sharedDirectoryPrefix, type CrateFitTargets, type MapHandle } from './map';
import { type MatrixHandle } from './matrix';
import { changeView } from './change-view';
import type { RuntimeFlowHandle } from './runtime-flow';
import { buildGuide, structuralAreas } from '../workspace/guide';
import { selectedEdges, workspaceLayoutProjection, createWorkspaceSelectionActions } from './workspace-selection';
import { createWorkspaceController, syncWorkspaceLayoutChoice } from './workspace-controls';
import { createWorkspaceShell, bindWorkspaceInputs } from './workspace-interactions';
import { createWorkspaceHistory, createWorkspaceTimeline } from './workspace-history';
import { createWorkspaceDetail } from './workspace-detail';
import { createWorkspaceOverview, workspaceHeat } from './workspace-overview';

// @topic rect-geometry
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

type WorkspaceRuntime = {
    state: WorkspaceState;
    projection: WorkspaceProjection | undefined;
    allProjection: WorkspaceProjection | undefined;
    map: MapHandle | undefined;
    matrix: MatrixHandle | undefined;
    change: ReturnType<typeof changeView> | undefined;
    runtimeFlow: RuntimeFlowHandle | undefined;
    heat: Map<string, ActivitySummary>;
};

type WorkspaceControllerCallbacks = Pick<
    Parameters<typeof createWorkspaceController>[0],
    | 'computeHeat'
    | 'save'
    | 'commit'
    | 'selectEntity'
    | 'selectNode'
    | 'selectBundle'
    | 'expand'
    | 'renderHistoryControls'
    | 'renderGuidebar'
    | 'renderDetail'
    | 'renderTrail'
>;

function createWorkspaceControllerFor(
    data: ReviewViewsData,
    index: WorkspaceIndex,
    structure: ReturnType<typeof structuralAreas>,
    inspect: Inspect,
    onOpenFiles: (() => void) | undefined,
    shell: ReturnType<typeof createWorkspaceShell>,
    layoutService: LayoutService,
    comparisonLayout: LayoutService,
    runtime: WorkspaceRuntime,
    callbacks: WorkspaceControllerCallbacks,
) {
    return createWorkspaceController({
        data,
        index,
        structure,
        inspect,
        onOpenFiles,
        shell,
        layoutService,
        comparisonLayout,
        getState: () => runtime.state,
        setState: (next) => (runtime.state = next),
        getProjection: () => runtime.projection!,
        setProjection: (next) => (runtime.projection = next),
        setAllProjection: (next) => (runtime.allProjection = next),
        layoutProjection: (state) => workspaceLayoutProjection(index, state),
        getMap: () => runtime.map,
        setMap: (next) => (runtime.map = next),
        getMatrix: () => runtime.matrix,
        setMatrix: (next) => (runtime.matrix = next),
        getChange: () => runtime.change,
        setChange: (next) => (runtime.change = next),
        getRuntimeFlow: () => runtime.runtimeFlow,
        setRuntimeFlow: (next) => (runtime.runtimeFlow = next),
        getHeat: () => runtime.heat,
        ...callbacks,
        crateFitTargets: (projection) => crateFitTargets(data, index, projection),
    });
}

function createWorkspaceTimelineFor(
    runtime: WorkspaceRuntime,
    shell: ReturnType<typeof createWorkspaceShell>,
    callbacks: Pick<
        Parameters<typeof createWorkspaceTimeline>[1],
        'save' | 'rebuild' | 'updateQueries' | 'renderTrail' | 'reveal'
    >,
) {
    return createWorkspaceTimeline(runtime.state, {
        getState: () => runtime.state,
        setState: (next) => (runtime.state = next),
        ...callbacks,
        search: shell.search,
        family: shell.family,
        measure: shell.measure,
        back: shell.back,
        forward: shell.forward,
    });
}

type WorkspaceViewCallbacks = {
    getState: () => WorkspaceState;
    commit: (next: WorkspaceState, structure?: boolean, anchor?: string, revealId?: string) => void;
    save: () => void;
    updateQueries: () => void;
    updateHistoryButtons: () => void;
    selectEntity: (id: string) => void;
};

function createWorkspaceViewsFor(
    shell: ReturnType<typeof createWorkspaceShell>,
    index: WorkspaceIndex,
    data: ReviewViewsData,
    inspect: Inspect,
    guideCache: Map<string, ReturnType<typeof buildGuide>>,
    runtime: WorkspaceRuntime,
    callbacks: WorkspaceViewCallbacks,
) {
    const history = createWorkspaceHistory({
        detail: shell.detail,
        historyControls: shell.historyControls,
        index,
        data,
        getState: callbacks.getState,
        save: callbacks.save,
        updateQueries: callbacks.updateQueries,
        selectEntity: callbacks.selectEntity,
    });
    const overview = createWorkspaceOverview({
        detail: shell.detail,
        guidebar: shell.guidebar,
        search: shell.search,
        searchResults: shell.searchResults,
        trail: shell.trail,
        center: shell.center,
        index,
        guideCache,
        getState: callbacks.getState,
        getProjection: () => runtime.projection!,
        getAllProjection: () => runtime.allProjection!,
        getMap: () => runtime.map,
        layoutProjection: (state) => workspaceLayoutProjection(index, state),
        commit: callbacks.commit,
        updateHistoryButtons: callbacks.updateHistoryButtons,
        selectEntity: callbacks.selectEntity,
        renderHistory: history.renderHistory,
    });
    const renderDetail = createWorkspaceDetail({
        detail: shell.detail,
        data,
        inspect,
        index,
        getState: callbacks.getState,
        getProjection: () => runtime.projection!,
        selectedEdges: () => selectedEdges(index, runtime.projection!, runtime.state),
        commit: callbacks.commit,
        save: callbacks.save,
        selectEntity: callbacks.selectEntity,
        renderOverview: overview.renderOverview,
        renderHistory: history.renderHistory,
    });
    return { ...history, ...overview, renderDetail };
}

function bindWorkspaceControls(
    shell: ReturnType<typeof createWorkspaceShell>,
    index: WorkspaceIndex,
    runtime: WorkspaceRuntime,
    callbacks: {
        save: () => void;
        renderSearch: () => void;
        updateView: () => void;
        rebuild: () => void;
        updateQueries: () => void;
        undo: (offset: number) => void;
    },
): void {
    bindWorkspaceInputs(shell, {
        getState: () => runtime.state,
        setState: (next) => (runtime.state = next),
        ...callbacks,
        layoutProjection: (state) => workspaceLayoutProjection(index, state),
        allProjectionKey: () => runtime.allProjection!.key,
        getProjection: () => runtime.projection!,
        focus: (id) => runtime.map?.focus(id),
    });
}

function connectWorkspace(
    data: ReviewViewsData,
    index: WorkspaceIndex,
    structure: ReturnType<typeof structuralAreas>,
    inspect: Inspect,
    onOpenFiles: (() => void) | undefined,
    shell: ReturnType<typeof createWorkspaceShell>,
    runtime: WorkspaceRuntime,
    layoutService: LayoutService,
    comparisonLayout: LayoutService,
    guideCache: Map<string, ReturnType<typeof buildGuide>>,
    save: () => void,
): { rebuild: () => void; renderSearch: () => void; updateHistoryButtons: () => void } {
    const commit = (next: WorkspaceState, structure = false, anchor?: string, revealId?: string) =>
        timeline.commit(next, structure, anchor, revealId);
    const undo = (offset: number) => timeline.undo(offset);
    const updateHistoryButtons = () => timeline.updateHistoryButtons();
    const selectEntity = (id: string) => selections.selectEntity(id);
    const selectBundle = (bundle: Pick<RelationshipBundle, 'source' | 'target' | 'edgeIds'>) =>
        selections.selectBundle(bundle);
    const expand = (node: ProjectedNode) => selections.expand(node);
    const selectNode = (node: ProjectedNode) => selections.selectNode(node);
    const computeHeat = () => {
        runtime.heat = workspaceHeat(index, runtime.state, runtime.allProjection!);
    };
    const updateQueries = () => controller.updateQueries();
    const rebuild = (anchor?: string, revealId?: string) => controller.rebuild(anchor, revealId);
    const updateView = () => controller.updateView();
    const controller = createWorkspaceControllerFor(
        data,
        index,
        structure,
        inspect,
        onOpenFiles,
        shell,
        layoutService,
        comparisonLayout,
        runtime,
        {
            computeHeat,
            save,
            commit,
            selectEntity,
            selectNode,
            selectBundle,
            expand,
            renderHistoryControls: () => views.renderHistoryControls(),
            renderGuidebar: () => views.renderGuidebar(),
            renderDetail: () => views.renderDetail(),
            renderTrail: () => views.renderTrail(),
        },
    );
    const timeline = createWorkspaceTimelineFor(runtime, shell, {
        save,
        rebuild,
        updateQueries,
        renderTrail: () => views.renderTrail(),
        reveal: (id) => runtime.map?.reveal(runtime.projection!.representatives.get(id) ?? id),
    });
    const selections = createWorkspaceSelectionActions(
        index,
        () => runtime.state,
        () => runtime.allProjection!,
        commit,
        (source, target) => runtime.map?.focusPair(source, target),
    );
    const views = createWorkspaceViewsFor(shell, index, data, inspect, guideCache, runtime, {
        getState: () => runtime.state,
        commit,
        save,
        updateQueries,
        updateHistoryButtons,
        selectEntity,
    });
    bindWorkspaceControls(shell, index, runtime, {
        save,
        renderSearch: views.renderSearch,
        updateView,
        rebuild,
        updateQueries,
        undo,
    });
    return { rebuild, renderSearch: views.renderSearch, updateHistoryButtons };
}

// @topic viewer-dom-inspection
/** Persistent main workspace. Source/flow are optional evidence, not navigation destinations. */
export function hierarchyWorkspace(
    data: ReviewViewsData,
    saved: WorkspaceState,
    inspect: Inspect,
    onState: (s: WorkspaceState) => void,
    onOpenFiles?: () => void,
): HTMLElement {
    const index = new WorkspaceIndex(data);
    const structure = structuralAreas(index);
    const runtime: WorkspaceRuntime = {
        state: structuredClone(saved),
        projection: undefined,
        allProjection: undefined,
        map: undefined,
        matrix: undefined,
        change: undefined,
        runtimeFlow: undefined,
        heat: new Map<string, ActivitySummary>(),
    };
    const layoutService = new LayoutService();
    const comparisonLayout = new LayoutService();
    const guideCache = new Map<string, ReturnType<typeof buildGuide>>();
    const shell = createWorkspaceShell(runtime.state);
    const { root, stage, detail, layoutChoice } = shell;
    function save() {
        onState(structuredClone(runtime.state));
    }
    detail.onscroll = () => {
        runtime.state.detailScroll = detail.scrollTop;
        save();
    };
    stage.onscroll = () => {
        if (runtime.state.view === 'comparison') {
            runtime.state.comparisonScroll = stage.scrollTop;
            save();
        }
    };
    syncWorkspaceLayoutChoice(runtime.state, layoutChoice);
    const workspace = connectWorkspace(
        data,
        index,
        structure,
        inspect,
        onOpenFiles,
        shell,
        runtime,
        layoutService,
        comparisonLayout,
        guideCache,
        save,
    );
    workspace.rebuild();
    workspace.renderSearch();
    workspace.updateHistoryButtons();
    save();
    return root;
}
