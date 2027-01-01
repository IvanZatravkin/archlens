// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { NodeDelta } from '../core/model';
import { smallEdits, foldedFiles, type FoldedKind } from '../review/small-edit';
import { changedCallables, preferredSite, usages } from '../review/queries';
import { contractDeltas } from '../decision/presentation';
import { diffLines } from '../atlas/source-diff';
import { element as el, button } from '../atlas-viewer/dom';
import { declarationText, diffRow } from './source';
import { signatureDelta } from './signature';
import { flowReview } from './flow-comparison';
import { hasFlow } from './lazy';
import type { Inspect } from './inspection';
const FOLDED: FoldedKind[] = ['tests', 'docs', 'configuration', 're-export-only', 'generated'];
// @topic viewer-dom-inspection
/** A change that keeps its decision shape opens as its changed lines and callers; its flow stays one click away. */
export function smallEditCard(data: ReviewViewsData, n: NodeDelta, inspect: Inspect): HTMLElement | undefined {
    const edits = smallEdits(data, (id) => hasFlow(data, id));
    if (!edits.get(n.id)) return;
    const base = data.decisions!.base.functions[n.id]!,
        head = data.decisions!.head.functions[n.id]!;
    const card = el('section', 'small-edit');
    card.dataset.smallEdit = n.id;
    const count = (k: number, noun: string) => `${k} ${noun}${k === 1 ? '' : 's'}`;
    const title = el('div', 'small-edit-head');
    title.append(
        el('h3', '', 'Small edit'),
        el(
            'span',
            'small muted',
            `${count(head.gates.length, 'gate')} and ${count(head.operations.filter((o) => o.guards.length).length, 'guarded step')} in place`,
        ),
    );
    card.append(title);
    if (n.apiChanged !== false || contractDeltas(base, head).some((d) => d.status !== 'unchanged'))
        card.append(signatureDelta(data, n, inspect));
    card.append(changedLines(data, n, inspect), callers(data, n, inspect));
    const others = changedCallables(data).filter((x) => x.id !== n.id && !x.test && !x.generated);
    const more = others.filter((x) => edits.get(x.id)),
        unclassified = others.filter((x) => x.status === 'modified' && edits.get(x.id) === undefined).length;
    if (more.length || unclassified) {
        const list = el('details', 'small-edit-others');
        list.append(
            el(
                'summary',
                '',
                count(more.length, 'more small edit') +
                    (unclassified ? ` · ${unclassified} changed declarations not classified until opened` : ''),
            ),
        );
        for (const x of more)
            list.append(
                button(`${x.qualifiedName} · ${x.file}`, () => inspect({ kind: 'symbol', id: x.id }), 'file-button'),
            );
        card.append(list);
    }
    const folded = foldedFiles(data);
    if (folded.length) {
        const bar = el('details', 'small-edit-folded');
        bar.append(
            el(
                'summary',
                '',
                'Folded files · ' +
                    FOLDED.map((k) => [k, folded.filter((f) => f.kind === k).length] as const)
                        .filter(([, total]) => total)
                        .map(([k, total]) => `${k} ${total}`)
                        .join(' · '),
            ),
        );
        for (const f of folded)
            bar.append(
                button(
                    `${f.kind}: ${f.artifact.path}`,
                    () => inspect({ kind: 'file', path: f.artifact.path }),
                    'file-button',
                ),
            );
        card.append(bar);
    }
    const flow = el('details', 'small-edit-flow');
    flow.append(el('summary', '', 'Show flow'));
    flow.addEventListener('toggle', () => {
        if (!flow.open || flow.childElementCount > 1) return;
        const review = flowReview(data, n.id, inspect);
        if (review) flow.append(review);
    });
    card.append(flow);
    return card;
}
function changedLines(data: ReviewViewsData, n: NodeDelta, inspect: Inspect): HTMLElement {
    const before = declarationText(data, n, 'base'),
        after = declarationText(data, n, 'head');
    if (before === undefined || after === undefined)
        return el('p', 'warning', 'Declaration source unavailable for one or both sides.');
    const result = diffLines(before.split('\n'), after.split('\n'), n.before!.location.line, n.after!.location.line);
    const box = el('div', 'small-edit-source');
    if (result.coarse)
        box.append(el('p', 'warning', 'Large change: whole-block comparison, not a fine-grained line alignment.'));
    const lines = el('div', 'code-scroll small-edit-lines');
    lines.setAttribute('role', 'region');
    lines.setAttribute('aria-label', 'Changed lines');
    let previous = -1;
    result.rows.forEach((r, i) => {
        if (!result.rows.slice(Math.max(0, i - 1), i + 2).some((x) => x.kind !== 'same')) return;
        if (i > previous + 1) lines.append(el('div', 'gap', `… ${i - previous - 1} unchanged lines …`));
        previous = i;
        lines.append(diffRow(r));
    });
    const hidden = button(
        '',
        () =>
            inspect({
                kind: 'decision-evidence',
                id: n.id,
                label: 'Full declaration',
                before: n.before?.location,
                after: n.after?.location,
                fullDeclaration: true,
            }),
        'text-button small-edit-hidden',
    );
    hidden.hidden = true;
    // Rows are clipped by the card's available height, so only layout can say how many did not fit.
    new ResizeObserver(() => {
        if (!lines.isConnected) return;
        const bottom = lines.getBoundingClientRect().top + lines.clientTop + lines.clientHeight;
        const count = [...lines.querySelectorAll('.diff-line')].filter(
            (row) => row.getBoundingClientRect().bottom > bottom + 1,
        ).length;
        hidden.hidden = !count;
        hidden.textContent = `${count} line${count === 1 ? '' : 's'} hidden · open the full source diff`;
    }).observe(lines);
    box.append(lines, hidden);
    return box;
}
function callers(data: ReviewViewsData, n: NodeDelta, inspect: Inspect): HTMLElement {
    const all = usages(data, n.id, 'calls');
    const box = el('section', 'small-edit-callers');
    box.append(el('h4', '', `Callers (${all.length})`));
    for (const [label, changed] of [
        ['Changed in this change', true],
        ['Untouched', false],
    ] as const) {
        const group = all.filter((u) => (u.caller.status !== 'unchanged') === changed);
        const d = el('details', 'small-edit-caller-group');
        d.open = changed;
        d.append(el('summary', '', `${label} (${group.length})`));
        for (const u of group) {
            const site = preferredSite(u.edge),
                loc = (site.side === 'head' ? u.edge.after : u.edge.before)?.evidence[site.index];
            const row = button(
                '',
                () => inspect({ kind: 'edge', id: u.edge.id }),
                `small-edit-caller ${u.caller.status}`,
            );
            row.dataset.caller = u.caller.id;
            row.append(
                el('span', '', u.caller.qualifiedName),
                el('span', 'filepath', loc ? `${loc.file}:${loc.line}` : u.caller.file),
            );
            d.append(row);
        }
        box.append(d);
    }
    return box;
}
