import { button, element as el } from '../atlas-viewer/dom';
import type { ReviewViewsData } from '../review/model';
import type { RuntimeFacts, RuntimeFilePairFact, RuntimeLandingFact, RuntimeRouteFact } from '../runtime/model';
import { folderOf } from '../workspace/folders';
import { buildMinimapTree, type TreemapNode } from './treemap';

export type RuntimeViewMode = 'table' | 'flow' | 'flow-minimap';

const NS = 'http://www.w3.org/2000/svg';
const FLOW_W = 874;
const FLOW_H = 680;
const MM_W = 540;
const MM_H = 680;
const MINIMAP_BOUNDS = { x: 8, y: 30, width: 524, height: 642 };
const INK = 'var(--al-ink)';
const CANVAS = 'var(--al-canvas)';
const OUT_MAX = 8;
const IN_MAX = 6;
const OVERVIEW_MAX = 14;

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

interface HeatThresholds {
    high: number;
    mid: number;
}

interface LabelBox {
    x: number;
    y: number;
    w: number;
    h: number;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
    tag: K,
    attrs: Record<string, string | number>,
    parent?: Element,
): SVGElementTagNameMap[K] {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
    }
    if (parent) parent.appendChild(node);
    return node;
}

function fmtMs(ms: number): string {
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
    if (ms >= 10) return `${Math.round(ms)} ms`;
    return `${ms.toFixed(1)} ms`;
}

function fmtShare(share: number): string {
    return `${(share * 100).toFixed(1)}%`;
}

function fmtCalls(calls: number | null | undefined): string {
    if (calls === null || calls === undefined) return 'calls missing';
    return `${calls.toLocaleString('en-US')} calls`;
}

function computeThresholds(routes: readonly RuntimeRouteFact[]): HeatThresholds {
    const maxMs = routes.reduce((m, r) => Math.max(m, r.unionMs), 0);
    if (maxMs >= 400 || maxMs === 0) return { high: 400, mid: 100 };
    const high = Math.max(10, Math.round(maxMs * 0.45));
    const mid = Math.max(3, Math.round(maxMs * 0.12));
    return { high, mid: Math.min(mid, high - 1) };
}

type HeatStep = 'low' | 'mid' | 'high';

/** Stroke widths grow with the step so timing never rests on the grey alone. */
const HEAT_STROKE_SCALE: Record<HeatStep, number> = { low: 0.7, mid: 1, high: 1.35 };

function heatStep(ms: number, th: HeatThresholds): HeatStep {
    if (ms >= th.high) return 'high';
    if (ms >= th.mid) return 'mid';
    return 'low';
}

function heatColor(ms: number, th: HeatThresholds): string {
    return `var(--al-heat-${heatStep(ms, th)})`;
}

function heatStroke(ms: number, th: HeatThresholds, base: number): number {
    return base * HEAT_STROKE_SCALE[heatStep(ms, th)];
}

/** Self time in thirds of the square-root scale, so small folders still separate from empty ones. */
function fillForSelfMs(selfMs: number, maxSelfMs: number): string {
    if (selfMs <= 0 || maxSelfMs <= 0) return 'var(--al-surface)';
    const third = Math.min(2, Math.floor(Math.sqrt(selfMs / maxSelfMs) * 3));
    return `var(--al-heat-${(['low', 'mid', 'high'] as const)[third]})`;
}

function lastSegment(path: string): string {
    const idx = path.lastIndexOf('/');
    return idx >= 0 ? path.slice(idx + 1) : path;
}

function landingDisplayLabel(landingFolder: string, calleeModule: string): string {
    if (
        landingFolder === calleeModule ||
        landingFolder === `${calleeModule}/(files)` ||
        landingFolder.endsWith('/(files)')
    ) {
        return '(files)';
    }
    if (landingFolder.startsWith(`${calleeModule}/`)) {
        return landingFolder.slice(calleeModule.length + 1);
    }
    return landingFolder;
}

