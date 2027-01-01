// @feature workspace-review-viewer

/** Deterministic, bounded spring placement of a visible hierarchy cut.
 * Positions are solved once, not animated. Consumer breadth controls spring stiffness;
 * degree normalization prevents a shared utility from collapsing all modules into a star.
 * Distances are a layout cue, not a calibrated architectural score.
 */
import type { LayoutResult, Rect } from '../atlas/model';
import type { WorkspaceProjection } from './model';
interface Box extends Rect {
    id: string;
    vx: number;
    vy: number;
}
interface Link {
    a: number;
    b: number;
    weight: number;
}
// @topic orthogonal-edge-routing
export function connectionWeight(consumers: number, degreeA: number, degreeB: number): number {
    return Math.log2(2 + Math.max(0, consumers)) / Math.sqrt(Math.max(1, degreeA, degreeB));
}
function intersects(a: Rect, b: Rect, gap = 0, gapY = gap): boolean {
    return (
        a.x < b.x + b.width + gap &&
        a.x + a.width + gap > b.x &&
        a.y < b.y + b.height + gapY &&
        a.y + a.height + gapY > b.y
    );
}
// @topic rect-geometry
export function boxCollisions(rects: Record<string, Rect>, pairs: string[][]): [string, string][] {
    const out: [string, string][] = [];
    for (const ids of pairs)
        for (let i = 0; i < ids.length; i++)
            for (let j = i + 1; j < ids.length; j++)
                if (intersects(rects[ids[i]!]!, rects[ids[j]!]!, -0.1)) out.push([ids[i]!, ids[j]!]);
    return out;
}
/** Extra clearance between linked boxes so a connection label fits between them. */
type LabelRoom = { x: number; y: number };
function finishPlacement(
    items: Box[],
    gap: number,
    clearance: (a: Box, b: Box) => LabelRoom,
): { width: number; height: number } {
    // Finite exact overlap repair, preserving solved X order rather than keeping jitter alive.
    const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
    for (let i = 0; i < sorted.length; i++) {
        const b = sorted[i]!;
        for (let retry = 0; retry <= i; retry++) {
            const obstacle = sorted
                .slice(0, i)
                .find((a) => intersects(a, b, 12 + clearance(a, b).x, 12 + clearance(a, b).y));
            if (!obstacle) break;
            b.y = obstacle.y + obstacle.height + gap + clearance(obstacle, b).y;
        }
    }
    const minX = Math.min(...items.map((b) => b.x)),
        minY = Math.min(...items.map((b) => b.y));
    for (const b of items) {
        b.x = Math.round((b.x - minX) * 10) / 10;
        b.y = Math.round((b.y - minY) * 10) / 10;
    }
    return {
        width: Math.max(...items.map((b) => b.x + b.width)),
        height: Math.max(...items.map((b) => b.y + b.height)),
    };
}
function settle(items: Box[], links: Link[], maxWidth: number, room?: LabelRoom): { width: number; height: number } {
    const n = items.length,
        gap = 22;
    if (!n) return { width: 0, height: 0 };
    const linked = new Set(links.flatMap((l) => [`${l.a}|${l.b}`, `${l.b}|${l.a}`]));
    const index = new Map(items.map((b, i) => [b, i]));
    const clearance = (a: Box, b: Box) =>
        room && linked.has(`${index.get(a)}|${index.get(b)}`) ? room : { x: 0, y: 0 };
    const largest = Math.max(...items.map((b) => b.width));
    const width = Math.max(largest, maxWidth),
        cell = largest + gap;
    const columns = Math.max(1, Math.min(n, Math.floor((width + gap) / cell)));
    // Lexical starting grid gives repeatability and a readable fallback; forces may exchange neighbours.
    let y = 0;
    for (let start = 0; start < n; start += columns) {
        const row = items.slice(start, start + columns);
        let x = 0;
        for (const b of row) {
            b.x = x;
            b.y = y + (((start + row.indexOf(b)) * 7) % 17);
            b.vx = b.vy = 0;
            x += b.width + gap;
        }
        y += Math.max(...row.map((b) => b.height)) + gap;
    }
    const targetY = Math.max(90, y / 2),
        iterations = Math.max(60, Math.min(220, Math.floor(18000 / n)));
    const degree = items.map((_, i) => links.filter((e) => e.a === i || e.b === i).length);
    const resolve = (strength: number) => {
        for (let i = 0; i < n; i++)
            for (let j = i + 1; j < n; j++) {
                const a = items[i]!,
                    b = items[j]!,
                    dx = b.x + b.width / 2 - a.x - a.width / 2,
                    dy = b.y + b.height / 2 - a.y - a.height / 2;
                const extra = clearance(a, b),
                    ox = (a.width + b.width) / 2 + gap + extra.x - Math.abs(dx),
                    oy = (a.height + b.height) / 2 + gap + extra.y - Math.abs(dy);
                if (ox > 0 && oy > 0) {
                    // Vertical separation when horizontal expansion would violate the mobile viewport.
                    if (ox < oy && a.width + b.width + gap + extra.x <= width) {
                        const s = (dx >= 0 ? 1 : -1) * ox * 0.51 * strength;
                        a.x -= s;
                        b.x += s;
                    } else {
                        const s = (dy >= 0 ? 1 : -1) * oy * 0.51 * strength;
                        a.y -= s;
                        b.y += s;
                    }
                }
            }
        for (const b of items) {
            b.x = Math.max(0, Math.min(width - b.width, b.x));
            b.y = Math.max(0, b.y);
        }
    };
    for (let step = 0; step < iterations; step++) {
        const cool = 1 - step / iterations;
        for (const b of items) {
            b.vx += (width / 2 - b.x - b.width / 2) * 0.0015;
            b.vy += (targetY - b.y - b.height / 2) * 0.001;
        }
        for (let i = 0; i < n; i++)
            for (let j = i + 1; j < n; j++) {
                const a = items[i]!,
                    b = items[j]!;
                let dx = b.x + b.width / 2 - a.x - a.width / 2,
                    dy = b.y + b.height / 2 - a.y - a.height / 2;
                if (Math.abs(dx) + Math.abs(dy) < 0.01) {
                    dx = i % 2 ? 1 : -1;
                    dy = 1;
                }
                const d = Math.max(20, Math.hypot(dx, dy)),
                    force = Math.min(2, 1200 / (d * d));
                a.vx -= (dx / d) * force;
                b.vx += (dx / d) * force;
                a.vy -= (dy / d) * force;
                b.vy += (dy / d) * force;
            }
        for (const l of links) {
            const a = items[l.a]!,
                b = items[l.b]!;
            const dx = b.x + b.width / 2 - a.x - a.width / 2,
                dy = b.y + b.height / 2 - a.y - a.height / 2,
                d = Math.max(1, Math.hypot(dx, dy));
            const w = connectionWeight(l.weight, degree[l.a]!, degree[l.b]!);
            const shape = (Math.abs(dx) * (a.width + b.width) + Math.abs(dy) * (a.height + b.height)) / (2 * d);
            const desired = shape + 30 + 85 / (1 + w),
                force = Math.max(-8, Math.min(8, (d - desired) * (0.008 + 0.012 * w))) * (0.3 + 0.7 * cool);
            a.vx += (dx / d) * force;
            b.vx -= (dx / d) * force;
            a.vy += (dy / d) * force;
            b.vy -= (dy / d) * force;
        }
        for (const b of items) {
            b.vx *= 0.65;
            b.vy *= 0.65;
            b.x += Math.max(-12, Math.min(12, b.vx));
            b.y += Math.max(-12, Math.min(12, b.vy));
        }
        resolve(1);
    }
    for (let k = 0; k < 45; k++) resolve(1);
    return finishPlacement(items, gap, clearance);
}
// @topic orthogonal-edge-routing
export function springLayout(
    p: {
        nodes: Pick<WorkspaceProjection['nodes'][number], 'id' | 'parent' | 'children' | 'height' | 'status'>[];
        roots: string[];
        leaves: string[];
        bundles: Pick<WorkspaceProjection['bundles'][number], 'source' | 'target' | 'metrics'>[];
    },
    viewportWidth = 1000,
    options: { nested?: boolean; labelRoom?: LabelRoom } = {},
): LayoutResult {
    if (!options.nested) p = clusterFrontier(p);
    const byId = new Map(p.nodes.map((n) => [n.id, n])),
        nodes: LayoutResult['nodes'] = {};
    const mobile = viewportWidth <= 760,
        leafWidth = mobile ? Math.max(100, Math.min(152, Math.floor((viewportWidth - 46) / 2))) : 185,
        framePad = mobile ? 10 : 18,
        header = 36;
    function group(ids: string[], available: number): { width: number; height: number } {
        const items: Box[] = ids.map((id) => {
            const n = byId.get(id)!;
            let size = { width: leafWidth, height: n.height };
            if (n.children.length) {
                const inner = group(n.children, Math.max(330, available - 2 * framePad));
                size = {
                    width: inner.width + 2 * framePad,
                    height: inner.height + header + framePad,
                };
            }
            return { id, x: 0, y: 0, ...size, vx: 0, vy: 0 };
        });
        const childOf = (id: string): number => {
            let cur: string | undefined = id;
            while (cur) {
                const i = ids.indexOf(cur);
                if (i >= 0) return i;
                cur = byId.get(cur)?.parent;
            }
            return -1;
        };
        const weights = new Map<string, Link>();
        for (const b of p.bundles) {
            const a = childOf(b.source),
                z = childOf(b.target);
            if (a < 0 || z < 0 || a === z) continue;
            const key = [Math.min(a, z), Math.max(a, z)].join('|'),
                previous = weights.get(key);
            // Bundles store distinct sources across families. Log/degree normalization happens in settle.
            const w = Math.max(b.metrics.after.sources, b.metrics.before.sources);
            if (previous) previous.weight += w;
            else weights.set(key, { a, b: z, weight: w });
        }
        const size = settle(
            items,
            [...weights.values()],
            Math.max(available, ...items.map((b) => b.width), 1),
            options.labelRoom,
        );
        const shift = (id: string, dx: number, dy: number) => {
            for (const c of byId.get(id)!.children) {
                nodes[c]!.x += dx;
                nodes[c]!.y += dy;
                shift(c, dx, dy);
            }
        };
        for (const b of items) {
            nodes[b.id] = { x: b.x, y: b.y, width: b.width, height: b.height };
            if (byId.get(b.id)!.children.length) shift(b.id, b.x + framePad, b.y + header);
        }
        return size;
    }
    const width = Math.max(220, viewportWidth - 24),
        size = group(p.roots, width);
    for (const r of Object.values(nodes)) {
        r.x += 12;
        r.y += 12;
    }
    const edges: LayoutResult['edges'] = {};
    const leaves = p.leaves.map((id) => ({ id, ...nodes[id]! }));
    p.bundles.forEach((b, i) => {
        const a = nodes[b.source]!,
            z = nodes[b.target]!;
        const ac = { x: a.x + a.width / 2, y: a.y + a.height / 2 },
            zc = { x: z.x + z.width / 2, y: z.y + z.height / 2 };
        const dx = zc.x - ac.x,
            dy = zc.y - ac.y,
            horizontal = Math.abs(dx) / (a.width + z.width) >= Math.abs(dy) / (a.height + z.height);
        const start = horizontal
            ? { x: dx >= 0 ? a.x + a.width : a.x, y: ac.y }
            : { x: ac.x, y: dy >= 0 ? a.y + a.height : a.y };
        const end = horizontal
            ? { x: dx >= 0 ? z.x : z.x + z.width, y: zc.y }
            : { x: zc.x, y: dy >= 0 ? z.y : z.y + z.height };
        const obstacles = leaves.filter((n) => n.id !== b.source && n.id !== b.target);
        edges['ws-edge-' + i] = routeOrthogonal(start, end, obstacles, i);
    });
    return {
        nodes,
        edges,
        width: Math.max(width + 24, size.width + 24),
        height: size.height + 24,
    };
}
function clusterFrontier(p: Parameters<typeof springLayout>[0]): Parameters<typeof springLayout>[0] {
    // Cluster view lays out the visible frontier; ownership is retained as a path label.
    // The separate Hierarchy representation keeps all enclosing frames.
    const degree = new Map<string, number>();
    for (const b of p.bundles) {
        degree.set(b.source, (degree.get(b.source) ?? 0) + 1);
        degree.set(b.target, (degree.get(b.target) ?? 0) + 1);
    }
    const leaves = p.nodes
        .filter((n) => p.leaves.includes(n.id))
        .sort(
            (a, b) =>
                (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) ||
                Number(a.status === 'unchanged') - Number(b.status === 'unchanged') ||
                a.id.localeCompare(b.id),
        );
    return {
        ...p,
        roots: leaves.map((n) => n.id),
        nodes: leaves.map((n) => ({
            ...n,
            parent: undefined,
            children: [],
            expanded: false,
            height: 94,
        })),
        leaves: leaves.map((n) => n.id),
    };
}
type Point = { x: number; y: number };
// @topic orthogonal-edge-routing
/** Bounded obstacle-aware routing. Parallel paths use different candidate corridors. */
export function routeOrthogonal(a: Point, b: Point, obstacles: Rect[], index = 0): Point[] {
    const crosses = (p: Point, q: Point, r: Rect) =>
        p.x === q.x
            ? p.x > r.x - 3 &&
              p.x < r.x + r.width + 3 &&
              Math.max(p.y, q.y) > r.y - 3 &&
              Math.min(p.y, q.y) < r.y + r.height + 3
            : p.y > r.y - 3 &&
              p.y < r.y + r.height + 3 &&
              Math.max(p.x, q.x) > r.x - 3 &&
              Math.min(p.x, q.x) < r.x + r.width + 3;
    const candidates: Point[][] = [
        [a, { x: a.x, y: b.y }, b],
        [a, { x: b.x, y: a.y }, b],
    ];
    const mx = (a.x + b.x) / 2,
        my = (a.y + b.y) / 2,
        offset = ((index % 5) - 2) * 6;
    const xs = [
        mx + offset,
        Math.min(a.x, b.x) - 18,
        Math.max(a.x, b.x) + 18,
        ...obstacles.flatMap((r) => [r.x - 12, r.x + r.width + 12]),
    ];
    const ys = [
        my + offset,
        Math.min(a.y, b.y) - 18,
        Math.max(a.y, b.y) + 18,
        ...obstacles.flatMap((r) => [r.y - 12, r.y + r.height + 12]),
    ];
    for (const x of xs) candidates.push([a, { x, y: a.y }, { x, y: b.y }, b]);
    for (const y of ys) candidates.push([a, { x: a.x, y }, { x: b.x, y }, b]);
    let best = candidates[0]!,
        score = Infinity;
    for (const c of candidates) {
        let length = 0,
            hits = 0;
        for (let j = 1; j < c.length; j++) {
            length += Math.abs(c[j]!.x - c[j - 1]!.x) + Math.abs(c[j]!.y - c[j - 1]!.y);
            for (const r of obstacles) if (crosses(c[j - 1]!, c[j]!, r)) hits++;
        }
        const s = hits * 1e6 + length + c.length * 8;
        if (s < score) {
            score = s;
            best = c;
        }
    }
    return best.filter((p, i) => !i || p.x !== best[i - 1]!.x || p.y !== best[i - 1]!.y);
}
// @topic orthogonal-edge-routing
/** Chooses a label box on (or, failing that, beside) a route that covers no obstacle and stays inside the scene.
 * Longer segments and their middles are tried first; offsets grow perpendicular to the segment.
 * Returns undefined when no such box exists, so the caller never paints over an obstacle.
 */
