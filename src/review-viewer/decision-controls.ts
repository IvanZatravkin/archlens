// @feature workspace-review-viewer

import type {
    CallBinding,
    DecisionData,
    Delta,
    Expression,
    FlowFunction,
    Gate,
    Input,
    Operation,
} from '../decision/model';
import type { ReviewViewsData } from '../review/model';
import { callers } from '../decision/compare';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { bindCall, callCases, displayValue, evaluateGate } from '../decision/evaluate';
import type { Inspect } from './inspection';

// @topic viewer-dom-inspection
export type DecisionRevision = 'compare' | 'base' | 'head';

// @topic viewer-dom-inspection
export function decisionHeading(inputs: Delta<Input>[], gates: Delta<Gate>[]) {
    const intro = el('div', 'decision-heading');
    intro.append(el('div', 'eyebrow', 'DECISION CHANGES'), el('h3', '', 'Inputs → decisions → operations'));
    const changed = gates.filter((g) => g.status !== 'unchanged').length;
    intro.append(
        el(
            'p',
            'muted small',
            changed +
                '/' +
                gates.length +
                ' decision blocks changed · ' +
                inputs.filter((i) => i.status !== 'unchanged' && (i.after ?? i.before!).origin !== 'observed-property')
                    .length +
                ' input contract changes. Generated from syntax and resolved calls; no authored explanation.',
        ),
    );
    return intro;
}
// @topic viewer-dom-inspection
export function callerDisclosure(model: DecisionData, id: string, cases: HTMLElement) {
    const disclosure = el('details', 'decision-all-callers');
    disclosure.append(
        el(
            'summary',
            '',
            'All captured caller sites (' +
                callers(model.head, id).length +
                ' after / ' +
                callers(model.base, id).length +
                ' before) · search, compare and inspect',
        ),
        cases,
    );
    return disclosure;
}
// @topic viewer-dom-inspection
export function chooser(items: [string, string][], value: string, label: string, changed: (v: string) => void) {
    const s = el('select');
    s.setAttribute('aria-label', label);
    for (const [v, title] of items) {
        const o = el('option', '', title);
        o.value = v;
        s.append(o);
    }
    s.value = value;
    s.onchange = () => changed(s.value);
    return s;
}
// @topic text-truncation
export function short(text: string, max = 100) {
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
type CallerAlternative = ReturnType<typeof callCases>[number];
// @topic viewer-dom-inspection
export function decisionOperationCard(
    o: Operation,
    side: 'base' | 'head',
    ops: Delta<Operation>[],
    gates: Delta<Gate>[],
    selection: string,
    a: FlowFunction | undefined,
    b: FlowFunction | undefined,
    data: ReviewViewsData,
    id: string,
    inspect: Inspect,
) {
    const d = ops.find((d) => (side === 'head' ? d.after?.id : d.before?.id) === o.id);
    const box = el('article', 'decision-operation');
    box.dataset.operation = o.id;
    box.append(badge(d?.status ?? 'unchanged', d?.status), badge(o.kind));
    box.append(
        button(
            o.label,
            () =>
                inspect({
                    kind: 'decision-evidence',
                    id,
                    label: 'Operation: ' + o.label,
                    before: d?.before?.location,
                    after: d?.after?.location,
                }),
            'operation-source',
        ),
    );
    if (o.targetId)
        box.append(
            button('Follow implementation ↗', () => inspect({ kind: 'symbol', id: o.targetId! }), 'text-button'),
        );
    const focused = gates.find((g) => g.id === selection),
        fg = side === 'head' ? focused?.after : focused?.before,
        unit = side === 'head' ? b : a;
    const extra = o.guards.filter((r) => r.id !== fg?.id && !fg?.parents.some((p) => p.id === r.id));
    for (const r of extra)
        box.append(
            el(
                'p',
                'small muted',
                'Also requires: ' + unit?.gates.find((g) => g.id === r.id)?.condition.text + ' → ' + r.arm,
            ),
        );
    if (o.guards.some((r) => r.id === fg?.id && r.origin === 'continuation'))
        box.append(el('span', 'small muted', 'Normal continuation after earlier exit'));
    if (o.callbacks.length)
        box.append(el('div', 'deferred-note', o.callbacks.length + ' callback body · execution not inferred'));
    if (o.writtenSymbolId) {
        const users = [
            ...new Set(
                data.review.edges.filter((e) => e.target === o.writtenSymbolId && e.source !== id).map((e) => e.source),
            ),
        ];
        for (const user of users.slice(0, 2))
            box.append(
                button(
                    'Field also referenced by ' + (data.review.nodes.find((n) => n.id === user)?.qualifiedName ?? user),
                    () => inspect({ kind: 'symbol', id: user }),
                    'text-button',
                ),
            );
        if (users.length > 2)
            box.append(
                button(
                    'All ' + users.length + ' field references',
                    () => inspect({ kind: 'uses', id: o.writtenSymbolId!, mode: 'all' }),
                    'text-button',
                ),
            );
    }
    return box;
}
// @topic viewer-dom-inspection
export function renderCallerForkControl(
    alternative: CallerAlternative,
    current: CallBinding,
    fn: FlowFunction,
    gate: Gate,
    body: HTMLElement,
    setSelectedCase: (
        selectedCase: { call: CallBinding; overrides: Record<number, Expression>; label: string } | undefined,
    ) => void,
    redraw: (rebuildCases?: boolean) => void,
) {
    const values = bindCall(fn, current, alternative.overrides),
        outcome = evaluateGate(gate, values);
    const btn = button(
        '',
        () => {
            setSelectedCase({ call: current, overrides: alternative.overrides, label: alternative.label });
            redraw(false);
            body.querySelector<HTMLButtonElement>('[data-case="' + alternative.id + '"]')?.focus({
                preventScroll: true,
            });
        },
        'caller-fork',
    );
    btn.dataset.case = alternative.id;
    btn.dataset.result = outcome.result;
    if (alternative.condition) {
        btn.append(el('code', '', alternative.condition.text + ' → ' + alternative.arm));
        const param = fn.inputs.find((input) => input.position === alternative.argument && !input.path.length);
        btn.append(
            el('span', 'small', (param?.name ?? 'argument') + ' = ' + displayValue(values[alternative.argument!]!)),
        );
    } else {
        btn.append(el('span', 'small', 'Recorded call · omitted inputs use their defaults'));
        for (const idx of [...new Set(gate.condition.refs.map((key) => Number(key.split('.')[0])))]) {
            const param = fn.inputs.find((input) => input.position === idx && !input.path.length);
            btn.append(
                el(
                    'code',
                    '',
                    (param?.name ?? 'argument') + ' = ' + displayValue(values[idx] ?? { kind: 'unknown', reason: '' }),
                ),
            );
        }
    }
    btn.append(
        badge(
            outcome.result === 'unknown'
                ? 'Branch unresolved'
                : outcome.result === 'true'
                  ? '→ Truthy path'
                  : '→ Falsy path',
            outcome.result === 'unknown' ? 'unknown' : 'modified',
        ),
    );
    return btn;
}
// @topic viewer-dom-inspection
export function appendCallerInputs(
    upstream: HTMLElement,
    callerInputs: Delta<Input>[],
    relevantCallerKeys: string[],
    side: 'base' | 'head',
    ownerId: string,
    inspect: Inspect,
) {
    for (const key of relevantCallerKeys) {
        const delta = callerInputs.find((input) => input.id === key);
        if (!delta) continue;
        const input = side === 'head' ? delta.after : delta.before;
        if (!input) continue;
        const label =
            input.origin === 'observed-property' ? 'Observed caller property read' : delta.status + ' caller input';
        upstream.append(
            button(
                label + ': ' + input.name + (input.optional ? '?' : ''),
                () =>
                    inspect({
                        kind: 'decision-evidence',
                        id: ownerId,
                        label: 'Caller input',
                        before: delta.before?.location,
                        after: delta.after?.location,
                    }),
                'text-button',
            ),
        );
    }
}
// @topic viewer-dom-inspection
export function renderCallerForks(
    current: CallBinding,
    fn: FlowFunction,
    gate: Gate,
    body: HTMLElement,
    setSelectedCase: (
        selectedCase: { call: CallBinding; overrides: Record<number, Expression>; label: string } | undefined,
    ) => void,
    redraw: (rebuildCases?: boolean) => void,
) {
    const forks = el('div', 'caller-forks');
    for (const alternative of callCases(current, gate))
        forks.append(renderCallerForkControl(alternative, current, fn, gate, body, setSelectedCase, redraw));
    return forks;
}
// @topic viewer-dom-inspection
export function appendCaseFilters(tools: HTMLElement, onQuery: (query: string) => void, onBrowse: () => void) {
    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Caller, path or argument';
    search.setAttribute('aria-label', 'Find decision caller');
    search.oninput = () => onQuery(search.value);
    tools.append(search, button('Browse all call sites', onBrowse));
}
// @topic viewer-dom-inspection
export function appendCasePagination(
    paging: HTMLElement,
    page: number,
    count: number,
    previous: () => void,
    nextPage: () => void,
) {
    const prev = button('Previous call sites', previous);
    prev.disabled = page === 0;
    const next = button('Next call sites', nextPage);
    next.disabled = (page + 1) * 6 >= count;
    paging.append(prev, el('span', '', page + 1 + ' / ' + Math.ceil(count / 6)), next);
}
// @topic viewer-dom-inspection
export function appendDecisionChangeNote(body: HTMLElement, d: Delta<Gate>, revision: DecisionRevision) {
    const note = el('div', 'decision-change-note');
    if (revision === 'compare')
        note.append(
            badge(d.status, d.status),
            el(
                'span',
                '',
                !d.before
                    ? 'New decision and branch body'
                    : !d.after
                      ? 'Removed decision and branch body'
                      : d.before.condition.text !== d.after.condition.text
                        ? 'Before: ' + d.before.condition.text
                        : d.status === 'modified'
                          ? 'Condition retained; body or enclosing guards changed'
                          : 'Unchanged decision shown as context',
            ),
        );
    body.append(note);
}
// @topic viewer-dom-inspection
export function appendPriorConditions(
    body: HTMLElement,
    gate: Gate,
    fn: FlowFunction,
    side: 'base' | 'head',
    gates: Delta<Gate>[],
    controls: HTMLElement,
    selection: string,
    setSelection: (selection: string) => void,
    clearCase: () => void,
    draw: () => void,
) {
    if (gate.parents.length) {
        const p = el('div', 'prior-conditions');
        p.append(el('span', 'muted small', 'Additional enclosing / earlier-exit conditions: '));
        for (const ref of gate.parents) {
            const parent = fn.gates.find((g) => g.id === ref.id);
            if (parent)
                p.append(
                    button(
                        parent.condition.text + ' → ' + ref.arm,
                        () => {
                            selection =
                                gates.find((g) => (side === 'head' ? g.after : g.before)?.id === parent.id)?.id ??
                                selection;
                            setSelection(selection);
                            controls.querySelector('select')!.value = selection;
                            clearCase();
                            draw();
                        },
                        'text-button',
                    ),
                );
        }
        body.append(p);
    }
}
// @topic viewer-dom-inspection
export function appendSelectionNote(
    body: HTMLElement,
    label: string | undefined,
    clearCase: () => void,
    draw: (rebuildCases?: boolean) => void,
) {
    const selectionNote = el('div', 'case-selection');
    selectionNote.append(
        el(
            'strong',
            '',
            label ? 'Selected source alternative: ' + label : 'No path selected · both outcomes remain visible',
        ),
    );
    if (label)
        selectionNote.append(
            button(
                'Clear highlight',
                () => {
                    clearCase();
                    draw(false);
                },
                'text-button',
            ),
        );
    body.append(selectionNote);
}
