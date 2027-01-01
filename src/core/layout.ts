// @feature local-source-review

import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { Diagram, DiagramEdge, DiagramNode, Review, Status } from './model';
import { hash } from './util';
interface ElkNode {
    id: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    children?: ElkNode[];
    edges?: ElkEdge[];
}
interface ElkEdge {
    id: string;
    sections?: {
        startPoint: {
            x: number;
            y: number;
        };
        bendPoints?: {
            x: number;
            y: number;
        }[];
        endPoint: {
            x: number;
            y: number;
        };
    }[];
}
const combined = (statuses: Status[]): Status => (statuses.every((s) => s === statuses[0]) ? statuses[0]! : 'modified');
function prepare(review: Review, level: Diagram['level'], maxNodes: number): Diagram {
    const all = new Map(review.nodes.map((n) => [n.id, n]));
    const identityFile = (id: string): string => {
        const n = all.get(id)!;
        return n.before?.file ?? n.file;
    };
    const changedFiles = new Set(
        review.nodes.filter((n) => n.status !== 'unchanged' || n.impact).map((n) => identityFile(n.id)),
    );
    // Include direct context without expanding the whole repository by default.
    const context = new Set(changedFiles);
    for (const e of review.edges) {
        const s = identityFile(e.source),
            t = identityFile(e.target);
        if (changedFiles.has(s)) context.add(t);
        if (changedFiles.has(t)) context.add(s);
    }
    if (!context.size) for (const n of review.nodes) context.add(identityFile(n.id));
    const eligible = review.nodes.filter(
        (n) =>
            context.has(identityFile(n.id)) && (level === 'symbols' ? n.kind !== 'file' : Boolean(identityFile(n.id))),
    );
    const group = (id: string): string => {
        if (level === 'symbols') return id;
        const file = identityFile(id);
        if (level === 'files') return file;
        const parts = file.split('/');
        return parts.length <= 2
            ? parts.slice(0, -1).join('/') || '(root)'
            : parts.slice(0, parts[0] === 'src' ? 2 : 1).join('/');
    };
    const groups = new Map<string, typeof eligible>();
    for (const n of eligible) {
        const key = group(n.id),
            members = groups.get(key) ?? [];
        members.push(n);
        groups.set(key, members);
    }
    const ordered = [...groups.entries()].sort((a, b) => {
        const rank = (nodes: typeof eligible) =>
            nodes.some((n) => n.status !== 'unchanged') ? 0 : nodes.some((n) => n.impact) ? 1 : 2;
        return rank(a[1]) - rank(b[1]) || a[0].localeCompare(b[0]);
    });
    const visible = ordered.slice(0, maxNodes);
    const groupIds = new Map(visible.map(([key]) => [key, hash(key).slice(0, 18)]));
    const nodes: DiagramNode[] = visible.map(([key, members]) => ({
        id: groupIds.get(key)!,
        label:
            level === 'symbols'
                ? members[0]!.qualifiedName
                : level === 'files'
                  ? members[0]!.file.split('/').pop()!
                  : key,
        detail:
            level === 'symbols'
                ? members[0]!.file
                : level === 'files'
                  ? key.split('/').slice(0, -1).join('/')
                  : `${new Set(members.map((n) => n.file)).size} files · ${members.filter((n) => n.status !== 'unchanged' && n.kind !== 'file').length} changed symbols`,
        status: combined(members.filter((n) => level === 'symbols' || n.kind === 'file').map((n) => n.status)),
        memberIds: members.map((n) => n.id),
        count: members.filter((n) => n.status !== 'unchanged' && n.kind !== 'file').length,
        x: 0,
        y: 0,
        width: level === 'symbols' ? 280 : 280,
        height: 86,
    }));
    const edgeGroups = new Map<string, DiagramEdge>();
    for (const e of review.edges) {
        if (!all.has(e.source) || !all.has(e.target)) continue;
        if (level !== 'symbols' && (!identityFile(e.source) || !identityFile(e.target))) continue;
        const source = groupIds.get(group(e.source)),
            target = groupIds.get(group(e.target));
        if (!source || !target || source === target) continue;
        // File/module views use dependencies, not every symbol reference as duplicate edges.
        if (level !== 'symbols' && !['import', 'type-import', 'reexport'].includes(e.kind)) continue;
        const key = `${source}\0${target}\0${e.status}`,
            previous = edgeGroups.get(key);
        if (previous) {
            previous.memberIds.push(e.id);
            if (!previous.kinds.includes(e.kind)) previous.kinds.push(e.kind);
        } else
            edgeGroups.set(key, {
                id: hash(key).slice(0, 18),
                source,
                target,
                status: e.status,
                kinds: [e.kind],
                memberIds: [e.id],
                points: [],
            });
    }
    return {
        level,
        nodes,
        edges: [...edgeGroups.values()].sort((a, b) => a.id.localeCompare(b.id)),
        width: 0,
        height: 0,
        omitted: Math.max(0, ordered.length - visible.length),
        layout: 'ELK layered, union of base + head; fixed coordinates during review',
    };
}
// @topic elk-graph-layout
export async function layoutReview(review: Review, maxNodes = 140, timeoutMs = 20000): Promise<Diagram[]> {
    if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 500) throw new Error('maxNodes must be 1–500');
    const diagrams = (['modules', 'files', 'symbols'] as const).map((level) => prepare(review, level, maxNodes));
    const graphs = diagrams.map((d) => ({
        id: 'root',
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.direction': d.level === 'files' ? 'DOWN' : 'RIGHT',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.spacing.nodeNode': '42',
            'elk.layered.spacing.nodeNodeBetweenLayers': d.level === 'files' ? '30' : '80',
            'elk.randomSeed': '42',
            'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
            'elk.padding': '[top=24,left=24,bottom=24,right=24]',
        },
        children: d.nodes.map(({ id, width, height }) => ({ id, width, height })),
        edges: d.edges.map((e) => ({
            id: e.id,
            sources: [e.source],
            targets: [e.target],
        })),
    }));
    const layouts = await new Promise<ElkNode[]>((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, 'layout-worker.js'), {
            workerData: { graphs },
        });
        const timer = setTimeout(() => {
            void worker.terminate();
            reject(
                new Error(
                    `ELK layout exceeded ${timeoutMs}ms; reduce --max-nodes. No fallback diagram was substituted.`,
                ),
            );
        }, timeoutMs);
        worker.once('message', (message) => {
            clearTimeout(timer);
            void worker.terminate();
            if (message.ok) resolve(message.results);
            else reject(new Error(`ELK: ${message.error}`));
        });
        worker.once('error', (error) => {
            clearTimeout(timer);
            void worker.terminate();
            reject(error);
        });
        worker.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Layout worker exited ${code}`));
        });
    });
    for (let i = 0; i < diagrams.length; i++) {
        const d = diagrams[i]!,
            result = layouts[i]!;
        d.width = result.width ?? 1;
        d.height = result.height ?? 1;
        const positioned = new Map(result.children?.map((n) => [n.id, n]));
        for (const n of d.nodes) {
            const p = positioned.get(n.id);
            n.x = p?.x ?? 0;
            n.y = p?.y ?? 0;
        }
        const routed = new Map(result.edges?.map((e) => [e.id, e]));
        for (const e of d.edges) {
            const section = routed.get(e.id)?.sections?.[0];
            if (section) e.points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
        }
    }
    return diagrams;
}