export function placeWireLabel(
    route: Point[],
    width: number,
    height: number,
    obstacles: Rect[],
    areaWidth: number,
): Rect | undefined {
    const length = ([a, b]: readonly [Point, Point]) => Math.hypot(b.x - a.x, b.y - a.y);
    const segments = route
        .slice(1)
        .map((q, i) => [route[i]!, q] as const)
        .sort((s, t) => length(t) - length(s));
    if (!segments.length) segments.push([route[0]!, route[0]!]);
    const at = (c: Point): Rect => ({
        x: c.x - width / 2,
        y: c.y - height / 2,
        width,
        height,
    });
    for (let step = 0; step <= 24; step++) {
        const offset = Math.ceil(step / 2) * (step % 2 ? 1 : -1) * 14;
        for (const [a, b] of segments) {
            const vertical = a.x === b.x;
            for (const t of [0.5, 0.35, 0.65, 0.2, 0.8]) {
                const r = at({
                    x: a.x + (b.x - a.x) * t + (vertical ? offset : 0),
                    y: a.y + (b.y - a.y) * t + (vertical ? 0 : offset),
                });
                if (r.x >= 0 && r.y >= 0 && r.x + width <= areaWidth && !obstacles.some((o) => intersects(o, r, 3)))
                    return r;
            }
        }
    }
    return undefined;
}
