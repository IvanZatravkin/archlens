// @feature local-source-review

/** Small measured-card routing. Never crosses an unrelated card or invents a connection. */
// @topic rect-geometry
export interface Rect {
    id: string;
    x: number;
    y: number;
    width: number;
    height: number;
}
// @topic rect-geometry
export interface Point {
    x: number;
    y: number;
}
// @topic orthogonal-edge-routing
export interface RoutedLink {
    id: string;
    source: string;
    target: string;
    points: Point[];
}
// @topic rect-geometry
export function intersectsInterior(a: Point, b: Point, r: Rect): boolean {
    if (a.x === b.x)
        return (
            a.x > r.x + 0.1 &&
            a.x < r.x + r.width - 0.1 &&
            Math.max(a.y, b.y) > r.y + 0.1 &&
            Math.min(a.y, b.y) < r.y + r.height - 0.1
        );
    if (a.y === b.y)
        return (
            a.y > r.y + 0.1 &&
            a.y < r.y + r.height - 0.1 &&
            Math.max(a.x, b.x) > r.x + 0.1 &&
            Math.min(a.x, b.x) < r.x + r.width - 0.1
        );
    return true;
}
function simplify(ps: Point[]): Point[] {
    const out: Point[] = [];
    for (const p of ps) {
        if (out.length && out.at(-1)!.x === p.x && out.at(-1)!.y === p.y) continue;
        while (out.length > 1) {
            const a = out[out.length - 2]!,
                b = out[out.length - 1]!;
            if ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y)) out.pop();
            else break;
        }
        out.push(p);
    }
    return out;
}
function routingGraph(rects: Rect[], xs: number[], ys: number[], key: (p: Point) => string) {
    const points: Point[] = [],
        ids = new Map<string, number>();
    for (const y of ys)
        for (const x of xs)
            if (
                !rects.some(
                    (r) => x > r.x - 0.1 && x < r.x + r.width + 0.1 && y > r.y - 0.1 && y < r.y + r.height + 0.1,
                )
            ) {
                ids.set(key({ x, y }), points.length);
                points.push({ x, y });
            }
    const neighbours = new Map<number, Array<[number, number, number]>>();
    const connect = (a: number, b: number, dir: number) => {
        const p = points[a]!,
            q = points[b]!;
        if (rects.some((r) => intersectsInterior(p, q, r))) return;
        const cost = Math.abs(p.x - q.x) + Math.abs(p.y - q.y);
        if (!neighbours.has(a)) neighbours.set(a, []);
        if (!neighbours.has(b)) neighbours.set(b, []);
        neighbours.get(a)!.push([b, cost, dir]);
        neighbours.get(b)!.push([a, cost, dir]);
    };
    for (const y of ys) {
        const row = xs.map((x) => ids.get(key({ x, y }))).filter((n): n is number => n !== undefined);
        for (let i = 1; i < row.length; i++) connect(row[i - 1]!, row[i]!, 1);
    }
    for (const x of xs) {
        const col = ys.map((y) => ids.get(key({ x, y }))).filter((n): n is number => n !== undefined);
        for (let i = 1; i < col.length; i++) connect(col[i - 1]!, col[i]!, 2);
    }
    return { points, ids, neighbours };
}
// @topic orthogonal-edge-routing
/** Routes are display geometry only. The caller supplies evidence-backed edges. */
export function routeRectangles(
    rects: Rect[],
    links: { id: string; source: string; target: string }[],
    width: number,
    height: number,
): RoutedLink[] {
    const gap = 5,
        byId = new Map(rects.map((r) => [r.id, r]));
    const ports = (r: Rect) => [
        { p: { x: r.x - gap, y: r.y + r.height / 2 }, anchor: { x: r.x, y: r.y + r.height / 2 } },
        { p: { x: r.x + r.width + gap, y: r.y + r.height / 2 }, anchor: { x: r.x + r.width, y: r.y + r.height / 2 } },
        { p: { x: r.x + r.width / 2, y: r.y - gap }, anchor: { x: r.x + r.width / 2, y: r.y } },
        { p: { x: r.x + r.width / 2, y: r.y + r.height + gap }, anchor: { x: r.x + r.width / 2, y: r.y + r.height } },
    ];
    const all = rects.flatMap(ports),
        xs = [...new Set([2, width - 2, ...all.map((p) => p.p.x)])]
            .filter((x) => x >= 0 && x <= width)
            .sort((a, b) => a - b),
        ys = [...new Set([2, height - 2, ...all.map((p) => p.p.y)])]
            .filter((y) => y >= 0 && y <= height)
            .sort((a, b) => a - b);
    const key = (p: Point) => `${p.x},${p.y}`;
    const { points, ids, neighbours } = routingGraph(rects, xs, ys, key);
    const uses = new Map<string, number>(),
        result: RoutedLink[] = [];
    for (const link of [...links].sort((a, b) => a.id.localeCompare(b.id))) {
        const s = byId.get(link.source),
            t = byId.get(link.target);
        if (!s || !t || s === t) continue;
        const starts = ports(s).filter((p) => ids.has(key(p.p))),
            ends = ports(t).filter((p) => ids.has(key(p.p)));
        const endMap = new Map(ends.map((p) => [ids.get(key(p.p))!, p]));
        const dist = new Map<number, number>(),
            previous = new Map<number, number>(),
            origins = new Map<number, (typeof starts)[number]>();
        const heap: Array<[number, number]> = [];
        const push = (v: [number, number]) => {
            let i = heap.length;
            heap.push(v);
            while (i) {
                const parent = (i - 1) >> 1;
                if (heap[parent]![0] <= v[0]) break;
                heap[i] = heap[parent]!;
                i = parent;
            }
            heap[i] = v;
        };
        const pop = () => {
            const r = heap[0]!,
                last = heap.pop()!;
            if (heap.length) {
                let i = 0;
                while (i * 2 + 1 < heap.length) {
                    let c = i * 2 + 1;
                    if (c + 1 < heap.length && heap[c + 1]![0] < heap[c]![0]) c++;
                    if (heap[c]![0] >= last[0]) break;
                    heap[i] = heap[c]!;
                    i = c;
                }
                heap[i] = last;
            }
            return r;
        };
        for (const p of starts) {
            const i = ids.get(key(p.p))!,
                dir = p.p.x === p.anchor.x ? 2 : 1,
                state = i * 3 + dir;
            dist.set(state, 0);
            origins.set(state, p);
            push([0, state]);
        }
        let found: number | undefined;
        while (heap.length) {
            const [cost, state] = pop();
            if (cost !== dist.get(state)) continue;
            const at = Math.floor(state / 3),
                direction = state % 3;
            if (endMap.has(at)) {
                found = state;
                break;
            }
            for (const [next, length, dir] of neighbours.get(at) ?? []) {
                const st = next * 3 + dir,
                    k = [at, next].sort((a, b) => a - b).join(':'),
                    score = cost + length + (direction === dir ? 0 : 14) + (uses.get(k) ?? 0) * 6;
                if (score < (dist.get(st) ?? Infinity)) {
                    dist.set(st, score);
                    previous.set(st, state);
                    origins.set(st, origins.get(state)!);
                    push([score, st]);
                }
            }
        }
        if (found === undefined) continue;
        const steps: number[] = [];
        let curr: number | undefined = found;
        while (curr !== undefined) {
            steps.push(Math.floor(curr / 3));
            curr = previous.get(curr);
        }
        steps.reverse();
        for (let i = 1; i < steps.length; i++) {
            const k = [steps[i - 1]!, steps[i]!].sort((a, b) => a - b).join(':');
            uses.set(k, (uses.get(k) ?? 0) + 1);
        }
        const ps = simplify([
            origins.get(found)!.anchor,
            ...steps.map((i) => points[i]!),
            endMap.get(Math.floor(found / 3))!.anchor,
        ]);
        result.push({ ...link, points: ps });
    }
    return result;
}
