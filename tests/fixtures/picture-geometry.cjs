// Geometry rules every laid-out lane picture must meet; returns one message per violation.
const { PROOF_DISPLAY } = require('../../dist/report/model');
const arrowProofTag = (proof) =>
    proof && PROOF_DISPLAY[proof].pillClass !== 'proof-verified' ? PROOF_DISPLAY[proof].shortTag : undefined;

const EPS = 0.5;

const inside = (r, x, y) => x > r.x + EPS && x < r.x + r.w - EPS && y > r.y + EPS && y < r.y + r.h - EPS;
const overlaps = (a, b) =>
    a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
const onBorder = (r, p) =>
    p.x >= r.x - EPS && p.x <= r.x + r.w + EPS && p.y >= r.y - EPS && p.y <= r.y + r.h + EPS && !inside(r, p.x, p.y);
const same = (p, q) => Math.abs(p.x - q.x) <= EPS && Math.abs(p.y - q.y) <= EPS;
/** A text line's box from its baseline; `size` from the font table. */
const textRect = (t, fonts) => ({ x: t.x, y: t.y - fonts[t.cls].size, w: t.w, h: fonts[t.cls].size * 1.25 });
const within = (outer, r) =>
    r.x >= outer.x - EPS &&
    r.y >= outer.y - EPS &&
    r.x + r.w <= outer.x + outer.w + EPS &&
    r.y + r.h <= outer.y + outer.h + EPS;

