/** Model-derived review entry points. Does not mutate, approve, or filter the evidence universe. */
import type { EdgeDelta, Unknown } from '../core/model';
import type { Artifact } from '../review/model';
import { moduleOf } from '../review/queries';
import { ROOT, EXTERNAL, UNRESOLVED, MISSING_LOCAL, WorkspaceIndex, directoryId } from './index';
import type { RelationFilter, WorkspaceSelection } from './model';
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

export interface StructureLink {
    source: string;
    target: string;
    edgeIds: string[];
}
export interface StructureArea {
    id: string;
    name: string;
    fileIds: string[];
    changedIds: string[];
    links: StructureLink[];
    unknowns: { base: Unknown[]; head: Unknown[] };
    unavailable: { artifact: Artifact; before: string; after: string }[];
}

export interface TopologyNode {
    id: string;
    path: string;
    label: string;
    kind: string;
    entityIds: string[];
    changed: boolean;
    presenceUnknown: boolean;
}
export interface StructureTopology {
    nodes: TopologyNode[];
    links: StructureLink[];
    eligibleIds: string[];
    filteredIds: string[];
    outsideIds: string[];
    unmappedIds: string[];
}

/** Quotient graphs use each revision's physical source owners; canonical IDs remain in every group. */
export function structureTopology(
    index: WorkspaceIndex,
    side: 'before' | 'after',
    filter: RelationFilter,
    scope?: string,
): StructureTopology {
    const inside = (file: string) =>
        scope === undefined || (scope ? file === scope || file.startsWith(scope + '/') : !file.includes('/'));
    const files = new Map<string, string>();
    const groups = new Map<string, TopologyNode>();
    const representatives = new Map<string, string>();
    for (const n of index.nodes.values()) {
        const snapshot = n.node?.[side],
            entry = n.artifact?.[side];
        const unknown = !!n.artifact?.presenceUncertain && !entry;
        if (!snapshot && !entry && !unknown) continue;
        const file = snapshot?.file ?? entry?.path ?? n.path;
        files.set(n.id, file);
        let id: string, path: string, label: string, kind: string;
        if (n.kind === 'package' || n.kind === 'unresolved') {
            id =
                n.kind === 'package'
                    ? EXTERNAL
                    : snapshot?.importResolution === 'local-missing'
                      ? MISSING_LOCAL
                      : UNRESOLVED;
            path = '';
            label = index.nodes.get(id)!.name;
            kind = n.kind;
        } else if (scope !== undefined && inside(file)) {
            if (file === scope) {
                const fileId = index.byPath.get(file)!;
                const chain = [...(index.ancestors.get(n.id) ?? []), n.id];
                id = chain[chain.indexOf(fileId) + 1] ?? fileId;
                const owner = index.nodes.get(id)!;
                path = file;
                label = owner.node?.qualifiedName ?? 'File body';
                kind = owner.kind;
            } else {
                const relative = scope ? file.slice(scope.length + 1) : file;
                const parts = relative.split('/');
                const length = parts[0] === 'src' && parts.length > 1 ? 2 : 1;
                path = (scope ? scope + '/' : '') + parts.slice(0, length).join('/');
                const fileId = index.byPath.get(path);
                id = fileId ?? directoryId(path);
                kind = fileId ? 'file' : 'directory';
                label = path.slice(scope ? scope.length + 1 : 0);
            }
        } else {
            label = moduleOf(file, index.data);
            path = label === 'Repository root' ? '' : label;
            id = path ? directoryId(path) : ROOT;
            kind = 'directory';
        }
        if (!groups.has(id))
            groups.set(id, { id, path, label, kind, entityIds: [], changed: false, presenceUnknown: false });
        const group = groups.get(id)!;
        group.entityIds.push(n.id);
        group.changed ||= n.status !== 'unchanged';
        group.presenceUnknown ||= unknown;
        representatives.set(n.id, id);
    }
    const eligible: EdgeDelta[] = [],
        filteredIds: string[] = [],
        outsideIds: string[] = [];
    for (const e of index.edges.values()) {
        if (!e[side]) continue;
        const source = index.nodes.get(e.source),
            target = index.nodes.get(e.target);
        const touches = (n: typeof source, id: string) =>
            n && !['package', 'unresolved'].includes(n.kind) && inside(files.get(id) ?? n.path);
        if (scope !== undefined && !touches(source, e.source) && !touches(target, e.target)) {
            outsideIds.push(e.id);
            continue;
        }
        if (!index.accepts(e, filter)) {
            filteredIds.push(e.id);
            continue;
        }
        eligible.push(e);
    }
    const unmappedIds = eligible
        .filter((e) => !representatives.has(e.source) || !representatives.has(e.target))
        .map((e) => e.id);
    const links = groupStructureLinks(
        eligible.filter((e) => !unmappedIds.includes(e.id)),
        (id) => representatives.get(id)!,
    );
    const used = new Set(links.flatMap((g) => [g.source, g.target]));
    const nodes = [...groups.values()].filter(
        (n) => used.has(n.id) || n.entityIds.some((id) => inside(files.get(id) ?? '')),
    );
    for (const link of links)
        if (link.edgeIds.some((id) => index.edges.get(id)!.status !== 'unchanged')) {
            for (const id of [link.source, link.target]) {
                const n = groups.get(id);
                if (n) n.changed = true;
            }
        }
    return { nodes, links, eligibleIds: eligible.map((e) => e.id), filteredIds, outsideIds, unmappedIds };
}

