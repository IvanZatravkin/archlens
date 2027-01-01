// @feature workspace-review-viewer

import type { RuntimeRouteFact } from '../runtime/model';
import {
    CANVAS,
    INK,
    boxHits,
    fillForSelfMs,
    fmtMs,
    heatColor,
    heatStroke,
    lastSegment,
    placeCollisionFreeLabel,
    svgEl,
    truncateText,
    type HeatThresholds,
    type LabelBox,
} from './runtime-marks';
import type { RuntimeTip } from './runtime-tips';
import type { MinimapTree, TreemapNode } from './treemap';

export const MINIMAP_BOUNDS = { x: 8, y: 30, width: 524, height: 642 };

// @topic svg-diagram-drawing
export function buildFixedMinimap(
    minimap: MinimapTree,
    minimapBase: SVGGElement,
    onOriginChange: (origin: string) => void,
    showTip: RuntimeTip,
    nodeTip: (node: TreemapNode) => string,
): void {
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
}

// @topic rect-geometry
export function regionCenter(minimap: MinimapTree, module: string): [number, number] | null {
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
}

function drawTopLevelLabels(minimapOverlay: SVGGElement, minimap: MinimapTree, taken: LabelBox[]): void {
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
}

function drawHottestLabel(
    minimapOverlay: SVGGElement,
    minimap: MinimapTree,
    taken: LabelBox[],
    mmBounds: { x0: number; y0: number; x1: number; y1: number },
): void {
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
        taken.push({ x: lx - 2, y: ly - 12, w: tw, h: 16 });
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
        taken.push({ x: lx - 2, y: ly - 12, w: maxWordW, h: 30 });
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
}

// @topic svg-diagram-drawing
export function labelSingleLevelModules(minimapOverlay: SVGGElement, minimap: MinimapTree, taken: LabelBox[]): void {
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
}

// @topic svg-diagram-drawing
export function outlineMinimapModule(
    minimapOverlay: SVGGElement,
    minimap: MinimapTree,
    mod: string,
    stroke: string,
    sw: number,
    dash: string,
    noImport: boolean,
): void {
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
}

// @topic svg-diagram-drawing
export function prepareMinimapOverlay(
    minimapOverlay: SVGGElement,
    minimap: MinimapTree,
): { taken: LabelBox[]; mmBounds: { x0: number; y0: number; x1: number; y1: number } } {
    minimapOverlay.replaceChildren();
    const taken: LabelBox[] = [];
    const mmBounds = {
        x0: MINIMAP_BOUNDS.x + 2,
        y0: MINIMAP_BOUNDS.y + 2,
        x1: MINIMAP_BOUNDS.x + MINIMAP_BOUNDS.width - 2,
        y1: MINIMAP_BOUNDS.y + MINIMAP_BOUNDS.height - 2,
    };
    drawTopLevelLabels(minimapOverlay, minimap, taken);
    drawHottestLabel(minimapOverlay, minimap, taken, mmBounds);
    return { taken, mmBounds };
}

// @topic svg-diagram-drawing
export function renderOriginMinimapOverlay(
    minimapOverlay: SVGGElement,
    minimap: MinimapTree,
    origin: string,
    outRoutes: readonly RuntimeRouteFact[],
    inRoutes: readonly RuntimeRouteFact[],
    th: HeatThresholds,
): void {
    const { taken, mmBounds } = prepareMinimapOverlay(minimapOverlay, minimap);
    for (const r of inRoutes)
        outlineMinimapModule(minimapOverlay, minimap, r.callerFolder, 'var(--al-ink-muted)', 1.8, '4 3', false);
    for (const r of outRoutes)
        outlineMinimapModule(
            minimapOverlay,
            minimap,
            r.calleeFolder,
            heatColor(r.unionMs, th),
            heatStroke(r.unionMs, th, 3.2),
            '',
            r.noImport,
        );
    outlineMinimapModule(minimapOverlay, minimap, origin, INK, 4.4, '', false);

    const oc = regionCenter(minimap, origin);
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
        const pc = regionCenter(minimap, r.calleeFolder);
        if (!pc) continue;
        placeCollisionFreeLabel(minimapOverlay, taken, lastSegment(r.calleeFolder), pc[0], pc[1], mmBounds, {
            fs: 11,
            bold: true,
        });
    }
    labelSingleLevelModules(minimapOverlay, minimap, taken);
}
