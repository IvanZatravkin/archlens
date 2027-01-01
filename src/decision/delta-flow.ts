// @feature decision-and-execution-analysis

/** Revision-aware local normal-flow union. This is a comparison graph, not a mixed execution trace. */
import type { FlowFunction, Gate, Operation } from './model';
import type { Location, Status } from '../core/model';
import { flowComparison, type FlowItem, type FlowLane } from './presentation';
import { operationDeltas, gateDeltas } from './compare';

// @topic decision-gate-extraction
export type RevisionSet = 'base' | 'head' | 'both';
// @topic decision-gate-extraction
export interface DeltaFlowNode {
    id: string;
    kind: 'entry' | 'exit' | 'condition' | 'operation' | 'join';
    status: Status;
    revisions: RevisionSet;
    label: string;
    beforeLabel?: string;
    afterLabel?: string;
    before?: Location;
    after?: Location;
    terminal?: boolean;
    callback?: boolean;
    /** Ordering hint only; edges, not the vertical order, define flow. */
    order: number;
}
// @topic decision-gate-extraction
export interface DeltaFlowEdge {
    id: string;
    source: string;
    target: string;
    arm: 'normal' | 'true' | 'false';
    revisions: RevisionSet;
    status: 'added' | 'removed' | 'unchanged';
}
// @topic decision-gate-extraction
export interface DeltaFlowGraph {
    nodes: DeltaFlowNode[];
    edges: DeltaFlowEdge[];
    scope: string;
    limits: string[];
    sharedContext: number;
    decisionId?: string;
}
const text = (x: Gate | Operation) => ('condition' in x ? x.condition.text : (x.displayText ?? x.text));
const regionKey = (x: Pick<Operation | Gate, 'region' | 'lexicalRegionId'>) => x.lexicalRegionId ?? x.region.join('/');
const revMask = (r: RevisionSet) => (r === 'base' ? 1 : r === 'head' ? 2 : 3);
const rev = (m: number): RevisionSet => (m === 1 ? 'base' : m === 2 ? 'head' : 'both');
// @topic decision-gate-extraction
/** Return the common revision set; an empty result rejects red→green invented execution. */
export function compatibleRevisions(graph: DeltaFlowGraph, edgeIds: string[]): RevisionSet | undefined {
    let m = 3;
    for (const id of edgeIds) {
        const e = graph.edges.find((e) => e.id === id);
        if (!e) return;
        m &= revMask(e.revisions);
    }
    return m ? rev(m) : undefined;
}
type Tail = { id: string; arm: DeltaFlowEdge['arm']; region: string };
function sequenceFlow(
    items: FlowItem[],
    incoming: Tail[],
    side: 'base' | 'head',
    stable: (x: Operation | Gate, side: 'base' | 'head') => string,
    addNode: (
        id: string,
        kind: DeltaFlowNode['kind'],
        side: 'base' | 'head',
        label: string,
        loc?: Location,
        extra?: Partial<DeltaFlowNode>,
    ) => string,
    edge: (
        source: string,
        target: string,
        arm: DeltaFlowEdge['arm'],
        side: 'base' | 'head',
        sourceRegion: string,
        targetRegion: string,
    ) => void,
): Tail[] {
    let tails = incoming;
    for (const item of items) {
        const itemRegion = regionKey(item.kind === 'operation' ? item.operation! : item.gate!);
        if (item.kind === 'operation') {
            const o = item.operation!;
            const terminal = !!o.terminal || o.kind === 'throw' || o.kind === 'return';
            const id = addNode(stable(o, side), 'operation', side, text(o), o.location, {
                terminal,
                callback: !!o.callbacks.length,
            });
            tails.forEach((t) => edge(t.id, id, t.arm, side, t.region, itemRegion));
            tails = terminal ? [] : [{ id, arm: 'normal', region: itemRegion }];
        } else {
            const g = item.gate!,
                id = addNode(stable(g, side), 'condition', side, text(g), g.location);
            tails.forEach((t) => edge(t.id, id, t.arm, side, t.region, itemRegion));
            const yes = sequenceFlow(
                    item.yes ?? [],
                    [{ id, arm: 'true', region: itemRegion }],
                    side,
                    stable,
                    addNode,
                    edge,
                ),
                no = sequenceFlow(
                    item.no ?? [],
                    [{ id, arm: 'false', region: itemRegion }],
                    side,
                    stable,
                    addNode,
                    edge,
                );
            tails = [...yes, ...no].filter((t) => t.region === itemRegion);
            if (tails.length) {
                const join = addNode('join:' + stable(g, side), 'join', side, 'Continue');
                tails.forEach((t) => edge(t.id, join, t.arm, side, t.region, itemRegion));
                tails = [{ id: join, arm: 'normal', region: itemRegion }];
            }
        }
    }
    return tails;
}
function surroundingItems(
    lane: FlowLane,
    side: 'base' | 'head',
    f: FlowFunction,
    cmp: ReturnType<typeof flowComparison>,
    od: ReturnType<typeof operationDeltas>,
): { leading: FlowItem[]; trailing: FlowItem[] } {
    // Expose immediate retained surrounding operations as real grey code, without guessing hidden paths.
    // Restrict to unguarded operations, not instructions belonging to a different branch.
    let leading: FlowItem[] = [],
        trailing: FlowItem[] = [];
    if (cmp && lane.gate) {
        const s = (lane.gate.statement ?? lane.gate.location).start ?? 0,
            e = (lane.gate.statement ?? lane.gate.location).end ?? Infinity;
        const eligible = f.operations.filter(
            (o) => !o.guards.some((g) => g.origin !== 'continuation') && !regionKey(o),
        );
        const before = eligible.filter((o) => (o.location.end ?? Infinity) <= s).slice(-2);
        const after = eligible.filter((o) => (o.location.start ?? -1) >= e).slice(0, 1);
        leading = before.map((o) => ({ kind: 'operation', operation: o, status: 'unchanged' }));
        trailing = after.map((o) => ({ kind: 'operation', operation: o, status: 'unchanged' }));
    } else if (cmp && !lane.gate && lane.fn) {
        // Pick the matched counterparts of the opposite lane's surrounding context.
        const other = side === 'base' ? cmp.head : cmp.base;
        if (other.gate && other.fn) {
            const s = (other.gate.statement ?? other.gate.location).start ?? 0,
                e = (other.gate.statement ?? other.gate.location).end ?? Infinity;
            const eligible = other.fn.operations.filter(
                (o) => !o.guards.some((g) => g.origin !== 'continuation') && !regionKey(o),
            );
            const mapped = (ops: Operation[]) =>
                ops.flatMap((o) => {
                    const d = od.find((d) => (side === 'base' ? d.after : d.before) === o);
                    const v = side === 'base' ? d?.before : d?.after;
                    return v ? [{ kind: 'operation' as const, operation: v, status: 'unchanged' as const }] : [];
                });
            leading = mapped(eligible.filter((o) => (o.location.end ?? Infinity) <= s).slice(-2));
            trailing = mapped(eligible.filter((o) => (o.location.start ?? -1) >= e).slice(0, 1));
        }
    }
    return { leading, trailing };
}
function orderFlowNodes(nodes: Map<string, DeltaFlowNode>, edges: Map<string, DeltaFlowEdge>): void {
    // Respect both revisions when their union is acyclic; do not float deleted arms above their guard.
    const base = [...nodes.values()].map((n) => n.id);
    const nextOrder: string[] = [];
    const remaining = new Set([...nodes.keys()]);
    // Only break an ordering cycle when a genuine reordering makes the union cyclic.
    // Prefer the head order in that case; coloured back edges retain the old order.
    while (remaining.size) {
        const ready = [...remaining].filter(
            (id) => ![...edges.values()].some((e) => e.target === id && remaining.has(e.source) && e.source !== id),
        );
        const headReady = ready.length
            ? ready
            : [...remaining].filter(
                  (id) =>
                      ![...edges.values()].some(
                          (e) =>
                              e.target === id && remaining.has(e.source) && e.source !== id && e.revisions !== 'base',
                      ),
              );
        const id = (headReady.length ? headReady : [...remaining]).sort((x, y) => {
            if (x === 'entry') return -1;
            if (y === 'entry') return 1;
            if (x === 'exit') return 1;
            if (y === 'exit') return -1;
            const a = nodes.get(x)!,
                b = nodes.get(y)!;
            const pa = a.after?.start ?? a.before?.start ?? (a.kind === 'join' ? Infinity : 0),
                pb = b.after?.start ?? b.before?.start ?? (b.kind === 'join' ? Infinity : 0);
            return pa - pb || base.indexOf(x) - base.indexOf(y);
        })[0]!;
        remaining.delete(id);
        nextOrder.push(id);
    }
    nextOrder.forEach((id, i) => (nodes.get(id)!.order = i));
    // Remove unreachable decoration-only exit nodes (both arms return/throw).
    if (![...edges.values()].some((e) => e.target === 'exit')) nodes.delete('exit');
}
// @topic decision-gate-extraction
export function deltaFlow(a?: FlowFunction, b?: FlowFunction, choice?: string): DeltaFlowGraph {
    const cmp = flowComparison(a, b, choice),
        od = operationDeltas(a, b),
        gd = gateDeltas(a, b);
    const nodes = new Map<string, DeltaFlowNode>(),
        edges = new Map<string, DeltaFlowEdge>();
    const seen = new Map<string, number>();
    const stable = (x: Operation | Gate, side: 'base' | 'head') => {
        const ds = 'condition' in x ? gd : od;
        const ix = ds.findIndex((d) => (side === 'base' ? d.before : d.after) === x);
        return ('condition' in x ? 'g' : 'o') + (ix >= 0 ? ix : side + ':' + x.id);
    };
    function addNode(
        id: string,
        kind: DeltaFlowNode['kind'],
        side: 'base' | 'head',
        label: string,
        loc?: Location,
        extra: Partial<DeltaFlowNode> = {},
    ) {
        const old = nodes.get(id),
            mask = (seen.get(id) ?? 0) | (side === 'base' ? 1 : 2);
        seen.set(id, mask);
        const result: DeltaFlowNode = old ?? {
            id,
            kind,
            status: side === 'head' ? 'added' : 'removed',
            revisions: side,
            label,
            order: nodes.size,
        };
        result.revisions = rev(mask);
        if (side === 'base') {
            result.before = loc;
            result.beforeLabel = label;
        } else {
            result.after = loc;
            result.afterLabel = label;
            result.label = label;
        }
        result.status =
            mask === 3
                ? result.beforeLabel === result.afterLabel
                    ? 'unchanged'
                    : 'modified'
                : side === 'head'
                  ? 'added'
                  : 'removed';
        Object.assign(result, extra);
        nodes.set(id, result);
        return id;
    }
    function edge(
        source: string,
        target: string,
        arm: DeltaFlowEdge['arm'],
        side: 'base' | 'head',
        sourceRegion: string,
        targetRegion: string,
    ) {
        // Keep lexical exception regions visible without asserting normal flow between distinct regions.
        if (sourceRegion !== targetRegion) return;
        const id = JSON.stringify([source, target, arm]),
            old = edges.get(id);
        const revisions = old && old.revisions !== side ? 'both' : side;
        edges.set(id, {
            id,
            source,
            target,
            arm,
            revisions,
            status: revisions === 'both' ? 'unchanged' : side === 'head' ? 'added' : 'removed',
        });
    }
    const lanes: FlowLane[] = cmp
        ? [cmp.base, cmp.head]
        : (['base', 'head'] as const).map((side) => {
              const f = side === 'base' ? a : b;
              return {
                  side,
                  fn: f,
                  items: (f?.operations ?? [])
                      .filter((o) => !o.guards.some((g) => g.origin !== 'continuation'))
                      .map((o) => ({ kind: 'operation' as const, operation: o, status: 'unchanged' as const })),
                  after: 'Continue / exit',
              };
          });
    for (const lane of lanes) {
        const side = lane.side,
            f = lane.fn;
        if (!f) continue;
        const start = addNode('entry', 'entry', side, 'Enter focused flow');
        const finish = addNode('exit', 'exit', side, 'Continue / exit');
        const { leading, trailing } = surroundingItems(lane, side, f, cmp, od);
        const tails = sequenceFlow(
            [...leading, ...lane.items, ...trailing],
            [{ id: start, arm: 'normal', region: '' }],
            side,
            stable,
            addNode,
            edge,
        );
        tails.forEach((t) => edge(t.id, finish, t.arm, side, t.region, ''));
    }
    orderFlowNodes(nodes, edges);
    return {
        nodes: [...nodes.values()].sort((a, b) => a.order - b.order),
        edges: [...edges.values()],
        scope: cmp ? 'Focused local normal-flow delta' : 'Local operation delta',
        limits: cmp?.limits ?? [...(a?.limits ?? []), ...(b?.limits ?? [])],
        sharedContext: cmp?.sharedContext ?? 0,
        decisionId: cmp?.delta.id,
    };
}
