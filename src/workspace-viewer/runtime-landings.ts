// @feature workspace-review-viewer

import type { RuntimeLandingFact, RuntimeRouteFact } from '../runtime/model';
import { drawFlowBand, fillForSelfMs, fmtMs, landingDisplayLabel, svgEl, truncateText } from './runtime-marks';
import type { RuntimeTip } from './runtime-tips';
import type { TreemapNode } from './treemap';

// @topic source-map-runtime
export function moduleLandings(route: RuntimeRouteFact): RuntimeLandingFact[] {
    const raw = route.landings?.length
        ? route.landings
        : [{ folder: route.calleeFolder, unionMs: route.unionMs, share: route.share }];
    const minMs = Math.max(2, route.unionMs * 0.06);
    const significant = raw.filter((l) => l.unionMs >= minMs);
    return significant.length > 0 ? significant : [raw[0]!];
}

// @topic svg-diagram-drawing
export function buildLandingFlowLayout(
    outRoutes: readonly RuntimeRouteFact[],
    inRoutes: readonly RuntimeRouteFact[],
    onScale: (scale: number) => void,
) {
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
    const availIn = Math.max(80, botY - topY - inGap * Math.max(0, inRoutes.length - 1) - 14 * inRoutes.length - 64);
    const k = Math.min(0.62, availOut / Math.max(1, totalSlotMs), availIn / Math.max(1, sumInMs));
    onScale(k);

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
    return {
        outPlan,
        topY,
        botY,
        outGap,
        inGap,
        k,
        cH,
        sumOutMs,
        sumInMs,
        outStackH,
        inStackH,
        midY,
        XB,
        XB1,
        XC,
        XL,
        barW,
    };
}

// @topic svg-diagram-drawing
export interface LandingBandProgress {
    nextY: number;
    lastLabelY: number;
}

// @topic svg-diagram-drawing
export function renderLandingBands(
    flowLayer: SVGGElement,
    route: RuntimeRouteFact,
    lands: readonly RuntimeLandingFact[],
    color: string,
    calleeX: number,
    landingX: number,
    barW: number,
    flowWidth: number,
    startY: number,
    lastLabelY: number,
    scaleHeight: (ms: number) => number,
    maxSelfMs: number,
    byUnit: ReadonlyMap<string, TreemapNode>,
    showTip: RuntimeTip,
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string,
    onOriginChange: (origin: string) => void,
): LandingBandProgress {
    let y = startY;
    let nextLabelY = lastLabelY;
    for (const land of lands) {
        const hh = scaleHeight(land.unionMs);
        const subFact = byUnit.get(land.folder);
        const landSelfMs = subFact?.selfMs ?? 0;

        drawFlowBand(
            flowLayer,
            calleeX + barW,
            y,
            hh,
            landingX,
            y,
            hh,
            color,
            route.noImport,
            0.82,
            showTip,
            routeTip(route, land),
            () => onOriginChange(route.calleeFolder),
        );

        const lBar = svgEl(
            'rect',
            {
                x: landingX,
                y,
                width: barW,
                height: hh,
                fill: fillForSelfMs(landSelfMs, maxSelfMs),
                stroke: 'var(--al-line)',
                'stroke-width': 0.8,
                class: 'ws-rf-hit',
            },
            flowLayer,
        );
        lBar.addEventListener('click', () => onOriginChange(route.calleeFolder));
        showTip(lBar, () => routeTip(route, land));

        const rawLabelY = y + hh / 2 + 5;
        const labelY = Math.max(rawLabelY, nextLabelY + 16);
        nextLabelY = labelY;
        if (Math.abs(labelY - rawLabelY) > 2) {
            svgEl(
                'line',
                {
                    x1: landingX + barW + 1,
                    y1: y + hh / 2,
                    x2: landingX + barW + 5,
                    y2: labelY - 4,
                    stroke: 'var(--al-untouched)',
                    'stroke-width': 1,
                },
                flowLayer,
            );
        }
        const shortName = landingDisplayLabel(land.folder, route.calleeFolder);
        const lLbl = svgEl(
            'text',
            {
                x: landingX + barW + 8,
                y: labelY,
                'font-size': 14.5,
                class: 'ws-rf-lbl ws-rf-hit ws-rf-landing-lbl',
                'data-rf-landing': land.folder,
            },
            flowLayer,
        );
        const msStr = fmtMs(land.unionMs);
        const msWidth = msStr.length * (14.5 * 0.65) + 8;
        const folderBudget = Math.max(24, flowWidth - (landingX + barW + 8) - 8 - msWidth);
        lLbl.textContent = `${truncateText(shortName, folderBudget, 14.5)} ${msStr}`;
        lLbl.addEventListener('click', () => onOriginChange(route.calleeFolder));
        showTip(lLbl, () => routeTip(route, land));

        y += hh;
    }
    return { nextY: y, lastLabelY: nextLabelY };
}
