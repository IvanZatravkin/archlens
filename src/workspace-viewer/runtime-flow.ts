// @feature workspace-review-viewer

import { element as el } from '../atlas-viewer/dom';
import type { ReviewViewsData } from '../review/model';
import type { RuntimeFacts, RuntimeFilePairFact, RuntimeLandingFact, RuntimeRouteFact } from '../runtime/model';
import { buildMinimapTree, type MinimapTree, type TreemapNode } from './treemap';
import { buildFixedMinimap, MINIMAP_BOUNDS, renderOriginMinimapOverlay } from './runtime-minimap';
import { createOriginFlowRenderer } from './runtime-origin';
import { computeThresholds, fmtMs, svgEl, FLOW_H, FLOW_W, type HeatThresholds } from './runtime-marks';
import { createRuntimeTip, nodeTip, routeTip, type RuntimeTip } from './runtime-tips';
import {
    renderLegend,
    renderOverviewList,
    renderOverviewMinimapOverlay,
    type RuntimeViewMode,
    type RuntimeHeaderElements,
    createRuntimeHeader,
} from './runtime-overview';
import { buildModuleImports, renderSortedTable } from './runtime-table';

export type { RuntimeViewMode } from './runtime-overview';

const MM_W = 540;
const MM_H = 680;
const OUT_MAX = 8;
const IN_MAX = 6;
const OVERVIEW_MAX = 14;

// @topic [viewer-dom-inspection, source-map-runtime]
export interface RuntimeFlowHandle {
    host: HTMLElement;
    update(origin: string | null | undefined, mode: RuntimeViewMode): void;
    diagnostics(): {
        origin: string | null;
        mode: RuntimeViewMode;
        routeCount: number;
        shownRoutes: number;
        minimapRects: { path: string; x: number; y: number; width: number; height: number }[];
        hottestFolder: { path: string; selfMs: number } | null;
        hottestRoute: { callerFolder: string; calleeFolder: string; unionMs: number } | null;
        scalePxPerMs: number | null;
    };
    dispose(): void;
}

interface RuntimeFlowState {
    currentOrigin: string | null;
    currentMode: RuntimeViewMode;
    hoveredOverviewRoute: RuntimeRouteFact | null;
    showHeat: boolean;
    showUnusedImports: boolean;
    lastScalePxPerMs: number | null;
    lastShownRoutes: number;
}

type RuntimeFlowChrome = RuntimeHeaderElements & RuntimeBodyElements;

interface RuntimeFlowRenderContext {
    state: RuntimeFlowState;
    chrome: RuntimeFlowChrome;
    host: HTMLElement;
    routes: readonly RuntimeRouteFact[];
    measuredRoutes: readonly RuntimeRouteFact[];
    omittedRoutes: readonly RuntimeRouteFact[];
    minimap: MinimapTree;
    thresholds: HeatThresholds;
    folderSelfMap: ReadonlyMap<string, number>;
    moduleImports: ReadonlySet<string>;
    folderShareMap: ReadonlyMap<string, number>;
    maxModuleSelfMs: number;
    showTip: RuntimeTip;
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string;
    onOriginChange: (origin: string | null) => void;
    renderOriginFlowSvg: (
        origin: string,
        outRoutes: readonly RuntimeRouteFact[],
        inRoutes: readonly RuntimeRouteFact[],
        hiddenCount: number,
        hasOutRoutes: boolean,
        hasInRoutes: boolean,
    ) => void;
}

interface RuntimeBodyElements {
    body: HTMLDivElement;
    leftHost: HTMLDivElement;
    flowSvg: SVGSVGElement;
    flowLayer: SVGGElement;
    mmWrap: HTMLDivElement;
    minimapBase: SVGGElement;
    minimapOverlay: SVGGElement;
    tip: HTMLDivElement;
}

