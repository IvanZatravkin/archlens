// @feature review-picture-generation

import type { NodeDelta } from '../core/model';
import { cycles } from '../core/cycles';
import { moduleOf } from '../review/queries';
import type { WorkspaceIndex } from './index';
import { structuralAreas, structureTopology } from './guide';
import type { RelationFilter } from './model';

export const IMAGE_FILTER: RelationFilter = { family: 'all', tests: true, generated: true, changesOnly: false };
export const IMAGE_RECIPE =
    'Greedy coverage: each uncovered signal class and source area earns one token. Most new tokens first; ties use new SCCs, cross-file contracts, same-name candidates, changed links, declaration churn, then lexical path. Classes: removal-dominant, prior consumers of removals, new owner, new external imports, newly unresolved, SCC, contract, candidate. All tags included.';
export const IMAGE_RECIPE_VERSION = 3;
export const IMAGE_DETAIL_LIMIT = 8;
const ordered = (values: Iterable<string>) => [...new Set(values)].sort();
const declaration = (n: NodeDelta) => !['file', 'package', 'unresolved'].includes(n.kind);

const imageContracts = (index: WorkspaceIndex) => {
    const review = index.data.review;
    const contracts = review.nodes.filter(declaration).flatMap((n) => {
        if (n.before && n.after && n.apiChanged === false && n.before.exported === n.after.exported) return [];
        const edges = index.relationships(n.id, 'incoming', IMAGE_FILTER).filter((e) => !index.within(e.source, n.id));
        if (!n.before?.exported && !n.after?.exported && !edges.some((e) => index.file(e.source) !== index.file(n.id)))
            return [];
        return [{ id: n.id, edgeIds: ordered(edges.map((e) => e.id)) }];
    });
    const breadth = (id: string, edgeIds: string[]) =>
        new Set(
            edgeIds
                .map((edgeId) => index.file(index.edges.get(edgeId)!.source))
                .filter((file) => file !== index.file(id)),
        ).size;
    contracts.sort((a, b) => breadth(b.id, b.edgeIds) - breadth(a.id, a.edgeIds) || a.id.localeCompare(b.id));
    return contracts;
};

const imageCandidates = (index: WorkspaceIndex) => {
    const review = index.data.review;
    const candidates = new Map<string, { name: string; removed: string[]; added: string[] }>();
    for (const n of review.nodes.filter(declaration)) {
        if (!['removed', 'added'].includes(n.status) || (n.ownerId && index.nodes.get(n.ownerId)?.kind !== 'file'))
            continue;
        const key = JSON.stringify([n.kind, n.name]);
        if (!candidates.has(key)) candidates.set(key, { name: `${n.kind} ${n.name}`, removed: [], added: [] });
        candidates.get(key)![n.status === 'removed' ? 'removed' : 'added'].push(n.id);
    }
    const sameNames = [...candidates.values()]
        .filter((c) => c.removed.length && c.added.length)
        .sort((a, b) => a.name.localeCompare(b.name));
    return sameNames;
};

const imageCycles = (index: WorkspaceIndex) => {
    const review = index.data.review;
    const scc = (side: 'before' | 'after') =>
        cycles(
            review.nodes.flatMap((n) => (n[side] ? [n[side]!] : [])),
            review.edges.flatMap((e) => (e[side] ? [e[side]!] : [])),
        ).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const beforeSccs = scc('before'),
        afterSccs = scc('after');
    const newSccs = afterSccs.filter((c) => !beforeSccs.some((b) => JSON.stringify(b) === JSON.stringify(c)));
    return { before: beforeSccs, after: afterSccs, added: newSccs };
};

