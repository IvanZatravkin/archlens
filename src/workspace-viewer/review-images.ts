import { element as el, button } from '../atlas-viewer/dom';
import { LayoutService } from '../atlas-viewer/layout';
import { WorkspaceIndex } from '../workspace/index';
import { structureTopology, structureDelta } from '../workspace/guide';
import { reviewImagePlan, IMAGE_FILTER, IMAGE_DETAIL_LIMIT, type ReviewImagePlan } from '../workspace/review-images';
import type { ReviewViewsData } from '../review/model';
import type { ReportIdentity } from '../review-viewer/citation';
import type { StructureTopology } from '../workspace/guide';
import type { NodeDelta } from '../core/model';
import { structureMap } from './structure-map';

/** Capture uses the same immutable report, union renderer and layout worker as interactive comparison. */
export function reviewImages(data: ReviewViewsData, identity: ReportIdentity) {
    const index = new WorkspaceIndex(data),
        layout = new LayoutService();
    let host: HTMLElement | undefined;
    let cached: ReviewImagePlan | undefined;
    const plan = (budget = 4) => {
        if (cached?.budget !== budget) cached = reviewImagePlan(index, budget);
        return cached;
    };
    const name = (id: string) => {
        const n = index.nodes.get(id)!;
        return `${n.path}${n.kind === 'file' ? '' : ' · ' + (n.node?.qualifiedName ?? n.name)}`;
    };
    const node = (id: string) => index.nodes.get(id)!.node!;
    const signatureHeading =
        'Signature evidence; compiler printing may infer types. Unavailable signatures retain declared source only. Resolution gaps can yield any/unknown.';
    const table = (headers: string[], rows: string[][], className = '') => {
        const result = el('table', `ws-image-table ${className}`),
            heading = el('thead'),
            body = el('tbody'),
            head = el('tr');
        for (const h of headers) head.append(el('th', '', h));
        heading.append(head);
        result.append(heading, body);
        for (const cells of rows) {
            const row = el('tr');
            for (const text of cells) row.append(el('td', '', text));
            body.append(row);
        }
        return result;
    };
    const deltaText = (old: string[], next: string[]) => {
        const d = structureDelta(index, old, next);
        return `${d.presence} · +${d.added} −${d.removed} · ${d.retained} retained / ${d.modified} edited`;
    };
    const tags = (ids: string[], side: 'before' | 'after') => {
        const m = index.metrics(ids.map((id) => index.edges.get(id)!))[side];
        return `T${m.testTagged} / U${m.untagged} / ?${m.tagUnknown}`;
    };
    const signature = (n: NodeDelta, side: 'before' | 'after') => {
        const s = n[side];
        if (!s) return 'absent';
        const text = s.signature.replace(/\s+/g, ' ');
        const other = n[side === 'before' ? 'after' : 'before']?.signature.replace(/\s+/g, ' ');
        let difference = 0;
        if (other !== undefined && other !== text)
            while (difference < Math.min(text.length, other.length) && text[difference] === other[difference])
                difference++;
        const start = Math.max(0, difference - 48);
        const excerpt = `${start ? '…' : ''}${text.slice(start, start + 178)}${text.length > start + 178 ? '…' : ''}`;
        const basis = !s.signatureEvidence
            ? 'Provenance not recorded'
            : s.signatureEvidence.some((e) => e.status === 'unavailable')
              ? 'Signature unavailable; declared source only'
              : s.signatureEvidence?.every((e) => e.basis === 'declared')
                ? 'Declared source'
                : 'Compiler printed / may infer';
        return `${s.exported ? 'exported' : 'not exported'} · ${basis}: ${excerpt || '(no printed signature)'} · ${s.file}:${s.location.line}`;
    };
    function close() {
        layout.cancel();
        host?.remove();
        host = undefined;
        document.body.classList.remove('ws-image-mode');
    }
    function render(id = 'overview', budget = 4) {
        const p = plan(budget);
        const owner = id === 'overview' ? undefined : p.selected.find((f) => f.id === id);
        if (id !== 'overview' && !owner) throw new Error('Image owner is not in the selected drill pool.');
        close();
        host = el('article', 'ws-review-image');
        host.dataset.reviewImage = id;
        document.body.classList.add('ws-image-mode');
        document.body.append(host);
        host.append(button('Return to independent review', close, 'ws-image-return'));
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
        let before: StructureTopology, after: StructureTopology;
        if (owner) {
            before = structureTopology(index, 'before', IMAGE_FILTER, owner.beforePath);
            after = structureTopology(index, 'after', IMAGE_FILTER, owner.path);
        } else ({ before, after } = p.topologies);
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
                        deltaText(g.before, g.after),
                        `${tags(g.before, 'before')} → ${tags(g.after, 'after')}`,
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
        if (owner) drill(host, p, owner);
        else overview(host, p);
        const sccs = (side: 'before' | 'after') => p.sccs[side].filter((c) => !owner || c.includes(owner.id));
        host.append(
            el(
                'h2',
                '',
                `File-level static import SCCs · ${sccs('before').length} before → ${sccs('after').length} after`,
            ),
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
        return { id, identity, budget, owner: owner?.path };
    }
    function overview(sheet: HTMLElement, p: ReviewImagePlan) {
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
                            const importers = d.importers.filter(
                                (i) => i.side === 'after' && d.added.includes(i.edgeId),
                            );
                            return [
                                `${d.name} · ${d.category}`,
                                `${d.before.length} → ${d.after.length} / +${d.added.length}`,
                                importers
                                    .slice(0, 2)
                                    .map(
                                        (i) =>
                                            `After ${i.file}:${i.evidence[0]?.line ?? '?'} · ${index.nodes.get(index.edges.get(i.edgeId)!.source)!.node!.after!.test ? 'T' : 'U'}`,
                                    )
                                    .join('\n') +
                                    `\n${Math.max(0, importers.length - 2)} additional importers in manifest`,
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
    function drill(sheet: HTMLElement, p: ReviewImagePlan, owner: ReviewImagePlan['selected'][number]) {
        const changed = owner.changedIds
            .map(node)
            .sort(
                (a, b) => Number(b.status === 'removed') - Number(a.status === 'removed') || a.id.localeCompare(b.id),
            );
        sheet.append(
            el(
                'h2',
                '',
                `Declaration evidence · +${owner.declarations.added} −${owner.declarations.removed} Δ${owner.declarations.modified}`,
            ),
        );
        sheet.append(
            table(
                ['Declaration / tag', 'Before', 'After'],
                changed
                    .slice(0, IMAGE_DETAIL_LIMIT)
                    .map((n) => [
                        `${n.status} ${n.kind} ${n.qualifiedName} · ${n.test ? 'T' : 'U'}${n.generated ? ' · generated' : ''}${n.status === 'modified' && n.apiChanged === false ? ' · position/content changed; signature may be identical' : ''}`,
                        n.before
                            ? `${n.before.exported ? 'exported' : 'not exported'} · ${n.before.file}:${n.before.location.line}`
                            : 'absent',
                        n.after
                            ? `${n.after.exported ? 'exported' : 'not exported'} · ${n.after.file}:${n.after.location.line}`
                            : 'absent',
                    ]),
            ),
        );
        sheet.append(
            el(
                'p',
                'ws-image-account',
                `${Math.max(0, changed.length - IMAGE_DETAIL_LIMIT)} declaration rows beyond detail budget; canonical IDs in manifest.`,
            ),
        );
        const contracts = p.contracts
            .filter((c) => owner.contractIds.includes(c.id))
            .sort((a, b) => Number(node(b.id).status === 'removed') - Number(node(a.id).status === 'removed'));
        sheet.append(
            el('h2', '', `Changed / added / removed exports or cross-file consumed contracts · ${contracts.length}`),
        );
        sheet.append(
            table(
                [`Contract · before → after · ${signatureHeading}`, 'Consumer files · before → after links / kinds'],
                contracts.slice(0, IMAGE_DETAIL_LIMIT).map((c) => {
                    const n = node(c.id);
                    const consumers = new Map<string, { before: string[]; after: string[] }>();
                    for (const id of c.edgeIds) {
                        const edge = index.edges.get(id)!;
                        for (const side of ['before', 'after'] as const)
                            if (edge[side]) {
                                const source = node(edge.source)[side]!;
                                const key = `${source.file} · ${source.test ? 'T' : 'U'}`;
                                if (!consumers.has(key)) consumers.set(key, { before: [], after: [] });
                                consumers.get(key)![side].push(id);
                            }
                    }
                    const rows = [...consumers].sort(([a], [b]) => a.localeCompare(b));
                    const text = rows
                        .slice(0, IMAGE_DETAIL_LIMIT)
                        .map(
                            ([file, edges]) =>
                                `${file}: ${edges.before.length} → ${edges.after.length} · ${[...new Set([...edges.before, ...edges.after].map((id) => index.edges.get(id)!.kind))].sort().join(', ')}`,
                        )
                        .join('\n');
                    return [
                        `${n.status} ${n.kind} ${n.qualifiedName}\nBefore: ${signature(n, 'before')}\nAfter: ${signature(n, 'after')}`,
                        text
                            ? `${text}\n${Math.max(0, rows.length - IMAGE_DETAIL_LIMIT)} additional consumer rows beyond budget`
                            : 'No indexed consumers at either endpoint; runtime consumers unknown.',
                    ];
                }),
                'ws-image-contracts',
            ),
        );
        sheet.append(
            el(
                'p',
                'ws-image-account',
                `${Math.max(0, contracts.length - IMAGE_DETAIL_LIMIT)} contract rows beyond detail budget.`,
            ),
        );
        const candidates = p.candidates.filter((c) => owner.candidateNames.includes(c.name));
        sheet.append(el('h2', '', `Same-name removal/addition candidates · ${candidates.length}`));
        for (const c of candidates.slice(0, IMAGE_DETAIL_LIMIT)) {
            sheet.append(el('h3', '', `${c.name} · candidate only; identity / move / split not established`));
            sheet.append(
                table(
                    ['Side', 'Declaration witness', `Export witness · ${signatureHeading}`],
                    [
                        ...c.removed
                            .slice(0, IMAGE_DETAIL_LIMIT / 2)
                            .map((id) => ['− removed', name(id), signature(node(id), 'before')]),
                        ...c.added
                            .slice(0, IMAGE_DETAIL_LIMIT / 2)
                            .map((id) => ['+ added', name(id), signature(node(id), 'after')]),
                    ],
                    'ws-image-candidates',
                ),
            );
            sheet.append(
                el(
                    'p',
                    'ws-image-account',
                    `${Math.max(0, c.removed.length - IMAGE_DETAIL_LIMIT / 2)} removed / ${Math.max(0, c.added.length - IMAGE_DETAIL_LIMIT / 2)} added candidate rows beyond budget; all identities in manifest.`,
                ),
            );
        }
        sheet.append(
            el(
                'p',
                'ws-image-account',
                `${Math.max(0, candidates.length - IMAGE_DETAIL_LIMIT)} candidate groups beyond detail budget; consumer witnesses above are per canonical contract, never identity proof.`,
            ),
        );
    }
    return { plan, render, close };
}