function unionRect(rects) {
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

function pointToSegmentDist(px, py, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-9) return Math.hypot(px - a.x, py - a.y);
    const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

function pointToRectDist(px, py, r) {
    const dx = Math.max(r.x - px, 0, px - (r.x + r.w));
    const dy = Math.max(r.y - py, 0, py - (r.y + r.h));
    return Math.hypot(dx, dy);
}

function segmentIntersectsClosedRect(r, a, b) {
    let t0 = 0;
    let t1 = 1;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    for (const [edge, q] of [
        [-dx, a.x - r.x],
        [dx, r.x + r.w - a.x],
        [-dy, a.y - r.y],
        [dy, r.y + r.h - a.y],
    ]) {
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

function rectDistToSegments(r, segs) {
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

/** Does an axis-parallel segment cross the interior of `r`? */
function crosses(r, p, q) {
    if (Math.abs(p.y - q.y) <= EPS) {
        const [a, b] = [Math.min(p.x, q.x), Math.max(p.x, q.x)];
        return p.y > r.y + EPS && p.y < r.y + r.h - EPS && a < r.x + r.w - EPS && b > r.x + EPS;
    }
    const [a, b] = [Math.min(p.y, q.y), Math.max(p.y, q.y)];
    return p.x > r.x + EPS && p.x < r.x + r.w - EPS && a < r.y + r.h - EPS && b > r.y + EPS;
}

function pointsToSegments(points) {
    const segs = [];
    for (let k = 1; k < points.length; k++) segs.push([points[k - 1], points[k]]);
    return segs;
}

function parseBracketSegments(bracketPaths) {
    const segs = [];
    const re = /([ML])\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)/g;
    for (const d of bracketPaths ?? []) {
        const pts = [];
        let m;
        re.lastIndex = 0;
        while ((m = re.exec(d)) !== null) {
            const pt = { x: Number(m[2]), y: Number(m[3]) };
            if (m[1] === 'L' && pts.length > 0) segs.push([pts[pts.length - 1], pt]);
            pts.push(pt);
        }
    }
    return segs;
}

function portRowItemRects(pr) {
    return [
        ...(pr.sourceTagRects ?? []),
        { x: pr.nameText.x, y: pr.nameText.y - 12, w: pr.nameText.w, h: 14 },
        ...(pr.typeText ? [{ x: pr.typeText.x, y: pr.typeText.y - 11, w: pr.typeText.w, h: 13 }] : []),
        ...(pr.toTagText ? [{ x: pr.toTagText.x, y: pr.toTagText.y - 11, w: pr.toTagText.w, h: 13 }] : []),
        ...(pr.proofPill ? [pr.proofPill] : []),
    ];
}

const REPORT_MAIN_CONTENT_W = 1148;
const MIN_WIRE_CLEARANCE = 5;
const MIN_BUNDLE_CLEARANCE = 6;

function smallestFontSize(g, fonts) {
    let min = Infinity;
    for (const b of g.boxes) {
        for (const t of b.lines) min = Math.min(min, fonts[t.cls].size);
        if (b.badge) min = Math.min(min, fonts.badge.size);
        if (b.zoomLink) min = Math.min(min, 12);
        for (const pr of b.ports ?? []) {
            min = Math.min(min, 12);
            if (pr.typeText || pr.toTagText || pr.sourceTagRects?.length || pr.proofPill)
                min = Math.min(min, fonts.ref.size);
        }
    }
    for (const l of g.lanes) {
        for (const t of l.lines) min = Math.min(min, fonts[t.cls].size);
    }
    for (const w of g.wires) {
        for (const t of w.lines) min = Math.min(min, fonts[t.cls].size);
        if (w.proofPill) min = Math.min(min, fonts.badge.size);
    }
    for (const b of g.bundles ?? []) {
        for (const t of b.lines) min = Math.min(min, fonts[t.cls].size);
    }
    for (const t of g.empty) min = Math.min(min, fonts[t.cls].size);
    return min;
}

function geometryProblems(g, fonts, opts) {
    const out = [];
    const name = g.picture.id;
    const canvas = { x: 0, y: 0, w: g.width, h: g.height };
    const arrows = new Map(g.picture.elements.filter((e) => e.kind === 'arrow').map((e) => [e.id, e]));
    if (g.width > 2 * g.height + EPS) out.push(`${name}: ${g.width}x${g.height} is wider than 2:1`);
    if (g.lanes.length <= 3 && g.width > 0) {
        const containerW = opts?.containerWidth ?? REPORT_MAIN_CONTENT_W;
        const minFont = smallestFontSize(g, fonts);
        if (Number.isFinite(minFont)) {
            const zoomedMin = minFont * Math.min(1, containerW / g.width);
            if (zoomedMin < 9 - 0.01) {
                out.push(`${name}: zoomed text shrinks to ${zoomedMin.toFixed(2)}px (< 9px) at width ${g.width}`);
            }
        }
    }
    const frames = new Map(g.boxes.map((b) => [b.element.id, b.frame]));
    g.boxes.forEach((a, i) =>
        g.boxes.slice(i + 1).forEach((b) => {
            if (overlaps(a.frame, b.frame)) out.push(`${name}: boxes ${a.element.id} and ${b.element.id} overlap`);
        }),
    );
    for (const b of g.boxes) {
        const lane = g.lanes.find((l) => l.lane.id === b.element.lane);
        if (!within({ ...lane.frame, y: lane.header.y + lane.header.h, h: lane.frame.h - lane.header.h }, b.frame))
            out.push(`${name}: box ${b.element.id} leaves its lane column`);
        for (const t of b.lines)
            if (!within(b.frame, textRect(t, fonts))) out.push(`${name}: text "${t.text}" leaves box ${b.element.id}`);
        if (
            b.badge &&
            !(
                b.badge.y < b.frame.y &&
                b.badge.y + b.badge.h > b.frame.y &&
                within(b.frame, { ...b.badge, y: b.frame.y, h: 0 })
            )
        )
            out.push(`${name}: badge is not on the top border of box ${b.element.id}`);
        for (const o of g.boxes)
            if (b.badge && o !== b && overlaps(o.frame, b.badge))
                out.push(`${name}: badge of ${b.element.id} covers box ${o.element.id}`);
        if (b.badge && b.lines.some((t) => overlaps(textRect(t, fonts), b.badge)))
            out.push(`${name}: badge covers text in box ${b.element.id}`);
        const headerRects = b.lines.map((t) => textRect(t, fonts));
        const portRects = [];
        for (const pr of b.ports ?? []) {
            if (pr.port.feedback) {
                const labels = pr.port.feedback.map(({ arrowId, label }) => {
                    const tag = arrowProofTag(arrows.get(arrowId)?.arrowProof?.proof ?? 'authored');
                    return tag ? `${label} (${tag})` : label;
                });
                const chips = pr.sourceTagRects ?? [];
                if (
                    chips.length !== labels.length ||
                    chips.some(
                        (chip, i) => chip.text !== labels[i] || chip.w <= 0 || chip.h <= 0 || !within(canvas, chip),
                    )
                ) {
                    const ids = pr.port.feedback.map(({ arrowId }) => arrowId).join(', ');
                    out.push(`${name}: feedback for ${ids} must show ${labels.join(' · ')} within the picture`);
                }
            }
            if (!within(b.frame, pr.rowRect)) out.push(`${name}: port row ${pr.port.id} leaves box ${b.element.id}`);
            if (!onBorder(b.frame, pr.pin)) out.push(`${name}: port pin ${pr.port.id} is off box ${b.element.id}`);
            for (const prevRow of portRects) {
                if (overlaps(prevRow.rowRect, pr.rowRect))
                    out.push(`${name}: port rows ${prevRow.id} and ${pr.port.id} overlap in ${b.element.id}`);
            }
            const items = portRowItemRects(pr);
            items.forEach((item, i) => {
                if (!within(pr.rowRect, item))
                    out.push(`${name}: port ${pr.port.id} item ${i} leaves its rowRect in ${b.element.id}`);
                if (!within(b.frame, item))
                    out.push(`${name}: port ${pr.port.id} item ${i} leaves box ${b.element.id}`);
                for (let j = i + 1; j < items.length; j++) {
                    if (overlaps(item, items[j]))
                        out.push(`${name}: port ${pr.port.id} items ${i}/${j} overlap in ${b.element.id}`);
                }
                for (const hr of headerRects) {
                    if (overlaps(item, hr))
                        out.push(`${name}: port ${pr.port.id} item ${i} overlaps header in ${b.element.id}`);
                }
                if (b.badge && overlaps(item, b.badge))
                    out.push(`${name}: port ${pr.port.id} item ${i} overlaps badge in ${b.element.id}`);
                for (const prevRow of portRects) {
                    for (const prevItem of prevRow.items) {
                        if (overlaps(item, prevItem))
                            out.push(`${name}: port ${pr.port.id} overlaps ${prevRow.id} in ${b.element.id}`);
                    }
                }
            });
            portRects.push({ id: pr.port.id, rowRect: pr.rowRect, items });
        }
    }
    for (const l of g.lanes)
        for (const t of l.lines)
            if (!within(l.header, textRect(t, fonts))) out.push(`${name}: text "${t.text}" leaves lane ${l.lane.id}`);
    g.lanes.forEach((a, i) =>
        g.lanes.slice(i + 1).forEach((b) => {
            if (overlaps(a.frame, b.frame)) out.push(`${name}: lanes ${a.lane.id} and ${b.lane.id} overlap`);
        }),
    );
    for (const w of g.wires) {
        const id = w.element.id;
        const first = w.points[0];
        const last = w.points[w.points.length - 1];
        if (!same(first, w.ports[0]) || !same(last, w.ports[1]))
            out.push(`${name}: wire ${id} does not end on its ports`);
        if (!onBorder(frames.get(w.element.from), w.ports[0]))
            out.push(`${name}: wire ${id} source port is off its box`);
        if (!onBorder(frames.get(w.element.to), w.ports[1])) out.push(`${name}: wire ${id} target port is off its box`);
    }
    // Port ids are unique per direction only, so each end is looked up among the rows of its own direction.
    const portCentre = (boxId, direction, portId) =>
        g.boxes
            .find((b) => b.element.id === boxId)
            ?.ports?.find((pr) => pr.port.direction === direction && pr.port.id === portId)?.pin;
    for (const w of g.wires) {
        const fromPin = w.element.fromPort ? portCentre(w.element.from, 'output', w.element.fromPort) : undefined;
        const toPin = w.element.toPort ? portCentre(w.element.to, 'input', w.element.toPort) : undefined;
        if (fromPin && !same(w.points[0], fromPin))
            out.push(`${name}: wire ${w.element.id} source endpoint does not equal its port centre`);
        if (toPin && !same(w.points[w.points.length - 1], toPin))
            out.push(`${name}: wire ${w.element.id} target endpoint does not equal its port centre`);
    }
    // When a bundle's arrows all share one target pin, no bracket rail is drawn there: the path itself must end on
    // that pin. Every other pin must be reached by a bracket rail.
    for (const b of g.bundles ?? []) {
        const rails = parseBracketSegments(b.bracketPaths);
        const railReaches = (pin) => rails.some(([p, q]) => same(p, pin) || same(q, pin));
        const arrows = b.summary.arrowIds.map((id) => g.picture.elements.find((e) => e.id === id));
        const dstPins = arrows.map((a) => portCentre(a.to, 'input', a.toPort));
        const dstYs = dstPins.filter(Boolean).map((p) => p.y);
        const sharedTarget = Math.max(...dstYs) - Math.min(...dstYs) <= EPS;
        const pathEnd = b.points[b.points.length - 1];
        arrows.forEach((arrow, i) => {
            const srcPin = portCentre(arrow.from, 'output', arrow.fromPort);
            const dstPin = dstPins[i];
            if (srcPin && !railReaches(srcPin))
                out.push(`${name}: bundle ${b.summary.id} rail does not reach the pin of ${arrow.id}`);
            if (dstPin && sharedTarget && !same(pathEnd, dstPin))
                out.push(`${name}: bundle ${b.summary.id} path does not end on the shared pin of ${arrow.id}`);
            if (dstPin && !sharedTarget && !railReaches(dstPin))
                out.push(`${name}: bundle ${b.summary.id} rail does not reach the pin of ${arrow.id}`);
        });
    }

    const representedArrows = new Set([
        ...g.wires.map((w) => w.element.id),
        ...(g.bundles ?? []).flatMap((b) => b.summary.arrowIds),
        ...g.boxes.flatMap((b) =>
            (b.ports ?? []).flatMap((p) =>
                p.sourceTagRects?.length ? (p.port.feedback ?? []).map((entry) => entry.arrowId) : [],
            ),
        ),
    ]);
    for (const arrow of arrows.values()) {
        if (arrowProofTag(arrow.arrowProof?.proof) && !representedArrows.has(arrow.id))
            out.push(`${name}: arrow ${arrow.id} has no wire, bundle, or feedback chip`);
    }
    for (const bundle of g.bundles ?? []) {
        for (const arrowId of bundle.summary.arrowIds) {
            const tag = arrowProofTag(arrows.get(arrowId)?.arrowProof?.proof ?? 'authored');
            const line = bundle.lines.find((t) => t.proofFor === arrowId);
            if (tag && (!line?.text.endsWith(`(${tag})`) || line.w <= 0))
                out.push(`${name}: bundle ${bundle.summary.id} is missing the ${tag} label for ${arrowId}`);
        }
    }

    const edges = [
        ...g.wires.map((w) => ({
            kind: 'wire',
            id: w.element.id,
            owner: w,
            trunkSegments: pointsToSegments(w.points),
            railSegments: [],
            segments: pointsToSegments(w.points),
            lines: w.lines,
            proof: w.element.arrowProof?.proof,
            proofPill: w.proofPill,
        })),
        ...(g.bundles ?? []).map((b) => {
            const trunkSegments = pointsToSegments(b.points);
            const railSegments = parseBracketSegments(b.bracketPaths);
            return {
                kind: 'bundle',
                id: b.summary.id,
                owner: b,
                trunkSegments,
                railSegments,
                segments: [...trunkSegments, ...railSegments],
                lines: b.lines,
            };
        }),
    ];

    for (const edge of edges) {
        for (const [p, q] of edge.segments) {
            if (
                p.x < -EPS ||
                q.x < -EPS ||
                p.x > g.width + EPS ||
                q.x > g.width + EPS ||
                p.y < -EPS ||
                q.y < -EPS ||
                p.y > g.height + EPS ||
                q.y > g.height + EPS
            ) {
                out.push(`${name}: ${edge.kind} ${edge.id} leaves the picture`);
            }
            for (const b of g.boxes) {
                if (crosses(b.frame, p, q)) out.push(`${name}: ${edge.kind} ${edge.id} crosses box ${b.element.id}`);
                for (const t of b.lines) {
                    if (crosses(textRect(t, fonts), p, q))
                        out.push(`${name}: ${edge.kind} ${edge.id} crosses box text "${t.text}" in ${b.element.id}`);
                }
                for (const pr of b.ports ?? []) {
                    for (const r of portRowItemRects(pr)) {
                        if (crosses(r, p, q))
                            out.push(`${name}: ${edge.kind} ${edge.id} crosses port ${pr.port.id} in ${b.element.id}`);
                    }
                }
                if (b.badge && crosses(b.badge, p, q))
                    out.push(`${name}: ${edge.kind} ${edge.id} crosses badge of ${b.element.id}`);
            }
        }
        for (const t of edge.lines) {
            const r = textRect(t, fonts);
            if (!within(canvas, r)) out.push(`${name}: label "${t.text}" leaves the picture`);
            for (const b of g.boxes)
                if (overlaps(r, b.frame)) out.push(`${name}: label "${t.text}" covers box ${b.element.id}`);
            for (const l of g.lanes)
                if (overlaps(r, l.header)) out.push(`${name}: label "${t.text}" covers lane ${l.lane.id} header`);
        }
        const tag = arrowProofTag(edge.proof);
        if (tag && edge.proofPill?.text !== tag)
            out.push(`${name}: ${edge.kind} ${edge.id} is missing its ${tag} proof pill`);
        if (edge.proofPill) {
            const pr = edge.proofPill;
            if (pr.w <= 0 || pr.h <= 0 || !within(canvas, pr))
                out.push(`${name}: proof pill "${pr.text}" on ${edge.kind} ${edge.id} leaves the picture`);
            for (const b of g.boxes)
                if (overlaps(pr, b.frame))
                    out.push(`${name}: proof pill "${pr.text}" on ${edge.kind} ${edge.id} covers box ${b.element.id}`);
            for (const l of g.lanes)
                if (overlaps(pr, l.header))
                    out.push(
                        `${name}: proof pill "${pr.text}" on ${edge.kind} ${edge.id} covers lane ${l.lane.id} header`,
                    );
        }
    }

    const labelItems = edges.flatMap((edge) => [
        ...edge.lines.map((t) => ({
            owner: edge.owner,
            isLabel: true,
            proofFor: t.proofFor,
            text: t.text,
            desc: `label "${t.text}"`,
            r: textRect(t, fonts),
        })),
        ...(edge.proofPill
            ? [
                  {
                      owner: edge.owner,
                      isLabel: false,
                      text: edge.proofPill.text,
                      desc: `proof pill "${edge.proofPill.text}"`,
                      r: edge.proofPill,
                  },
              ]
            : []),
    ]);
    labelItems.forEach((a, i) =>
        labelItems.slice(i + 1).forEach((b) => {
            if ((a.owner !== b.owner || a.proofFor || b.proofFor || a.isLabel !== b.isLabel) && overlaps(a.r, b.r)) {
                out.push(
                    a.isLabel && b.isLabel
                        ? `${name}: labels "${a.text}" and "${b.text}" overlap`
                        : `${name}: ${a.desc} and ${b.desc} overlap`,
                );
            }
        }),
    );
    for (const item of labelItems) {
        for (const b of g.boxes)
            if (b.badge && overlaps(item.r, b.badge))
                out.push(`${name}: ${item.desc} covers the badge of ${b.element.id}`);
        for (const c of g.empty)
            if (overlaps(item.r, textRect(c, fonts))) out.push(`${name}: ${item.desc} covers caption "${c.text}"`);
        for (const l of g.lanes) {
            const f = l.frame;
            const borders = [
                [
                    { x: f.x, y: f.y },
                    { x: f.x + f.w, y: f.y },
                ],
                [
                    { x: f.x + f.w, y: f.y },
                    { x: f.x + f.w, y: f.y + f.h },
                ],
                [
                    { x: f.x + f.w, y: f.y + f.h },
                    { x: f.x, y: f.y + f.h },
                ],
                [
                    { x: f.x, y: f.y + f.h },
                    { x: f.x, y: f.y },
                ],
            ];
            for (const [p, q] of borders) {
                if (crosses(item.r, p, q)) out.push(`${name}: ${item.desc} crosses lane ${l.lane.id} border`);
            }
        }
        for (const edge of edges)
            for (const [p, q] of edge.segments)
                if (crosses(item.r, p, q)) out.push(`${name}: ${edge.kind} ${edge.id} crosses ${item.desc}`);
    }
    for (const labelEdge of edges) {
        const ownRects = [
            ...labelEdge.lines.map((t) => textRect(t, fonts)),
            ...(labelEdge.proofPill ? [labelEdge.proofPill] : []),
        ];
        if (!ownRects.length) continue;
        const block = unionRect(ownRects);
        const blockDesc = labelEdge.lines.length
            ? `label "${labelEdge.lines.map((t) => t.text).join(' ')}"`
            : `proof pill "${labelEdge.proofPill.text}"`;
        for (const edge of edges) {
            let crossed = false;
            for (const [p, q] of edge.segments) {
                if (crosses(block, p, q)) {
                    out.push(`${name}: ${edge.kind} ${edge.id} crosses ${blockDesc} block`);
                    crossed = true;
                }
            }
            if (!crossed) {
                const trunkDist = edge.trunkSegments.length ? rectDistToSegments(block, edge.trunkSegments) : Infinity;
                const minTrunkClear = edge.kind === 'bundle' ? MIN_BUNDLE_CLEARANCE : MIN_WIRE_CLEARANCE;
                if (trunkDist < minTrunkClear - EPS) {
                    out.push(
                        `${name}: ${edge.kind} ${edge.id} is ${trunkDist.toFixed(1)}px from ${blockDesc} block (< ${minTrunkClear}px)`,
                    );
                }
                const railDist = edge.railSegments.length ? rectDistToSegments(block, edge.railSegments) : Infinity;
                if (railDist < MIN_WIRE_CLEARANCE - EPS) {
                    out.push(
                        `${name}: ${edge.kind} ${edge.id} rail is ${railDist.toFixed(1)}px from ${blockDesc} block (< ${MIN_WIRE_CLEARANCE}px)`,
                    );
                }
            }
        }
        if (labelEdge.segments.length > 0) {
            const dist = rectDistToSegments(block, labelEdge.segments);
            if (dist > 40 + EPS) {
                out.push(
                    `${name}: ${labelEdge.kind} ${labelEdge.id} label is ${dist.toFixed(1)}px from its route (> 40px)`,
                );
            }
        }
    }
    for (const t of g.empty) {
        const r = textRect(t, fonts);
        if (!within(canvas, r)) out.push(`${name}: caption "${t.text}" leaves the picture`);
        for (const edge of edges)
            for (const [p, q] of edge.segments)
                if (crosses(r, p, q)) out.push(`${name}: ${edge.kind} ${edge.id} crosses caption "${t.text}"`);
    }
    const minRowH = g.boxes.length ? Math.min(...g.boxes.map((b) => b.frame.h)) : 0;
    for (const l of g.lanes) {
        const column = g.boxes.filter((b) => b.element.lane === l.lane.id);
        const byRow = [...column].sort((a, b) => (a.element.row ?? 0) - (b.element.row ?? 0));
        const byY = [...column].sort((a, b) => a.frame.y - b.frame.y);
        if (byRow.some((b, i) => (b.element.row ?? 0) !== (byY[i].element.row ?? 0)))
            out.push(`${name}: lane ${l.lane.id} boxes are not in row order`);
        if (column.length > 0) {
            const firstBox = byY[0];
            const headerBottom = l.header.y + l.header.h;
            const topGap = firstBox.frame.y - headerBottom;
            if (topGap > minRowH + EPS) {
                const constraintEdge = l.topWireConstraint
                    ? edges.find((e) => e.id === l.topWireConstraint)
                    : undefined;
                const explained =
                    Boolean(constraintEdge) &&
                    constraintEdge.segments.some(([p, q]) => {
                        if (Math.abs(p.y - q.y) > EPS) return false;
                        const minX = Math.min(p.x, q.x);
                        const maxX = Math.max(p.x, q.x);
                        return (
                            p.y > headerBottom + EPS &&
                            p.y < firstBox.frame.y - EPS &&
                            minX < l.frame.x + l.frame.w - EPS &&
                            maxX > l.frame.x + EPS
                        );
                    });
                if (!explained) {
                    out.push(
                        `${name}: lane ${l.lane.id} top gap ${topGap.toFixed(1)}px exceeds row height ${minRowH.toFixed(1)}px without wire constraint`,
                    );
                }
            }
        }
    }
    return out;
}

module.exports = { geometryProblems };
