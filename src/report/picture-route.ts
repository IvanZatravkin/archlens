// @feature checked-change-reports

export const PIN_CLEARANCE = 14;
export const PARALLEL_WIRE_GAP = 8;
export const MIN_WIRE_CLEARANCE = 5;
export const MIN_BUNDLE_WIRE_CLEARANCE = 6;

// @topic rect-geometry
export interface RoutePoint {
    x: number;
    y: number;
}

// @topic rect-geometry
export interface RouteRect extends RoutePoint {
    w: number;
    h: number;
}

export type RouteSegment = readonly [RoutePoint, RoutePoint];

export interface LabelLineSpec {
    text: string;
    cls: string;
    x: number;
    y: number;
    w: number;
}

export interface LabelPlacement<TLine extends LabelLineSpec = LabelLineSpec> {
    lines: TLine[];
    proofPill?: RouteRect & { text: string; cls: string };
}

// @topic rect-geometry
export function rectsOverlap(a: RouteRect, b: RouteRect): boolean {
    return a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;
}

// @topic rect-geometry
export function segmentCrossesRect(r: RouteRect, p: RoutePoint, q: RoutePoint): boolean {
    if (Math.abs(p.y - q.y) <= 0.5) {
        const [a, b] = [Math.min(p.x, q.x), Math.max(p.x, q.x)];
        return p.y > r.y + 0.5 && p.y < r.y + r.h - 0.5 && a < r.x + r.w - 0.5 && b > r.x + 0.5;
    }
    const [a, b] = [Math.min(p.y, q.y), Math.max(p.y, q.y)];
    return p.x > r.x + 0.5 && p.x < r.x + r.w - 0.5 && a < r.y + r.h - 0.5 && b > r.y + 0.5;
}

// @topic rect-geometry
export function lineTightRect(t: LabelLineSpec, fontSize: number): RouteRect {
    return {
        x: t.x,
        y: t.y - fontSize,
        w: t.w,
        h: fontSize * 1.25,
    };
}

// @topic rect-geometry
export function lineHitRect(t: LabelLineSpec, fontSize: number): RouteRect {
    return {
        x: t.x - 1,
        y: t.y - fontSize * 1.15,
        w: t.w + 2,
        h: fontSize * 1.45,
    };
}

// @topic orthogonal-edge-routing
export function pointsToSegments(points: readonly RoutePoint[]): RouteSegment[] {
    const out: RouteSegment[] = [];
    for (let i = 1; i < points.length; i++) {
        out.push([points[i - 1]!, points[i]!]);
    }
    return out;
}

// @topic orthogonal-edge-routing
/** Parses `M`/`L` orthogonal rail commands from bundle bracket SVG path strings. */
export function parseBracketSegments(bracketPaths: readonly string[]): RouteSegment[] {
    const segs: RouteSegment[] = [];
    const re = /([ML])\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)/g;
    for (const d of bracketPaths) {
        const pts: RoutePoint[] = [];
        let m: RegExpExecArray | null;
        re.lastIndex = 0;
        while ((m = re.exec(d)) !== null) {
            const pt: RoutePoint = { x: Number(m[2]), y: Number(m[3]) };
            if (m[1] === 'L' && pts.length > 0) {
                segs.push([pts[pts.length - 1]!, pt]);
            }
            pts.push(pt);
        }
    }
    return segs;
}

export interface GapBounds {
    minX: number;
    maxX: number;
}

// @topic orthogonal-edge-routing
/**
 * Separates y-overlapping vertical segments of distinct cross-lane routes by at least `PARALLEL_WIRE_GAP`
 * horizontally while keeping every moved segment inside its lane-gap clearance bounds.
 */
