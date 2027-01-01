// @feature workspace-review-viewer

import { element as el } from '../atlas-viewer/dom';
import type { LayoutService } from '../atlas-viewer/layout';
import type { WorkspaceIndex } from '../workspace/index';
import { structureTopology, structureDelta, type StructureTopology } from '../workspace/guide';
import { IMAGE_FILTER, IMAGE_DETAIL_LIMIT, type ReviewImagePlan } from '../workspace/review-images';
import type { ReviewViewsData } from '../review/model';
import type { ReportIdentity } from '../review-viewer/citation';
import { structureMap } from './structure-map';
import { renderImageDetail } from './image-detail';

type ImageTable = (headers: string[], rows: string[][], className?: string) => HTMLElement;
type ImageOwner = ReviewImagePlan['selected'][number];

function deltaText(index: WorkspaceIndex, old: string[], next: string[]) {
    const d = structureDelta(index, old, next);
    return `${d.presence} · +${d.added} −${d.removed} · ${d.retained} retained / ${d.modified} edited`;
}

function tags(index: WorkspaceIndex, ids: string[], side: 'before' | 'after') {
    const m = index.metrics(ids.map((id) => index.edges.get(id)!))[side];
    return `T${m.testTagged} / U${m.untagged} / ?${m.tagUnknown}`;
}

// @topic viewer-dom-inspection
export function renderImageOverview(
    host: HTMLElement,
    p: ReviewImagePlan,
    owner: ImageOwner | undefined,
    data: ReviewViewsData,
    identity: ReportIdentity,
    index: WorkspaceIndex,
    layout: LayoutService,
    table: ImageTable,
    name: (id: string) => string,
) {
    appendHeader(host, p, owner, data, identity);
    let before: StructureTopology, after: StructureTopology;
    if (owner) {
        before = structureTopology(index, 'before', IMAGE_FILTER, owner.beforePath);
        after = structureTopology(index, 'after', IMAGE_FILTER, owner.path);
    } else ({ before, after } = p.topologies);
    appendTopology(host, p, owner, index, layout, before, after);
    appendChangedRelationships(host, before, after, index, table);
    if (owner) renderImageDetail(host, p, owner, index, table, name);
    else appendOverview(host, p, index, table);
    appendImageSummary(host, p, owner, index, table, name);
}

function appendHeader(
    host: HTMLElement,
    p: ReviewImagePlan,
    owner: ImageOwner | undefined,
    data: ReviewViewsData,
    identity: ReportIdentity,
) {
    host.append(el('h1', '', owner ? `Owner drill · ${owner.path}` : 'Structural change overview'));
    host.append(
        el(
            'p',
            'ws-image-scope',
            `${owner ? owner.area + ' → ' + owner.path : 'Entire captured interval → source areas'} · ${p.scope}`,
        ),
    );
    const refs = `Base ${data.review.base.revision ?? data.review.base.label} → Head ${data.review.head.revision ?? data.review.head.label}`;
    host.append(el('p', 'ws-image-identity', refs));
    host.append(
        el(
            'p',
            'ws-image-identity',
            `SHA256 model ${identity.model.slice(0, 12)} · renderer ${identity.renderer.slice(0, 12)} · full identities in manifest.json`,
        ),
    );
    host.append(
        el(
            'p',
            'ws-image-recipe',
            `Recipe v${p.recipeVersion} · budget ${p.budget} drills · ${p.recipe} Details: ${p.detailRecipe}`,
        ),
    );
    host.append(
        el(
            'p',
            'ws-image-limits',
            'Static decision support: no correctness, runtime or test-oracle verdict. Source ownership is not business policy. Base order is not policy. T = test-tagged source; U = untagged, not certified product; ? = unknown tag. Counts are canonical relationships, not executions.',
        ),
    );
    host.append(
        el(
            'p',
            'ws-image-policy',
            data.review.policy
                ? data.review.policy.rules.length
                    ? `Architecture policy: recorded · ${data.review.policy.rules.length} configured boundary rules. Disclosure is not policy certification; static SCCs and direction changes are observations, not policy violations.`
                    : 'Architecture policy: absent · producer recorded an empty boundary-rule list. This does not establish the absence of other rules; static SCCs and direction changes are observations, not policy violations.'
                : 'Architecture policy: not recorded · whether rules were configured is unknown. Static SCCs and direction changes are observations, not policy violations.',
        ),
    );
}