function createRuntimeBody(): RuntimeBodyElements {
    const body = el('div', 'ws-rf-body');
    const leftHost = el('div', 'ws-rf-left-host');
    const flowSvg = svgEl('svg', {
        class: 'ws-rf-svg ws-rf-flow-svg',
        viewBox: `0 0 ${FLOW_W} ${FLOW_H}`,
        role: 'img',
        'aria-label': 'Runtime flow diagram',
    });
    const flowLayer = svgEl('g', { class: 'ws-rf-left' }, flowSvg);

    const mmWrap = el('div', 'ws-rf-mm-wrap');
    const minimapSvg = svgEl('svg', {
        class: 'ws-rf-svg ws-rf-mm-svg',
        viewBox: `0 0 ${MM_W} ${MM_H}`,
        role: 'img',
        'aria-label': 'Whole project minimap',
    });
    const minimapBase = svgEl('g', { class: 'ws-rf-minimap-base' }, minimapSvg);
    const minimapOverlay = svgEl('g', { class: 'ws-rf-minimap-overlay' }, minimapSvg);
    mmWrap.append(minimapSvg);

    const tip = el('div', 'ws-rf-tip');
    tip.hidden = true;
    body.append(leftHost, mmWrap, tip);
    return { body, leftHost, flowSvg, flowLayer, mmWrap, minimapBase, minimapOverlay, tip };
}

function previewOverviewRoute(
    context: RuntimeFlowRenderContext,
    route: RuntimeRouteFact,
    topRoutes: readonly RuntimeRouteFact[],
): void {
    context.state.hoveredOverviewRoute = route;
    if (context.state.currentMode === 'flow-minimap') {
        renderOverviewMinimapOverlay(
            context.chrome.minimapOverlay,
            context.minimap,
            topRoutes,
            context.state.hoveredOverviewRoute,
            context.thresholds,
        );
    }
}

function clearOverviewPreview(context: RuntimeFlowRenderContext, topRoutes: readonly RuntimeRouteFact[]): void {
    context.state.hoveredOverviewRoute = null;
    if (context.state.currentMode === 'flow-minimap') {
        renderOverviewMinimapOverlay(
            context.chrome.minimapOverlay,
            context.minimap,
            topRoutes,
            context.state.hoveredOverviewRoute,
            context.thresholds,
        );
    }
}

function renderRuntimeView(context: RuntimeFlowRenderContext): void {
    const { state, chrome } = context;
    chrome.tip.hidden = true;
    for (const [m, b] of chrome.modeButtons) {
        b.classList.toggle('active', m === state.currentMode);
        b.setAttribute('aria-pressed', String(m === state.currentMode));
    }
    context.host.dataset.runtimeMode = state.currentMode;
    chrome.body.classList.toggle('ws-rf-with-mm', state.currentMode === 'flow-minimap');
    chrome.mmWrap.hidden = state.currentMode !== 'flow-minimap';
    chrome.heatLabel.hidden = state.currentMode !== 'table';
    chrome.impLabel.hidden = state.currentMode !== 'table';
    chrome.overviewBtn.hidden = state.currentOrigin === null;
    chrome.originSelect.value = state.currentOrigin ?? '@overview';

    state.lastScalePxPerMs = null;

    if (!state.currentOrigin) {
        const topRoutes = context.routes.slice(0, OVERVIEW_MAX);
        state.lastShownRoutes = topRoutes.length;
        const hottest = topRoutes[0];
        chrome.titleEl.textContent = hottest
            ? `Overview: hottest path is ${hottest.callerFolder} → ${hottest.calleeFolder} (${fmtMs(hottest.unionMs)})`
            : 'Overview: top runtime routes';
        renderLegend(chrome.legendEl, context.thresholds, false, state.currentMode);
        renderOverviewList(
            topRoutes,
            context.omittedRoutes,
            chrome.leftHost,
            context.onOriginChange,
            context.showTip,
            context.thresholds,
            context.routeTip,
            (route, routes) => previewOverviewRoute(context, route, routes),
            (routes) => clearOverviewPreview(context, routes),
        );
        if (state.currentMode === 'flow-minimap') {
            renderOverviewMinimapOverlay(
                chrome.minimapOverlay,
                context.minimap,
                topRoutes,
                state.hoveredOverviewRoute,
                context.thresholds,
            );
        }
        return;
    }

    const allOut = context.measuredRoutes.filter((r) => r.callerFolder === state.currentOrigin);
    const allIn = context.measuredRoutes.filter((r) => r.calleeFolder === state.currentOrigin);
    const visibleOut = context.routes.filter((r) => r.callerFolder === state.currentOrigin);
    const visibleIn = context.routes.filter((r) => r.calleeFolder === state.currentOrigin);
    renderLegend(chrome.legendEl, context.thresholds, true, state.currentMode);

    if (state.currentMode === 'table') {
        state.lastShownRoutes = visibleOut.length + visibleIn.length;
        chrome.titleEl.textContent = `Who ${state.currentOrigin} sends time to, and who sends it time`;
        renderSortedTable(
            state.currentOrigin,
            visibleOut,
            visibleIn,
            context.measuredRoutes,
            context.omittedRoutes,
            context.moduleImports,
            state.showHeat,
            state.showUnusedImports,
            context.folderSelfMap,
            context.folderShareMap,
            context.maxModuleSelfMs,
            context.thresholds,
            context.onOriginChange,
            context.showTip,
            context.routeTip,
            chrome.leftHost,
        );
        return;
    }

    const outs = visibleOut.slice(0, OUT_MAX);
    const ins = visibleIn.slice(0, IN_MAX);
    state.lastShownRoutes = outs.length + ins.length;
    const hiddenCount = Math.max(0, allOut.length - outs.length) + Math.max(0, allIn.length - ins.length);
    const outWord = allOut.length
        ? `calls ${allOut.length} module${allOut.length === 1 ? '' : 's'}`
        : 'calls no other module';
    const inWord = allIn.length ? `${allIn.length} caller${allIn.length === 1 ? '' : 's'} into it` : 'no callers';
    chrome.titleEl.textContent = `Start: ${state.currentOrigin} — ${outWord}; ${inWord}${hiddenCount ? ` (${hiddenCount} smaller omitted)` : ''}.`;

    context.renderOriginFlowSvg(
        state.currentOrigin,
        outs,
        ins,
        hiddenCount,
        visibleOut.length > 0,
        visibleIn.length > 0,
    );
    if (state.currentMode === 'flow-minimap') {
        renderOriginMinimapOverlay(
            chrome.minimapOverlay,
            context.minimap,
            state.currentOrigin,
            outs,
            ins,
            context.thresholds,
        );
    }
}

