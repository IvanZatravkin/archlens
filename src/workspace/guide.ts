// @feature workspace-review-viewer

/** Model-derived review entry points. Does not mutate, approve, or filter the evidence universe. */
import type { EdgeDelta } from '../core/model';
import { moduleOf } from '../review/queries';
import { ROOT, WorkspaceIndex, directoryId } from './index';
import type { RelationFilter, WorkspaceSelection } from './model';
export { structureLinks, structureTopology, structuralAreas } from './guide-topology';
export type { StructureArea, StructureLink, StructureTopology, TopologyNode } from './guide-topology';
export type GuideCategory = 'boundaries' | 'contracts' | 'areas' | 'inputs';
export interface GuideItem {
    id: string;
    category: GuideCategory;
    title: string;
    facts: string;
    selection: WorkspaceSelection;
    entityIds: string[];
    edgeIds: string[];
    filePaths: string[];
    score: number;
    lowBreadthAddition?: boolean;
    tests: boolean;
    generated: boolean;
}
export interface Guide {
    items: GuideItem[];
    counts: Record<GuideCategory, number>;
    changedFiles: number;
}

export function buildGuide(index: WorkspaceIndex, filter: RelationFilter): Guide {
    const data = index.data;
    const owner = (file: string) => {
        const m = moduleOf(file, data);
        return m === 'Repository root' ? ROOT : directoryId(m);
    };
    const items = [
        ...boundaryItems(index, filter, owner),
        ...contractItems(index, filter),
        ...areaItems(index, filter, data, owner),
        ...inputItems(index),
    ];
    items.sort(
        (a, b) =>
            Number(a.tests) - Number(b.tests) ||
            Number(a.generated) - Number(b.generated) ||
            Number(!!b.lowBreadthAddition) - Number(!!a.lowBreadthAddition) ||
            b.score - a.score ||
            a.id.localeCompare(b.id),
    );
    return {
        items,
        counts: Object.fromEntries(
            ['boundaries', 'contracts', 'areas', 'inputs'].map((c) => [
                c,
                items.filter((i) => i.category === c).length,
            ]),
        ) as Guide['counts'],
        changedFiles: data.artifacts.filter((a) => a.status !== 'unchanged').length,
    };
}

function boundaryItems(index: WorkspaceIndex, filter: RelationFilter, owner: (file: string) => string): GuideItem[] {
    const groups = new Map<string, EdgeDelta[]>();
    const items: GuideItem[] = [];
    // Different relation families retain separate counts in the detailed evidence.
    for (const e of index.edges.values()) {
        if (!index.accepts(e, { ...filter, changesOnly: false })) continue;
        const a = index.nodes.get(e.source)?.node,
            b = index.nodes.get(e.target)?.node;
        if (!a?.file || !b?.file) continue;
        const s = owner(a.file),
            t = owner(b.file);
        if (s === t) continue;
        const key = JSON.stringify([s, t]);
        const list = groups.get(key) ?? [];
        list.push(e);
        groups.set(key, list);
    }
    for (const [key, edges] of groups) {
        const changed = edges.filter((e) => e.status !== 'unchanged');
        if (!changed.length) continue;
        const [source, target] = JSON.parse(key) as [string, string];
        const a = index.nodes.get(source),
            b = index.nodes.get(target);
        if (!a || !b) continue;
        const add = changed.filter((e) => !e.before).length,
            remove = changed.filter((e) => !e.after).length;
        const retained = changed.length - add - remove;
        const addedEdges = changed.filter((e) => !e.before),
            declarations = addedEdges.filter((e) => index.nodes.get(e.source)?.kind !== 'file');
        const newConsumers = new Set((declarations.length ? declarations : addedEdges).map((e) => e.source)).size;
        const consumerLabel = declarations.length ? 'consumer' : 'importing file';
        const targets = new Set(edges.map((e) => e.target)).size;
        const files = [...new Set(edges.flatMap((e) => [index.file(e.source), index.file(e.target)]))];
        const weak = add > 0 && newConsumers <= 2;
        items.push({
            id: 'boundary:' + key,
            category: 'boundaries',
            title: `${a.path || 'Root'} → ${b.path || 'Root'}`,
            facts: `+${add} −${remove}${retained ? ` · ${retained} edited` : ''} links · ${targets} targets${weak ? ` · ${newConsumers} new ${consumerLabel}${newConsumers === 1 ? '' : 's'}` : ''}`,
            selection: { kind: 'bundle', source, target, edgeIds: edges.map((e) => e.id) },
            entityIds: [source, target],
            edgeIds: edges.map((e) => e.id),
            filePaths: files,
            score: add + remove + retained,
            lowBreadthAddition: weak,
            tests: edges.every((e) => index.nodes.get(e.source)?.node?.test),
            generated: edges.every((e) => index.nodes.get(e.source)?.node?.generated),
        });
    }
    return items;
}

