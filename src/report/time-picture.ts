// @feature checked-change-reports

import type { FlowSide } from '../review/model';
import type {
    ReportTimingBar,
    ReportTimingInstant,
    ReportTimings,
    ReportTimingSide,
    ReportTimingTrack,
    TimingUnit,
} from './model';
import { advance, PICTURE_FONTS, wrap, type Point, type Rect, type TextClass } from './picture';

// @topic svg-diagram-drawing
export interface TimeTextRun {
    text: string;
    cls: TextClass;
    x: number;
    y: number;
    w: number;
    anchor?: 'start' | 'middle' | 'end';
    cautionPrefix?: boolean;
    muted?: boolean;
}

// @topic svg-diagram-drawing
export interface TimeBarGeometry {
    bar?: ReportTimingBar;
    trackId: string;
    side: FlowSide;
    kind: 'heatLow' | 'heatMid' | 'heatHigh' | 'unmeasured' | 'missing';
    rect: Rect;
    panelId: string;
    lines: TimeTextRun[];
    leader?: [Point, Point];
    ariaLabel: string;
}

// @topic svg-diagram-drawing
export interface TimeInstantGeometry {
    instant: ReportTimingInstant;
    lineX: number;
    point: Point;
    lineTop: number;
    lineBottom: number;
    text: TimeTextRun;
    panelId: string;
    ariaLabel: string;
}

// @topic svg-diagram-drawing
export interface TimeTrackGeometry {
    track: ReportTimingTrack;
    side: FlowSide;
    frame: Rect;
    labelLines: TimeTextRun[];
    bars: TimeBarGeometry[];
    instants: TimeInstantGeometry[];
}

// @topic svg-diagram-drawing
export interface TimeGroupGeometry {
    side: ReportTimingSide;
    frame: Rect;
    header: Rect;
    headerLines: TimeTextRun[];
    tracks: TimeTrackGeometry[];
}

// @topic svg-diagram-drawing
export interface TimeTickGeometry {
    us: number;
    x: number;
    gridTop: number;
    gridBottom: number;
    label?: TimeTextRun;
}

// @topic svg-diagram-drawing
export interface TimePictureGeometry {
    timings: ReportTimings;
    width: number;
    height: number;
    plotX: number;
    plotWidth: number;
    plotTop: number;
    plotBottom: number;
    groups: TimeGroupGeometry[];
    ticks: TimeTickGeometry[];
    axisLabel: TimeTextRun[];
}

const PAD = 12;
const IN_PAD = 8;
const LABEL_COL_W = 148;
const PLOT_GAP = 12;
const RIGHT_PAD = 18;
const BAR_H = 24;
const BAR_PAD_X = 6;
const SUBROW_GAP = 6;
const STACK_ROW_H = 17;
const INSTANT_ROW_H = 18;
const TRACK_PAD_Y = 8;
const GROUP_GAP = 14;
const AXIS_H = 44;
const MIN_BAR_W = 2;
const MAX_TIME_W = 960;
const MIN_TIME_W = 380;
const MAX_RATIO = 2;
const LINE = 1.35;

const UNIT_SCALE: Record<TimingUnit, { divisor: number; suffix: string }> = {
    us: { divisor: 1, suffix: 'µs' },
    ms: { divisor: 1_000, suffix: 'ms' },
    s: { divisor: 1_000_000, suffix: 's' },
};