export function separateVerticalSegments(
    routes: ReadonlyArray<RoutePoint[]>,
    gaps: readonly GapBounds[],
    minSpacing = PARALLEL_WIRE_GAP,
): void {
    if (!gaps.length) return;
    interface MovableVert {
        routeIdx: number;
        segIdx: number;
        x: number;
        yMin: number;
        yMax: number;
        lo: number;
        hi: number;
    }
    const movables: MovableVert[] = [];
    for (let rIdx = 0; rIdx < routes.length; rIdx++) {
        const pts = routes[rIdx]!;
        for (let i = 1; i + 2 < pts.length; i++) {
            const pPrev = pts[i - 1]!;
            const pA = pts[i]!;
            const pB = pts[i + 1]!;
            const pNext = pts[i + 2]!;
            if (Math.abs(pA.x - pB.x) > 0.5 || Math.abs(pA.y - pB.y) <= 0.5) continue;
            if (Math.abs(pPrev.y - pA.y) > 0.5 || Math.abs(pB.y - pNext.y) > 0.5) continue;
            const gap = gaps.find((g) => pA.x >= g.minX - PIN_CLEARANCE && pA.x <= g.maxX + PIN_CLEARANCE);
            if (!gap) continue;
            let lo = gap.minX;
            let hi = gap.maxX;
            const prevDx = pA.x - pPrev.x;
            const nextDx = pNext.x - pB.x;
            if (prevDx > 0.5) lo = Math.max(lo, pPrev.x + 4);
            else if (prevDx < -0.5) hi = Math.min(hi, pPrev.x - 4);
            if (nextDx > 0.5) hi = Math.min(hi, pNext.x - 4);
            else if (nextDx < -0.5) lo = Math.max(lo, pNext.x + 4);
            if (lo > hi) continue;
            movables.push({
                routeIdx: rIdx,
                segIdx: i,
                x: pA.x,
                yMin: Math.min(pA.y, pB.y),
                yMax: Math.max(pA.y, pB.y),
                lo,
                hi,
            });
        }
    }
    movables.sort((a, b) => a.x - b.x || a.yMin - b.yMin);
    const placed: Array<{ routeIdx: number; x: number; yMin: number; yMax: number }> = [];
    for (const seg of movables) {
        const conflicts = placed.filter(
            (o) => o.routeIdx !== seg.routeIdx && !(seg.yMax + 2 < o.yMin || o.yMax + 2 < seg.yMin),
        );
        const isClear = (x: number) => conflicts.every((o) => Math.abs(x - o.x) >= minSpacing - 0.01);
        const clamped = Math.min(Math.max(seg.x, seg.lo), seg.hi);
        let chosen = clamped;
        if (!isClear(clamped)) {
            const cands: number[] = [seg.lo, seg.hi];
            for (const o of conflicts) {
                cands.push(o.x + minSpacing, o.x - minSpacing);
            }
            for (let x = seg.lo; x <= seg.hi; x += minSpacing) {
                cands.push(x);
            }
            let bestDist = Infinity;
            for (const c of cands) {
                if (c < seg.lo - 0.01 || c > seg.hi + 0.01) continue;
                const rc = Math.round(Math.min(Math.max(c, seg.lo), seg.hi) * 10) / 10;
                if (!isClear(rc)) continue;
                const d = Math.abs(rc - seg.x);
                if (d < bestDist) {
                    bestDist = d;
                    chosen = rc;
                }
            }
        }
        const pts = routes[seg.routeIdx]!;
        pts[seg.segIdx]!.x = chosen;
        pts[seg.segIdx + 1]!.x = chosen;
        placed.push({ routeIdx: seg.routeIdx, x: chosen, yMin: seg.yMin, yMax: seg.yMax });
    }
}

// @topic orthogonal-edge-routing
export function gapSegmentY(points: readonly RoutePoint[], gapMid: number): number {
    for (let i = 1; i < points.length; i++) {
        const p = points[i - 1]!;
        const q = points[i]!;
        if (Math.abs(p.y - q.y) <= 0.5 && Math.min(p.x, q.x) <= gapMid && Math.max(p.x, q.x) >= gapMid) {
            return p.y;
        }
    }
    return points[0]!.y;
}

export interface InLaneCallRouteInput {
    from: RouteRect;
    to: RouteRect;
    down: boolean;
    between: boolean;
    leftGutter: number;
    rightGutter: number;
    fromPin?: RoutePoint;
    toPin?: RoutePoint;
    gapY?: number;
    centerOffset?: number;
}

