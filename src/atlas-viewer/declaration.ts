// @feature standalone-code-atlas

import { changedDeclarations } from '../atlas/changes';
import { declarationSource, diffLines } from '../atlas/source-diff';
import type { DiffLine } from '../atlas/source-diff';
import { AtlasState } from './state';
import { badge, button, element, heading, declarationView } from './dom';

// @topic [viewer-dom-inspection, line-diffing]
/** Direct code review does not require selecting an edge in the map. */
export function renderDeclarationChange(
    host: HTMLElement,
    state: AtlasState,
    refresh: () => void,
    choose: (id: string) => void,
) {
    const selected = state.selected ? state.index.entities.get(state.selected) : undefined;
    if (!selected?.node || ['file', 'package'].includes(selected.kind)) return false;
    const all = changedDeclarations(state.index, {
        kind: state.changeKind,
        status: state.changeStatus,
        includeTests: state.includeTests,
        includeGenerated: state.includeGenerated,
        limit: 500,
    });
    // Prev/next operates on the complete filtered index, including beyond the first page.
    const sequence: string[] = all.items.map((e) => e.id);
    let next = all.next;
    while (next !== undefined) {
        const page = changedDeclarations(state.index, {
            kind: state.changeKind,
            status: state.changeStatus,
            includeTests: state.includeTests,
            includeGenerated: state.includeGenerated,
            offset: next,
            limit: 500,
        });
        sequence.push(...page.items.map((e) => e.id));
        next = page.next;
    }
    const at = sequence.indexOf(selected.id);
    if (at >= 0) {
        const nav = element('div', 'change-navigation');
        const prev = button('← Previous', () => choose(sequence[at - 1]!), 'small');
        prev.disabled = at === 0;
        prev.setAttribute('aria-label', 'Previous changed declaration');
        const more = button('Next →', () => choose(sequence[at + 1]!), 'small');
        more.disabled = at === sequence.length - 1;
        more.setAttribute('aria-label', 'Next changed declaration');
        nav.append(prev, element('span', 'muted', `${at + 1} / ${sequence.length}`), more);
        host.append(nav);
    }
    const before = declarationSource(state.index, selected.id, 'base');
    const after = declarationSource(state.index, selected.id, 'head');
    const flags = element('div', 'tag-row');
    flags.append(badge(selected.status, 'change-badge'));
    if (selected.node.apiChanged) flags.append(badge('Signature changed', 'change-badge'));
    if (selected.node.apiChanged === null) flags.append(badge('Signature comparison unavailable', 'change-badge'));
    host.append(flags);
    if (!before.present) host.append(element('p', 'hint', 'Added declaration — absent in Before.'));
    if (!after.present) host.append(element('p', 'hint', 'Removed declaration — absent in After.'));
    const tabs = element('div', 'side-tabs');
    for (const [id, label] of [
        ['diff', 'Code changes'],
        ['base', 'Before'],
        ['head', 'After'],
    ] as const) {
        const b = button(
            label,
            () => {
                state.declarationSide = id;
                refresh();
            },
            state.declarationSide === id ? 'active' : '',
        );
        b.dataset.declarationView = id;
        tabs.append(b);
    }
    host.append(tabs);
    if (state.declarationSide !== 'diff') {
        host.append(declarationView(state.index, selected.id, state.declarationSide));
        return true;
    }
    if (before.omitted || after.omitted) {
        host.append(
            element(
                'p',
                'empty',
                'Source was omitted from this export. Rebuild without --no-source to inspect code changes.',
            ),
        );
        return true;
    }
    const diff = diffLines(before.lines, after.lines, before.startLine, after.startLine);
    const added = diff.rows.filter((r) => r.kind === 'add').length,
        removed = diff.rows.filter((r) => r.kind === 'remove').length;
    host.append(element('p', 'diff-summary', `${added} added · ${removed} removed lines · within this declaration`));
    if (diff.coarse)
        host.append(
            element(
                'p',
                'hint',
                'Large changed region: shown as whole-block removal/addition to bound diff work. No source lines are discarded.',
            ),
        );
    if (!added && !removed)
        host.append(
            element(
                'p',
                'hint',
                selected.node.apiChanged
                    ? 'Declaration source is unchanged; its compiler-derived signature changed. Check type dependencies.'
                    : 'No declaration text changes. Import routes or consumers can still have changed.',
            ),
        );
    const panel = element('div', 'declaration-diff');
    panel.dataset.declarationId = selected.id;
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'Declaration code changes');
    panel.tabIndex = 0;
    const path = element('div', 'source-path', selected.path);
    const hint = element('div', 'diff-columns', 'Before   After   Change');
    panel.append(path, hint);
    const body = element('div', 'diff-lines');
    let offset = 0;
    const appendRow = (r: DiffLine) => {
        const row = element('div', 'diff-line ' + r.kind);
        if (r.before !== undefined) row.dataset.beforeLine = String(r.before);
        if (r.after !== undefined) row.dataset.afterLine = String(r.after);
        row.append(
            element('span', 'line-number', r.before === undefined ? '' : String(r.before)),
            element('span', 'line-number', r.after === undefined ? '' : String(r.after)),
            element('span', 'diff-sign', r.kind === 'add' ? '+' : r.kind === 'remove' ? '−' : ' '),
            element('code', '', r.text || ' '),
        );
        body.append(row);
    };
    const load = button('Show more source lines', () => appendPage(), 'wide');
    const appendPage = () => {
        const end = Math.min(diff.rows.length, offset + 200);
        for (const row of diff.rows.slice(offset, end)) appendRow(row);
        offset = end;
        load.hidden = offset >= diff.rows.length;
        load.textContent = `Show next ${Math.min(200, diff.rows.length - offset)} lines (${diff.rows.length - offset} remaining)`;
    };
    appendPage();
    panel.append(body, load);
    host.append(panel);
    if (selected.node.apiChanged !== false && before.present && after.present) {
        const sig = element('details', 'signature-change');
        sig.append(
            element(
                'summary',
                '',
                selected.node.apiChanged === null
                    ? 'Signature comparison unavailable'
                    : 'Compiler-derived signature change',
            ),
            heading('Before'),
            element('pre', '', selected.node.before?.signature ?? ''),
            heading('After'),
            element('pre', '', selected.node.after?.signature ?? ''),
        );
        host.append(sig);
    }
    host.append(
        element(
            'p',
            'hint',
            'Relationships shows consumers and dependencies. Map reveals this declaration inside its original module and file.',
        ),
    );
    return true;
}
