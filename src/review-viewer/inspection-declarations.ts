// @feature workspace-review-viewer

import { changeNodeDetail } from '../review/change-view';
import type { ReviewViewsData } from '../review/model';
import type { NodeDelta, Location } from '../core/model';
import { callable } from '../review/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { sourceDiff, evidenceSnippet, declarationText } from './source';
import type { Inspect } from './inspection-summary';
// @topic viewer-dom-inspection
export function declarationEvidence(data: ReviewViewsData, n: NodeDelta): HTMLElement {
    const box = el('section', 'declaration-evidence');
    box.append(el('h3', '', 'Declaration · before → after'));
    if (
        (n.before && declarationText(data, n, 'base') === undefined) ||
        (n.after && declarationText(data, n, 'head') === undefined)
    )
        box.append(el('p', 'warning', 'Declaration source unavailable for one or both sides.'));
    else
        box.append(
            sourceDiff(
                declarationText(data, n, 'base'),
                declarationText(data, n, 'head'),
                n.before?.location.line ?? 1,
                n.after?.location.line ?? 1,
            ),
        );
    return box;
}
// @topic viewer-dom-inspection
export function changeDeclaration(data: ReviewViewsData, node: NodeDelta, inspect: Inspect) {
    const detail = changeNodeDetail(data, node);
    const box = el('section', 'change-declaration');
    const badges = el('div', 'badges');
    badges.append(badge(detail.status, detail.status));
    if (detail.apiChanged === null) badges.append(badge('Signature unavailable', 'unknown'));
    else if (node.before && node.after && node.kind !== 'file')
        badges.append(badge(detail.apiChanged ? 'Signature changed' : 'Signature unchanged'));
    box.append(badges);
    if (detail.rename) box.append(el('p', '', `Git rename: ${detail.rename.before} → ${detail.rename.after}`));
    for (const [label, count] of [
        ['Before', detail.base],
        ['After', detail.head],
    ] as const)
        box.append(
            el(
                'p',
                'small',
                `${label} sites · call ${count.call} · construct ${count.construct} · reference ${count.reference} · jsx ${count.jsx}`,
            ),
        );
    for (const [label, side, source] of [
        ['Before', 'base', node.before],
        ['After', 'head', node.after],
    ] as const) {
        if (!source) continue;
        const location = { ...source.location, endLine: source.location.line };
        box.append(
            el('h3', '', label),
            el('div', 'filepath', `${source.file}:${location.line}`),
            evidenceSnippet(data, side, location),
        );
    }
    const full = el('details');
    full.append(el('summary', '', 'Full declaration diff'), declarationEvidence(data, node));
    box.append(full);
    if (callable(node)) {
        box.append(el('h3', '', 'Syntax deltas'));
        if (!detail.syntax) box.append(el('p', 'muted', 'Syntax index unavailable for one or both declarations.'));
        else {
            const changes = [
                ...detail.syntax.gates.map((d) => ({
                    ...d,
                    label: 'Condition',
                    text: (d.after ?? d.before)!.condition.text,
                })),
                ...detail.syntax.operations.map((d) => ({
                    ...d,
                    label: 'Operation',
                    text: (d.after ?? d.before)!.text,
                })),
                ...detail.syntax.inputs.map((d) => ({ ...d, label: 'Input', text: (d.after ?? d.before)!.name })),
            ];
            if (!changes.length) box.append(el('p', 'muted', 'No indexed syntax deltas.'));
            for (const d of changes)
                box.append(
                    button(
                        `${d.label} · ${d.status} · ${d.text}`,
                        () =>
                            inspect({
                                kind: 'decision-evidence',
                                id: node.id,
                                label: d.label + ' syntax',
                                before: d.before?.location,
                                after: d.after?.location,
                            }),
                        'file-button',
                    ),
                );
        }
    }
    return box;
}
// @topic viewer-dom-inspection
export function evidenceRevisions(
    data: ReviewViewsData,
    t: { before?: Location; after?: Location },
    inspect: Inspect,
): HTMLElement[] {
    return (
        [
            ['Before', 'base', t.before],
            ['After', 'head', t.after],
        ] as const
    ).map(([label, side, location]) => {
        const p = el('section', 'evidence-revision');
        p.append(el('h3', '', label));
        if (location) {
            p.append(el('div', 'filepath', `${location.file}:${location.line}`), evidenceSnippet(data, side, location));
            p.append(button('Inspect full file', () => inspect({ kind: 'file', path: location.file }), 'text-button'));
        } else
            p.append(
                el(
                    'p',
                    'muted',
                    'No source block linked on this side. For single-revision call evidence this does not imply the call is absent in the other revision.',
                ),
            );
        return p;
    });
}