// @topic orthogonal-edge-routing
/** Routes one in-lane call orthogonally, using a dedicated turnaround channel `gapY` for EAST↔WEST pin edges. */
export function routeInLaneCall(input: InLaneCallRouteInput): RoutePoint[] {
    const { from, to, down, between, leftGutter, rightGutter, fromPin, toPin, gapY, centerOffset } = input;
    if (fromPin || toPin) {
        const pStart = fromPin ?? { x: from.x + from.w, y: from.y + from.h / 2 };
        const pEnd = toPin ?? { x: to.x, y: to.y + to.h / 2 };
        const startIsEast = pStart.x >= from.x + from.w / 2;
        const endIsEast = pEnd.x >= to.x + to.w / 2;
        const startGutter = startIsEast ? rightGutter : leftGutter;
        const endGutter = endIsEast ? rightGutter : leftGutter;
        if (startGutter === endGutter) {
            return [pStart, { x: startGutter, y: pStart.y }, { x: startGutter, y: pEnd.y }, pEnd];
        }
        const yTurn = gapY ?? (down ? from.y + from.h + 10 : from.y - 10);
        return [
            pStart,
            { x: startGutter, y: pStart.y },
            { x: startGutter, y: yTurn },
            { x: endGutter, y: yTurn },
            { x: endGutter, y: pEnd.y },
            pEnd,
        ];
    }
    const x = from.x + from.w / 2 + (centerOffset ?? 0);
    const start = { x, y: down ? from.y + from.h : from.y };
    const end = { x, y: down ? to.y : to.y + to.h };
    return between
        ? [
              { x: from.x, y: from.y + from.h / 2 },
              { x: leftGutter, y: from.y + from.h / 2 },
              { x: leftGutter, y: to.y + to.h / 2 },
              { x: to.x, y: to.y + to.h / 2 },
          ]
        : [start, end];
}

export interface InLaneBundleRouteInput {
    fromFrame: RouteRect;
    toFrame: RouteRect;
    down: boolean;
    leftGutter: number;
    rightGutter: number;
    srcPins: readonly RoutePoint[];
    dstPins: readonly RoutePoint[];
    gapY?: number;
}

// @topic orthogonal-edge-routing
/** Routes one in-lane bundle, emitting both bracket rail paths and its orthogonal trunk points. */
export function routeInLaneBundle(input: InLaneBundleRouteInput): { points: RoutePoint[]; bracketPaths: string[] } {
    const { fromFrame, toFrame, down, leftGutter, rightGutter, srcPins, dstPins, gapY } = input;
    const srcIsEast = srcPins[0]!.x >= fromFrame.x + fromFrame.w / 2;
    const dstIsEast = dstPins[0]!.x >= toFrame.x + toFrame.w / 2;
    const srcYs = srcPins.map((p) => p.y);
    const dstYs = dstPins.map((p) => p.y);
    const srcEdgeX = srcIsEast ? fromFrame.x + fromFrame.w : fromFrame.x;
    const dstEdgeX = dstIsEast ? toFrame.x + toFrame.w : toFrame.x;
    const srcRailX = srcIsEast ? srcEdgeX + 10 : srcEdgeX - 10;
    const dstRailX = dstIsEast ? dstEdgeX + 10 : dstEdgeX - 10;
    const srcMinY = Math.min(...srcYs);
    const srcMaxY = Math.max(...srcYs);
    const dstMinY = Math.min(...dstYs);
    const dstMaxY = Math.max(...dstYs);
    const bracketPaths: string[] = [];
    for (const yVal of [...new Set(srcYs)]) {
        bracketPaths.push(`M${srcEdgeX},${yVal}L${srcRailX},${yVal}`);
    }
    if (srcMaxY - srcMinY > 0.5) bracketPaths.push(`M${srcRailX},${srcMinY}L${srcRailX},${srcMaxY}`);
    for (const yVal of [...new Set(dstYs)]) {
        bracketPaths.push(`M${dstRailX},${yVal}L${dstEdgeX},${yVal}`);
    }
    if (dstMaxY - dstMinY > 0.5) bracketPaths.push(`M${dstRailX},${dstMinY}L${dstRailX},${dstMaxY}`);
    const srcMidY = (srcMinY + srcMaxY) / 2;
    const dstMidY = (dstMinY + dstMaxY) / 2;
    const startGutter = srcIsEast ? rightGutter : leftGutter;
    const endGutter = dstIsEast ? rightGutter : leftGutter;
    const yTurn = gapY ?? (down ? fromFrame.y + fromFrame.h + 10 : fromFrame.y - 10);
    const points: RoutePoint[] =
        startGutter === endGutter
            ? [
                  { x: srcRailX, y: srcMidY },
                  { x: startGutter, y: srcMidY },
                  { x: startGutter, y: dstMidY },
                  { x: dstRailX, y: dstMidY },
              ]
            : [
                  { x: srcRailX, y: srcMidY },
                  { x: startGutter, y: srcMidY },
                  { x: startGutter, y: yTurn },
                  { x: endGutter, y: yTurn },
                  { x: endGutter, y: dstMidY },
                  { x: dstRailX, y: dstMidY },
              ];
    return { points, bracketPaths };
}

