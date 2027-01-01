// @feature workspace-review-viewer

import type { RuntimeRouteFact } from '../runtime/model';

const NS = 'http://www.w3.org/2000/svg';
export const FLOW_W = 874;
export const FLOW_H = 680;
export const INK = 'var(--al-ink)';
export const CANVAS = 'var(--al-canvas)';

// @topic visual-color-tokens
export interface HeatThresholds {
    high: number;
    mid: number;
}

// @topic rect-geometry
export interface LabelBox {
    x: number;
    y: number;
    w: number;
    h: number;
}

// @topic svg-diagram-drawing
export function svgEl<K extends keyof SVGElementTagNameMap>(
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

// @topic viewer-dom-inspection
export function fmtMs(ms: number): string {
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
    if (ms >= 10) return `${Math.round(ms)} ms`;
    return `${ms.toFixed(1)} ms`;
}

// @topic viewer-dom-inspection
export function fmtShare(share: number): string {
    return `${(share * 100).toFixed(1)}%`;
}

// @topic viewer-dom-inspection
export function fmtCalls(calls: number | null | undefined): string {
    if (calls === null || calls === undefined) return 'calls missing';
    return `${calls.toLocaleString('en-US')} calls`;
}

// @topic visual-color-tokens
export function computeThresholds(routes: readonly RuntimeRouteFact[]): HeatThresholds {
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

// @topic visual-color-tokens
export function heatColor(ms: number, th: HeatThresholds): string {
    return `var(--al-heat-${heatStep(ms, th)})`;
}

// @topic visual-color-tokens
export function heatStroke(ms: number, th: HeatThresholds, base: number): number {
    return base * HEAT_STROKE_SCALE[heatStep(ms, th)];
}

// @topic visual-color-tokens
/** Self time in thirds of the square-root scale, so small folders still separate from empty ones. */
export function fillForSelfMs(selfMs: number, maxSelfMs: number): string {
    if (selfMs <= 0 || maxSelfMs <= 0) return 'var(--al-surface)';
    const third = Math.min(2, Math.floor(Math.sqrt(selfMs / maxSelfMs) * 3));
    return `var(--al-heat-${(['low', 'mid', 'high'] as const)[third]})`;
}

// @topic viewer-dom-inspection
export function lastSegment(path: string): string {
    const idx = path.lastIndexOf('/');
    return idx >= 0 ? path.slice(idx + 1) : path;
}

// @topic viewer-dom-inspection
export function landingDisplayLabel(landingFolder: string, calleeModule: string): string {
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

// @topic text-truncation
export function truncateText(text: string, maxWidthPx: number, fontSize: number): string {
    const charW = fontSize * 0.62;
    const maxChars = Math.floor(maxWidthPx / charW);
    if (maxChars <= 2) return '';
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars - 1)}…`;
}

// @topic rect-geometry
export function boxHits(a: LabelBox, b: LabelBox): boolean {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

// @topic svg-diagram-drawing
export function placeCollisionFreeLabel(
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

// @topic svg-diagram-drawing
export function drawFlowBand(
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

// @topic svg-diagram-drawing
export function drawStraightArrow(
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