function appendTopology(
    host: HTMLElement,
    p: ReviewImagePlan,
    owner: ImageOwner | undefined,
    index: WorkspaceIndex,
    layout: LayoutService,
    before: StructureTopology,
    after: StructureTopology,
) {
    host.append(
        el(
            'h2',
            '',
            owner
                ? 'Added and removed declarations in their source owner'
                : 'Combined area topology · consumer → dependency',
        ),
    );
    const graph = structureMap(
        index,
        before,
        after,
        {
            context: false,
            scope: owner?.path,
            previousScope: owner?.beforePath,
            image: true,
            imageNodeLimit: owner ? IMAGE_DETAIL_LIMIT / 2 : undefined,
        },
        1720,
        layout,
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
    );
    host.append(graph);
    const areaRows = owner ? p.areas.filter((a) => a.name === owner.area) : p.areas;
    for (const area of areaRows) {
        const share = (side: 'before' | 'after') => {
            const imports = area.imports[side];
            const missing = area.dependencies
                .filter((d) => d.category === 'local-missing')
                .flatMap((d) => d[side]).length;
            const unclassified = area.dependencies
                .filter((d) => d.category === 'unclassified')
                .flatMap((d) => d[side]).length;
            return `${missing + unclassified}/${imports.length} unresolved import relationships (${missing} local-missing, ${unclassified} unclassified)`;
        };
        host.append(
            el(
                'p',
                'ws-image-uncertainty',
                `${area.name}: Before ${share('before')} → After ${share('after')}. Topology describes resolved model evidence plus explicit placeholders; unresolved targets leave dependencies between source owners unknown.`,
            ),
        );
    }
}

function appendChangedRelationships(
    host: HTMLElement,
    before: StructureTopology,
    after: StructureTopology,
    index: WorkspaceIndex,
    table: ImageTable,
) {
    // The complete pair ledger makes routes readable without relying on hover or colour.
    const pairs = new Map<string, { source: string; target: string; before: string[]; after: string[] }>();
    for (const [side, topology] of [
        ['before', before],
        ['after', after],
    ] as const)
        for (const g of topology.links) {
            const key = JSON.stringify([g.source, g.target]);
            if (!pairs.has(key)) pairs.set(key, { source: g.source, target: g.target, before: [], after: [] });
            pairs.get(key)![side] = g.edgeIds;
        }
    const topologyNames = new Map([...before.nodes, ...after.nodes].map((n) => [n.id, n.label]));
    const changedPairs = [...pairs.values()]
        .filter((g) => structureDelta(index, g.before, g.after).changed)
        .sort((a, b) => JSON.stringify([a.source, a.target]).localeCompare(JSON.stringify([b.source, b.target])));
    host.append(el('h2', '', `Changed relationships · ${changedPairs.length} pairs (internal included)`));
    host.append(
        table(
            ['Consumer → dependency', 'Pair presence / member churn', 'Before T / U / ? → After T / U / ?'],
            changedPairs
                .slice(0, IMAGE_DETAIL_LIMIT)
                .map((g) => [
                    `${topologyNames.get(g.source)} → ${topologyNames.get(g.target)}`,
                    deltaText(index, g.before, g.after),
                    `${tags(index, g.before, 'before')} → ${tags(index, g.after, 'after')}`,
                ]),
        ),
    );
    host.append(
        el(
            'p',
            'ws-image-account',
            `${Math.min(changedPairs.length, IMAGE_DETAIL_LIMIT)}/${changedPairs.length} changed pair rows printed; ${Math.max(0, changedPairs.length - IMAGE_DETAIL_LIMIT)} beyond row budget. Graph/accounting and manifest retain the complement.`,
        ),
    );
}

function appendImageSummary(
    host: HTMLElement,
    p: ReviewImagePlan,
    owner: ImageOwner | undefined,
    index: WorkspaceIndex,
    table: ImageTable,
    name: (id: string) => string,
) {
    const sccs = (side: 'before' | 'after') => p.sccs[side].filter((c) => !owner || c.includes(owner.id));
    host.append(
        el('h2', '', `File-level static import SCCs · ${sccs('before').length} before → ${sccs('after').length} after`),
    );
    host.append(
        el(
            'p',
            '',
            'SCC = strongly connected component of non-type-only import/re-export syntax. Members are not a simple route; this does not prove startup or execution failure.',
        ),
    );
    const cycleRows = [...new Set([...sccs('before'), ...sccs('after')].map((c) => JSON.stringify(c)))].sort();
    host.append(
        table(
            ['Membership', 'Files (whole-model evidence, below the area projection)'],
            cycleRows.slice(0, IMAGE_DETAIL_LIMIT).map((key) => {
                const ids = JSON.parse(key) as string[];
                const old = p.sccs.before.some((c) => JSON.stringify(c) === key),
                    next = p.sccs.after.some((c) => JSON.stringify(c) === key);
                return [old && next ? 'retained' : next ? '+ added' : '− removed', ids.map(name).join(' ↔ ')];
            }),
        ),
    );
    host.append(
        el(
            'p',
            'ws-image-account',
            `${cycleRows.length - Math.min(cycleRows.length, IMAGE_DETAIL_LIMIT)} SCC rows beyond detail budget; all memberships in manifest.`,
        ),
    );
    const areas = owner ? p.areas.filter((a) => a.name === owner.area) : p.areas;
    host.append(
        el(
            'p',
            'ws-image-account',
            `Recorded unknown observations in ${owner ? 'this area' : 'changed areas'}: ${areas.reduce((n, a) => n + a.unknowns.base, 0)} before → ${areas.reduce((n, a) => n + a.unknowns.head, 0)} after; ${areas.reduce((n, a) => n + a.unavailable.length, 0)} artifacts with unavailable sides. Observation classes may overlap. Complete observations and inventory are in manifest/HTML.`,
        ),
    );
    host.append(
        el(
            'p',
            'ws-image-limits',
            `Pool coverage: ${p.selected.length}/${p.selected.length + p.omitted.length} eligible file owners drilled. ${p.omitted.length} outside budget. Areas with no drill: ${
                p.areas
                    .filter((a) => !a.drilled.length)
                    .map((a) => a.name)
                    .join(', ') || 'none'
            }. Independent Map / Matrix / Files / source and exact citations remain in review.html.`,
        ),
    );
}