function truncateText(text: string, maxWidthPx: number, fontSize: number): string {
    const charW = fontSize * 0.62;
    const maxChars = Math.floor(maxWidthPx / charW);
    if (maxChars <= 2) return '';
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars - 1)}…`;
}

function boxHits(a: LabelBox, b: LabelBox): boolean {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function placeCollisionFreeLabel(
    parent: SVGGElement,
    taken: LabelBox[],
    text: string,
    x: number,
    y: number,
    bounds: { x0: number; y0: number; x1: number; y1: number },
    opts: { fs?: number; bold?: boolean; fill?: string; cls?: string } = {},
): LabelBox | null {
    const fs = opts.fs ?? 11.5;
    const w = text.length * fs * 0.57 + 8;
    const h = fs + 5;
    const offsets: [number, number][] = [
        [-w / 2, -h / 2],
        [8, -h / 2],
        [-w - 8, -h / 2],
        [-w / 2, -h - 8],
        [-w / 2, 10],
        [8, -h - 6],
        [8, 6],
        [-w - 8, -h - 6],
        [-w - 8, 6],
    ];
    let picked: LabelBox | null = null;
    for (const [dx, dy] of offsets) {
        const box: LabelBox = { x: x + dx, y: y + dy, w, h };
        if (
            box.x >= bounds.x0 &&
            box.x + box.w <= bounds.x1 &&
            box.y >= bounds.y0 &&
            box.y + box.h <= bounds.y1 &&
            !taken.some((t) => boxHits(box, t))
        ) {
            picked = box;
            break;
        }
    }
    if (!picked) {
        const fallback: LabelBox = {
            x: Math.max(bounds.x0, Math.min(bounds.x1 - w, x - w / 2)),
            y: Math.max(bounds.y0, Math.min(bounds.y1 - h, y - h / 2)),
            w,
            h,
        };
        if (taken.some((t) => boxHits(fallback, t))) return null;
        picked = fallback;
    }
    taken.push(picked);
    const label = svgEl(
        'text',
        {
            x: picked.x + 4,
            y: picked.y + h - 4,
            'font-size': fs,
            'font-weight': opts.bold ? 700 : 500,
            class: `ws-rf-lbl${opts.cls ? ` ${opts.cls}` : ''}`,
            ...(opts.fill ? { fill: opts.fill } : {}),
        },
        parent,
    );
    label.textContent = text;
    return picked;
}

function drawInlineArrow(parent: SVGGElement, xMid: number, yMid: number, ha: number, hb: number, fill = CANVAS): void {
    const minH = Math.min(ha, hb);
    if (minH < 4.5) return;
    const size = Math.min(10, minH * 0.42);
    const halfY = size * 0.65;
    svgEl(
        'path',
        {
            d: `M${xMid + size * 0.6},${yMid} L${xMid - size * 0.45},${yMid - halfY} L${xMid - size * 0.45},${yMid + halfY} Z`,
            fill,
            'fill-opacity': 0.92,
            'pointer-events': 'none',
        },
        parent,
    );
}

function drawFlowBand(
    parent: SVGGElement,
    xa: number,
    ya: number,
    ha: number,
    xb: number,
    yb: number,
    hb: number,
    color: string,
    noImport: boolean,
    opacity: number,
    onHover: (target: Element, text: string) => void,
    tipText: string,
    onClick: () => void,
): void {
    const m = (xa + xb) / 2;
    const d = `M${xa},${ya} C${m},${ya} ${m},${yb} ${xb},${yb} L${xb},${yb + hb} C${m},${yb + hb} ${m},${ya + ha} ${xa},${ya + ha} Z`;
    const g = svgEl('g', { class: 'ws-rf-hit' }, parent);
    svgEl(
        'path',
        {
            d,
            fill: color,
            'fill-opacity': opacity,
            stroke: noImport ? INK : CANVAS,
            ...(noImport ? { class: 'ws-rf-ni' } : {}),
            'stroke-width': noImport ? 2.2 : 0.9,
            'stroke-dasharray': noImport ? '1 4.5' : '',
            'stroke-linecap': 'round',
        },
        g,
    );
    drawInlineArrow(g, m, (ya + ha / 2 + yb + hb / 2) / 2, ha, hb);
    g.addEventListener('click', onClick);
    onHover(g, tipText);
}

function drawStraightArrow(
    parent: SVGGElement,
    p0: [number, number],
    p1: [number, number],
    sw: number,
    color: string,
    noImport: boolean,
): void {
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const headLen = Math.max(10, sw * 2.3);
    const ex = len > headLen + 6 ? p1[0] - ux * 4 : p1[0];
    const ey = len > headLen + 6 ? p1[1] - uy * 4 : p1[1];
    const lineEndX = ex - ux * (headLen * 0.72);
    const lineEndY = ey - uy * (headLen * 0.72);

    svgEl(
        'line',
        {
            x1: p0[0].toFixed(1),
            y1: p0[1].toFixed(1),
            x2: lineEndX.toFixed(1),
            y2: lineEndY.toFixed(1),
            // Ink outline keeps a route at 3:1 against the canvas whatever its heat step.
            stroke: INK,
            class: noImport ? 'ws-rf-ni' : 'ws-rf-route-outline',
            'stroke-width': sw + (noImport ? 5 : 3),
            'stroke-dasharray': noImport ? '1 5.5' : '',
            'stroke-linecap': 'round',
            'pointer-events': 'none',
        },
        parent,
    );
    svgEl(
        'line',
        {
            x1: p0[0].toFixed(1),
            y1: p0[1].toFixed(1),
            x2: lineEndX.toFixed(1),
            y2: lineEndY.toFixed(1),
            stroke: color,
            'stroke-width': sw,
            'stroke-linecap': 'round',
            'pointer-events': 'none',
        },
        parent,
    );

    const ang = (Math.atan2(uy, ux) * 180) / Math.PI;
    svgEl(
        'path',
        {
            d: `M0,0 L${-headLen},${-headLen * 0.56} L${-headLen * 0.78},0 L${-headLen},${headLen * 0.56} Z`,
            fill: color,
            stroke: INK,
            'stroke-width': 1.8,
            'stroke-linejoin': 'round',
            transform: `translate(${ex.toFixed(1)},${ey.toFixed(1)}) rotate(${ang.toFixed(1)})`,
            'pointer-events': 'none',
        },
        parent,
    );
}

function moduleLandings(route: RuntimeRouteFact): RuntimeLandingFact[] {
    const raw = route.landings?.length
        ? route.landings
        : [{ folder: route.calleeFolder, unionMs: route.unionMs, share: route.share }];
    const minMs = Math.max(2, route.unionMs * 0.06);
    const significant = raw.filter((l) => l.unionMs >= minMs);
    return significant.length > 0 ? significant : [raw[0]!];
}

function buildModuleImports(data: ReviewViewsData, folderDepth: number): Set<string> {
    const fileByNodeId = new Map<string, string>();
    for (const n of data.review.nodes) {
        const f = n.after?.file ?? n.file;
        if (f) fileByNodeId.set(n.id, f);
    }
    const links = new Set<string>();
    for (const e of data.review.edges) {
        if (!e.after || e.after.kind === 'type-import' || e.after.kind === 'type-reference') continue;
        const sf = fileByNodeId.get(e.source);
        const tf = fileByNodeId.get(e.target);
        if (!sf || !tf) continue;
        const sm = folderOf(sf, data, folderDepth);
        const tm = folderOf(tf, data, folderDepth);
        if (sm !== tm) links.add(`${sm}\0${tm}`);
    }
    return links;
}

/** Interactive runtime view: opens on sorted table, with Flow and Flow + minimap one click away. */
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
    const th = computeThresholds(routes);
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

    const header = el('div', 'ws-rf-head');
    const titleRow = el('div', 'ws-rf-title-row');
    const titleEl = el('h2', 'ws-rf-title');
    const modeGroup = el('div', 'ws-rf-modes');
    modeGroup.setAttribute('role', 'group');
    modeGroup.setAttribute('aria-label', 'Runtime view representation');
    const modeButtons = new Map<RuntimeViewMode, HTMLButtonElement>();
    for (const [m, label] of [
        ['table', 'Table'],
        ['flow', 'Flow'],
        ['flow-minimap', 'Flow + minimap'],
    ] as const) {
        const b = button(label, () => onModeChange(m), 'ws-rf-mode-btn');
        b.dataset.runtimeMode = m;
        modeButtons.set(m, b);
        modeGroup.append(b);
    }
    titleRow.append(titleEl, modeGroup);

    const controlsRow = el('div', 'ws-rf-controls');
    const pickLabel = el('label', 'ws-rf-pick-label', 'Origin ');
    const originSelect = el('select', 'ws-rf-select');
    originSelect.setAttribute('aria-label', 'Runtime origin module');
    const ovOpt = el('option', '', 'Overview (all top routes)');
    ovOpt.value = '@overview';
    originSelect.append(ovOpt);
    const sortedMods = [...minimap.moduleSet].sort(
        (a, b) => (folderSelfMap.get(b) ?? 0) - (folderSelfMap.get(a) ?? 0) || a.localeCompare(b),
    );
    for (const m of sortedMods) {
        const opt = el('option', '', m);
        opt.value = m;
        originSelect.append(opt);
    }
    originSelect.onchange = () => {
        onOriginChange(originSelect.value === '@overview' ? null : originSelect.value);
    };
    pickLabel.append(originSelect);

    const overviewBtn = button('Overview', () => onOriginChange(null), 'ws-rf-overview-btn');

    let showHeat = false;
    let showUnusedImports = false;
    const heatChk = el('input');
    heatChk.type = 'checkbox';
    heatChk.setAttribute('aria-label', 'Show self-time heat');
    const heatLabel = el('label', 'ws-rf-toggle');
    heatLabel.append(heatChk, document.createTextNode('Self-time heat'));

    const impChk = el('input');
    impChk.type = 'checkbox';
    impChk.setAttribute('aria-label', 'Show imports with no measured runtime time');
    const impLabel = el('label', 'ws-rf-toggle');
    impLabel.append(impChk, document.createTextNode('Imports with 0 ms'));

    controlsRow.append(pickLabel, overviewBtn, heatLabel, impLabel);
    const legendEl = el('div', 'ws-rf-legend');
    const qualifications = el('div', 'ws-rf-qualifications');
    for (const line of runtime.statusLines) qualifications.append(el('p', 'ws-rf-muted', line));
    if (omittedRoutes.length) {
        qualifications.append(
            el(
                'p',
                'ws-rf-muted',
                `${omittedRoutes.length} measured route${omittedRoutes.length === 1 ? '' : 's'} (${omittedTime} across routes below 0.5 ms).`,
            ),
        );
    }
    qualifications.hidden = qualifications.childElementCount === 0;
    header.append(titleRow, controlsRow, legendEl, qualifications);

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
    host.append(header, body);

    let currentOrigin: string | null =
        initialOrigin === undefined
            ? defaultOrigin
            : initialOrigin && minimap.moduleSet.has(initialOrigin)
              ? initialOrigin
              : null;
    let currentMode: RuntimeViewMode = initialMode;
    let hoveredOverviewRoute: RuntimeRouteFact | null = null;
    let lastScalePxPerMs: number | null = null;
    let lastShownRoutes = 0;

    const showTip = (target: Element, textOrFn: string | (() => string)) => {
        target.addEventListener('mousemove', (ev) => {
            const me = ev as MouseEvent;
            const rect = body.getBoundingClientRect();
            const txt = typeof textOrFn === 'function' ? textOrFn() : textOrFn;
            tip.textContent = txt;
            tip.hidden = false;
            const relX = me.clientX - rect.left;
            const relY = me.clientY - rect.top;
            tip.style.left = `${Math.max(8, Math.min(Math.max(12, rect.width - 360), relX + 14))}px`;
            tip.style.top = `${Math.max(8, Math.min(Math.max(12, rect.height - 140), relY + 14))}px`;
        });
        target.addEventListener('mouseleave', () => {
            tip.hidden = true;
        });
    };

    const routeTip = (r: RuntimeRouteFact, landing?: RuntimeLandingFact): string => {
        const lines = [
            `${r.callerFolder} → ${r.calleeFolder}`,
            `${fmtMs(r.unionMs)} (${fmtShare(r.share)} of captured stack time) · ${fmtCalls(r.calls)}`,
            r.noImport ? 'No import between them: runs at runtime anyway' : 'Import exists between them',
        ];
        if (landing) {
            lines.push(`Lands in ${landing.folder}: ${fmtMs(landing.unionMs)}`);
        }
        const pairs = pairIndex.get(`${r.callerFolder}\0${r.calleeFolder}`) ?? [];
        if (pairs.length > 0) {
            lines.push(
                'Slowest file pairs:',
                ...pairs.map(
                    (p) =>
                        `  ${lastSegment(p.callerFile)}${p.line ? `:${p.line}` : ''} → ${lastSegment(p.calleeFile)} (${fmtMs(p.unionMs)})`,
                ),
            );
        }
        return lines.join('\n');
    };

    const nodeTip = (n: TreemapNode): string => {
        const lines = [
            n.path || 'Project',
            `${n.lines.toLocaleString('en-US')} lines · ${n.files} file${n.files === 1 ? '' : 's'}`,
            `Self time: ${fmtMs(n.selfMs)} · ${fmtCalls(n.calls)}`,
        ];
        if (n.module) {
            const target = minimap.clickTarget(n);
            const hasRoutes = measuredRoutes.some((r) => r.callerFolder === target || r.calleeFolder === target);
            lines.push(
                `Module: ${target}${hasRoutes ? '' : ' (no measured cross-folder routes)'}`,
                `Click to make ${target} the origin`,
            );
        }
        return lines.join('\n');
    };

    // Build fixed minimap base once: folder geometry never changes across origin or mode switches.
    const buildFixedMinimap = () => {
        const mapHdr = svgEl(
            'text',
            { x: MINIMAP_BOUNDS.x, y: MINIMAP_BOUNDS.y - 12, 'font-size': 13, 'font-weight': 700, fill: INK },
            minimapBase,
        );
        mapHdr.textContent = 'Project minimap (size = lines, fill = self time)';

        const drawNode = (n: TreemapNode) => {
            if (n.depth > 0) {
                const isLeaf = n.children.length === 0;
                const w = Math.max(0, n.x1 - n.x0);
                const h = Math.max(0, n.y1 - n.y0);
                if (w > 0 && h > 0) {
                    const rect = svgEl(
                        'rect',
                        {
                            x: n.x0.toFixed(1),
                            y: n.y0.toFixed(1),
                            width: w.toFixed(1),
                            height: h.toFixed(1),
                            fill: isLeaf ? fillForSelfMs(n.selfMs, minimap.maxSelfMs) : 'var(--al-surface)',
                            stroke: isLeaf ? CANVAS : 'var(--al-line)',
                            'stroke-width': isLeaf ? 0.9 : 1,
                            class: 'ws-rf-hit ws-rf-mm-cell',
                            'data-mm-path': n.path,
                            'data-mm-module': minimap.clickTarget(n),
                            ...(isLeaf ? { 'data-mm-leaf': 'true' } : {}),
                        },
                        minimapBase,
                    );
                    rect.addEventListener('click', () => onOriginChange(minimap.clickTarget(n)));
                    showTip(rect, () => nodeTip(n));
                }
            }
            for (const c of n.children) drawNode(c);
        };
        drawNode(minimap.root);
    };
    buildFixedMinimap();

    const regionCenter = (module: string): [number, number] | null => {
        const nodes = minimap.regionOf(module);
        if (nodes.length === 0) return null;
        let sx = 0;
        let sy = 0;
        let sa = 0;
        for (const n of nodes) {
            const area = Math.max(1, (n.x1 - n.x0) * (n.y1 - n.y0));
            sx += ((n.x0 + n.x1) / 2) * area;
            sy += ((n.y0 + n.y1) / 2) * area;
            sa += area;
        }
        return [sx / sa, sy / sa];
    };

    const renderLegend = (isOrigin: boolean, mode: RuntimeViewMode) => {
        legendEl.replaceChildren();
        const mkItem = (swatchClass: string, text: string) => {
            const span = el('span', 'ws-rf-lg-item');
            span.append(el('span', swatchClass), document.createTextNode(text));
            return span;
        };
        const row1 = el('div', 'ws-rf-lg-row');
        row1.append(
            mkItem('ws-rf-sw ws-rf-sw-high', `Over ${fmtMs(th.high)}`),
            mkItem('ws-rf-sw ws-rf-sw-mid', `${fmtMs(th.mid)}–${fmtMs(th.high)}`),
            mkItem('ws-rf-sw ws-rf-sw-low', `Under ${fmtMs(th.mid)}`),
            mkItem('ws-rf-sw ws-rf-sw-ni', 'Dotted / no import: runs without an import'),
            mkItem('ws-rf-sw ws-rf-sw-width', mode === 'table' ? 'Bar length = time' : 'Width = time (one scale)'),
        );
        legendEl.append(row1);
        if (mode === 'flow-minimap' || (isOrigin && mode === 'flow')) {
            const row2 = el('div', 'ws-rf-lg-row');
            if (mode === 'flow-minimap') {
                row2.append(mkItem('ws-rf-sw ws-rf-sw-fill', 'Folder fill: self time in three grey steps'));
            }
            if (isOrigin) {
                row2.append(
                    mkItem('ws-rf-sw ws-rf-sw-start', 'Bold outline + START: chosen origin'),
                    mkItem('ws-rf-sw ws-rf-sw-caller', 'Dashed / muted left: callers into origin'),
                );
            } else if (mode === 'flow-minimap') {
                row2.append(mkItem('ws-rf-sw ws-rf-sw-start', 'Straight arrow: selected/hovered (or hottest) route'));
            }
            legendEl.append(row2);
        }
    };

    const renderMinimapOverlay = (
        origin: string | null,
        outRoutes: readonly RuntimeRouteFact[],
        inRoutes: readonly RuntimeRouteFact[],
        topRoutes: readonly RuntimeRouteFact[],
    ) => {
        minimapOverlay.replaceChildren();
        const taken: LabelBox[] = [];
        const mmBounds = {
            x0: MINIMAP_BOUNDS.x + 2,
            y0: MINIMAP_BOUNDS.y + 2,
            x1: MINIMAP_BOUNDS.x + MINIMAP_BOUNDS.width - 2,
            y1: MINIMAP_BOUNDS.y + MINIMAP_BOUNDS.height - 2,
        };

        // 1. Top-level container labels inside their 16px top header strips.
        for (const top of minimap.root.children) {
            if (top.children.length === 0) continue;
            const w = top.x1 - top.x0;
            const h = top.y1 - top.y0;
            if (h < 22) continue;
            const txt = truncateText(top.name, w - 10, 11);
            if (!txt) continue;
            const lbl = svgEl(
                'text',
                { x: top.x0 + 5, y: top.y0 + 12.5, 'font-size': 11, 'font-weight': 700, class: 'ws-rf-lbl' },
                minimapOverlay,
            );
            lbl.textContent = txt;
            taken.push({ x: top.x0 + 3, y: top.y0 + 1, w: txt.length * 6.4 + 6, h: 14 });
        }

        const pushTaken = (x: number, y: number, w: number, h: number) => taken.push({ x, y, w, h });
        const drawHottestLabel = () => {
            const hottest = [...minimap.leaves].sort((a, b) => b.selfMs - a.selfMs)[0];
            if (!hottest || hottest.selfMs <= 0) return;
            const msText = fmtMs(hottest.selfMs);
            const labelStr = `${hottest.name} ${msText}`;
            const bw = hottest.x1 - hottest.x0;
            const bh = hottest.y1 - hottest.y0;
            const tw = labelStr.length * 6.8 + 10;
            const maxWordW = Math.max(hottest.name.length, msText.length) * 6.8 + 10;
            if (bw >= tw + 4 && bh >= 22) {
                const lx = hottest.x0 + 5;
                const ly = hottest.y0 + 16;
                const t = svgEl(
                    'text',
                    { x: lx, y: ly, 'font-size': 11.5, 'font-weight': 700, class: 'ws-rf-lbl ws-rf-hot-lbl' },
                    minimapOverlay,
                );
                t.textContent = labelStr;
                pushTaken(lx - 2, ly - 12, tw, 16);
            } else if (bw >= maxWordW + 4 && bh >= 36) {
                const lx = hottest.x0 + 5;
                const ly = hottest.y0 + 16;
                const t1 = svgEl(
                    'text',
                    { x: lx, y: ly, 'font-size': 11.5, 'font-weight': 700, class: 'ws-rf-lbl ws-rf-hot-lbl' },
                    minimapOverlay,
                );
                t1.textContent = hottest.name;
                const t2 = svgEl(
                    'text',
                    { x: lx, y: ly + 14, 'font-size': 11.5, 'font-weight': 700, class: 'ws-rf-lbl ws-rf-hot-lbl' },
                    minimapOverlay,
                );
                t2.textContent = msText;
                pushTaken(lx - 2, ly - 12, maxWordW, 30);
            } else {
                placeCollisionFreeLabel(
                    minimapOverlay,
                    taken,
                    labelStr,
                    (hottest.x0 + hottest.x1) / 2,
                    (hottest.y0 + hottest.y1) / 2,
                    mmBounds,
                    { fs: 11.5, bold: true, cls: 'ws-rf-hot-lbl' },
                );
            }
        };
        const labelSingleLevelModules = () => {
            for (const top of minimap.root.children) {
                if (top.children.length > 0) continue;
                const w = top.x1 - top.x0;
                const h = top.y1 - top.y0;
                if (w < 40 || h < 22) continue;
                const txt = truncateText(top.name, w - 10, 11);
                if (!txt) continue;
                const lw = txt.length * 6.8 + 8;
                const lh = 15;
                const lx = top.x0 + 5;
                const ly = top.y0 + 14;
                const cand = { x: lx - 2, y: ly - 11, w: lw, h: lh };
                if (taken.some((b) => boxHits(cand, b))) {
                    const cy = (top.y0 + top.y1) / 2 + 4;
                    const cx = (top.x0 + top.x1) / 2;
                    const alt = { x: cx - lw / 2, y: cy - 11, w: lw, h: lh };
                    if (taken.some((b) => boxHits(alt, b))) continue;
                    const t = svgEl(
                        'text',
                        {
                            x: cx,
                            y: cy,
                            'text-anchor': 'middle',
                            'font-size': 11,
                            'font-weight': 700,
                            class: 'ws-rf-lbl',
                        },
                        minimapOverlay,
                    );
                    t.textContent = txt;
                    taken.push(alt);
                    continue;
                }
                const t = svgEl(
                    'text',
                    { x: lx, y: ly, 'font-size': 11, 'font-weight': 700, class: 'ws-rf-lbl' },
                    minimapOverlay,
                );
                t.textContent = txt;
                taken.push(cand);
            }
        };
        drawHottestLabel();

        const outlineModule = (mod: string, stroke: string, sw: number, dash: string, noImport: boolean) => {
            for (const n of minimap.regionOf(mod)) {
                const w = n.x1 - n.x0;
                const h = n.y1 - n.y0;
                if (w <= 0 || h <= 0) continue;
                svgEl(
                    'rect',
                    {
                        x: n.x0,
                        y: n.y0,
                        width: w,
                        height: h,
                        fill: 'none',
                        stroke: CANVAS,
                        'stroke-width': sw + 2.6,
                        'pointer-events': 'none',
                    },
                    minimapOverlay,
                );
                svgEl(
                    'rect',
                    {
                        x: n.x0,
                        y: n.y0,
                        width: w,
                        height: h,
                        fill: 'none',
                        stroke,
                        'stroke-width': sw,
                        'stroke-dasharray': dash,
                        'pointer-events': 'none',
                    },
                    minimapOverlay,
                );
                if (noImport) {
                    svgEl(
                        'rect',
                        {
                            x: Math.max(MINIMAP_BOUNDS.x, n.x0 - 3),
                            y: Math.max(MINIMAP_BOUNDS.y, n.y0 - 3),
                            width: w + 6,
                            height: h + 6,
                            fill: 'none',
                            stroke: INK,
                            class: 'ws-rf-ni',
                            'stroke-width': 2.2,
                            'stroke-dasharray': '1 4.5',
                            'stroke-linecap': 'round',
                            'pointer-events': 'none',
                        },
                        minimapOverlay,
                    );
                }
            }
        };

        if (!origin) {
            // Overview mode: keep routes as clean folder outlines; draw ONLY the selected/hovered (or hottest) route with a straight arrow.
            const activeMods = new Set<string>();
            for (const r of topRoutes) {
                activeMods.add(r.callerFolder);
                activeMods.add(r.calleeFolder);
            }
            for (const m of activeMods) {
                outlineModule(m, 'var(--al-line)', 1.4, '', false);
            }

            const focus = hoveredOverviewRoute ?? topRoutes[0] ?? null;
            if (focus) {
                outlineModule(focus.callerFolder, INK, 3.2, '', false);
                outlineModule(
                    focus.calleeFolder,
                    heatColor(focus.unionMs, th),
                    heatStroke(focus.unionMs, th, 3.4),
                    '',
                    focus.noImport,
                );
                const pa = regionCenter(focus.callerFolder);
                const pb = regionCenter(focus.calleeFolder);
                if (pa && pb) {
                    const arrowG = svgEl('g', { class: 'ws-rf-mm-focus-arrow' }, minimapOverlay);
                    drawStraightArrow(
                        arrowG,
                        pa,
                        pb,
                        heatStroke(focus.unionMs, th, 4.5),
                        heatColor(focus.unionMs, th),
                        focus.noImport,
                    );
                    placeCollisionFreeLabel(
                        minimapOverlay,
                        taken,
                        `FROM: ${lastSegment(focus.callerFolder)}`,
                        pa[0],
                        pa[1],
                        mmBounds,
                        {
                            fs: 11.5,
                            bold: true,
                        },
                    );
                    placeCollisionFreeLabel(
                        minimapOverlay,
                        taken,
                        `TO: ${lastSegment(focus.calleeFolder)}`,
                        pb[0],
                        pb[1],
                        mmBounds,
                        {
                            fs: 11.5,
                            bold: true,
                        },
                    );
                }
            }
            labelSingleLevelModules();
            return;
        }

        for (const r of inRoutes) outlineModule(r.callerFolder, 'var(--al-ink-muted)', 1.8, '4 3', false);
        for (const r of outRoutes)
            outlineModule(r.calleeFolder, heatColor(r.unionMs, th), heatStroke(r.unionMs, th, 3.2), '', r.noImport);
        outlineModule(origin, INK, 4.4, '', false);

        const oc = regionCenter(origin);
        const oNodes = minimap.regionOf(origin);
        if (oc) {
            svgEl(
                'circle',
                {
                    cx: oc[0],
                    cy: oc[1],
                    r: 7.5,
                    fill: INK,
                    stroke: CANVAS,
                    'stroke-width': 2.5,
                    'pointer-events': 'none',
                },
                minimapOverlay,
            );
            svgEl('circle', { cx: oc[0], cy: oc[1], r: 2.5, fill: CANVAS, 'pointer-events': 'none' }, minimapOverlay);
        }
        if (oNodes.length > 0) {
            const first = oNodes[0]!;
            const pillW = 54;
            const pillH = 18;
            const nestedInParentStrip = first.depth > 1 || first.y0 - MINIMAP_BOUNDS.y < 22;
            const fitsInsideTopLeft = first.x1 - first.x0 >= pillW + 8 && first.y1 - first.y0 >= pillH + 10;
            const px = Math.max(mmBounds.x0, Math.min(mmBounds.x1 - pillW, first.x0 + 5));
            const py =
                nestedInParentStrip && fitsInsideTopLeft ? first.y0 + 5 : Math.max(MINIMAP_BOUNDS.y + 2, first.y0 - 20);
            const pg = svgEl('g', { class: 'ws-rf-pill', 'pointer-events': 'none' }, minimapOverlay);
            svgEl(
                'rect',
                {
                    x: px,
                    y: py,
                    width: pillW,
                    height: pillH,
                    rx: 9,
                    fill: INK,
                    stroke: CANVAS,
                    'stroke-width': 1.6,
                },
                pg,
            );
            const pt = svgEl('text', { x: px + 9, y: py + 13, fill: CANVAS, 'font-size': 11, 'font-weight': 700 }, pg);
            pt.textContent = 'START';
            taken.push({ x: px - 2, y: py - 2, w: pillW + 4, h: pillH + 4 });
        }

        for (const r of outRoutes.slice(0, 5)) {
            const pc = regionCenter(r.calleeFolder);
            if (!pc) continue;
            placeCollisionFreeLabel(minimapOverlay, taken, lastSegment(r.calleeFolder), pc[0], pc[1], mmBounds, {
                fs: 11,
                bold: true,
            });
        }
        labelSingleLevelModules();
    };

    const renderOverviewList = (topRoutes: readonly RuntimeRouteFact[]) => {
        const wrap = el('div', 'ws-rf-overview-list');
        if (topRoutes.length === 0) {
            wrap.append(
                el(
                    'p',
                    'ws-rf-muted',
                    omittedRoutes.length
                        ? 'No routes meet the 0.5 ms display floor; see the measured-route summary above.'
                        : 'No cross-folder runtime routes measured in this profile window.',
                ),
            );
            leftHost.replaceChildren(wrap);
            return;
        }

        const hottest = topRoutes[0]!;
        const callout = el('div', 'ws-rf-hottest-banner');
        const hotBadge = el('span', 'ws-rf-hot-badge', 'HOTTEST PATH');
        const hotLink = button(
            `${hottest.callerFolder} → ${hottest.calleeFolder}`,
            () => onOriginChange(hottest.callerFolder),
            'ws-rf-mod-btn',
        );
        const hotMeta = el(
            'span',
            'ws-rf-hot-meta',
            `${fmtMs(hottest.unionMs)} (${fmtShare(hottest.share)})${hottest.calls !== null ? ` · ${fmtCalls(hottest.calls)}` : ''}${hottest.noImport ? ' · no import' : ''}`,
        );
        callout.append(hotBadge, hotLink, hotMeta);
        callout.addEventListener('mouseenter', () => {
            hoveredOverviewRoute = hottest;
            if (currentMode === 'flow-minimap') renderMinimapOverlay(null, [], [], topRoutes);
        });
        callout.addEventListener('mouseleave', () => {
            hoveredOverviewRoute = null;
            if (currentMode === 'flow-minimap') renderMinimapOverlay(null, [], [], topRoutes);
        });
        wrap.append(callout);

        const table = el('table', 'ws-rf-tbl ws-rf-ov-tbl');
        const thead = el('thead');
        const htr = el('tr');
        for (const h of ['Route (click to centre)', 'Time', 'ms', 'Import?', 'Top places']) {
            const thEl = el('th', h === 'ms' ? 'num' : '', h);
            htr.append(thEl);
        }
        thead.append(htr);
        const tbody = el('tbody');
        const maxMs = Math.max(1, hottest.unionMs);

        topRoutes.forEach((r, idx) => {
            const tr = el('tr', idx === 0 ? 'ws-rf-hottest-row' : '');
            tr.dataset.rfRoute = `${r.callerFolder}->${r.calleeFolder}`;

            const routeTd = el('td');
            const btn = button(
                `${r.callerFolder} → ${r.calleeFolder}`,
                () => onOriginChange(r.callerFolder),
                'ws-rf-mod-btn',
            );
            routeTd.append(btn);
            if (idx === 0) routeTd.append(el('span', 'ws-rf-inline-hot', 'hottest'));

            const barTd = el('td');
            const bar = el('span', 'ws-rf-bar');
            bar.style.width = `${Math.max(4, Math.round((130 * r.unionMs) / maxMs))}px`;
            bar.style.background = heatColor(r.unionMs, th);
            barTd.append(bar);

            const msTd = el('td', 'num', String(Math.round(r.unionMs)));
            const impTd = el('td');
            impTd.append(r.noImport ? el('span', 'ws-rf-ni-tag', 'no import') : el('span', 'ws-rf-muted', 'yes'));
            const places = moduleLandings(r)
                .slice(0, 2)
                .map((l) => `${landingDisplayLabel(l.folder, r.calleeFolder)} ${fmtMs(l.unionMs)}`)
                .join(', ');
            const placesTd = el('td', 'ws-rf-muted', places);

            tr.append(routeTd, barTd, msTd, impTd, placesTd);
            showTip(tr, () => routeTip(r));
            const preview = () => {
                hoveredOverviewRoute = r;
                if (currentMode === 'flow-minimap') renderMinimapOverlay(null, [], [], topRoutes);
            };
            const clearPreview = () => {
                hoveredOverviewRoute = null;
                if (currentMode === 'flow-minimap') renderMinimapOverlay(null, [], [], topRoutes);
            };
            tr.addEventListener('mouseenter', preview);
            tr.addEventListener('focusin', preview);
            tr.addEventListener('mouseleave', clearPreview);
            tr.addEventListener('focusout', clearPreview);
            tbody.append(tr);
        });

        table.append(thead, tbody);
        wrap.append(table);
        leftHost.replaceChildren(wrap);
    };

    const renderSortedTable = (
        origin: string,
        outRoutes: readonly RuntimeRouteFact[],
        inRoutes: readonly RuntimeRouteFact[],
    ) => {
        const container = el('div', 'ws-rf-tbl-wrap');
        const grid = el('div', 'ws-rf-tbl-grid');

        const outSet = new Set(measuredRoutes.filter((r) => r.callerFolder === origin).map((r) => r.calleeFolder));
        const inSet = new Set(measuredRoutes.filter((r) => r.calleeFolder === origin).map((r) => r.callerFolder));
        const unusedOut: string[] = [];
        const unusedIn: string[] = [];
        if (showUnusedImports) {
            for (const pair of moduleImports) {
                const sep = pair.indexOf('\0');
                const a = pair.slice(0, sep);
                const b = pair.slice(sep + 1);
                if (a === origin && !outSet.has(b)) unusedOut.push(b);
                if (b === origin && !inSet.has(a)) unusedIn.push(a);
            }
            unusedOut.sort();
            unusedIn.sort();
        }

        const buildHalf = (
            heading: string,
            sub: string,
            rows: readonly RuntimeRouteFact[],
            dir: 'out' | 'in',
            emptyMsg: string,
            unused: readonly string[],
        ) => {
            const col = el('div', 'ws-rf-tbl-col');
            const h3 = el('h3', 'ws-rf-tbl-h');
            h3.append(document.createTextNode(heading), el('span', 'ws-rf-muted ws-rf-sub', ` ${sub} — ${origin}`));
            col.append(h3);

            const table = el('table', 'ws-rf-tbl');
            const thead = el('thead');
            const htr = el('tr');
            for (const h of ['Module', 'Time', 'ms', 'Import?', 'Top places']) {
                htr.append(el('th', h === 'ms' ? 'num' : '', h));
            }
            thead.append(htr);
            const tbody = el('tbody');

            const omitted = omittedRoutes.filter((r) =>
                dir === 'out' ? r.callerFolder === origin : r.calleeFolder === origin,
            );
            if (omitted.length) {
                const tr = el('tr');
                const td = el('td', 'ws-rf-muted', `Measured routes below 0.5 ms are omitted (${omitted.length}).`);
                td.colSpan = 5;
                tr.append(td);
                tbody.append(tr);
            }

            if (rows.length === 0 && unused.length === 0 && omitted.length === 0) {
                const tr = el('tr');
                const td = el('td', 'ws-rf-muted', emptyMsg);
                td.colSpan = 5;
                tr.append(td);
                tbody.append(tr);
            } else {
                const maxMs = Math.max(1, ...rows.map((r) => r.unionMs));
                for (const r of rows) {
                    const targetMod = dir === 'out' ? r.calleeFolder : r.callerFolder;
                    const tr = el('tr');
                    tr.dataset.rfTableRow = `${dir}:${targetMod}`;

                    const modTd = el('td');
                    if (showHeat) {
                        const dot = el('span', 'ws-rf-heat-dot');
                        const sm = folderSelfMap.get(targetMod) ?? 0;
                        dot.style.background = fillForSelfMs(sm, maxModuleSelfMs);
                        dot.title = `Self time inside ${targetMod}: ${fmtMs(sm)}`;
                        modTd.append(dot);
                    }
                    modTd.append(button(targetMod, () => onOriginChange(targetMod), 'ws-rf-mod-btn'));

                    const barTd = el('td');
                    const bar = el('span', 'ws-rf-bar');
                    bar.style.width = `${Math.max(4, Math.round((130 * r.unionMs) / maxMs))}px`;
                    bar.style.background = heatColor(r.unionMs, th);
                    barTd.append(bar);

                    const msTd = el('td', 'num', String(Math.round(r.unionMs)));
                    const impTd = el('td');
                    impTd.append(
                        r.noImport ? el('span', 'ws-rf-ni-tag', 'no import') : el('span', 'ws-rf-muted', 'yes'),
                    );

                    const places = moduleLandings(r)
                        .slice(0, 2)
                        .map((l) => `${landingDisplayLabel(l.folder, r.calleeFolder)} ${fmtMs(l.unionMs)}`)
                        .join(', ');
                    const placesTd = el('td', 'ws-rf-muted', places);

                    tr.append(modTd, barTd, msTd, impTd, placesTd);
                    showTip(tr, () => routeTip(r));
                    tbody.append(tr);
                }

                for (const m of unused.slice(0, 10)) {
                    const tr = el('tr', 'ws-rf-unused-row');
                    const modTd = el('td');
                    modTd.append(button(m, () => onOriginChange(m), 'ws-rf-mod-btn ws-rf-muted'));
                    const barTd = el('td');
                    const msTd = el('td', 'num ws-rf-muted', '0');
                    const impTd = el('td', 'ws-rf-muted', 'yes');
                    const placesTd = el('td', 'ws-rf-muted', 'imported, no time seen');
                    tr.append(modTd, barTd, msTd, impTd, placesTd);
                    tbody.append(tr);
                }
            }

            table.append(thead, tbody);
            col.append(table);
            return col;
        };

        grid.append(
            buildHalf('Sends time to', '(calls it makes)', outRoutes, 'out', 'No runtime callees seen', unusedOut),
            buildHalf('Receives time from', '(calls it gets)', inRoutes, 'in', 'No runtime callers seen', unusedIn),
        );

        const selfMs = folderSelfMap.get(origin) ?? 0;
        const selfShare = folderShareMap.get(origin) ?? 0;
        const foot = el(
            'p',
            'ws-rf-tbl-foot',
            `Time spent inside ${origin} itself (own code on top of the stack): ${fmtMs(selfMs)} (${fmtShare(selfShare)} of captured stack time). Times overlap between rows and do not add up.`,
        );

        container.append(grid, foot);
        leftHost.replaceChildren(container);
    };

    const renderOriginFlowSvg = (
        origin: string,
        outRoutes: readonly RuntimeRouteFact[],
        inRoutes: readonly RuntimeRouteFact[],
        hiddenCount: number,
        hasOutRoutes: boolean,
        hasInRoutes: boolean,
    ) => {
        flowLayer.replaceChildren();

        const outPlan = outRoutes.map((r) => {
            const lands = moduleLandings(r);
            const landSum = lands.reduce((s, l) => s + l.unionMs, 0);
            return { r, lands, slotMs: Math.max(r.unionMs, landSum) };
        });

        const topY = 52;
        const botY = 656;
        const outGap = 22;
        const inGap = 16;
        const totalSlotMs = outPlan.reduce((s, p) => s + p.slotMs, 0);
        const totalLandings = outPlan.reduce((s, p) => s + p.lands.length, 0);
        const extraLandingLabelPx = Math.max(0, totalLandings - outPlan.length) * 15;
        const sumOutMs = outRoutes.reduce((s, r) => s + r.unionMs, 0);
        const sumInMs = inRoutes.reduce((s, r) => s + r.unionMs, 0);

        const availOut = Math.max(100, botY - topY - outGap * Math.max(0, outPlan.length - 1) - extraLandingLabelPx);
        const availIn = Math.max(
            80,
            botY - topY - inGap * Math.max(0, inRoutes.length - 1) - 14 * inRoutes.length - 64,
        );
        const k = Math.min(0.62, availOut / Math.max(1, totalSlotMs), availIn / Math.max(1, sumInMs));
        lastScalePxPerMs = k;
        const cH = (ms: number): number => Math.max(3, ms * k);

        const outStackH =
            outPlan.reduce(
                (s, p) =>
                    s +
                    Math.max(
                        cH(p.r.unionMs),
                        p.lands.reduce((ls, l) => ls + cH(l.unionMs), 0),
                        p.lands.length * 16,
                    ),
                0,
            ) +
            outGap * Math.max(0, outPlan.length - 1);
        const inStackH = inRoutes.reduce((s, r) => s + cH(r.unionMs), 0) + inGap * Math.max(0, inRoutes.length - 1);

        const spanH = Math.max(outStackH, inStackH, 120);
        const y0 = topY + Math.max(0, (botY - topY - spanH) / 2);
        const midY = y0 + spanH / 2;

        const XB = 298;
        const XB1 = 446;
        const XC = 562;
        const XL = 702;
        const barW = 12;

        // Visual separation of muted callers zone on the far left.
        let maxSvgBottom = FLOW_H;
        if (inRoutes.length > 0) {
            const zoneY0 = Math.max(38, midY - inStackH / 2 - 12);
            const zoneH = inStackH + 24;
            maxSvgBottom = Math.max(maxSvgBottom, zoneY0 + zoneH + 16);
            svgEl(
                'rect',
                {
                    x: 6,
                    y: zoneY0,
                    width: 280,
                    height: zoneH,
                    rx: 8,
                    fill: 'var(--al-surface)',
                    stroke: 'var(--al-untouched)',
                    'stroke-dasharray': '4 3',
                },
                flowLayer,
            );
        }

        const callersHdr = svgEl(
            'text',
            {
                x: 14,
                y: 28,
                'font-size': 14.5,
                'font-weight': 700,
                fill: 'var(--al-ink-muted)',
                class: 'ws-rf-col-hdr',
            },
            flowLayer,
        );
        callersHdr.textContent = hasInRoutes ? 'Callers (into origin)' : 'Callers (none)';

        const calleesHdr = svgEl(
            'text',
            { x: XC, y: 28, 'font-size': 14.5, 'font-weight': 700, fill: INK, class: 'ws-rf-col-hdr' },
            flowLayer,
        );
        calleesHdr.textContent = hasOutRoutes ? 'Modules it calls' : 'Modules it calls (none)';

        const landsHdr = svgEl(
            'text',
            { x: XL, y: 28, 'font-size': 14.5, 'font-weight': 700, fill: INK, class: 'ws-rf-col-hdr' },
            flowLayer,
        );
        landsHdr.textContent = 'Where it lands';

        // Callers -> Origin (muted fill, same linear width scale k).
        const boxH = Math.max(sumOutMs * k, sumInMs * k + 14 * inRoutes.length, 96) + 52;
        const by = Math.max(44, Math.min(botY - boxH, midY - boxH / 2));
        let yi = midY - (sumInMs * k) / 2;
        let ycal = midY - inStackH / 2;

        for (const r of inRoutes) {
            const h = cH(r.unionMs);
            drawFlowBand(
                flowLayer,
                244,
                ycal,
                h,
                XB,
                yi,
                h,
                heatColor(r.unionMs, th),
                r.noImport,
                0.72,
                showTip,
                routeTip(r),
                () => onOriginChange(r.callerFolder),
            );
            const stub = svgEl(
                'rect',
                {
                    x: 232,
                    y: ycal,
                    width: barW,
                    height: h,
                    fill: 'var(--al-untouched)',
                    stroke: CANVAS,
                    class: 'ws-rf-hit',
                },
                flowLayer,
            );
            stub.addEventListener('click', () => onOriginChange(r.callerFolder));
            showTip(stub, () => routeTip(r));

            const cLbl = svgEl(
                'text',
                {
                    x: 226,
                    y: ycal + h / 2 + 5,
                    'text-anchor': 'end',
                    'font-size': 14.5,
                    'font-weight': 600,
                    fill: 'var(--al-ink-muted)',
                    class: 'ws-rf-lbl ws-rf-hit',
                },
                flowLayer,
            );
            const msStr = fmtMs(r.unionMs);
            const msWidth = msStr.length * (14.5 * 0.65) + 8;
            const folderBudget = Math.max(44, 212 - msWidth);
            cLbl.textContent = `${truncateText(r.callerFolder, folderBudget, 14.5)} ${msStr}`;
            cLbl.addEventListener('click', () => onOriginChange(r.callerFolder));
            showTip(cLbl, () => routeTip(r));

            ycal += h + inGap;
            yi += h;
        }
        maxSvgBottom = Math.max(maxSvgBottom, by + boxH + 18, ycal + 16);

        // Origin block with START beacon (geometric ring+play stays visible without labels).
        const originGroup = svgEl('g', { class: 'ws-rf-origin', 'data-rf-origin': origin }, flowLayer);
        svgEl(
            'rect',
            {
                x: XB - 4,
                y: by - 4,
                width: XB1 - XB + 8,
                height: boxH + 8,
                rx: 10,
                fill: 'none',
                stroke: INK,
                'stroke-opacity': 0.22,
                'stroke-width': 4,
            },
            originGroup,
        );
        svgEl('rect', { x: XB, y: by, width: XB1 - XB, height: boxH, rx: 7, fill: INK }, originGroup);
        const cxOrigin = (XB + XB1) / 2;
        const beaconY = by + 24;
        svgEl(
            'circle',
            {
                cx: cxOrigin,
                cy: beaconY,
                r: 12,
                fill: CANVAS,
                stroke: CANVAS,
                'stroke-width': 2.5,
                class: 'ws-rf-start-mark',
            },
            originGroup,
        );
        svgEl(
            'path',
            {
                d: `M${cxOrigin - 3.5},${beaconY - 5} L${cxOrigin + 5.5},${beaconY} L${cxOrigin - 3.5},${beaconY + 5} Z`,
                fill: INK,
                class: 'ws-rf-start-mark',
            },
            originGroup,
        );

        const startPill = svgEl('g', { class: 'ws-rf-pill' }, originGroup);
        svgEl(
            'rect',
            {
                x: cxOrigin - 36,
                y: by - 13,
                width: 72,
                height: 22,
                rx: 11,
                fill: CANVAS,
                stroke: INK,
                'stroke-width': 1.5,
            },
            startPill,
        );
        const startTxt = svgEl(
            'text',
            { x: cxOrigin, y: by + 3, 'text-anchor': 'middle', 'font-size': 14.5, 'font-weight': 800, fill: INK },
            startPill,
        );
        startTxt.textContent = 'START';

        const slashIdx = origin.lastIndexOf('/');
        const line1 = slashIdx >= 0 ? `${origin.slice(0, slashIdx + 1)}` : '';
        const line2 = slashIdx >= 0 ? origin.slice(slashIdx + 1) : origin;
        const textMidY = Math.max(beaconY + 30, by + boxH / 2);
        if (line1) {
            const t1 = svgEl(
                'text',
                {
                    x: cxOrigin,
                    y: textMidY - 7,
                    'text-anchor': 'middle',
                    'font-size': 14.5,
                    'font-weight': 600,
                    fill: CANVAS,
                },
                originGroup,
            );
            t1.textContent = truncateText(line1, XB1 - XB - 8, 14.5);
        }
        const t2 = svgEl(
            'text',
            {
                x: cxOrigin,
                y: line1 ? textMidY + 14 : textMidY + 5,
                'text-anchor': 'middle',
                'font-size': 14.5,
                'font-weight': 700,
                fill: CANVAS,
            },
            originGroup,
        );
        t2.textContent = truncateText(line2, XB1 - XB - 6, 14.5);

        // Origin -> Callees -> Where it lands.
        let yo = midY - (sumOutMs * k) / 2;
        let yc = Math.max(48, midY - outStackH / 2);
        let lastLandLabelY = -1e9;

        for (const plan of outPlan) {
            const { r, lands } = plan;
            const h = cH(r.unionMs);
            const landsH = lands.reduce((s, l) => s + cH(l.unionMs), 0);
            const blockH = Math.max(h, landsH);
            const color = heatColor(r.unionMs, th);

            drawFlowBand(flowLayer, XB1, yo, h, XC, yc, h, color, r.noImport, 0.9, showTip, routeTip(r), () =>
                onOriginChange(r.calleeFolder),
            );

            const cBar = svgEl(
                'rect',
                {
                    x: XC,
                    y: yc,
                    width: barW,
                    height: h,
                    fill: 'var(--al-untouched)',
                    stroke: CANVAS,
                    class: 'ws-rf-hit',
                    'data-rf-callee-bar': r.calleeFolder,
                },
                flowLayer,
            );
            cBar.addEventListener('click', () => onOriginChange(r.calleeFolder));
            showTip(cBar, () => routeTip(r));

            const cLbl = svgEl(
                'text',
                {
                    x: XC + barW + 6,
                    y: yc - 5,
                    'font-size': 14.5,
                    'font-weight': 700,
                    class: 'ws-rf-lbl ws-rf-hit',
                    'data-rf-callee': r.calleeFolder,
                },
                flowLayer,
            );
            cLbl.textContent = `${r.calleeFolder} ${fmtMs(r.unionMs)}`;
            cLbl.addEventListener('click', () => onOriginChange(r.calleeFolder));
            showTip(cLbl, () => routeTip(r));

            let yl = yc;
            for (const land of lands) {
                const hh = cH(land.unionMs);
                const subFact = minimap.byUnit.get(land.folder);
                const landSelfMs = subFact?.selfMs ?? 0;

                drawFlowBand(
                    flowLayer,
                    XC + barW,
                    yl,
                    hh,
                    XL,
                    yl,
                    hh,
                    color,
                    r.noImport,
                    0.82,
                    showTip,
                    routeTip(r, land),
                    () => onOriginChange(r.calleeFolder),
                );

                const lBar = svgEl(
                    'rect',
                    {
                        x: XL,
                        y: yl,
                        width: barW,
                        height: hh,
                        fill: fillForSelfMs(landSelfMs, minimap.maxSelfMs),
                        stroke: 'var(--al-line)',
                        'stroke-width': 0.8,
                        class: 'ws-rf-hit',
                    },
                    flowLayer,
                );
                lBar.addEventListener('click', () => onOriginChange(r.calleeFolder));
                showTip(lBar, () => routeTip(r, land));

                const rawLabelY = yl + hh / 2 + 5;
                const labelY = Math.max(rawLabelY, lastLandLabelY + 16);
                lastLandLabelY = labelY;
                if (Math.abs(labelY - rawLabelY) > 2) {
                    svgEl(
                        'line',
                        {
                            x1: XL + barW + 1,
                            y1: yl + hh / 2,
                            x2: XL + barW + 5,
                            y2: labelY - 4,
                            stroke: 'var(--al-untouched)',
                            'stroke-width': 1,
                        },
                        flowLayer,
                    );
                }
                const shortName = landingDisplayLabel(land.folder, r.calleeFolder);
                const lLbl = svgEl(
                    'text',
                    {
                        x: XL + barW + 8,
                        y: labelY,
                        'font-size': 14.5,
                        class: 'ws-rf-lbl ws-rf-hit ws-rf-landing-lbl',
                        'data-rf-landing': land.folder,
                    },
                    flowLayer,
                );
                const msStr = fmtMs(land.unionMs);
                const msWidth = msStr.length * (14.5 * 0.65) + 8;
                const folderBudget = Math.max(24, FLOW_W - (XL + barW + 8) - 8 - msWidth);
                lLbl.textContent = `${truncateText(shortName, folderBudget, 14.5)} ${msStr}`;
                lLbl.addEventListener('click', () => onOriginChange(r.calleeFolder));
                showTip(lLbl, () => routeTip(r, land));

                yl += hh;
            }

            yo += h;
            maxSvgBottom = Math.max(maxSvgBottom, lastLandLabelY + 20, yl + 16);
            yc = Math.max(yc + blockH + outGap, lastLandLabelY + 26);
        }

        if (hiddenCount > 0) {
            const noteY = Math.max(FLOW_H - 12, maxSvgBottom + 8);
            const note = svgEl(
                'text',
                { x: 14, y: noteY, 'font-size': 14, fill: 'var(--al-ink-muted)', class: 'ws-rf-lbl' },
                flowLayer,
            );
            note.textContent = `${hiddenCount} smaller route${hiddenCount === 1 ? '' : 's'} not drawn.`;
            maxSvgBottom = Math.max(maxSvgBottom, noteY + 14);
        }
        flowSvg.setAttribute('viewBox', `0 0 ${FLOW_W} ${Math.ceil(maxSvgBottom)}`);

        leftHost.replaceChildren(flowSvg);
    };

    const render = () => {
        tip.hidden = true;
        for (const [m, b] of modeButtons) {
            b.classList.toggle('active', m === currentMode);
            b.setAttribute('aria-pressed', String(m === currentMode));
        }
        host.dataset.runtimeMode = currentMode;
        body.classList.toggle('ws-rf-with-mm', currentMode === 'flow-minimap');
        mmWrap.hidden = currentMode !== 'flow-minimap';
        heatLabel.hidden = currentMode !== 'table';
        impLabel.hidden = currentMode !== 'table';
        overviewBtn.hidden = currentOrigin === null;
        originSelect.value = currentOrigin ?? '@overview';

        lastScalePxPerMs = null;

        if (!currentOrigin) {
            const topRoutes = routes.slice(0, OVERVIEW_MAX);
            lastShownRoutes = topRoutes.length;
            const hottest = topRoutes[0];
            titleEl.textContent = hottest
                ? `Overview: hottest path is ${hottest.callerFolder} → ${hottest.calleeFolder} (${fmtMs(hottest.unionMs)})`
                : 'Overview: top runtime routes';
            renderLegend(false, currentMode);
            renderOverviewList(topRoutes);
            if (currentMode === 'flow-minimap') {
                renderMinimapOverlay(null, [], [], topRoutes);
            }
            return;
        }

        const allOut = measuredRoutes.filter((r) => r.callerFolder === currentOrigin);
        const allIn = measuredRoutes.filter((r) => r.calleeFolder === currentOrigin);
        const visibleOut = routes.filter((r) => r.callerFolder === currentOrigin);
        const visibleIn = routes.filter((r) => r.calleeFolder === currentOrigin);
        renderLegend(true, currentMode);

        if (currentMode === 'table') {
            lastShownRoutes = visibleOut.length + visibleIn.length;
            titleEl.textContent = `Who ${currentOrigin} sends time to, and who sends it time`;
            renderSortedTable(currentOrigin, visibleOut, visibleIn);
            return;
        }

        const outs = visibleOut.slice(0, OUT_MAX);
        const ins = visibleIn.slice(0, IN_MAX);
        lastShownRoutes = outs.length + ins.length;
        const hiddenCount = Math.max(0, allOut.length - outs.length) + Math.max(0, allIn.length - ins.length);
        const outWord = allOut.length
            ? `calls ${allOut.length} module${allOut.length === 1 ? '' : 's'}`
            : 'calls no other module';
        const inWord = allIn.length ? `${allIn.length} caller${allIn.length === 1 ? '' : 's'} into it` : 'no callers';
        titleEl.textContent = `Start: ${currentOrigin} — ${outWord}; ${inWord}${hiddenCount ? ` (${hiddenCount} smaller omitted)` : ''}.`;

        renderOriginFlowSvg(currentOrigin, outs, ins, hiddenCount, visibleOut.length > 0, visibleIn.length > 0);
        if (currentMode === 'flow-minimap') {
            renderMinimapOverlay(currentOrigin, outs, ins, []);
        }
    };

    heatChk.onchange = () => {
        showHeat = heatChk.checked;
        render();
    };
    impChk.onchange = () => {
        showUnusedImports = impChk.checked;
        render();
    };

    const update = (origin: string | null | undefined, mode: RuntimeViewMode) => {
        currentOrigin = origin === undefined ? defaultOrigin : origin && minimap.moduleSet.has(origin) ? origin : null;
        currentMode = mode;
        hoveredOverviewRoute = null;
        render();
    };

    render();

    return {
        host,
        update,
        diagnostics: () => {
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
                origin: currentOrigin,
                mode: currentMode,
                routeCount: routes.length,
                shownRoutes: lastShownRoutes,
                minimapRects: rects,
                hottestFolder: hottest ? { path: hottest.path, selfMs: hottest.selfMs } : null,
                hottestRoute,
                scalePxPerMs: lastScalePxPerMs,
            };
        },
        dispose: () => {
            host.remove();
        },
    };
}
