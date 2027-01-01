// @feature workspace-review-viewer

import { element as el } from '../atlas-viewer/dom';
import type { NodeDelta } from '../core/model';
import type { WorkspaceIndex } from '../workspace/index';
import { IMAGE_DETAIL_LIMIT, type ReviewImagePlan } from '../workspace/review-images';

type ImageTable = (headers: string[], rows: string[][], className?: string) => HTMLElement;

const signatureHeading =
    'Signature evidence; compiler printing may infer types. Unavailable signatures retain declared source only. Resolution gaps can yield any/unknown.';

function signature(n: NodeDelta, side: 'before' | 'after') {
    const s = n[side];
    if (!s) return 'absent';
    const text = s.signature.replace(/\s+/g, ' ');
    const other = n[side === 'before' ? 'after' : 'before']?.signature.replace(/\s+/g, ' ');
    let difference = 0;
    if (other !== undefined && other !== text)
        while (difference < Math.min(text.length, other.length) && text[difference] === other[difference]) difference++;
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
}

function changedDeclarations(owner: ReviewImagePlan['selected'][number], node: (id: string) => NodeDelta) {
    return owner.changedIds
        .map(node)
        .sort((a, b) => Number(b.status === 'removed') - Number(a.status === 'removed') || a.id.localeCompare(b.id));
}

function ownerContracts(
    p: ReviewImagePlan,
    owner: ReviewImagePlan['selected'][number],
    node: (id: string) => NodeDelta,
) {
    return p.contracts
        .filter((c) => owner.contractIds.includes(c.id))
        .sort((a, b) => Number(node(b.id).status === 'removed') - Number(node(a.id).status === 'removed'));
}

// @topic viewer-dom-inspection
export function renderImageDetail(
    sheet: HTMLElement,
    p: ReviewImagePlan,
    owner: ReviewImagePlan['selected'][number],
    index: WorkspaceIndex,
    table: ImageTable,
    name: (id: string) => string,
) {
    const node = (id: string) => index.nodes.get(id)!.node!;
    const changed = changedDeclarations(owner, node);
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
    const contracts = ownerContracts(p, owner, node);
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