export interface PlaceLabelClearInput<TLine extends LabelLineSpec> {
    anchorX: number;
    preferredBottom: number;
    oppositeBottom?: number;
    preferredDir?: 1 | -1;
    minX?: number;
    maxX?: number;
    withinRect?: RouteRect;
    canvasW: number;
    canvasH: number;
    placedRects: RouteRect[];
    wireSegments: readonly RouteSegment[];
    bundleSegments?: readonly RouteSegment[];
    wireClearance?: number;
    bundleClearance?: number;
    ownBundle?: boolean;
    laneBorders?: readonly RouteSegment[];
    ownSegments?: readonly RouteSegment[];
    maxRouteDist?: number;
    fontSizeOf: (cls: string) => number;
    buildAt: (x: number, bottom: number) => LabelPlacement<TLine>;
}

const DEFAULT_MAX_ROUTE_DIST = 36;

function placementRects<TLine extends LabelLineSpec>(
    placed: LabelPlacement<TLine>,
    fontSizeOf: (cls: string) => number,
    tight = false,
): RouteRect[] {
    return [
        ...placed.lines.map((t) => (tight ? lineTightRect(t, fontSizeOf(t.cls)) : lineHitRect(t, fontSizeOf(t.cls)))),
        ...(placed.proofPill ? [placed.proofPill] : []),
    ];
}

function rectUnion(rects: readonly RouteRect[]): RouteRect {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of rects) {
        minX = Math.min(minX, r.x);
        minY = Math.min(minY, r.y);
        maxX = Math.max(maxX, r.x + r.w);
        maxY = Math.max(maxY, r.y + r.h);
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function pointToSegmentDist(px: number, py: number, a: RoutePoint, b: RoutePoint): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-9) return Math.hypot(px - a.x, py - a.y);
    const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

function pointToRectDist(px: number, py: number, r: RouteRect): number {
    const dx = Math.max(r.x - px, 0, px - (r.x + r.w));
    const dy = Math.max(r.y - py, 0, py - (r.y + r.h));
    return Math.hypot(dx, dy);
}

function segmentIntersectsClosedRect(r: RouteRect, a: RoutePoint, b: RoutePoint): boolean {
    let t0 = 0;
    let t1 = 1;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    for (const [edge, q] of [
        [-dx, a.x - r.x],
        [dx, r.x + r.w - a.x],
        [-dy, a.y - r.y],
        [dy, r.y + r.h - a.y],
    ] as const) {
        if (Math.abs(edge) <= 1e-9) {
            if (q < 0) return false;
        } else {
            const t = q / edge;
            if (edge < 0) {
                if (t > t1) return false;
                if (t > t0) t0 = t;
            } else {
                if (t < t0) return false;
                if (t < t1) t1 = t;
            }
        }
    }
    return t0 <= t1;
}

// @topic rect-geometry
export function rectDistToSegments(r: RouteRect, segs: readonly RouteSegment[]): number {
    let best = Infinity;
    for (const [a, b] of segs) {
        if (segmentIntersectsClosedRect(r, a, b)) return 0;
        const d = Math.min(
            pointToRectDist(a.x, a.y, r),
            pointToRectDist(b.x, b.y, r),
            pointToSegmentDist(r.x, r.y, a, b),
            pointToSegmentDist(r.x + r.w, r.y, a, b),
            pointToSegmentDist(r.x, r.y + r.h, a, b),
            pointToSegmentDist(r.x + r.w, r.y + r.h, a, b),
        );
        if (d < best) best = d;
    }
    return best;
}

