// @feature workspace-review-viewer

import type { RuntimeLandingFact, RuntimeRouteFact } from '../runtime/model';
import {
    drawFlowBand,
    fmtMs,
    heatColor,
    svgEl,
    truncateText,
    FLOW_H,
    FLOW_W,
    INK,
    CANVAS,
    type HeatThresholds,
} from './runtime-marks';
import { buildLandingFlowLayout, renderLandingBands } from './runtime-landings';
import type { RuntimeTip } from './runtime-tips';
import type { MinimapTree } from './treemap';

function drawCallerRoutes(
    flowLayer: SVGGElement,
    inRoutes: readonly RuntimeRouteFact[],
    hasInRoutes: boolean,
    hasOutRoutes: boolean,
    layout: ReturnType<typeof buildLandingFlowLayout>,
    th: HeatThresholds,
    showTip: RuntimeTip,
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string,
    onOriginChange: (origin: string) => void,
): { maxSvgBottom: number; boxH: number; by: number } {
    const { botY, inGap, k, cH, midY, sumInMs, sumOutMs, inStackH, XB, XC, XL, barW } = layout;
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
    return { maxSvgBottom, boxH, by };
}

function drawOriginBlock(
    flowLayer: SVGGElement,
    origin: string,
    layout: ReturnType<typeof buildLandingFlowLayout>,
    boxH: number,
    by: number,
): void {
    const { XB, XB1 } = layout;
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
}

function drawCalleeRoutes(
    flowLayer: SVGGElement,
    outRoutes: readonly RuntimeRouteFact[],
    minimap: MinimapTree,
    layout: ReturnType<typeof buildLandingFlowLayout>,
    th: HeatThresholds,
    showTip: RuntimeTip,
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string,
    onOriginChange: (origin: string) => void,
    initialBottom: number,
): number {
    const { outPlan, k, cH, sumOutMs, outStackH, midY, XB1, XC, XL, barW, outGap } = layout;
    let maxSvgBottom = initialBottom;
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
        const landingProgress = renderLandingBands(
            flowLayer,
            r,
            lands,
            color,
            XC,
            XL,
            barW,
            FLOW_W,
            yl,
            lastLandLabelY,
            cH,
            minimap.maxSelfMs,
            minimap.byUnit,
            showTip,
            routeTip,
            onOriginChange,
        );
        yl = landingProgress.nextY;
        lastLandLabelY = landingProgress.lastLabelY;

        yo += h;
        maxSvgBottom = Math.max(maxSvgBottom, lastLandLabelY + 20, yl + 16);
        yc = Math.max(yc + blockH + outGap, lastLandLabelY + 26);
    }
    return maxSvgBottom;
}

// @topic svg-diagram-drawing
export function createOriginFlowRenderer(
    flowSvg: SVGSVGElement,
    flowLayer: SVGGElement,
    leftHost: HTMLElement,
    minimap: MinimapTree,
    th: HeatThresholds,
    showTip: RuntimeTip,
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string,
    onOriginChange: (origin: string) => void,
    onScale: (scale: number) => void,
): (
    origin: string,
    outRoutes: readonly RuntimeRouteFact[],
    inRoutes: readonly RuntimeRouteFact[],
    hiddenCount: number,
    hasOutRoutes: boolean,
    hasInRoutes: boolean,
) => void {
    return (origin, outRoutes, inRoutes, hiddenCount, hasOutRoutes, hasInRoutes) => {
        flowLayer.replaceChildren();
        const layout = buildLandingFlowLayout(outRoutes, inRoutes, onScale);
        const caller = drawCallerRoutes(
            flowLayer,
            inRoutes,
            hasInRoutes,
            hasOutRoutes,
            layout,
            th,
            showTip,
            routeTip,
            onOriginChange,
        );
        drawOriginBlock(flowLayer, origin, layout, caller.boxH, caller.by);
        let maxSvgBottom = drawCalleeRoutes(
            flowLayer,
            outRoutes,
            minimap,
            layout,
            th,
            showTip,
            routeTip,
            onOriginChange,
            caller.maxSvgBottom,
        );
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
}