const imageOwners = (
    index: WorkspaceIndex,
    contracts: ReturnType<typeof imageContracts>,
    sameNames: ReturnType<typeof imageCandidates>,
    newSccs: ReturnType<typeof imageCycles>['added'],
) => {
    const data = index.data,
        review = data.review;
    const files = [...index.nodes.values()].filter((n) => n.kind === 'file' && !n.historyOnly);
    const owners = files
        .map((file) => {
            const nodes = review.nodes.filter((n) => declaration(n) && index.within(n.id, file.id));
            const edges = index.relationships(file.id, 'both', IMAGE_FILTER);
            const contractIds = contracts.filter((c) => index.within(c.id, file.id)).map((c) => c.id);
            const candidateNames = sameNames
                .filter((c) => [...c.added, ...c.removed].some((id) => index.within(id, file.id)))
                .map((c) => c.name);
            const changed = nodes.filter((n) => n.status !== 'unchanged');
            const imports = edges.filter(
                (e) => e.source === file.id && ['import', 'type-import', 'reexport'].includes(e.kind),
            );
            const external = (id: string, side: 'before' | 'after') => {
                const n = index.nodes.get(id)?.node?.[side];
                return n?.kind === 'package' || n?.importResolution === 'external';
            };
            const oldPackages = new Set(
                imports.filter((e) => e.before && external(e.target, 'before')).map((e) => e.target),
            );
            const rank = [
                newSccs.filter((c) => c.includes(file.id)).length,
                contracts.filter(
                    (c) =>
                        contractIds.includes(c.id) &&
                        c.edgeIds.some((id) => index.file(index.edges.get(id)!.source) !== file.path),
                ).length,
                candidateNames.length,
                edges.filter((e) => e.status !== 'unchanged').length,
                changed.length,
            ];
            const removed = nodes.filter((n) => n.status === 'removed').length;
            const signals = [
                ...(removed > nodes.filter((n) => n.status === 'added').length || (file.before && !file.after)
                    ? ['removal']
                    : []),
                ...(contracts.some(
                    (c) =>
                        contractIds.includes(c.id) &&
                        index.nodes.get(c.id)!.node!.status === 'removed' &&
                        c.edgeIds.some((id) => index.edges.get(id)!.before),
                )
                    ? ['prior-consumers']
                    : []),
                ...(!file.before && file.after && file.artifact?.category === 'code' ? ['new-owner'] : []),
                ...(imports.some((e) => e.after && external(e.target, 'after') && !oldPackages.has(e.target))
                    ? ['external']
                    : []),
                ...(imports.some(
                    (e) =>
                        !e.before &&
                        e.after &&
                        index.nodes.get(e.target)?.kind === 'unresolved' &&
                        !external(e.target, 'after'),
                )
                    ? ['unresolved']
                    : []),
                ...(rank[0] ? ['scc'] : []),
                ...(rank[1] ? ['contract'] : []),
                ...(rank[2] ? ['candidate'] : []),
            ];
            return {
                id: file.id,
                path: file.path,
                beforePath: file.node?.before?.file ?? file.artifact?.previousPath ?? file.path,
                area: moduleOf(file.path, data),
                status: file.status,
                rank,
                signals,
                contractIds,
                candidateNames,
                changedIds: changed.map((n) => n.id),
                edgeIds: ordered(edges.map((e) => e.id)),
                declarations: {
                    added: nodes.filter((n) => n.status === 'added').length,
                    removed: nodes.filter((n) => n.status === 'removed').length,
                    modified: nodes.filter((n) => n.status === 'modified').length,
                },
            };
        })
        .filter((f) => f.status !== 'unchanged' || f.rank.some(Boolean));
    owners.sort((a, b) => {
        for (let j = 0; j < a.rank.length; j++) if (a.rank[j] !== b.rank[j]) return b.rank[j]! - a.rank[j]!;
        return a.path.localeCompare(b.path) || a.id.localeCompare(b.id);
    });
    return owners;
};

const imageSelection = (owners: ReturnType<typeof imageOwners>, budget: number) => {
    const covered = new Set<string>();
    const tokens = (f: (typeof owners)[number]) => [...f.signals.map((s) => 'class:' + s), 'area:' + f.area];
    const selected: (typeof owners)[number][] = [];
    const selectionReasons: { id: string; covered: string[] }[] = [];
    while (selected.length < Math.min(budget, owners.length)) {
        const gain = (f: (typeof owners)[number]) => tokens(f).filter((t) => !covered.has(t));
        const next = owners.filter((f) => !selected.includes(f)).sort((a, b) => gain(b).length - gain(a).length)[0]!;
        selectionReasons.push({ id: next.id, covered: gain(next) });
        selected.push(next);
        tokens(next).forEach((t) => covered.add(t));
    }
    const omitted = owners.filter((f) => !selected.includes(f));
    return { selected, omitted, selectionReasons };
};

