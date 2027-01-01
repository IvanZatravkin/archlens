// @feature workspace-review-viewer

import type { EdgeDelta, Unknown } from '../core/model';
import type { Artifact } from '../review/model';
import { moduleOf } from '../review/queries';
import { ROOT, EXTERNAL, UNRESOLVED, MISSING_LOCAL, WorkspaceIndex, directoryId } from './index';
import type { RelationFilter } from './model';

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
