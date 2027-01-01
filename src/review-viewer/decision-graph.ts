// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { Delta, FlowFunction, Gate, Input, Operation, Value } from '../decision/model';
import { selectedCallers } from '../decision/compare';
import { bindCall, displayValue, evaluate, evaluateGate } from '../decision/evaluate';
import { element as el, button, badge } from '../atlas-viewer/dom';
import {
    appendDecisionChangeNote,
    appendPriorConditions,
    appendSelectionNote,
    decisionOperationCard,
    short,
    type DecisionRevision,
} from './decision-controls';
import { renderCallerBridge, renderDecisionCases, type SelectedDecisionCase } from './decision-cases';
import type { Inspect } from './inspection';

type Draw = (rebuildCases?: boolean) => void;
type InputCard = (input: Delta<Input>, values?: Value[]) => HTMLElement | undefined;
type OperationCard = (operation: Operation, side: 'base' | 'head') => HTMLElement;

// @topic viewer-dom-inspection
export function createDecisionGraphRenderer(
    data: ReviewViewsData,
    id: string,
    inspect: Inspect,
    a: FlowFunction | undefined,
    b: FlowFunction | undefined,
    inputs: Delta<Input>[],
    gates: Delta<Gate>[],
    ops: Delta<Operation>[],
    body: HTMLElement,
    controls: HTMLElement,
    cases: HTMLElement,
    selection: () => string,
    setSelection: (selection: string) => void,
    revision: () => DecisionRevision,
    quickCallId: () => string | undefined,
    setQuickCallId: (id: string) => void,
    selectedCase: () => SelectedDecisionCase | undefined,
    setSelectedCase: (selectedCase: SelectedDecisionCase | undefined) => void,
    beforeDraw: () => void,
    onMapMounted: (map: HTMLElement) => void,
): Draw {
    const redraw = (rebuildCases = true) =>
        drawDecisionGraph(
            data,
            id,
            inspect,
            a,
            b,
            inputs,
            gates,
            ops,
            body,
            controls,
            cases,
            selection(),
            setSelection,
            revision(),
            quickCallId(),
            setQuickCallId,
            selectedCase(),
            setSelectedCase,
            rebuildCases,
            beforeDraw,
            onMapMounted,
            redraw,
        );
    return redraw;
}
function drawDecisionGraph(
    data: ReviewViewsData,
    id: string,
    inspect: Inspect,
    a: FlowFunction | undefined,
    b: FlowFunction | undefined,
    inputs: Delta<Input>[],
    gates: Delta<Gate>[],
    ops: Delta<Operation>[],
    body: HTMLElement,
    controls: HTMLElement,
    cases: HTMLElement,
    selection: string,
    setSelection: (selection: string) => void,
    revision: DecisionRevision,
    quickCallId: string | undefined,
    setQuickCallId: (id: string) => void,
    selectedCase: SelectedDecisionCase | undefined,
    setSelectedCase: (selectedCase: SelectedDecisionCase | undefined) => void,
    rebuildCases: boolean,
    beforeDraw: () => void,
    onMapMounted: (map: HTMLElement) => void,
    redraw: Draw,
) {
    beforeDraw();
    body.replaceChildren();
    if (rebuildCases) cases.replaceChildren();
    const model = data.decisions!,
        d = gates.find((g) => g.id === selection)!,
        side = revision === 'base' ? 'base' : revision === 'head' ? 'head' : d.after ? 'head' : 'base',
        fn = side === 'head' ? b : a,
        gate = side === 'head' ? d.after : d.before;
    if (!gate || !fn) {
        body.append(
            el(
                'div',
                'decision-absent',
                'This decision block is absent ' +
                    (side === 'base' ? 'before' : 'after') +
                    '. Use Changes to compare it with the other snapshot.',
            ),
        );
        return;
    }
    const values = selectedCase ? bindCall(fn, selectedCase.call, selectedCase.overrides) : undefined,
        verdict = values ? evaluateGate(gate, values) : undefined;
    appendDecisionChangeNote(body, d, revision);
    appendPriorConditions(
        body,
        gate,
        fn,
        side,
        gates,
        controls,
        selection,
        setSelection,
        () => setSelectedCase(undefined),
        redraw,
    );
    const sourceCalls = selectedCallers(model[side], id, 6);
    if (sourceCalls.length)
        renderCallerBridge(
            body,
            model,
            id,
            side,
            sourceCalls,
            fn,
            gate,
            inspect,
            quickCallId,
            setQuickCallId,
            setSelectedCase,
            redraw,
        );
    const inputCard: InputCard = (input, boundValues) => renderInputCard(input, boundValues, revision, id, inspect);
    const operationCard: OperationCard = (operation, operationSide) =>
        decisionOperationCard(operation, operationSide, ops, gates, selection, a, b, data, id, inspect);
    const map = renderDecisionMap(d, gate, fn, side, verdict, inputs, values, id, inspect, inputCard, operationCard);
    body.append(map);
    onMapMounted(map);
    appendSelectionNote(body, selectedCase?.label, () => setSelectedCase(undefined), redraw);
    body.append(
        el(
            'p',
            'selection-rule',
            'Branch selection is computed only for supported expressions, assuming this point is reached. It is not an execution trace or proof of app behavior. Calls can throw; callbacks and external effects are not executed.',
        ),
    );
    if (rebuildCases) renderDecisionCases(cases, fn, gate, side, model, id, inspect, gates, setSelectedCase, redraw);
    body.append(renderDecisionComplement(fn, side, inputs, id, inspect, a, b, operationCard, inputCard));
}
function renderInputCard(
    d: Delta<Input>,
    values: Value[] | undefined,
    revision: DecisionRevision,
    id: string,
    inspect: Inspect,
) {
    const p = revision === 'base' ? d.before : (d.after ?? d.before);
    if (!p) return undefined;
    const c = button(
        '',
        () =>
            inspect({
                kind: 'decision-evidence',
                id,
                label: 'Input: ' + p.name,
                before: d.before?.location,
                after: d.after?.location,
            }),
        'decision-input',
    );
    c.dataset.inputKey = d.id;
    const tags = el('div', 'badges');
    tags.append(
        badge(p.origin === 'observed-property' ? 'observed read' : d.status, d.status),
        badge(p.path.length ? 'property' : 'argument ' + (p.position + 1)),
    );
    c.append(tags, el('strong', '', p.name + (p.optional ? '?' : '')), el('code', '', short(p.type, 90)));
    if (!d.before && p.origin !== 'observed-property') c.append(el('span', 'small muted', 'Not declared before'));
    if (p.defaultValue) c.append(el('span', 'small', 'Default: ' + p.defaultValue.text));
    else if (p.optional) c.append(el('span', 'small muted', 'No default initializer'));
    if (d.before?.defaultValue?.text !== d.after?.defaultValue?.text && d.before)
        c.append(el('span', 'small', 'Default before: ' + (d.before.defaultValue?.text ?? '(none)')));
    if (values) {
        const value = evaluate(
            {
                kind: 'input',
                parameter: p.position,
                path: p.path,
                refs: [p.key],
                location: p.location,
                text: p.name,
            },
            values,
        );
        c.append(el('span', 'bound-value', 'Selected caller → ' + displayValue(value)));
    } else c.append(el('span', 'bound-value unbound', 'Pick a caller path to bind this input'));
    return c;
}
function renderDecisionMap(
    d: Delta<Gate>,
    gate: Gate,
    fn: FlowFunction,
    side: 'base' | 'head',
    verdict: ReturnType<typeof evaluateGate> | undefined,
    inputs: Delta<Input>[],
    values: Value[] | undefined,
    id: string,
    inspect: Inspect,
    inputCard: InputCard,
    operationCard: OperationCard,
) {
    const map = el('div', 'decision-map');
    map.setAttribute('role', 'group');
    map.setAttribute('aria-label', 'Input, condition and branch-operation diagram');
    if (verdict) map.dataset.result = verdict.result;
    const input = el('div', 'decision-inputs');
    input.dataset.block = 'inputs';
    input.append(el('h4', '', 'Inputs to this decision'));
    const influencing = inputs.filter(
        (i) =>
            (gate.condition.refs.some((r) => r === i.id || r.startsWith(i.id + '.')) &&
                !(i.after ?? i.before!).path.length) ||
            gate.condition.refs.includes(i.id),
    );
    for (const delta of influencing) {
        const card = inputCard(delta, values);
        if (card) input.append(card);
    }
    if (!influencing.length)
        input.append(
            el(
                'p',
                'small',
                'No direct parameter binding identified. Inspect the condition for local, state or dynamic inputs.',
            ),
        );
    const condition = el('div', 'decision-condition');
    condition.dataset.block = 'gate';
    condition.append(
        badge(gate.purpose === 'value' ? 'Selects a value' : 'Controls operations'),
        button(
            gate.condition.text,
            () =>
                inspect({
                    kind: 'decision-evidence',
                    id,
                    label: 'Condition',
                    before: d.before?.location,
                    after: d.after?.location,
                }),
            'condition-source',
        ),
    );
    condition.append(el('div', 'small muted', 'Both paths remain visible'));
    condition.append(
        badge(
            !verdict
                ? 'Choose a caller path above'
                : verdict.result === 'unknown'
                  ? 'Unresolved for this caller'
                  : 'Condition → ' + verdict.result,
            verdict?.result === 'unknown' ? 'unknown' : 'modified',
        ),
    );
    const branches = el('div', 'decision-branches');
    for (const arm of ['true', 'false'] as const)
        branches.append(renderBranch(fn, gate, side, arm, verdict, operationCard));
    map.append(input, condition, branches);
    return map;
}
function renderBranch(
    fn: FlowFunction,
    gate: Gate,
    side: 'base' | 'head',
    arm: 'true' | 'false',
    verdict: ReturnType<typeof evaluateGate> | undefined,
    operationCard: OperationCard,
) {
    const branch = el('section', 'decision-branch' + (verdict?.result === arm ? ' selected' : ''));
    branch.dataset.block = arm;
    const contained = fn.operations.filter((operation) =>
        operation.guards.some((ref) => ref.id === gate.id && ref.arm === arm),
    );
    branch.append(el('h4', '', (arm === 'true' ? 'Truthy' : 'Falsy') + ' path'));
    if (!contained.length)
        branch.append(
            el(
                'p',
                'branch-empty',
                gate.purpose === 'value'
                    ? 'No expanded operation for this value branch.'
                    : 'No explicit block here. Continue normally; other behavior is not declared unchanged.',
            ),
        );
    const show = contained.slice(0, 6);
    for (const operation of show) branch.append(operationCard(operation, side));
    if (contained.length > show.length) {
        const more = el('details');
        more.append(el('summary', '', contained.length - show.length + ' more scoped operations'));
        for (const operation of contained.slice(show.length)) more.append(operationCard(operation, side));
        branch.append(more);
    }
    if (contained.some((operation) => operation.guards.length > gate.parents.length + 1))
        branch.append(el('p', 'small muted', 'Some blocks have further nested conditions; inspect their source.'));
    return branch;
}
function renderDecisionComplement(
    fn: FlowFunction,
    side: 'base' | 'head',
    inputs: Delta<Input>[],
    id: string,
    inspect: Inspect,
    a: FlowFunction | undefined,
    b: FlowFunction | undefined,
    operationCard: OperationCard,
    inputCard: InputCard,
) {
    const other = el('details', 'decision-complement');
    other.append(
        el(
            'summary',
            '',
            'Outside this slice · all ' +
                fn.inputs.length +
                ' input entries, ' +
                fn.gates.length +
                ' decisions, ' +
                fn.operations.length +
                ' operation blocks',
        ),
    );
    const inps = el('div', 'input-inventory');
    for (const delta of inputs) {
        const card = inputCard(delta);
        if (card) inps.append(card);
    }
    other.append(inps);
    for (const operation of fn.operations) other.append(operationCard(operation, side));
    for (const limit of fn.limits) other.append(el('p', 'warning small', limit));
    other.append(
        button(
            'Full declaration and line changes',
            () =>
                inspect({
                    kind: 'decision-evidence',
                    id,
                    label: 'Full declaration',
                    before: a?.location,
                    after: b?.location,
                    fullDeclaration: true,
                }),
            'text-button',
        ),
    );
    return other;
}