function collisionScore(
    hitBlock: RouteRect,
    tightBlock: RouteRect,
    canvasW: number,
    canvasH: number,
    placedRects: readonly RouteRect[],
    wireSegments: readonly RouteSegment[],
    bundleSegments: readonly RouteSegment[],
    wireClearance: number,
    bundleClearance: number,
    laneBorders: readonly RouteSegment[],
    withinRect?: RouteRect,
): number {
    let score = 0;
    const hardPenalty = 100;
    if (hitBlock.x < 0) score += hardPenalty;
    if (hitBlock.y < 0) score += hardPenalty;
    if (hitBlock.x + hitBlock.w > canvasW) score += hardPenalty;
    if (hitBlock.y + hitBlock.h > canvasH) score += hardPenalty;
    if (withinRect) {
        if (hitBlock.x < withinRect.x - 0.5) score += hardPenalty;
        if (hitBlock.y < withinRect.y - 0.5) score += hardPenalty;
        if (hitBlock.x + hitBlock.w > withinRect.x + withinRect.w + 0.5) score += hardPenalty;
        if (hitBlock.y + hitBlock.h > withinRect.y + withinRect.h + 0.5) score += hardPenalty;
    }
    for (const obs of placedRects) {
        if (rectsOverlap(hitBlock, obs)) score += hardPenalty;
    }
    for (const [p, q] of laneBorders) {
        if (segmentCrossesRect(hitBlock, p, q)) score += hardPenalty;
    }
    for (const seg of wireSegments) {
        if (segmentCrossesRect(hitBlock, seg[0], seg[1])) score += hardPenalty;
        else if (wireClearance > 0 && rectDistToSegments(tightBlock, [seg]) < wireClearance - 0.5) score += 1;
    }
    for (const seg of bundleSegments) {
        if (segmentCrossesRect(hitBlock, seg[0], seg[1])) score += hardPenalty;
        else if (bundleClearance > 0 && rectDistToSegments(tightBlock, [seg]) < bundleClearance - 0.5) score += 1;
    }
    return score;
}

// @topic orthogonal-edge-routing
/**
 * Places a wire or bundle label (plus optional proof pill) in Pass 2 after all wire and rail segments are routed.
 * Searches bounded offsets around the preferred anchor and the label's own route segments (never crossing lane
 * borders or straying beyond `maxRouteDist` from its own wire), preferring zero-collision placements that keep
 * clear of all wires.
 */