function trimDecimals(n: number, maxDec: number): string {
    const fixed = n.toFixed(maxDec);
    return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

// @topic svg-diagram-drawing
/** Formats a microsecond duration in the chart's unit, always printing a numeric value and unit. */
export function formatDuration(us: number, unit: TimingUnit): string {
    const { divisor, suffix } = UNIT_SCALE[unit];
    const val = us / divisor;
    if (val === 0) return `0 ${suffix}`;
    if (unit === 'us' && Number.isInteger(val)) return `${val} ${suffix}`;
    const dec = val >= 100 ? 1 : val >= 1 ? 2 : 3;
    return `${trimDecimals(val, dec)} ${suffix}`;
}

function barHeatKind(durUs: number, maxMeasuredDurUs: number): 'heatLow' | 'heatMid' | 'heatHigh' {
    if (maxMeasuredDurUs <= 0) return 'heatLow';
    const ratio = durUs / maxMeasuredDurUs;
    if (ratio >= 0.6) return 'heatHigh';
    if (ratio >= 0.2) return 'heatMid';
    return 'heatLow';
}

function formatBarLabel(bar: ReportTimingBar, unit: TimingUnit): { text: string; cautionPrefix: boolean } {
    const dur = formatDuration(bar.durUs, unit);
    const hasNotMeasured = /(not measured|unmeasured)/i.test(bar.name);
    const core = bar.unmeasured
        ? hasNotMeasured
            ? `${bar.name} · ${dur}`
            : `${bar.name} · ${dur} (not measured)`
        : `${bar.name} · ${dur}`;
    return { text: core, cautionPrefix: bar.resolutionUs !== undefined };
}

function provenanceText(side: ReportTimingSide, unit: TimingUnit): { text: string; caution: boolean } {
    const parts = [
        `source: ${side.sourcePath ?? 'missing'}`,
        `rev: ${side.revisionStatus}${side.revisionStatus === 'mismatch' && side.revisionDetail ? ` (${side.revisionDetail})` : ''}`,
    ];
    if (side.missingReason) {
        parts.push('not measured');
    }
    if (side.resolutionUs !== undefined) {
        parts.push(`poll: ${formatDuration(side.resolutionUs, unit)}`);
    }
    const caution =
        side.revisionStatus !== 'matched' ||
        side.resolutionUs !== undefined ||
        !side.sourcePath ||
        Boolean(side.missingReason);
    return { text: parts.join(' · '), caution };
}

function textWidth(cls: TextClass, text: string, cautionPrefix = false): number {
    return advance(cls, cautionPrefix ? `! ${text}` : text);
}

function lineHeight(cls: TextClass): number {
    return PICTURE_FONTS[cls].size * LINE;
}

function computeAtWidth(timings: ReportTimings, width: number): TimePictureGeometry {
    const plotX = PAD + LABEL_COL_W + PLOT_GAP;
    const plotWidth = Math.max(120, width - plotX - RIGHT_PAD);
    const axisMaxUs = timings.axisMaxUs > 0 ? timings.axisMaxUs : 1;

    const allMeasuredDurs = [timings.base, timings.head].flatMap((s) =>
        s.tracks.flatMap((t) => t.bars.filter((b) => !b.unmeasured).map((b) => b.durUs)),
    );
    const maxMeasuredDurUs = allMeasuredDurs.length ? Math.max(...allMeasuredDurs) : 0;

    let cursorY = PAD;
    const groups: TimeGroupGeometry[] = [];
    let plotTop = Number.POSITIVE_INFINITY;
    let plotBottom = 0;

    for (const [gi, side] of [timings.base, timings.head].entries()) {
        if (gi > 0) cursorY += GROUP_GAP;
        const groupTop = cursorY;
        const headerW = width - 2 * PAD;
        const titleText = side.run ? `${side.label} · ${side.run}` : side.label;
        const titleWrapped = wrap(titleText, 'title', headerW - 2 * IN_PAD);
        const prov = provenanceText(side, timings.unit);
        const provWrapped = wrap(prov.caution ? `! ${prov.text}` : prov.text, 'ref', headerW - 2 * IN_PAD);

        const headerLines: TimeTextRun[] = [];
        let hy = groupTop + IN_PAD;
        for (const line of titleWrapped) {
            headerLines.push({
                text: line,
                cls: 'title',
                x: PAD + IN_PAD,
                y: hy + PICTURE_FONTS.title.size,
                w: advance('title', line),
            });
            hy += lineHeight('title');
        }
        for (const [pi, line] of provWrapped.entries()) {
            const hasPrefix = pi === 0 && prov.caution && line.startsWith('! ');
            const clean = hasPrefix ? line.slice(2) : line;
            headerLines.push({
                text: clean,
                cls: 'ref',
                x: PAD + IN_PAD,
                y: hy + PICTURE_FONTS.ref.size,
                w: textWidth('ref', clean, hasPrefix),
                ...(hasPrefix ? { cautionPrefix: true } : {}),
                muted: true,
            });
            hy += lineHeight('ref');
        }
        const headerH = hy - groupTop + IN_PAD;
        const header: Rect = { x: PAD, y: groupTop, w: headerW, h: headerH };
        cursorY += headerH;

        const tracks: TimeTrackGeometry[] = [];
        for (const track of side.tracks) {
            const trackTop = cursorY;
            const labelWrapped = wrap(track.label, 'sub', LABEL_COL_W - IN_PAD);
            const trackMaxResUs = track.bars.reduce<number | undefined>(
                (m, b) =>
                    b.resolutionUs !== undefined ? (m === undefined ? b.resolutionUs : Math.max(m, b.resolutionUs)) : m,
                track.instants.reduce<number | undefined>(
                    (m, i) =>
                        i.resolutionUs !== undefined
                            ? m === undefined
                                ? i.resolutionUs
                                : Math.max(m, i.resolutionUs)
                            : m,
                    undefined,
                ),
            );
            const caveatWrapped =
                trackMaxResUs !== undefined
                    ? wrap(`! poll ${formatDuration(trackMaxResUs, timings.unit)}`, 'ref', LABEL_COL_W - IN_PAD)
                    : [];

            if (track.missing) {
                const barY = trackTop + TRACK_PAD_Y;
                const barRect: Rect = { x: plotX, y: barY, w: plotWidth, h: BAR_H };
                const msg = 'not measured';
                const textY = barY + BAR_H / 2 + PICTURE_FONTS.label.size * 0.35;
                const missingBar: TimeBarGeometry = {
                    trackId: track.id,
                    side: side.side,
                    kind: 'missing',
                    rect: barRect,
                    panelId: track.panelId,
                    lines: [
                        {
                            text: msg,
                            cls: 'label',
                            x: plotX + BAR_PAD_X + 2,
                            y: textY,
                            w: advance('label', msg),
                        },
                    ],
                    ariaLabel: `${side.label} ${track.label}: not measured`,
                };
                const leftH = labelWrapped.length * lineHeight('sub') + caveatWrapped.length * lineHeight('ref');
                const trackH = Math.max(leftH, BAR_H) + 2 * TRACK_PAD_Y;
                const labelLines = buildTrackLabelLines(
                    labelWrapped,
                    caveatWrapped,
                    PAD + IN_PAD,
                    trackTop + TRACK_PAD_Y,
                );
                plotTop = Math.min(plotTop, barY);
                plotBottom = Math.max(plotBottom, barY + BAR_H);
                tracks.push({
                    track,
                    side: side.side,
                    frame: { x: PAD, y: trackTop, w: headerW, h: trackH },
                    labelLines,
                    bars: [missingBar],
                    instants: [],
                });
                cursorY += trackH;
                continue;
            }

            // Assign bars to subRows so bars on the same subRow never overlap horizontally.
            type PlacedBar = {
                bar: ReportTimingBar;
                x: number;
                w: number;
                subRow: number;
            };
            const subRowBars: Array<Array<{ x: number; end: number }>> = [];
            const placedBars: PlacedBar[] = [];
            for (const bar of track.bars) {
                const rawW = (bar.durUs / axisMaxUs) * plotWidth;
                const w = rawW < MIN_BAR_W ? MIN_BAR_W : rawW;
                let x = plotX + (bar.startUs / axisMaxUs) * plotWidth;
                if (x + w > plotX + plotWidth) {
                    x = Math.max(plotX, plotX + plotWidth - w);
                }
                let subRow = 0;
                while (true) {
                    const rowItems = subRowBars[subRow] ?? [];
                    const clash = rowItems.some((it) => x < it.end + 2 && it.x < x + w + 2);
                    if (!clash) {
                        rowItems.push({ x, end: x + w });
                        subRowBars[subRow] = rowItems;
                        break;
                    }
                    subRow++;
                }
                placedBars.push({ bar, x, w, subRow });
            }

            // Place labels per subRow (inside -> beside -> stacked above).
            interface SubRowLayout {
                aboveRows: Array<Array<[number, number]>>;
                besideIntervals: Array<[number, number]>;
                items: Array<{
                    pb: PlacedBar;
                    placement: 'inside' | 'beside' | 'above';
                    lines: string[];
                    cautionPrefix: boolean;
                    lx: number;
                    aboveStartRow: number;
                    blockW: number;
                }>;
            }
            const rowCount = Math.max(1, subRowBars.length);
            const subLayouts: SubRowLayout[] = Array.from({ length: rowCount }, () => ({
                aboveRows: [],
                besideIntervals: [],
                items: [],
            }));
            const maxWrapW = Math.max(120, Math.min(plotWidth, Math.floor(plotWidth * 0.72)));

            for (const pb of placedBars) {
                const sl = subLayouts[pb.subRow]!;
                const { text, cautionPrefix } = formatBarLabel(pb.bar, timings.unit);
                const fullW = textWidth('label', text, cautionPrefix);
                if (fullW + 2 * BAR_PAD_X <= pb.w) {
                    sl.items.push({
                        pb,
                        placement: 'inside',
                        lines: [text],
                        cautionPrefix,
                        lx: pb.x + BAR_PAD_X,
                        aboveStartRow: 0,
                        blockW: fullW,
                    });
                    continue;
                }
                const besideX = pb.x + pb.w + BAR_PAD_X;
                const besideEnd = besideX + fullW;
                const hitsBar = (subRowBars[pb.subRow] ?? []).some(
                    (it) =>
                        (Math.abs(it.x - pb.x) > 0.01 || Math.abs(it.end - (pb.x + pb.w)) > 0.01) &&
                        pb.x + pb.w - 0.5 < it.end &&
                        it.x < besideEnd + 2,
                );
                const hitsBeside = sl.besideIntervals.some(([a, b]) => besideX - 2 < b && a < besideEnd + 2);
                if (besideEnd <= plotX + plotWidth && !hitsBar && !hitsBeside) {
                    sl.besideIntervals.push([besideX - 2, besideEnd + 2]);
                    sl.items.push({
                        pb,
                        placement: 'beside',
                        lines: [text],
                        cautionPrefix,
                        lx: besideX,
                        aboveStartRow: 0,
                        blockW: fullW,
                    });
                    continue;
                }
                const prefixed = cautionPrefix ? `! ${text}` : text;
                const wrapped = wrap(prefixed, 'label', maxWrapW);
                const blockW = Math.max(...wrapped.map((t) => advance('label', t)));
                const lx = Math.max(plotX, Math.min(pb.x, plotX + plotWidth - blockW));
                const span: [number, number] = [lx - 4, lx + blockW + 4];
                let startRow = 0;
                while (true) {
                    const ok = wrapped.every((_, idx) => {
                        const r = sl.aboveRows[startRow + idx] ?? [];
                        return !r.some(([a, b]) => span[0] < b && a < span[1]);
                    });
                    if (ok) break;
                    startRow++;
                }
                for (let idx = 0; idx < wrapped.length; idx++) {
                    const r = sl.aboveRows[startRow + idx] ?? [];
                    r.push(span);
                    sl.aboveRows[startRow + idx] = r;
                }
                sl.items.push({
                    pb,
                    placement: 'above',
                    lines: wrapped,
                    cautionPrefix,
                    lx,
                    aboveStartRow: startRow,
                    blockW,
                });
            }

            // Convert subRows into absolute coordinates.
            let subY = trackTop + TRACK_PAD_Y;
            const barsGeom: TimeBarGeometry[] = [];
            for (const sl of subLayouts) {
                const aboveH = sl.aboveRows.length ? sl.aboveRows.length * STACK_ROW_H + 4 : 0;
                const barY = subY + aboveH;
                for (const item of sl.items) {
                    const { pb } = item;
                    const barRect: Rect = { x: pb.x, y: barY, w: pb.w, h: BAR_H };
                    const kind = pb.bar.unmeasured ? 'unmeasured' : barHeatKind(pb.bar.durUs, maxMeasuredDurUs);
                    const lines: TimeTextRun[] = [];
                    let leader: [Point, Point] | undefined;

                    if (item.placement === 'inside' || item.placement === 'beside') {
                        const lineText = item.lines[0]!;
                        lines.push({
                            text: lineText,
                            cls: 'label',
                            x: item.lx,
                            y: barY + BAR_H / 2 + PICTURE_FONTS.label.size * 0.35,
                            w: item.blockW,
                            ...(item.cautionPrefix ? { cautionPrefix: true } : {}),
                        });
                    } else {
                        const bottomBaseline = barY - 6;
                        for (let li = 0; li < item.lines.length; li++) {
                            const rawLine = item.lines[li]!;
                            const hasPref = li === 0 && item.cautionPrefix && rawLine.startsWith('! ');
                            const clean = hasPref ? rawLine.slice(2) : rawLine;
                            const rowFromBottom = item.aboveStartRow + (item.lines.length - 1 - li);
                            const y = bottomBaseline - rowFromBottom * STACK_ROW_H;
                            lines.push({
                                text: clean,
                                cls: 'label',
                                x: item.lx,
                                y,
                                w: textWidth('label', clean, hasPref),
                                ...(hasPref ? { cautionPrefix: true } : {}),
                            });
                        }
                        const lo = Math.min(item.lx + 2, item.lx + item.blockW / 2);
                        const hi = Math.max(item.lx + item.blockW - 2, item.lx + item.blockW / 2);
                        const leaderX = Math.max(plotX + 1, Math.min(hi, Math.max(lo, pb.x + pb.w / 2)));
                        const bottomRowY = bottomBaseline - item.aboveStartRow * STACK_ROW_H + 3;
                        if (barY - bottomRowY >= 2) {
                            leader = [
                                { x: leaderX, y: barY },
                                { x: leaderX, y: bottomRowY },
                            ];
                        }
                    }

                    barsGeom.push({
                        bar: pb.bar,
                        trackId: track.id,
                        side: side.side,
                        kind,
                        rect: barRect,
                        panelId: pb.bar.panelId,
                        lines,
                        ...(leader ? { leader } : {}),
                        ariaLabel: `${side.label} ${track.label} ${pb.bar.name}: ${formatDuration(pb.bar.durUs, timings.unit)}${pb.bar.unmeasured ? ' (not measured)' : ''}`,
                    });
                }
                subY = barY + BAR_H + SUBROW_GAP;
            }
            const barsBottom = subY - SUBROW_GAP;

            // Place instant markers below the bars so drop lines never cross above-bar labels.
            // Keep each event's measured x for its drop line and stagger glyphs vertically when clustered.
            const instantsGeom: TimeInstantGeometry[] = [];
            const instantRows: number[][] = [];
            for (const inst of track.instants) {
                const rawX = plotX + (inst.atUs / axisMaxUs) * plotWidth;
                const lineX = Math.max(plotX, Math.min(plotX + plotWidth, rawX));
                const cx = Math.max(plotX + 6, Math.min(plotX + plotWidth - 6, rawX));
                let row = 0;
                while (true) {
                    const rowXs = instantRows[row] ?? [];
                    if (!rowXs.some((prevX) => Math.abs(cx - prevX) < 16)) {
                        rowXs.push(cx);
                        instantRows[row] = rowXs;
                        break;
                    }
                    row++;
                }
                const cy = barsBottom + row * INSTANT_ROW_H + INSTANT_ROW_H / 2 + 2;
                const glyph = '⟲';
                const gw = advance('label', glyph);
                instantsGeom.push({
                    instant: inst,
                    lineX,
                    point: { x: cx, y: cy },
                    lineTop: barsBottom,
                    lineBottom: cy - 5,
                    text: {
                        text: glyph,
                        cls: 'label',
                        x: cx,
                        y: cy + PICTURE_FONTS.label.size * 0.35,
                        w: gw,
                        anchor: 'middle',
                    },
                    panelId: inst.panelId,
                    ariaLabel: `${side.label} ${track.label} ${inst.name} at ${formatDuration(inst.atUs, timings.unit)}`,
                });
            }
            const instantStripH = instantRows.length * INSTANT_ROW_H;
            const plotContentBottom = barsBottom + instantStripH;
            const plotH = plotContentBottom - (trackTop + TRACK_PAD_Y);

            const leftH = labelWrapped.length * lineHeight('sub') + caveatWrapped.length * lineHeight('ref');
            const trackH = Math.max(leftH, plotH) + 2 * TRACK_PAD_Y;
            const labelLines = buildTrackLabelLines(labelWrapped, caveatWrapped, PAD + IN_PAD, trackTop + TRACK_PAD_Y);
            plotTop = Math.min(plotTop, trackTop + TRACK_PAD_Y);
            plotBottom = Math.max(plotBottom, plotContentBottom);

            tracks.push({
                track,
                side: side.side,
                frame: { x: PAD, y: trackTop, w: headerW, h: trackH },
                labelLines,
                bars: barsGeom,
                instants: instantsGeom,
            });
            cursorY += trackH;
        }

        groups.push({
            side,
            frame: { x: PAD, y: groupTop, w: headerW, h: cursorY - groupTop },
            header,
            headerLines,
            tracks,
        });
    }

    if (!Number.isFinite(plotTop)) plotTop = PAD;
    if (plotBottom < plotTop) plotBottom = cursorY;

    // Shared X-axis ticks & label below the last group.
    const axisY = cursorY + 8;
    const tickItems = timings.ticksUs.map((us) => ({
        us,
        x: plotX + Math.min(1, Math.max(0, us / axisMaxUs)) * plotWidth,
        text: formatDuration(us, timings.unit),
    }));
    const tickBox = (item: (typeof tickItems)[number], idx: number) => {
        const w = advance('ref', item.text);
        if (idx === 0) return { anchor: 'start' as const, left: item.x, right: item.x + w, w };
        if (idx === tickItems.length - 1 || item.x + w / 2 > plotX + plotWidth + 2) {
            return { anchor: 'end' as const, left: item.x - w, right: item.x, w };
        }
        return { anchor: 'middle' as const, left: item.x - w / 2, right: item.x + w / 2, w };
    };
    const showTick = new Set<number>();
    const placedTickBoxes: Array<[number, number]> = [];
    const tryAddTick = (idx: number) => {
        const item = tickItems[idx];
        if (!item) return;
        const box = tickBox(item, idx);
        if (placedTickBoxes.some(([a, b]) => box.left - 8 < b && a < box.right + 8)) return;
        placedTickBoxes.push([box.left, box.right]);
        showTick.add(idx);
    };
    tryAddTick(0);
    if (tickItems.length > 1) tryAddTick(tickItems.length - 1);
    for (let i = 1; i < tickItems.length - 1; i++) tryAddTick(i);

    const ticks: TimeTickGeometry[] = tickItems.map((item, idx) => {
        let label: TimeTextRun | undefined;
        if (showTick.has(idx)) {
            const box = tickBox(item, idx);
            label = {
                text: item.text,
                cls: 'ref',
                x: item.x,
                y: axisY + 18,
                w: box.w,
                anchor: box.anchor,
                muted: true,
            };
        }
        return {
            us: item.us,
            x: item.x,
            gridTop: groups[0]?.tracks[0]?.frame.y ?? plotTop,
            gridBottom: cursorY,
            ...(label ? { label } : {}),
        };
    });

    const axisWrapped = wrap(timings.axisLabel, 'caption', plotWidth);
    const axisLabel: TimeTextRun[] = axisWrapped.map((line, i) => ({
        text: line,
        cls: 'caption',
        x: plotX + plotWidth / 2,
        y: axisY + 36 + i * lineHeight('caption'),
        w: advance('caption', line),
        anchor: 'middle',
        muted: true,
    }));

    const height = Math.ceil(axisY + AXIS_H + (axisWrapped.length - 1) * lineHeight('caption'));
    return {
        timings,
        width,
        height,
        plotX,
        plotWidth,
        plotTop,
        plotBottom,
        groups,
        ticks,
        axisLabel,
    };
}

function buildTrackLabelLines(
    labelWrapped: string[],
    caveatWrapped: string[],
    x: number,
    startY: number,
): TimeTextRun[] {
    const out: TimeTextRun[] = [];
    let y = startY;
    for (const line of labelWrapped) {
        out.push({
            text: line,
            cls: 'sub',
            x,
            y: y + PICTURE_FONTS.sub.size,
            w: advance('sub', line),
        });
        y += lineHeight('sub');
    }
    for (const [ci, line] of caveatWrapped.entries()) {
        const hasPref = ci === 0 && line.startsWith('! ');
        const clean = hasPref ? line.slice(2) : line;
        out.push({
            text: clean,
            cls: 'ref',
            x,
            y: y + PICTURE_FONTS.ref.size,
            w: textWidth('ref', clean, hasPref),
            ...(hasPref ? { cautionPrefix: true } : {}),
            muted: true,
        });
        y += lineHeight('ref');
    }
    return out;
}

// @topic svg-diagram-drawing
/**
 * Lays out the single shared-axis before/after time picture.
 * Height is determined strictly by its tracks (no dead-space padding); width is computed to keep `width <= 2 * height`.
 */
export function layoutTimePicture(timings: ReportTimings): TimePictureGeometry {
    const first = computeAtWidth(timings, 680);
    const w2 = Math.max(MIN_TIME_W, Math.min(MAX_TIME_W, Math.floor(MAX_RATIO * first.height)));
    const second = computeAtWidth(timings, w2);
    if (second.width <= MAX_RATIO * second.height) return second;
    const w3 = Math.max(MIN_TIME_W, Math.min(MAX_TIME_W, Math.floor(MAX_RATIO * second.height)));
    return computeAtWidth(timings, w3);
}