function contractItems(index: WorkspaceIndex, filter: RelationFilter): GuideItem[] {
    const items: GuideItem[] = [];
    for (const n of index.nodes.values()) {
        if (
            !n.node ||
            !n.path ||
            n.status === 'unchanged' ||
            !['class', 'type', 'interface', 'enum', 'function', 'method', 'constructor'].includes(n.kind)
        )
            continue;
        if ((!filter.tests && n.node.test) || (!filter.generated && n.node.generated)) continue;
        const contract = n.status === 'added' || n.status === 'removed' || n.node.apiChanged !== false;
        if (!contract) continue;
        const incoming: EdgeDelta[] = [];
        const pending = [n.id];
        while (pending.length) {
            const id = pending.pop()!;
            for (const e of index.incoming.get(id) ?? [])
                if (index.accepts(e, { ...filter, changesOnly: false }) && !index.within(e.source, n.id))
                    incoming.push(e);
            pending.push(...(index.nodes.get(id)?.children ?? []));
        }
        if (!incoming.length && !n.node.exported && !['type', 'interface'].includes(n.kind)) continue;
        const consumers = new Set(incoming.map((e) => e.source)).size,
            files = [...new Set(incoming.map((e) => index.file(e.source)).filter(Boolean))];
        items.push({
            id: 'contract:' + n.id,
            category: 'contracts',
            title: n.node.qualifiedName,
            facts: `${n.node.apiChanged === null ? 'Signature comparison unavailable' : n.status === 'modified' ? 'Changed signature' : n.status === 'added' ? 'New' : 'Removed'} ${n.kind} · ${consumers} consumers / ${files.length} files`,
            selection: { kind: 'node', id: n.id },
            entityIds: [n.id],
            edgeIds: incoming.map((e) => e.id),
            filePaths: [n.path, ...files],
            score: consumers + (['type', 'interface'].includes(n.kind) ? 20 : 0),
            tests: n.node.test,
            generated: n.node.generated,
        });
    }
    return items;
}

function areaItems(
    index: WorkspaceIndex,
    filter: RelationFilter,
    data: WorkspaceIndex['data'],
    owner: (file: string) => string,
): GuideItem[] {
    const items: GuideItem[] = [];
    const areas = new Map<string, string[]>();
    for (const a of data.artifacts)
        if (a.status !== 'unchanged') {
            const node = index.nodes.get(index.byPath.get(a.path) ?? '')?.node;
            if ((!filter.tests && node?.test) || (!filter.generated && node?.generated)) continue;
            const id = owner(a.path),
                files = areas.get(id) ?? [];
            files.push(a.path);
            areas.set(id, files);
        }
    for (const [id, files] of areas) {
        const n = index.nodes.get(id);
        if (!n) continue;
        const paths = new Set(files);
        const declarations = data.review.nodes.filter(
            (n) => paths.has(n.file) && n.kind !== 'file' && n.status !== 'unchanged',
        );
        items.push({
            id: 'area:' + id,
            category: 'areas',
            title: n.path || 'Repository root',
            facts: `${files.length} changed files · ${declarations.length} changed declarations`,
            selection: { kind: 'node', id },
            entityIds: [id],
            edgeIds: [],
            filePaths: files,
            score: files.length,
            tests: false,
            generated: false,
        });
    }
    return items;
}

function inputItems(index: WorkspaceIndex): GuideItem[] {
    const items: GuideItem[] = [];
    const missing = [...index.nodes.values()].filter((n) => n.kind === 'unresolved');
    for (const n of missing) {
        const edges = index.incoming.get(n.id) ?? [];
        items.push({
            id: 'input:' + n.id,
            category: 'inputs',
            title: n.name,
            facts:
                n.node?.importResolution === 'local-missing'
                    ? 'Project target not captured/resolved'
                    : 'Import origin not established',
            selection: { kind: 'node', id: n.id },
            entityIds: [n.id],
            edgeIds: edges.map((e) => e.id),
            filePaths: [...new Set(edges.map((e) => index.file(e.source)))],
            score: edges.length,
            tests: false,
            generated: false,
        });
    }
    return items;
}

/** Membership belongs to a revision quotient, even when a canonical edge changes physical owner. */
export function structureDelta(index: WorkspaceIndex, beforeIds: string[], afterIds: string[]) {
    const before = new Set(beforeIds),
        after = new Set(afterIds);
    const retained = beforeIds.filter((id) => after.has(id));
    const added = afterIds.filter((id) => !before.has(id)).length;
    const removed = beforeIds.filter((id) => !after.has(id)).length;
    const modified = retained.filter((id) => index.edges.get(id)!.status !== 'unchanged').length;
    const presence = before.size && after.size ? 'retained' : after.size ? 'added' : 'removed';
    return {
        presence,
        added,
        removed,
        retained: retained.length,
        modified,
        changed: added + removed + modified > 0,
        before: index.metrics(beforeIds.map((id) => index.edges.get(id)!)).before,
        after: index.metrics(afterIds.map((id) => index.edges.get(id)!)).after,
    };
}
