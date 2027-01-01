// @feature workspace-review-viewer

import type { CallBinding, DecisionData, Delta, Expression, FlowFunction, Gate, Input } from '../decision/model';
import { callers, inputDeltas, selectedCallers } from '../decision/compare';
import { bindCall, callCases, displayValue, evaluateGate } from '../decision/evaluate';
import { element as el, button, badge } from '../atlas-viewer/dom';
import {
    appendCaseFilters,
    appendCasePagination,
    appendCallerInputs,
    chooser,
    renderCallerForks,
    short,
} from './decision-controls';
import type { Inspect } from './inspection';

// @topic viewer-dom-inspection
export type SelectedDecisionCase = {
    call: CallBinding;
    overrides: Record<number, Expression>;
    label: string;
};
type CaseAlternative = ReturnType<typeof callCases>[number];
type Draw = (rebuildCases?: boolean) => void;

// @topic viewer-dom-inspection
export function renderDecisionCases(
    cases: HTMLElement,
    fn: FlowFunction,
    gate: Gate,
    side: 'base' | 'head',
    model: DecisionData,
    id: string,
    inspect: Inspect,
    gates: Delta<Gate>[],
    setSelectedCase: (selectedCase: SelectedDecisionCase | undefined) => void,
    draw: Draw,
) {
    const snapshot = model[side],
        all = callers(snapshot, id);
    cases.append(el('h4', '', 'How callers select these paths'));
    if (!all.length) {
        cases.append(
            el(
                'p',
                'warning small',
                'No compiler-resolved call sites captured for this implementation. This is not evidence that it has no consumers.',
            ),
            button('All indexed references', () => inspect({ kind: 'uses', id, mode: 'all' }), 'text-button'),
        );
        return;
    }
    let query = '',
        page = 0,
        browse = false;
    const tools = el('div', 'toolbar'),
        rows = el('div', 'caller-cases'),
        count = el('p', 'selection-rule'),
        paging = el('div', 'pagination');
    const update = () =>
        updateCases(
            rows,
            paging,
            count,
            all,
            snapshot,
            model,
            fn,
            gate,
            side,
            id,
            inspect,
            gates,
            query,
            page,
            browse,
            setSelectedCase,
            draw,
            () => {
                page--;
                update();
            },
            () => {
                page++;
                update();
            },
        );
    appendCaseFilters(
        tools,
        (value) => {
            query = value;
            page = 0;
            browse = true;
            update();
        },
        () => {
            browse = true;
            page = 0;
            update();
        },
    );
    cases.append(tools, count, rows, paging);
    update();
}
function updateCases(
    rows: HTMLElement,
    paging: HTMLElement,
    count: HTMLElement,
    all: CallBinding[],
    snapshot: DecisionData['base'],
    model: DecisionData,
    fn: FlowFunction,
    gate: Gate,
    side: 'base' | 'head',
    id: string,
    inspect: Inspect,
    gates: Delta<Gate>[],
    query: string,
    page: number,
    browse: boolean,
    setSelectedCase: (selectedCase: SelectedDecisionCase | undefined) => void,
    draw: Draw,
    previous: () => void,
    nextPage: () => void,
) {
    rows.replaceChildren();
    paging.replaceChildren();
    const matches = all.filter((c) =>
        (snapshot.functions[c.ownerId]?.name + ' ' + c.location.file + ' ' + c.text)
            .toLowerCase()
            .includes(query.toLowerCase()),
    );
    const chosen = browse ? matches.slice(page * 6, page * 6 + 6) : selectedCallers(snapshot, id, 6);
    count.textContent =
        chosen.length +
        ' / ' +
        matches.length +
        ' call sites shown (' +
        all.length +
        ' total in this captured revision). ' +
        (browse
            ? 'Complete searchable set, six per page.'
            : 'Source conditionals first, then module variety and source order; no safe/unaffected classification.') +
        ' Each source conditional is shown as alternatives, not observed execution.';
    for (const call of chosen)
        rows.append(
            renderCallerGroup(call, snapshot, model, fn, gate, side, id, inspect, gates, setSelectedCase, draw),
        );
    if (browse && matches.length > 6) appendCasePagination(paging, page, matches.length, previous, nextPage);
}
function renderCallerGroup(
    call: CallBinding,
    snapshot: DecisionData['base'],
    model: DecisionData,
    fn: FlowFunction,
    gate: Gate,
    side: 'base' | 'head',
    id: string,
    inspect: Inspect,
    gates: Delta<Gate>[],
    setSelectedCase: (selectedCase: SelectedDecisionCase | undefined) => void,
    draw: Draw,
) {
    const group = el('article', 'caller-case-group');
    group.dataset.call = call.id;
    const caller = snapshot.functions[call.ownerId],
        head = el('div', 'caller-case-heading');
    head.append(
        button(caller?.name ?? call.ownerId, () => inspect({ kind: 'symbol', id: call.ownerId }), 'text-button'),
        el('span', 'filepath', call.location.file + ':' + call.location.line),
    );
    if (call.deferred) head.append(badge('Inside callback · timing unknown', 'unknown'));
    group.append(head);
    const alternatives = callCases(call, gate);
    for (const alternative of alternatives)
        renderCallerCase(
            group,
            call,
            alternative,
            caller,
            model,
            fn,
            gate,
            side,
            id,
            inspect,
            gates,
            setSelectedCase,
            draw,
        );
    group.append(
        button(
            'Inspect complete call expression',
            () =>
                inspect({
                    kind: 'decision-evidence',
                    id: call.ownerId,
                    label: 'Call expression',
                    [side === 'head' ? 'after' : 'before']: call.location,
                }),
            'text-button',
        ),
    );
    return group;
}
function renderCallerCase(
    group: HTMLElement,
    call: CallBinding,
    alternative: CaseAlternative,
    caller: FlowFunction | undefined,
    model: DecisionData,
    fn: FlowFunction,
    gate: Gate,
    side: 'base' | 'head',
    id: string,
    inspect: Inspect,
    gates: Delta<Gate>[],
    setSelectedCase: (selectedCase: SelectedDecisionCase | undefined) => void,
    draw: Draw,
) {
    const values = bindCall(fn, call, alternative.overrides),
        verdict = evaluateGate(gate, values);
    const row = el('div', 'caller-case-row');
    row.dataset.result = verdict.result;
    const choice = button(
        alternative.label,
        () => {
            setSelectedCase({ call, overrides: alternative.overrides, label: alternative.label });
            const y = choice.getBoundingClientRect().top;
            draw(false);
            requestAnimationFrame(() => {
                const dy = choice.getBoundingClientRect().top - y;
                if (Math.abs(dy) > 1) {
                    const scroller = choice.closest('#inspection-body');
                    if (scroller) scroller.scrollTop += dy;
                    else window.scrollBy(0, dy);
                }
            });
        },
        'case-choice',
    );
    const bindings = el('div', 'case-bindings');
    const keys = [...new Set(gate.condition.refs.map((k) => Number(k.split('.')[0])))];
    for (const i of keys) {
        const p = fn.inputs.find((p) => p.position === i && !p.path.length),
            arg = alternative.overrides[i] ?? call.args[i];
        bindings.append(
            el('code', '', (p?.name ?? 'arg' + (i + 1)) + ' = ' + short(arg?.text ?? '(omitted → undefined)', 160)),
            el(
                'span',
                'small muted',
                'Bound: ' + displayValue(values[i] ?? { kind: 'unknown', reason: 'Missing binding' }),
            ),
        );
    }
    const outcome = el('div', 'case-outcome');
    outcome.append(
        badge(
            verdict.result === 'unknown' ? 'Unresolved' : (verdict.result === 'true' ? 'Truthy' : 'Falsy') + ' path',
            verdict.result === 'unknown' ? 'unknown' : 'modified',
        ),
    );
    outcome.append(
        el('span', 'small muted', verdict.result === 'unknown' ? verdict.explanation : 'if the decision is reached'),
    );
    const previousGate = gates.find((d) => d.after?.id === gate.id)?.before;
    const previousCalls = model.base.calls.filter(
        (x) => x.ownerId === call.ownerId && x.targetId === id && x.text.trim() === call.text.trim(),
    );
    if (
        side === 'head' &&
        model.base.functions[id] &&
        previousGate &&
        previousCalls.length === 1 &&
        !alternative.condition
    ) {
        const old = evaluateGate(previousGate, bindCall(model.base.functions[id]!, previousCalls[0]!));
        outcome.append(
            el(
                'span',
                'small',
                'Before: ' + (old.result === 'unknown' ? 'unresolved' : old.result === 'true' ? 'truthy' : 'falsy'),
            ),
        );
        row.dataset.beforeResult = old.result;
    }
    row.append(choice, bindings, outcome);
    group.append(row);
    if (alternative.condition && caller) appendUpstreamInputs(group, alternative, call, model, inspect);
}
function appendUpstreamInputs(
    group: HTMLElement,
    alternative: CaseAlternative,
    call: CallBinding,
    model: DecisionData,
    inspect: Inspect,
) {
    const incoming = alternative
        .condition!.refs.map((key) =>
            inputDeltas(model.base.functions[call.ownerId], model.head.functions[call.ownerId]).find(
                (d) => d.id === key,
            ),
        )
        .filter((value): value is Delta<Input> => !!value);
    if (incoming.length) {
        const links = el('div', 'upstream-inputs');
        links.append(el('span', 'small muted', 'Caller input: '));
        for (const input of incoming)
            links.append(
                button(
                    input.status +
                        ': ' +
                        (input.after ?? input.before!).name +
                        ((input.after ?? input.before!).optional ? '?' : ''),
                    () =>
                        inspect({
                            kind: 'decision-evidence',
                            id: call.ownerId,
                            label: 'Caller input',
                            before: input.before?.location,
                            after: input.after?.location,
                        }),
                    'text-button',
                ),
            );
        group.append(links);
    }
}
// @topic viewer-dom-inspection
export function renderCallerBridge(
    body: HTMLElement,
    model: DecisionData,
    id: string,
    side: 'base' | 'head',
    sourceCalls: CallBinding[],
    fn: FlowFunction,
    gate: Gate,
    inspect: Inspect,
    quickCallId: string | undefined,
    setQuickCallId: (id: string) => void,
    setSelectedCase: (selectedCase: SelectedDecisionCase | undefined) => void,
    redraw: Draw,
) {
    const current = sourceCalls.find((call) => call.id === quickCallId) ?? sourceCalls[0]!;
    setQuickCallId(current.id);
    const quick = el('section', 'caller-bridge'),
        title = el('div', 'bridge-title');
    title.append(
        el('span', 'eyebrow', 'CALLER → ARGUMENT'),
        chooser(
            sourceCalls.map((call) => [call.id, model[side].functions[call.ownerId]?.name ?? call.ownerId]),
            current.id,
            'Caller context for decision',
            (value) => {
                setQuickCallId(value);
                setSelectedCase(undefined);
                redraw(false);
                body.querySelector<HTMLSelectElement>('[aria-label="Caller context for decision"]')?.focus({
                    preventScroll: true,
                });
            },
        ),
    );
    title.append(
        button(
            'Call source',
            () =>
                inspect({
                    kind: 'decision-evidence',
                    id: current.ownerId,
                    label: 'Call expression',
                    [side === 'head' ? 'after' : 'before']: current.location,
                }),
            'text-button',
        ),
    );
    quick.append(title);
    const callerInputs = inputDeltas(model.base.functions[current.ownerId], model.head.functions[current.ownerId]),
        relevantCallerKeys = [...new Set(callCases(current, gate).flatMap((call) => call.condition?.refs ?? []))],
        upstream = el('div', 'upstream-inputs');
    appendCallerInputs(upstream, callerInputs, relevantCallerKeys, side, current.ownerId, inspect);
    if (upstream.childElementCount) quick.append(upstream);
    const forks = renderCallerForks(current, fn, gate, body, setSelectedCase, redraw);
    quick.append(
        forks,
        el(
            'p',
            'small muted',
            sourceCalls.length +
                '/' +
                callers(model[side], id).length +
                ' caller sites in this selector. Source alternatives, not executions; all sites are searchable below.',
        ),
    );
    body.append(quick);
}