export function placeLabelClear<TLine extends LabelLineSpec>(
    input: PlaceLabelClearInput<TLine>,
): LabelPlacement<TLine> {
    const {
        anchorX,
        preferredBottom,
        oppositeBottom,
        preferredDir = -1,
        minX,
        maxX,
        withinRect,
        canvasW,
        canvasH,
        placedRects,
        wireSegments,
        bundleSegments = [],
        wireClearance = MIN_WIRE_CLEARANCE,
        bundleClearance = MIN_BUNDLE_WIRE_CLEARANCE,
        ownBundle = false,
        laneBorders = [],
        ownSegments = [],
        maxRouteDist = DEFAULT_MAX_ROUTE_DIST,
        fontSizeOf,
        buildAt,
    } = input;

    const sample = buildAt(anchorX, preferredBottom);
    const sampleRects = placementRects(sample, fontSizeOf);
    if (!sampleRects.length) return sample;

    // Treat the entire label group (pill + all lines) as one solid obstacle so wires never slip between lines.
    const sampleBlock = rectUnion(sampleRects);
    const sampleTightBlock = rectUnion(placementRects(sample, fontSizeOf, true));
    const sampleRouteDist = ownSegments.length ? rectDistToSegments(sampleTightBlock, ownSegments) : 0;
    const sampleScore = collisionScore(
        sampleBlock,
        sampleTightBlock,
        canvasW,
        canvasH,
        placedRects,
        wireSegments,
        bundleSegments,
        wireClearance,
        bundleClearance,
        laneBorders,
        withinRect,
    );
    if (sampleScore === 0 && (!ownSegments.length || sampleRouteDist <= maxRouteDist)) {
        placedRects.push(sampleBlock);
        return sample;
    }

    const blockH = Math.ceil(sampleBlock.h);
    const blockW = sampleBlock.w;
    const alignOffset = sampleBlock.x - anchorX;
    const tightTopOffset = preferredBottom - sampleTightBlock.y;
    const tightBottomOffset = sampleTightBlock.y + sampleTightBlock.h - preferredBottom;

    const boundMinX = Math.max(0, minX ?? 0);
    const boundMaxX = Math.min(canvasW, maxX ?? canvasW);
    const clampAnchorX = (rawX: number): number => {
        const left = rawX + alignOffset;
        if (boundMaxX - boundMinX >= blockW) {
            return Math.min(Math.max(left, boundMinX), boundMaxX - blockW) - alignOffset;
        }
        if (canvasW >= blockW) {
            return Math.min(Math.max(left, 0), canvasW - blockW) - alignOffset;
        }
        return rawX;
    };

    const dxList: number[] = [];
    const seenDx = new Set<number>();
    for (const rawDx of [0, -18, 18, -36, 36, -54, 54]) {
        const clampedX = rawDx === 0 ? anchorX : clampAnchorX(anchorX + rawDx);
        const rounded = Math.round((clampedX - anchorX) * 100) / 100;
        if (!seenDx.has(rounded)) {
            seenDx.add(rounded);
            dxList.push(rounded);
        }
    }

    const candidates: Array<{ x: number; bottom: number }> = [];
    const seenCand = new Set<string>();
    const addCandidate = (x: number, bottom: number) => {
        const rx = Math.round(x * 10) / 10;
        const rb = Math.round(bottom * 10) / 10;
        const key = `${rx}:${rb}`;
        if (!seenCand.has(key)) {
            seenCand.add(key);
            candidates.push({ x: rx, bottom: rb });
        }
    };

    const verticalOffsets: number[] = [preferredBottom];
    if (oppositeBottom !== undefined) verticalOffsets.push(oppositeBottom);
    const maxOffset = ownSegments.length ? Math.max(maxRouteDist + blockH, 60) : (blockH + 6) * 20;
    const fineStep = ownSegments.length ? 4 : blockH + 6;
    for (let off = fineStep; off <= maxOffset; off += fineStep) {
        if (oppositeBottom !== undefined) {
            verticalOffsets.push(preferredBottom - off, oppositeBottom + off);
        } else {
            verticalOffsets.push(preferredBottom + preferredDir * off, preferredBottom - preferredDir * off);
        }
    }
    for (const dx of dxList) {
        const x = anchorX + dx;
        for (const bottom of verticalOffsets) {
            addCandidate(x, bottom);
        }
    }

    const minOwnClear = ownBundle ? bundleClearance : wireClearance;
    // Also anchor directly along the route's own horizontal and vertical segments (midpoints and corners).
    for (const [p, q] of ownSegments) {
        if (Math.abs(p.y - q.y) <= 0.5) {
            const segMinX = Math.min(p.x, q.x);
            const segMaxX = Math.max(p.x, q.x);
            const midX = (segMinX + segMaxX) / 2;
            const xs = [
                anchorX,
                clampAnchorX(midX - blockW / 2 - alignOffset),
                clampAnchorX(segMinX + 6 - alignOffset),
                clampAnchorX(segMaxX - blockW - 6 - alignOffset),
            ];
            const bottoms = [
                p.y - minOwnClear - tightBottomOffset,
                p.y - (minOwnClear + 4) - tightBottomOffset,
                p.y - (minOwnClear + 10) - tightBottomOffset,
                p.y - (minOwnClear + 18) - tightBottomOffset,
                p.y + minOwnClear + tightTopOffset,
                p.y + (minOwnClear + 4) + tightTopOffset,
                p.y + (minOwnClear + 10) + tightTopOffset,
                p.y + (minOwnClear + 18) + tightTopOffset,
            ];
            for (const x of xs) {
                for (const b of bottoms) addCandidate(x, b);
            }
        } else if (Math.abs(p.x - q.x) <= 0.5) {
            const segMinY = Math.min(p.y, q.y);
            const segMaxY = Math.max(p.y, q.y);
            const midY = (segMinY + segMaxY) / 2;
            const xs = [
                clampAnchorX(p.x + minOwnClear + 1 - alignOffset),
                clampAnchorX(p.x - minOwnClear - 1 - blockW - alignOffset),
                anchorX,
            ];
            const bottoms = [
                midY + tightTopOffset / 2,
                segMinY + tightTopOffset + 4,
                segMaxY - tightBottomOffset - 4,
                midY + tightTopOffset / 2 - 12,
                midY + tightTopOffset / 2 + 12,
            ];
            for (const x of xs) {
                for (const b of bottoms) addCandidate(x, b);
            }
        }
    }

    type Ranked = {
        placed: LabelPlacement<TLine>;
        block: RouteRect;
        score: number;
        routeDist: number;
        anchorDist: number;
    };
    let bestInRange: Ranked | undefined;
    let bestAny: Ranked | undefined;

    for (const { x, bottom } of candidates) {
        const placed = buildAt(x, bottom);
        const rects = placementRects(placed, fontSizeOf);
        if (!rects.length) continue;
        const block = rectUnion(rects);
        const tightBlock = rectUnion(placementRects(placed, fontSizeOf, true));
        const routeDist = ownSegments.length ? rectDistToSegments(tightBlock, ownSegments) : 0;
        const score = collisionScore(
            block,
            tightBlock,
            canvasW,
            canvasH,
            placedRects,
            wireSegments,
            bundleSegments,
            wireClearance,
            bundleClearance,
            laneBorders,
            withinRect,
        );
        const anchorDist = Math.hypot(x - anchorX, bottom - preferredBottom);
        const cand: Ranked = { placed, block, score, routeDist, anchorDist };
        if (score === 0 && (!ownSegments.length || routeDist <= maxRouteDist)) {
            placedRects.push(block);
            return placed;
        }
        if (!ownSegments.length || routeDist <= maxRouteDist) {
            if (
                !bestInRange ||
                score < bestInRange.score ||
                (score === bestInRange.score && anchorDist < bestInRange.anchorDist)
            ) {
                bestInRange = cand;
            }
        }
        if (!bestAny || score < bestAny.score || (score === bestAny.score && routeDist < bestAny.routeDist)) {
            bestAny = cand;
        }
    }

    const chosen = bestInRange ?? bestAny!;
    placedRects.push(chosen.block);
    return chosen.placed;
}

