// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { WorkspaceIndex } from '../workspace/index';
import { CHANCE_CUTOFFS, RELATION_LABELS, changePartners, chanceText } from '../workspace/history';
import { compactPartnerText } from '../workspace/partner-text';
import type { ChangeEvent, ChangePartner, PartnerSlice } from '../workspace/model';

const FOLDS = [
    ['generated', 'Generated partners'],
    ['test', 'Test partners'],
    ['broad', 'Partners only in broad commits'],
] as const;

// @topic viewer-dom-inspection
/** "Changed together" for one selection: chance-ranked partners with their captured-link relation. */
export function coChangeList(
    index: WorkspaceIndex,
    events: ChangeEvent[],
    paths: Set<string>,
    slice: Omit<PartnerSlice, 'partners'>,
    setCutoff: (cutoff: number) => void,
    selectEntity: (id: string) => void,
): HTMLElement | undefined {
    let level = slice.cutoff,
        partners = changePartners(index, events, paths, level);
    if (!partners.length) return undefined;
    const root = el('section', 'ws-co-change');
    const row = (c: ChangePartner) => {
        const r = el('div', 'ws-coupling' + (c.significant ? '' : ' ws-coupling-faint'));
        r.dataset.partner = c.path;
        r.dataset.relation = c.relation;
        r.dataset.significant = String(c.significant);
        const id = index.byPath.get(c.path);
        const head = el('div', 'ws-coupling-head');
        head.append(
            id ? button(c.path, () => selectEntity(id), 'text-button') : el('span', '', c.path),
            el('span', 'badge ws-relation ' + c.relation, RELATION_LABELS[c.relation]),
        );
        if (c.deleted) head.append(el('span', 'badge', 'deleted'));
        r.append(
            head,
            el(
                'span',
                'small',
                `${c.joint} shared vs ${c.expected.toFixed(1)} expected of ${c.selectedEvents} selection commits · lift ${c.lift.toFixed(2)} · chance ${chanceText(c.chance)} · file ${c.otherEvents}/${c.allEvents}`,
            ),
        );
        return r;
    };
    const paged = (items: ChangePartner[], first: number) => {
        const host = el('div', 'ws-coupling-list');
        let shown = first;
        const more = button(
            'More co-changing files',
            () => {
                shown += 30;
                draw();
            },
            'text-button',
        );
        const draw = () => {
            host.replaceChildren(...items.slice(0, shown).map(row));
            more.hidden = shown >= items.length;
        };
        draw();
        return [host, more];
    };
    const draw = () => {
        const ranked = partners.filter((c) => !c.fold);
        const cutoff = el('select');
        cutoff.setAttribute('aria-label', 'Chance cut-off');
        for (const v of CHANCE_CUTOFFS) {
            const o = el('option', '', `chance ≤ ${v}`);
            o.value = String(v);
            cutoff.append(o);
        }
        cutoff.value = String(level);
        cutoff.onchange = () => {
            level = Number(cutoff.value);
            setCutoff(level);
            partners = changePartners(index, events, paths, level);
            draw();
        };
        const controls = el('div', 'ws-co-change-controls');
        controls.append(
            cutoff,
            el(
                'span',
                'small muted',
                `${ranked.filter((c) => c.significant).length} of ${ranked.length} reach the cut-off; those without a captured link first. Co-change is not causality.`,
            ),
        );
        root.replaceChildren(el('h3', '', `Changed together (${partners.length})`), controls, ...paged(ranked, 12));
        for (const [fold, label] of FOLDS) {
            const items = partners.filter((c) => c.fold === fold);
            if (!items.length) continue;
            const group = el('details', 'ws-co-change-fold');
            group.dataset.fold = fold;
            group.append(el('summary', '', `${label} (${items.length})`), ...paged(items, 30));
            root.append(group);
        }
        const text = el('details', 'ws-agent-text');
        text.append(
            el('summary', '', 'Text for agents'),
            el('pre', '', compactPartnerText({ ...slice, cutoff: level, partners })),
        );
        root.append(text);
    };
    draw();
    return root;
}
