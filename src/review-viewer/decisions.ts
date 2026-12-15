import type { ReviewViewsData } from '../review/model';
import type { Location } from '../core/model';
import type { CallBinding, Delta, FlowFunction, Gate, Input, Operation, Value } from '../decision/model';
import { gateDeltas, gateScore, inputDeltas, operationDeltas, callers, selectedCallers } from '../decision/compare';
import { bindCall, callCases, evaluateGate, displayValue, evaluate } from '../decision/evaluate';
import { element as el, button, badge } from '../atlas-viewer/dom';
import type { Inspect } from './inspection';
const NS = 'http://www.w3.org/2000/svg';
function chooser(items: [string, string][], value: string, label: string, changed: (v: string) => void) {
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
function short(text: string, max = 100) {
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
/** An explicit, question-shaped flow layout, not a whole-function CFG shrunk to fit. */
function connect(map: HTMLElement) {
    const svg = document.createElementNS(NS, 'svg');
    svg.classList.add('decision-wires');
    svg.setAttribute('aria-hidden', 'true');
    map.prepend(svg);
    const draw = () => {
        if (!map.isConnected) return;
        const r = map.getBoundingClientRect();
        if (!r.width) return;
        svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
        svg.replaceChildren();
        const vertical = r.width < 820;
        for (const [from, to] of [
            ['inputs', 'gate'],
            ['gate', 'true'],
            ['gate', 'false'],
        ]) {
            const a = map.querySelector<HTMLElement>(`[data-block="${from}"]`)?.getBoundingClientRect(),
                b = map.querySelector<HTMLElement>(`[data-block="${to}"]`)?.getBoundingClientRect();
            if (!a || !b) continue;
            const x1 = (vertical ? a.left + a.width / 2 : a.right) - r.left,
                y1 = (vertical ? a.bottom : a.top + a.height / 2) - r.top;
            const x2 = (vertical ? b.left + b.width / 2 : b.left) - r.left,
                y2 = (vertical ? b.top : b.top + b.height / 2) - r.top;
            const middle = vertical ? (y1 + y2) / 2 : (x1 + x2) / 2;
            const p = document.createElementNS(NS, 'path');
            p.setAttribute(
                'd',
                vertical ? `M${x1},${y1} V${middle} H${x2} V${y2}` : `M${x1},${y1} H${middle} V${y2} H${x2}`,
            );
            p.classList.add('decision-wire');
            p.dataset.from = from;
            p.dataset.to = to;
            const result = map.dataset.result;
            if (result && (to === result || to === 'gate')) p.classList.add('chosen');
            svg.append(p);
            const tip = document.createElementNS(NS, 'path');
            tip.setAttribute(
                'd',
                vertical
                    ? `M${x2 - 4},${y2 - 7} L${x2},${y2} L${x2 + 4},${y2 - 7}`
                    : `M${x2 - 7},${y2 - 4} L${x2},${y2} L${x2 - 7},${y2 + 4}`,
            );
            tip.classList.add('decision-wire');
            svg.append(tip);
        }
    };
    const ro = new ResizeObserver(draw);
    ro.observe(map);
    requestAnimationFrame(draw);
    // Same mounted DOM is retained by 0.3.1 navigation; a resize redraws paths, never moves nodes.
    map.addEventListener('decision-highlight', draw);
    return () => ro.disconnect();
}
export function decisionPanel(data: ReviewViewsData, id: string, inspect: Inspect): HTMLElement | undefined {
    const model = data.decisions;
    if (!model) return;
    const a = model.base.functions[id],
        b = model.head.functions[id];
    if (!a && !b) return;
    const inputs = inputDeltas(a, b),
        gates = gateDeltas(a, b).sort((x, y) => gateScore(y, inputs) - gateScore(x, inputs)),
        ops = operationDeltas(a, b);
    if (!gates.length) return;
    const outer = el('section', 'decision-review');
    outer.dataset.decisionFunction = id;
    let cleanupMap: (() => void) | undefined;
    let selection = gates[0]!.id,
        revision: 'compare' | 'base' | 'head' = 'compare';
    let quickCallId: string | undefined;
    let selectedCase:
        | { call: CallBinding; overrides: Record<number, import('../decision/model').Expression>; label: string }
        | undefined;
    const intro = el('div', 'decision-heading'),
        controls = el('div', 'decision-controls'),
        body = el('div'),
        cases = el('section', 'decision-cases');
    intro.append(el('div', 'eyebrow', 'DECISION CHANGES'), el('h3', '', 'Inputs → decisions → operations'));
    const changed = gates.filter((g) => g.status !== 'unchanged').length;
    intro.append(
        el(
            'p',
            'muted small',
            `${changed}/${gates.length} decision blocks changed · ${inputs.filter((i) => i.status !== 'unchanged' && (i.after ?? i.before!).origin !== 'observed-property').length} input contract changes. Generated from syntax and resolved calls; no authored explanation.`,
        ),
    );
    controls.append(
        chooser(
            gates.map((g) => [
                g.id,
                `${g.status === 'unchanged' ? '·' : g.status === 'removed' ? '−' : '+'} ${(g.after ?? g.before!).condition.text}`,
            ]),
            selection,
            'Decision to inspect',
            (v) => {
                selection = v;
                selectedCase = undefined;
                draw();
            },
        ),
        chooser(
            [
                ['compare', 'Changes'],
                ['base', 'Before'],
                ['head', 'After'],
            ],
            revision,
            'Decision revision',
            (v) => {
                revision = v as typeof revision;
                selectedCase = undefined;
                draw();
            },
        ),
    );
    const allCallersDisclosure = el('details', 'decision-all-callers');
    allCallersDisclosure.append(
        el(
            'summary',
            '',
            `All captured caller sites (${callers(model.head, id).length} after / ${callers(model.base, id).length} before) · search, compare and inspect`,
        ),
        cases,
    );
    outer.append(intro, controls, body, allCallersDisclosure);
    function evidence(title: string, before?: Location, after?: Location) {
        inspect({ kind: 'decision-evidence', id, label: title, before, after });
    }
    function inputCard(d: Delta<Input>, values?: Value[]) {
        const p = revision === 'base' ? d.before : (d.after ?? d.before);
        if (!p) return undefined;
        const c = button(
            '',
            () => evidence(`Input: ${p.name}`, d.before?.location, d.after?.location),
            'decision-input',
        );
        c.dataset.inputKey = d.id;
        const tags = el('div', 'badges');
        tags.append(
            badge(p.origin === 'observed-property' ? 'observed read' : d.status, d.status),
            badge(p.path.length ? 'property' : `argument ${p.position + 1}`),
        );
        c.append(tags, el('strong', '', p.name + (p.optional ? '?' : '')), el('code', '', short(p.type, 90)));
        if (!d.before && p.origin !== 'observed-property') c.append(el('span', 'small muted', 'Not declared before'));
        if (p.defaultValue) c.append(el('span', 'small', 'Default: ' + p.defaultValue.text));
        else if (p.optional) c.append(el('span', 'small muted', 'No default initializer'));
        if (d.before?.defaultValue?.text !== d.after?.defaultValue?.text && d.before)
            c.append(el('span', 'small', `Default before: ${d.before.defaultValue?.text ?? '(none)'}`));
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
    function opCard(o: Operation, side: 'base' | 'head') {
        const d = ops.find((d) => (side === 'head' ? d.after?.id : d.before?.id) === o.id);
        const box = el('article', 'decision-operation');
        box.dataset.operation = o.id;
        box.append(badge(d?.status ?? 'unchanged', d?.status), badge(o.kind));
        box.append(
            button(
                o.label,
                () => evidence('Operation: ' + o.label, d?.before?.location, d?.after?.location),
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
                    `Also requires: ${unit?.gates.find((g) => g.id === r.id)?.condition.text} → ${r.arm}`,
                ),
            );
        if (o.guards.some((r) => r.id === fg?.id && r.origin === 'continuation'))
            box.append(el('span', 'small muted', 'Normal continuation after earlier exit'));
        if (o.callbacks.length)
            box.append(el('div', 'deferred-note', `${o.callbacks.length} callback body · execution not inferred`));
        if (o.writtenSymbolId) {
            const users = [
                ...new Set(
                    data.review.edges
                        .filter((e) => e.target === o.writtenSymbolId && e.source !== id)
                        .map((e) => e.source),
                ),
            ];
            for (const user of users.slice(0, 2))
                box.append(
                    button(
                        'Field also referenced by ' +
                            (data.review.nodes.find((n) => n.id === user)?.qualifiedName ?? user),
                        () => inspect({ kind: 'symbol', id: user }),
                        'text-button',
                    ),
                );
            if (users.length > 2)
                box.append(
                    button(
                        `All ${users.length} field references`,
                        () => inspect({ kind: 'uses', id: o.writtenSymbolId!, mode: 'all' }),
                        'text-button',
                    ),
                );
        }
        return box;
    }
    function draw(rebuildCases = true) {
        cleanupMap?.();
        body.replaceChildren();
        if (rebuildCases) cases.replaceChildren();
        const d = gates.find((g) => g.id === selection)!,
            side = revision === 'base' ? 'base' : revision === 'head' ? 'head' : d.after ? 'head' : 'base',
            fn = side === 'head' ? b : a,
            gate = side === 'head' ? d.after : d.before;
        if (!gate || !fn) {
            body.append(
                el(
                    'div',
                    'decision-absent',
                    `This decision block is absent ${side === 'base' ? 'before' : 'after'}. Use Changes to compare it with the other snapshot.`,
                ),
            );
            return;
        }
        const values = selectedCase ? bindCall(fn, selectedCase.call, selectedCase.overrides) : undefined;
        const verdict = values ? evaluateGate(gate, values) : undefined;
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
                            ? `Before: ${d.before.condition.text}`
                            : d.status === 'modified'
                              ? 'Condition retained; body or enclosing guards changed'
                              : 'Unchanged decision shown as context',
                ),
            );
        body.append(note);
        if (gate.parents.length) {
            const p = el('div', 'prior-conditions');
            p.append(el('span', 'muted small', 'Additional enclosing / earlier-exit conditions: '));
            for (const ref of gate.parents) {
                const parent = fn.gates.find((g) => g.id === ref.id);
                if (parent)
                    p.append(
                        button(
                            `${parent.condition.text} → ${ref.arm}`,
                            () => {
                                selection =
                                    gates.find((g) => (side === 'head' ? g.after : g.before)?.id === parent.id)?.id ??
                                    selection;
                                controls.querySelector('select')!.value = selection;
                                selectedCase = undefined;
                                draw();
                            },
                            'text-button',
                        ),
                    );
            }
            body.append(p);
        }
        const sourceCalls = selectedCallers(model![side], id, 6);
        if (sourceCalls.length) {
            const quick = el('section', 'caller-bridge');
            const current = sourceCalls.find((c) => c.id === quickCallId) ?? sourceCalls[0]!;
            quickCallId = current.id;
            const title = el('div', 'bridge-title');
            title.append(
                el('span', 'eyebrow', 'CALLER → ARGUMENT'),
                chooser(
                    sourceCalls.map((c) => [c.id, model![side].functions[c.ownerId]?.name ?? c.ownerId]),
                    current.id,
                    'Caller context for decision',
                    (v) => {
                        quickCallId = v;
                        selectedCase = undefined;
                        draw(false);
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
            const callerInputs = inputDeltas(
                model!.base.functions[current.ownerId],
                model!.head.functions[current.ownerId],
            );
            const relevantCallerKeys = [...new Set(callCases(current, gate).flatMap((c) => c.condition?.refs ?? []))];
            const upstream = el('div', 'upstream-inputs');
            for (const key of relevantCallerKeys) {
                const delta = callerInputs.find((i) => i.id === key);
                if (!delta) continue;
                const input = side === 'head' ? delta.after : delta.before;
                if (!input) continue;
                const label =
                    input.origin === 'observed-property'
                        ? 'Observed caller property read'
                        : `${delta.status} caller input`;
                upstream.append(
                    button(
                        `${label}: ${input.name}${input.optional ? '?' : ''}`,
                        () =>
                            inspect({
                                kind: 'decision-evidence',
                                id: current.ownerId,
                                label: 'Caller input',
                                before: delta.before?.location,
                                after: delta.after?.location,
                            }),
                        'text-button',
                    ),
                );
            }
            if (upstream.childElementCount) quick.append(upstream);
            const forks = el('div', 'caller-forks');
            for (const alternative of callCases(current, gate)) {
                const vals = bindCall(fn, current, alternative.overrides),
                    outcome = evaluateGate(gate, vals);
                const btn = button(
                    '',
                    () => {
                        selectedCase = { call: current, overrides: alternative.overrides, label: alternative.label };
                        draw(false);
                        body.querySelector<HTMLButtonElement>(`[data-case="${alternative.id}"]`)?.focus({
                            preventScroll: true,
                        });
                    },
                    'caller-fork',
                );
                btn.dataset.case = alternative.id;
                btn.dataset.result = outcome.result;
                if (alternative.condition) {
                    btn.append(el('code', '', alternative.condition.text + ' → ' + alternative.arm));
                    const param = fn.inputs.find((i) => i.position === alternative.argument && !i.path.length);
                    btn.append(
                        el(
                            'span',
                            'small',
                            `${param?.name ?? 'argument'} = ${displayValue(vals[alternative.argument!]!)}`,
                        ),
                    );
                } else {
                    btn.append(el('span', 'small', 'Recorded call · omitted inputs use their defaults'));
                    for (const idx of [...new Set(gate.condition.refs.map((k) => Number(k.split('.')[0])))]) {
                        const param = fn.inputs.find((i) => i.position === idx && !i.path.length);
                        btn.append(
                            el(
                                'code',
                                '',
                                `${param?.name ?? 'argument'} = ${displayValue(vals[idx] ?? { kind: 'unknown', reason: '' })}`,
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
                forks.append(btn);
            }
            quick.append(
                forks,
                el(
                    'p',
                    'small muted',
                    `${sourceCalls.length}/${callers(model![side], id).length} caller sites in this selector. Source alternatives, not executions; all sites are searchable below.`,
                ),
            );
            body.append(quick);
        }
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
        for (const d of influencing) {
            const c = inputCard(d, values);
            if (c) input.append(c);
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
                () => evidence('Condition', d.before?.location, d.after?.location),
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
                      : `Condition → ${verdict.result}`,
                verdict?.result === 'unknown' ? 'unknown' : 'modified',
            ),
        );
        const branches = el('div', 'decision-branches');
        for (const arm of ['true', 'false'] as const) {
            const branch = el('section', 'decision-branch' + (verdict?.result === arm ? ' selected' : ''));
            branch.dataset.block = arm;
            const contained = fn.operations.filter((o) => o.guards.some((r) => r.id === gate.id && r.arm === arm));
            branch.append(el('h4', '', `${arm === 'true' ? 'Truthy' : 'Falsy'} path`));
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
            for (const o of show) branch.append(opCard(o, side));
            if (contained.length > show.length) {
                const more = el('details');
                more.append(el('summary', '', `${contained.length - show.length} more scoped operations`));
                for (const o of contained.slice(show.length)) more.append(opCard(o, side));
                branch.append(more);
            }
            if (contained.some((o) => o.guards.length > gate.parents.length + 1))
                branch.append(
                    el('p', 'small muted', 'Some blocks have further nested conditions; inspect their source.'),
                );
            branches.append(branch);
        }
        map.append(input, condition, branches);
        body.append(map);
        cleanupMap = connect(map);
        const selectionNote = el('div', 'case-selection');
        selectionNote.append(
            el(
                'strong',
                '',
                selectedCase
                    ? `Selected source alternative: ${selectedCase.label}`
                    : 'No path selected · both outcomes remain visible',
            ),
        );
        if (selectedCase)
            selectionNote.append(
                button(
                    'Clear highlight',
                    () => {
                        selectedCase = undefined;
                        draw(false);
                    },
                    'text-button',
                ),
            );
        body.append(selectionNote);
        body.append(
            el(
                'p',
                'selection-rule',
                'Branch selection is computed only for supported expressions, assuming this point is reached. It is not an execution trace or proof of app behavior. Calls can throw; callbacks and external effects are not executed.',
            ),
        );
        if (rebuildCases) renderCases(fn, gate, side);
        const other = el('details', 'decision-complement');
        other.append(
            el(
                'summary',
                '',
                `Outside this slice · all ${fn.inputs.length} input entries, ${fn.gates.length} decisions, ${fn.operations.length} operation blocks`,
            ),
        );
        const inps = el('div', 'input-inventory');
        for (const d of inputs) {
            const c = inputCard(d);
            if (c) inps.append(c);
        }
        other.append(inps);
        for (const o of fn.operations) other.append(opCard(o, side));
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
        body.append(other);
    }
    function renderCases(fn: FlowFunction, gate: Gate, side: 'base' | 'head') {
        const snapshot = model![side],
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
        const search = el('input');
        search.type = 'search';
        search.placeholder = 'Caller, path or argument';
        search.setAttribute('aria-label', 'Find decision caller');
        search.oninput = () => {
            query = search.value;
            page = 0;
            browse = true;
            update();
        };
        tools.append(
            search,
            button('Browse all call sites', () => {
                browse = true;
                page = 0;
                update();
            }),
        );
        cases.append(tools, count, rows, paging);
        function update() {
            rows.replaceChildren();
            paging.replaceChildren();
            const matches = all.filter((c) =>
                `${snapshot.functions[c.ownerId]?.name} ${c.location.file} ${c.text}`
                    .toLowerCase()
                    .includes(query.toLowerCase()),
            );
            const chosen = browse ? matches.slice(page * 6, page * 6 + 6) : selectedCallers(snapshot, id, 6);
            count.textContent = `${chosen.length} / ${matches.length} call sites shown (${all.length} total in this captured revision). ${browse ? 'Complete searchable set, six per page.' : 'Source conditionals first, then module variety and source order; no safe/unaffected classification.'} Each source conditional is shown as alternatives, not observed execution.`;
            for (const call of chosen) {
                const group = el('article', 'caller-case-group');
                group.dataset.call = call.id;
                const caller = snapshot.functions[call.ownerId],
                    head = el('div', 'caller-case-heading');
                head.append(
                    button(
                        caller?.name ?? call.ownerId,
                        () => inspect({ kind: 'symbol', id: call.ownerId }),
                        'text-button',
                    ),
                    el('span', 'filepath', `${call.location.file}:${call.location.line}`),
                );
                if (call.deferred) head.append(badge('Inside callback · timing unknown', 'unknown'));
                group.append(head);
                const alternatives = callCases(call, gate);
                for (const c of alternatives) {
                    const values = bindCall(fn, call, c.overrides),
                        v = evaluateGate(gate, values);
                    const row = el('div', 'caller-case-row');
                    row.dataset.result = v.result;
                    const choice = button(
                        c.label,
                        () => {
                            selectedCase = { call, overrides: c.overrides, label: c.label };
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
                            arg = c.overrides[i] ?? call.args[i];
                        bindings.append(
                            el(
                                'code',
                                '',
                                `${p?.name ?? 'arg' + (i + 1)} = ${short(arg?.text ?? '(omitted → undefined)', 160)}`,
                            ),
                        );
                        bindings.append(
                            el(
                                'span',
                                'small muted',
                                `Bound: ${displayValue(values[i] ?? { kind: 'unknown', reason: 'Missing binding' })}`,
                            ),
                        );
                    }
                    const outcome = el('div', 'case-outcome');
                    outcome.append(
                        badge(
                            v.result === 'unknown' ? 'Unresolved' : `${v.result === 'true' ? 'Truthy' : 'Falsy'} path`,
                            v.result === 'unknown' ? 'unknown' : 'modified',
                        ),
                    );
                    outcome.append(
                        el(
                            'span',
                            'small muted',
                            v.result === 'unknown' ? v.explanation : 'if the decision is reached',
                        ),
                    );
                    const previousGate = gates.find((d) => d.after?.id === gate.id)?.before;
                    const previousCalls = model!.base.calls.filter(
                        (x) => x.ownerId === call.ownerId && x.targetId === id && x.text.trim() === call.text.trim(),
                    );
                    if (side === 'head' && a && previousGate && previousCalls.length === 1 && !c.condition) {
                        const old = evaluateGate(previousGate, bindCall(a, previousCalls[0]!));
                        outcome.append(
                            el(
                                'span',
                                'small',
                                `Before: ${old.result === 'unknown' ? 'unresolved' : old.result === 'true' ? 'truthy' : 'falsy'}`,
                            ),
                        );
                        row.dataset.beforeResult = old.result;
                    }
                    row.append(choice, bindings, outcome);
                    group.append(row);
                    if (c.condition && caller) {
                        const incoming = c.condition.refs
                            .map((k) =>
                                inputDeltas(
                                    model!.base.functions[call.ownerId],
                                    model!.head.functions[call.ownerId],
                                ).find((d) => d.id === k),
                            )
                            .filter((x): x is Delta<Input> => !!x);
                        if (incoming.length) {
                            const links = el('div', 'upstream-inputs');
                            links.append(el('span', 'small muted', 'Caller input: '));
                            for (const i of incoming)
                                links.append(
                                    button(
                                        `${i.status}: ${(i.after ?? i.before!).name}${(i.after ?? i.before!).optional ? '?' : ''}`,
                                        () =>
                                            inspect({
                                                kind: 'decision-evidence',
                                                id: call.ownerId,
                                                label: 'Caller input',
                                                before: i.before?.location,
                                                after: i.after?.location,
                                            }),
                                        'text-button',
                                    ),
                                );
                            group.append(links);
                        }
                    }
                }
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
                rows.append(group);
            }
            if (browse && matches.length > 6) {
                const prev = button('Previous call sites', () => {
                    page--;
                    update();
                });
                prev.disabled = page === 0;
                const next = button('Next call sites', () => {
                    page++;
                    update();
                });
                next.disabled = (page + 1) * 6 >= matches.length;
                paging.append(prev, el('span', '', `${page + 1} / ${Math.ceil(matches.length / 6)}`), next);
            }
        }
        update();
    }
    draw();
    return outer;
}