function runtimeDiagnostics(
    state: RuntimeFlowState,
    routes: readonly RuntimeRouteFact[],
    minimap: MinimapTree,
    minimapBase: SVGGElement,
): RuntimeFlowHandle['diagnostics'] extends () => infer D ? D : never {
    const rects = [...minimapBase.querySelectorAll<SVGRectElement>('.ws-rf-mm-cell')].map((cell) => ({
        path: cell.dataset.mmPath ?? '',
        x: Number(cell.getAttribute('x') ?? 0),
        y: Number(cell.getAttribute('y') ?? 0),
        width: Number(cell.getAttribute('width') ?? 0),
        height: Number(cell.getAttribute('height') ?? 0),
    }));
    const hottest = [...minimap.leaves].sort((a, b) => b.selfMs - a.selfMs)[0];
    const hottestRoute = routes[0]
        ? {
              callerFolder: routes[0].callerFolder,
              calleeFolder: routes[0].calleeFolder,
              unionMs: routes[0].unionMs,
          }
        : null;
    return {
        origin: state.currentOrigin,
        mode: state.currentMode,
        routeCount: routes.length,
        shownRoutes: state.lastShownRoutes,
        minimapRects: rects,
        hottestFolder: hottest ? { path: hottest.path, selfMs: hottest.selfMs } : null,
        hottestRoute,
        scalePxPerMs: state.lastScalePxPerMs,
    };
}