function appendOverview(sheet: HTMLElement, p: ReviewImagePlan, index: WorkspaceIndex, table: ImageTable) {
    sheet.append(el('h2', '', 'Declaration churn by changed area · additions and removals stay separate'));
    sheet.append(
        table(
            [
                'Area',
                '+ added / − removed / Δ modified declarations',
                'Drilled / eligible owners',
                'Unknown observations before → after',
            ],
            p.areas.map((a) => {
                const changed = a.changedIds
                    .map((id) => index.nodes.get(id)!.node)
                    .filter((n) => n && !['file', 'package', 'unresolved'].includes(n.kind));
                return [
                    a.name,
                    `+${changed.filter((n) => n!.status === 'added').length} / −${changed.filter((n) => n!.status === 'removed').length} / Δ${changed.filter((n) => n!.status === 'modified').length}`,
                    `${a.drilled.length} / ${a.drilled.length + a.omitted.length}`,
                    `${a.unknowns.base} → ${a.unknowns.head}`,
                ];
            }),
        ),
    );
    sheet.append(el('h2', '', 'Selected owner drills · inspect the evidence, not a risk score'));
    sheet.append(
        table(
            ['Rank', 'Owner / signals', 'New coverage / tie rank (SCC / contracts / candidates / links / churn)'],
            p.selected.map((f, i) => [
                String(i + 1),
                `${f.path}\n${f.signals.join(', ') || 'area coverage'}`,
                `${p.selectionReasons[i]!.covered.join(', ')}\n${f.rank.join(' / ')}`,
            ]),
        ),
    );
    sheet.append(
        el(
            'p',
            'ws-image-account',
            `Signal classes without a drill: ${
                p.signalCoverage
                    .filter((c) => !c.selected.length)
                    .map((c) => c.signal)
                    .join(', ') || 'none'
            }. Eligible and selected members for every class are in manifest.`,
        ),
    );
    for (const area of p.areas) {
        for (const category of ['local-missing', 'unclassified', 'external']) {
            const rows = area.dependencies.filter((d) => d.category === category && d.added.length);
            if (!rows.length) continue;
            sheet.append(el('h2', '', `${area.name} · ${category} import targets with added relationships`));
            sheet.append(
                table(
                    [
                        'Target / category',
                        'Before → After import links / new members',
                        'Representative importers · endpoint / site',
                    ],
                    rows.slice(0, IMAGE_DETAIL_LIMIT).map((d) => {
                        const importers = d.importers.filter((i) => i.side === 'after' && d.added.includes(i.edgeId));
                        return [
                            `${d.name} · ${d.category}`,
                            `${d.before.length} → ${d.after.length} / +${d.added.length}`,
                            importers
                                .slice(0, 2)
                                .map(
                                    (i) =>
                                        `After ${i.file}:${i.evidence[0]?.line ?? '?'} · ${index.nodes.get(index.edges.get(i.edgeId)!.source)!.node!.after!.test ? 'T' : 'U'}`,
                                )
                                .join('\n') + `\n${Math.max(0, importers.length - 2)} additional importers in manifest`,
                        ];
                    }),
                    'ws-image-dependencies',
                ),
            );
            sheet.append(
                el(
                    'p',
                    'ws-image-account',
                    `${Math.min(rows.length, IMAGE_DETAIL_LIMIT)}/${rows.length} target rows printed; ${Math.max(0, rows.length - IMAGE_DETAIL_LIMIT)} target rows beyond budget. All member IDs, before/after importers and sites in manifest. External bodies are not captured; unclassified is not established external.`,
                ),
            );
        }
    }
}