// @topic orthogonal-edge-routing
/** Collapses redundant intermediate collinear vertices from an orthogonal polyline while preserving endpoints. */
export function simplifyOrthogonal(points: readonly RoutePoint[]): RoutePoint[] {
    const dedup: RoutePoint[] = [];
    for (const p of points) {
        const prev = dedup[dedup.length - 1];
        if (!prev || Math.abs(prev.x - p.x) > 0.5 || Math.abs(prev.y - p.y) > 0.5) {
            dedup.push({ x: p.x, y: p.y });
        }
    }
    const out: RoutePoint[] = [];
    for (const p of dedup) {
        while (out.length >= 2) {
            const a = out[out.length - 2]!;
            const b = out[out.length - 1]!;
            const sameX = Math.abs(a.x - b.x) <= 0.5 && Math.abs(b.x - p.x) <= 0.5;
            const sameY = Math.abs(a.y - b.y) <= 0.5 && Math.abs(b.y - p.y) <= 0.5;
            if (sameX || sameY) out.pop();
            else break;
        }
        out.push(p);
    }
    return out;
}

export interface CrossLaneRouteInput {
    srcPin: RoutePoint;
    dstPin: RoutePoint;
    srcSide: 'EAST' | 'WEST';
    dstSide: 'EAST' | 'WEST';
    srcJogX: number;
    dstJogX: number;
    /** Crossed lanes in travel order, each with its corridor y and the gap midpoint x after it. */
    crossed: ReadonlyArray<{ y: number; nextGapMidX?: number }>;
}

// @topic orthogonal-edge-routing
/** Builds a clean orthogonal cross-lane polyline through zero or more crossed-lane horizontal corridors. */
export function buildCrossLaneRoute(input: CrossLaneRouteInput): RoutePoint[] {
    const { srcPin, dstPin, srcJogX, dstJogX, crossed } = input;
    if (!crossed.length) {
        if (Math.abs(srcPin.y - dstPin.y) <= 0.5) {
            return [srcPin, dstPin];
        }
        return simplifyOrthogonal([srcPin, { x: srcJogX, y: srcPin.y }, { x: srcJogX, y: dstPin.y }, dstPin]);
    }
    const pts: RoutePoint[] = [srcPin, { x: srcJogX, y: srcPin.y }, { x: srcJogX, y: crossed[0]!.y }];
    for (let i = 0; i + 1 < crossed.length; i++) {
        const cur = crossed[i]!;
        const next = crossed[i + 1]!;
        if (Math.abs(cur.y - next.y) > 0.5 && cur.nextGapMidX !== undefined) {
            pts.push({ x: cur.nextGapMidX, y: cur.y }, { x: cur.nextGapMidX, y: next.y });
        }
    }
    const lastY = crossed[crossed.length - 1]!.y;
    pts.push({ x: dstJogX, y: lastY }, { x: dstJogX, y: dstPin.y }, dstPin);
    return simplifyOrthogonal(pts);
}