// @topic [viewer-dom-inspection, source-map-runtime]
export function runtimeFlowView(
    data: ReviewViewsData,
    runtime: RuntimeFacts,
    initialOrigin: string | null | undefined,
    initialMode: RuntimeViewMode,
    onOriginChange: (origin: string | null) => void,
    onModeChange: (mode: RuntimeViewMode) => void,
): RuntimeFlowHandle {
    const host = el('section', 'ws-rf-host');
    host.setAttribute('aria-label', 'Runtime performance and flow');

    const measuredRoutes = runtime.routes.filter((r) => r.unionMs > 0);
    const omittedRoutes = measuredRoutes.filter((r) => r.unionMs < 0.5);
    const routes = measuredRoutes.filter((r) => r.unionMs >= 0.5);
    const omittedTotalMs = omittedRoutes.reduce((total, route) => total + route.unionMs, 0);
    const omittedTime = omittedTotalMs < 0.1 ? '<0.1 ms' : fmtMs(omittedTotalMs);
    const thresholds = computeThresholds(routes);
    const minimap = buildMinimapTree(data, runtime, MINIMAP_BOUNDS);
    const defaultOrigin = routes[0]?.callerFolder ?? runtime.folders[0]?.folder ?? null;
    const moduleImports = buildModuleImports(data, runtime.folderDepth);

    const folderSelfMap = new Map<string, number>();
    const folderShareMap = new Map<string, number>();
    for (const f of runtime.folders) {
        folderSelfMap.set(f.folder, f.selfMs);
        folderShareMap.set(f.folder, f.selfShare);
    }
    const maxModuleSelfMs = Math.max(1, ...folderSelfMap.values());

    const pairIndex = new Map<string, RuntimeFilePairFact[]>();
    for (const fp of runtime.filePairs ?? []) {
        const k = `${fp.callerFolder}\0${fp.calleeFolder}`;
        const list = pairIndex.get(k) ?? [];
        if (list.length < 3) list.push(fp);
        pairIndex.set(k, list);
    }

    const header = createRuntimeHeader(runtime, omittedRoutes, omittedTime, minimap.moduleSet, folderSelfMap);
    for (const [mode, button] of header.modeButtons) {
        button.addEventListener('click', () => onModeChange(mode));
    }
    header.originSelect.onchange = () => {
        onOriginChange(header.originSelect.value === '@overview' ? null : header.originSelect.value);
    };
    header.overviewBtn.addEventListener('click', () => onOriginChange(null));
    const body = createRuntimeBody();
    host.append(header.header, body.body);

    const state: RuntimeFlowState = {
        currentOrigin:
            initialOrigin === undefined
                ? defaultOrigin
                : initialOrigin && minimap.moduleSet.has(initialOrigin)
                  ? initialOrigin
                  : null,
        currentMode: initialMode,
        hoveredOverviewRoute: null,
        showHeat: false,
        showUnusedImports: false,
        lastScalePxPerMs: null,
        lastShownRoutes: 0,
    };
    const routeTipForView = (route: RuntimeRouteFact, landing?: RuntimeLandingFact) =>
        routeTip(route, landing, pairIndex);
    const nodeTipForView = (node: TreemapNode) => nodeTip(node, minimap, measuredRoutes);
    const showTip = createRuntimeTip(body.body, body.tip);
    buildFixedMinimap(minimap, body.minimapBase, onOriginChange, showTip, nodeTipForView);

    const renderOrigin = createOriginFlowRenderer(
        body.flowSvg,
        body.flowLayer,
        body.leftHost,
        minimap,
        thresholds,
        showTip,
        routeTipForView,
        onOriginChange,
        (scale) => {
            state.lastScalePxPerMs = scale;
        },
    );
    const context: RuntimeFlowRenderContext = {
        state,
        chrome: { ...header, ...body },
        host,
        routes,
        measuredRoutes,
        omittedRoutes,
        minimap,
        thresholds,
        folderSelfMap,
        moduleImports,
        folderShareMap,
        maxModuleSelfMs,
        showTip,
        routeTip: routeTipForView,
        onOriginChange,
        renderOriginFlowSvg: renderOrigin,
    };

    header.heatChk.onchange = () => {
        state.showHeat = header.heatChk.checked;
        renderRuntimeView(context);
    };
    header.impChk.onchange = () => {
        state.showUnusedImports = header.impChk.checked;
        renderRuntimeView(context);
    };

    const update = (origin: string | null | undefined, mode: RuntimeViewMode) => {
        state.currentOrigin =
            origin === undefined ? defaultOrigin : origin && minimap.moduleSet.has(origin) ? origin : null;
        state.currentMode = mode;
        state.hoveredOverviewRoute = null;
        renderRuntimeView(context);
    };

    renderRuntimeView(context);

    return {
        host,
        update,
        diagnostics: () => runtimeDiagnostics(state, routes, minimap, body.minimapBase),
        dispose: () => {
            host.remove();
        },
    };
}