export function structureLinks(
    index: WorkspaceIndex,
    area: StructureArea,
    level: 'files' | 'declarations',
): StructureLink[] {
    if (level === 'files') return area.links;
    return groupStructureLinks(
        area.links.flatMap((g) => g.edgeIds.map((id) => index.edges.get(id)!)),
        (id) => id,
    );
}

function groupStructureLinks(edges: EdgeDelta[], ownerOf: (id: string) => string): StructureLink[] {
    const groups = new Map<string, StructureLink>();
    for (const e of edges) {
        const source = ownerOf(e.source),
            target = ownerOf(e.target),
            key = JSON.stringify([source, target]);
        if (!groups.has(key)) groups.set(key, { source, target, edgeIds: [] });
        groups.get(key)!.edgeIds.push(e.id);
    }
    return [...groups.values()];
}

/** File owners are a projection of canonical identities, never inferred semantic responsibilities. */
export function structuralAreas(index: WorkspaceIndex): StructureArea[] {
    const areaOf = (file: string) => moduleOf(file, index.data);
    const areas = new Map<string, StructureArea>();
    const ensure = (file: string) => {
        const name = areaOf(file);
        if (!areas.has(name))
            areas.set(name, {
                id: name === 'Repository root' ? ROOT : directoryId(name),
                name,
                fileIds: [],
                changedIds: [],
                links: [],
                unknowns: { base: [], head: [] },
                unavailable: [],
            });
    };
    for (const n of index.nodes.values()) {
        if (
            (n.kind === 'file' || n.node) &&
            n.path &&
            n.status !== 'unchanged' &&
            !['package', 'unresolved'].includes(n.kind)
        ) {
            ensure(n.path);
            if (n.node?.before) ensure(n.node.before.file);
        }
    }
    for (const e of index.edges.values())
        if (e.status !== 'unchanged') {
            for (const id of [e.source, e.target]) {
                const n = index.nodes.get(id);
                if (n?.path && !['package', 'unresolved'].includes(n.kind)) ensure(n.path);
            }
        }
    for (const n of index.nodes.values()) {
        if (n.kind === 'package' || n.kind === 'unresolved' || !n.path) continue;
        const names = new Set([areaOf(n.path), ...(n.node?.before ? [areaOf(n.node.before.file)] : [])]);
        for (const name of names) {
            const a = areas.get(name);
            if (!a) continue;
            if (n.kind === 'file') a.fileIds.push(n.id);
            if (n.status !== 'unchanged') a.changedIds.push(n.id);
        }
    }
    const ownerOf = (id: string) => {
        const n = index.nodes.get(id);
        return !n || ['package', 'unresolved'].includes(n.kind) ? id : (index.byPath.get(n.path) ?? id);
    };
    const groups = groupStructureLinks([...index.edges.values()], ownerOf);
    for (const a of areas.values()) {
        const files = new Set(a.fileIds);
        a.links = groups.filter((g) => files.has(g.source) || files.has(g.target));
        for (const side of ['base', 'head'] as const)
            a.unknowns[side] = index.data.review.unknowns[side].filter((u) => areaOf(u.file) === a.name);
        const availability = (f: Artifact, side: 'before' | 'after') => {
            const entry = f[side];
            if (!entry) return f.presenceUncertain ? 'presence unknown' : 'absent';
            if (entry.availability !== 'embedded') return entry.availability;
            return index.data.review.sources[side === 'before' ? 'base' : 'head'][entry.path] === undefined
                ? 'source omitted from report'
                : 'captured';
        };
        a.unavailable = index.data.artifacts
            .filter((f) => areaOf(f.path) === a.name || (f.previousPath && areaOf(f.previousPath) === a.name))
            .map((artifact) => ({
                artifact,
                before: availability(artifact, 'before'),
                after: availability(artifact, 'after'),
            }))
            .filter((f) => [f.before, f.after].some((s) => s !== 'captured' && s !== 'absent'));
    }
    return [...areas.values()].sort(
        (a, b) => b.changedIds.length - a.changedIds.length || a.name.localeCompare(b.name),
    );
}
export function buildGuide(index: WorkspaceIndex, filter: RelationFilter): Guide {
    const data = index.data,
        groups = new Map<string, EdgeDelta[]>(),
        items: GuideItem[] = [];
    const owner = (file: string) => {
        const m = moduleOf(file, data);
        return m === 'Repository root' ? ROOT : directoryId(m);
    };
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
