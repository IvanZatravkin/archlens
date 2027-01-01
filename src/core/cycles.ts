// @feature local-source-review

import type { SourceNode, Edge } from './model';

// @topic scc-cycle-detection
/** Tarjan SCC over runtime file-import edges; uses an explicit stack to avoid JS recursion limits. */
export function cycles(nodes: SourceNode[], edges: Edge[]): string[][] {
    const ids = nodes.filter((n) => n.kind === 'file').map((n) => n.id);
    const adjacency = new Map(ids.map((id) => [id, [] as string[]]));
    for (const e of edges)
        if (['import', 'reexport'].includes(e.kind) && adjacency.has(e.source) && adjacency.has(e.target))
            adjacency.get(e.source)!.push(e.target);
    const index = new Map<string, number>(),
        low = new Map<string, number>(),
        active = new Set<string>(),
        stack: string[] = [],
        result: string[][] = [];
    let counter = 0;
    for (const root of ids) {
        if (index.has(root)) continue;
        const frames: {
            id: string;
            next: number;
            parent?: string;
        }[] = [{ id: root, next: 0 }];
        while (frames.length) {
            const frame = frames[frames.length - 1]!;
            if (!index.has(frame.id)) {
                index.set(frame.id, counter);
                low.set(frame.id, counter++);
                stack.push(frame.id);
                active.add(frame.id);
            }
            const neighbors = adjacency.get(frame.id)!;
            if (frame.next < neighbors.length) {
                const child = neighbors[frame.next++]!;
                if (!index.has(child)) frames.push({ id: child, next: 0, parent: frame.id });
                else if (active.has(child)) low.set(frame.id, Math.min(low.get(frame.id)!, index.get(child)!));
            } else {
                frames.pop();
                if (frame.parent) low.set(frame.parent, Math.min(low.get(frame.parent)!, low.get(frame.id)!));
                if (low.get(frame.id) === index.get(frame.id)) {
                    const component: string[] = [];
                    let id: string;
                    do {
                        id = stack.pop()!;
                        active.delete(id);
                        component.push(id);
                    } while (id !== frame.id);
                    if (component.length > 1) result.push(component.sort());
                }
            }
        }
    }
    return result;
}