const imageDependencies = (index: WorkspaceIndex) => {
    const data = index.data,
        review = data.review;
    const dependencies = new Map<
        string,
        { area: string; target: string; name: string; category: string; before: string[]; after: string[] }
    >();
    const importTotals = new Map<string, { before: string[]; after: string[] }>();
    for (const e of review.edges) {
        if (!['import', 'type-import', 'reexport'].includes(e.kind)) continue;
        for (const side of ['before', 'after'] as const) {
            if (!e[side]) continue;
            const source = index.nodes.get(e.source)!.node![side]!;
            const target = index.nodes.get(e.target)!.node![side]!;
            const area = moduleOf(source.file, data);
            if (!importTotals.has(area)) importTotals.set(area, { before: [], after: [] });
            importTotals.get(area)![side].push(e.id);
            if (!['package', 'unresolved'].includes(target.kind)) continue;
            const category = target.importResolution ?? (target.kind === 'package' ? 'external' : 'unclassified');
            const key = JSON.stringify([area, category, target.id]);
            if (!dependencies.has(key))
                dependencies.set(key, { area, target: target.id, name: target.name, category, before: [], after: [] });
            dependencies.get(key)![side].push(e.id);
        }
    }
    const dependencyRows = [...dependencies.values()]
        .map((d) => ({
            ...d,
            added: d.after.filter((id) => !d.before.includes(id)),
            importers: (['before', 'after'] as const).flatMap((side) =>
                d[side].map((id) => {
                    const e = index.edges.get(id)!;
                    return {
                        side,
                        edgeId: id,
                        file: index.nodes.get(e.source)!.node![side]!.file,
                        evidence: e[side]!.evidence,
                    };
                }),
            ),
        }))
        .sort(
            (a, b) =>
                b.added.length - a.added.length || a.name.localeCompare(b.name) || a.target.localeCompare(b.target),
        );
    return { dependencyRows, importTotals };
};

const imageAreas = (
    index: WorkspaceIndex,
    selected: ReturnType<typeof imageSelection>['selected'],
    omitted: ReturnType<typeof imageSelection>['omitted'],
    importTotals: ReturnType<typeof imageDependencies>['importTotals'],
    dependencyRows: ReturnType<typeof imageDependencies>['dependencyRows'],
) =>
    structuralAreas(index).map((a) => ({
        id: a.id,
        name: a.name,
        changedIds: a.changedIds,
        drilled: selected.filter((f) => f.area === a.name).map((f) => f.id),
        omitted: omitted.filter((f) => f.area === a.name).map((f) => f.id),
        unknowns: { base: a.unknowns.base.length, head: a.unknowns.head.length },
        imports: importTotals.get(a.name) ?? { before: [], after: [] },
        dependencies: dependencyRows.filter((d) => d.area === a.name),
        unavailable: a.unavailable.map((u) => ({ path: u.artifact.path, before: u.before, after: u.after })),
    }));

export function reviewImagePlan(index: WorkspaceIndex, budget = 4) {
    if (!Number.isSafeInteger(budget) || budget < 0 || budget > 20)
        throw new Error('Image drill budget must be an integer from 0 to 20.');
    const { review } = index.data;
    const contracts = imageContracts(index);
    const sameNames = imageCandidates(index);
    const sccs = imageCycles(index);
    const owners = imageOwners(index, contracts, sameNames, sccs.added);
    const { selected, omitted, selectionReasons } = imageSelection(owners, budget);
    const { dependencyRows, importTotals } = imageDependencies(index);
    const areas = imageAreas(index, selected, omitted, importTotals, dependencyRows);
    const topologies = {
        before: structureTopology(index, 'before', IMAGE_FILTER),
        after: structureTopology(index, 'after', IMAGE_FILTER),
    };
    return {
        schemaVersion: 1,
        recipeVersion: IMAGE_RECIPE_VERSION,
        recipe: IMAGE_RECIPE,
        budget,
        detailLimit: IMAGE_DETAIL_LIMIT,
        detailRecipe: `Drill diagrams: ${IMAGE_DETAIL_LIMIT / 2} changed top-level owners by removals, incoming changed-pair breadth, identity. Tables: ${IMAGE_DETAIL_LIMIT} rows/section; removals first in declarations/contracts, then contracts by cross-file consumer breadth, others lexical. Imports: ${IMAGE_DETAIL_LIMIT}/area/category by added members then name, 2 importers/row. Candidate sides: ${IMAGE_DETAIL_LIMIT / 2} rows each. Signatures show first difference; full evidence in model/manifest.`,
        scope: 'Captured endpoint structure; fixed endpoints exclude WIP. All relationship families, tests and generated included.',
        selected,
        selectionReasons,
        signalCoverage: ordered(owners.flatMap((f) => f.signals)).map((signal) => ({
            signal,
            eligible: owners.filter((f) => f.signals.includes(signal)).map((f) => f.id),
            selected: selected.filter((f) => f.signals.includes(signal)).map((f) => f.id),
        })),
        omitted: omitted.map((f) => ({ ...f, reason: `Outside ${budget} coverage-selected owners` })),
        areas,
        contracts,
        candidates: sameNames,
        sccs,
        topologies,
        unknowns: review.unknowns,
    };
}
export type ReviewImagePlan = ReturnType<typeof reviewImagePlan>;
