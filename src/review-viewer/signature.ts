// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { NodeDelta } from '../core/model';
import type { Input } from '../decision/model';
import { contractDeltas } from '../decision/presentation';
import { element as el, button } from '../atlas-viewer/dom';
import type { Inspect } from './inspection';
function declaration(i: Input): string {
    return `${i.rest ? '...' : ''}${i.name}${i.optional && !i.defaultValue ? '?' : ''}: ${i.type}${i.defaultValue ? ` = ${i.defaultValue.text}` : ''}`;
}
// @topic viewer-dom-inspection
/** Never bury the only visible contract delta inside two complete signatures. */
export function signatureDelta(data: ReviewViewsData, n: NodeDelta, inspect: Inspect): HTMLElement {
    const base = data.decisions?.base.functions[n.id],
        head = data.decisions?.head.functions[n.id];
    const all = contractDeltas(base, head),
        changed = all.filter((d) => d.status !== 'unchanged');
    const host = el('section', 'signature-delta');
    host.setAttribute('aria-label', 'Signature changes');
    const inspectAll = () =>
        inspect({
            kind: 'decision-evidence',
            id: n.id,
            label: 'Full declaration',
            before: base?.location ?? n.before?.location,
            after: head?.location ?? n.after?.location,
            fullDeclaration: true,
        });
    const rows = el('div', 'signature-changes');
    for (const d of changed) {
        const p = d.after ?? d.before!;
        const row = button(
            '',
            () =>
                inspect({
                    kind: 'decision-evidence',
                    id: n.id,
                    label: `Input: ${p.name}`,
                    before: d.before?.location,
                    after: d.after?.location,
                }),
            `signature-change ${d.status}`,
        );
        row.dataset.signatureInput = p.key;
        row.dataset.status = d.status;
        row.append(
            el(
                'span',
                'delta-mark',
                d.status === 'added' ? '+ ADDED' : d.status === 'removed' ? '− REMOVED' : '~ CHANGED',
            ),
        );
        const content = el('span', 'signature-change-content');
        if (d.status === 'modified' && d.before && d.after) {
            const onlyDefault =
                d.before.type === d.after.type &&
                d.before.name === d.after.name &&
                d.before.position === d.after.position &&
                d.before.defaultValue?.text !== d.after.defaultValue?.text;
            if (onlyDefault) {
                content.append(
                    el('code', '', p.name),
                    el('span', 'small', 'default: '),
                    el('del', '', d.before.defaultValue?.text ?? '(none)'),
                    el('span', 'change-arrow', '→'),
                    el('ins', '', d.after.defaultValue?.text ?? '(none)'),
                );
            } else {
                content.append(
                    el('del', '', declaration(d.before)),
                    el('span', 'change-arrow', '→'),
                    el('ins', '', declaration(d.after)),
                );
                if (d.before.position !== d.after.position)
                    content.append(el('span', 'small', `Argument ${d.before.position + 1} → ${d.after.position + 1}`));
            }
        } else content.append(el('code', 'changed-input', declaration(p)));
        row.append(content);
        rows.append(row);
    }
    if (!changed.length)
        rows.append(
            el(
                'span',
                'signature-no-delta',
                !n.before
                    ? 'New declaration'
                    : !n.after
                      ? 'Declaration removed'
                      : n.apiChanged === null
                        ? 'Signature comparison unavailable; declared inputs shown'
                        : n.apiChanged
                          ? 'Other signature change — compare below'
                          : 'Inputs unchanged',
            ),
        );
    host.append(rows);
    for (const side of ['before', 'after'] as const) {
        const evidence = n[side]?.signatureEvidence;
        if (n[side])
            host.append(
                el(
                    'div',
                    'small muted',
                    `${side.toUpperCase()}: ${!evidence ? 'Provenance not recorded' : evidence.some((e) => e.status === 'unavailable') ? 'Signature unavailable; declared source only' : evidence.some((e) => e.basis === 'compiler') ? 'Compiler printed / may include inferred types' : 'Declared source'}`,
                ),
            );
    }
    const unchanged = all.filter((d) => d.status === 'unchanged' && d.after?.origin === 'parameter').length;
    const full = el('details', 'signature-details');
    full.append(el('summary', '', `Signature${unchanged ? ` · ${unchanged} unchanged` : ''}`));
    const both = el('div', 'signature-full');
    both.append(
        el('div', 'small', 'BEFORE'),
        el('code', '', n.before?.signature ?? '(declaration absent)'),
        el('div', 'small', 'AFTER'),
        el('code', '', n.after?.signature ?? '(declaration absent)'),
        button('Inspect declaration', inspectAll, 'text-button'),
    );
    full.append(both);
    host.append(full);
    return host;
}
