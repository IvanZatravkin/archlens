import { renderDeltaFlow } from './delta-flow';
import type { ReviewViewsData } from '../review/model';
import type { Delta, Gate } from '../decision/model';
import type { Location } from '../core/model';
import { flowComparison, reviewGates } from '../decision/presentation';
import { callers, selectedCallers, inputDeltas } from '../decision/compare';
import { bindCall, callCases, evaluateGate } from '../decision/evaluate';
import { element as el, button } from '../atlas-viewer/dom';
import type { Inspect } from './inspection';
import { decisionPanel } from './decisions';
import { memberships } from '../execution/queries';
export function flowReview(data: ReviewViewsData, id: string, inspect: Inspect): HTMLElement | undefined {
    const decisions = data.decisions;
    if (!decisions) return;
    const a = decisions.base.functions[id],
        b = decisions.head.functions[id];
    const gates = reviewGates(a, b);
    if (!gates.length) {
        if (!a && !b) return;
        const box = el('section', 'flow-review');
        box.append(el('h3', '', 'Operation changes'), renderDeltaFlow(a, b, id, inspect));
        return box;
    }
    const outer = el('section', 'flow-review');
    outer.dataset.flowFunction = id;
    let selected = gates[0]!.id;
    const main = el('div', 'flow-current'),
        chooser = el('details', 'flow-other-decisions'),
        advanced = el('details', 'flow-advanced');
    chooser.append(el('summary', '', `Other decisions (${Math.max(0, gates.length - 1)})`));
    const list = el('div', 'flow-choice-list');
    chooser.append(list);
    chooser.hidden = gates.length <= 1;
    for (const g of gates) {
        const btn = button(
            `${g.status}: ${(g.after ?? g.before!).condition.text}`,
            () => {
                selected = g.id;
                draw();
            },
            'text-button',
        );
        btn.dataset.gateChoice = g.id;
        list.append(btn);
    }
    advanced.append(
        el(
            'summary',
            '',
            `Argument bindings · ${callers(decisions.head, id).length} after / ${callers(decisions.base, id).length} before`,
        ),
    );
    const advancedBody = el('div');
    advanced.append(advancedBody);
    advanced.addEventListener('toggle', () => {
        if (advanced.open && !advancedBody.childElementCount) {
            const panel = decisionPanel(data, id, inspect);
            if (panel) {
                advancedBody.append(panel);
                const disclosure = panel.querySelector<HTMLDetailsElement>('.decision-all-callers');
                if (disclosure) disclosure.open = true;
            }
        }
    });
    outer.append(main, chooser, advanced);
    function source(label: string, before?: Location, after?: Location) {
        inspect({
            kind: 'decision-evidence',
            id,
            label,
            before,
            after,
        });
    }
    function draw() {
        main.querySelectorAll('.delta-flow').forEach((n) => n.dispatchEvent(new Event('archlens-dispose')));
        main.replaceChildren();
        const cmp = flowComparison(a, b, selected)!;
        list.querySelectorAll<HTMLElement>('[data-gate-choice]').forEach((e) =>
            e.setAttribute('aria-pressed', String(e.dataset.gateChoice === selected)),
        );
        const heading = el('div', 'flow-title');
        heading.append(
            el(
                'h3',
                '',
                (cmp.delta.after ?? cmp.delta.before!).purpose === 'value'
                    ? 'Value-selection change'
                    : 'Control-flow change',
            ),
        );
        const label =
            cmp.delta.status === 'added'
                ? 'New branch'
                : cmp.delta.status === 'removed'
                  ? 'Removed branch'
                  : cmp.delta.status === 'modified'
                    ? 'Modified branch'
                    : 'Same branch · compare inputs';
        heading.append(el('span', `flow-status ${cmp.delta.status}`, label));
        main.append(heading);
        const region = (cmp.delta.after ?? cmp.delta.before!).region;
        if (region.length)
            main.append(
                el(
                    'p',
                    'flow-region-note',
                    `Inside ${region.join(' / ')} · exception/region entry routes not expanded`,
                ),
            );
        if ((cmp.delta.after ?? cmp.delta.before!).purpose === 'value')
            main.append(el('p', 'flow-region-note', 'Branches select a value. They do not gate the enclosing call.'));
        const row = renderDeltaFlow(a, b, id, inspect, selected);
        row.classList.add('flow-comparison');
        main.append(row);
        const context = el('div', 'flow-context');
        if (cmp.sharedContext)
            context.append(
                button(
                    `${cmp.sharedContext} unchanged operation${cmp.sharedContext === 1 ? '' : 's'}`,
                    () => source('Surrounding control-flow context', a?.location, b?.location),
                    'text-button',
                ),
            );
        const parents = [...(cmp.delta.after?.parents ?? cmp.delta.before?.parents ?? [])];
        if (parents.length) {
            const p = el('details', 'flow-prerequisites');
            p.append(
                el(
                    'summary',
                    '',
                    `${parents.length} enclosing / earlier-exit condition${parents.length > 1 ? 's' : ''} also apply`,
                ),
            );
            for (const ref of parents) {
                const fn = cmp.delta.after ? b : a,
                    g = fn?.gates.find((x) => x.id === ref.id);
                if (g) p.append(el('code', '', `${g.condition.text} → ${ref.arm}`));
            }
            context.append(p);
        }
        main.append(context);
        const bridge = callerBridge(cmp.delta);
        if (bridge) main.append(bridge);
        const limitations = el('details', 'flow-limits');
        limitations.append(el('summary', '', 'Static flow · limits'));
        limitations.append(
            el(
                'p',
                'small',
                'Arrows describe local normal control flow, if reached. They do not prove execution or application behavior. Calls may throw. Callback bodies are not expanded into immediate operations; invocation timing is not inferred.',
            ),
        );
        for (const text of cmp.limits) limitations.append(el('p', 'small', text));
        main.append(limitations);
    }
    function callerBridge(delta: Delta<Gate>): HTMLElement | undefined {
        const side = delta.after ? 'head' : 'base',
            fn = side === 'head' ? b : a,
            gate = delta.after ?? delta.before!;
        if (!fn) return;
        const all = callers(decisions![side], id),
            sample = selectedCallers(decisions![side], id, 3);
        if (!sample.length) return;
        const wrap = el('section', 'flow-caller-bridge');
        const header = el('div', 'caller-heading');
        header.append(
            el('h4', '', `Callers (${all.length})`),
            button('All callers', () => inspect({ kind: 'uses', id, mode: 'calls' }), 'text-button'),
        );
        wrap.append(header);
        for (const c of sample) {
            const caller = decisions![side].functions[c.ownerId];
            const row = el('article', 'caller-example');
            row.dataset.callerId = c.id;
            const displayName = caller?.name && !caller.name.includes('#file') ? caller.name : c.location.file;
            const name = button(
                `${displayName}:${c.location.line}`,
                () =>
                    inspect({
                        kind: 'decision-evidence',
                        id: c.ownerId,
                        label: 'Call expression',
                        [side === 'head' ? 'after' : 'before']: c.location,
                    }),
                'flow-caller-name',
            );
            row.append(name);
            if (data.execution) {
                const contexts = memberships(data.execution, c.ownerId).filter((m) =>
                    side === 'head' ? m.after : m.before,
                );
                if (contexts.length)
                    row.append(
                        el(
                            'span',
                            'caller-context',
                            contexts
                                .map((m) => (m.context.kind.endsWith('main') ? 'Main' : m.context.label))
                                .join(' · '),
                        ),
                    );
            }
            // Familiar source notation, not binding shorthand or an authored explanation.
            const code = button(
                '',
                () =>
                    inspect({
                        kind: 'decision-evidence',
                        id: c.ownerId,
                        label: 'Call expression',
                        [side === 'head' ? 'after' : 'before']: c.location,
                    }),
                'caller-code',
            );
            code.append(el('code', '', c.text));
            row.append(code);
            const alternatives = callCases(c, gate);
            const keys = [...new Set(alternatives.flatMap((x) => x.condition?.refs ?? []))];
            for (const key of keys) {
                const d = inputDeltas(decisions!.base.functions[c.ownerId], decisions!.head.functions[c.ownerId]).find(
                    (d) => d.id === key,
                );
                if (d) {
                    const i = d.after ?? d.before!;
                    row.append(
                        el(
                            'div',
                            'flow-upstream',
                            `${d.status === 'added' ? '+ ' : ''}${i.name}${i.optional ? '?' : ''}: ${i.type}`,
                        ),
                    );
                }
            }
            for (const alt of alternatives) {
                const vals = bindCall(fn, c, alt.overrides),
                    outcome = evaluateGate(gate, vals);
                const result = el('div', 'flow-binding');
                result.dataset.outcome = outcome.result;
                if (alt.condition) result.append(el('code', 'caller-choice', `${alt.condition.text} is ${alt.arm}`));
                result.append(
                    el(
                        'span',
                        'path-result',
                        outcome.result === 'unknown'
                            ? 'Path unresolved'
                            : outcome.result === 'true'
                              ? 'Enters branch'
                              : 'Skips branch',
                    ),
                );
                const old = decisions!.base.calls.filter(
                    (o) => o.ownerId === c.ownerId && o.targetId === id && o.text.trim() === c.text.trim(),
                );
                if (side === 'head' && a && delta.before && old.length === 1 && !alt.condition) {
                    const before = evaluateGate(delta.before, bindCall(a, old[0]!));
                    result.dataset.beforeOutcome = before.result;
                    if (before.result !== outcome.result)
                        result.append(
                            el('span', 'caller-default-change', `Before: ${before.result} → after: ${outcome.result}`),
                        );
                }
                row.append(result);
            }
            wrap.append(row);
        }
        const count = el('div', 'flow-sample-note', `${sample.length} of ${all.length} captured sites · static paths`);
        const help = el('details', 'caller-selection-help');
        help.append(
            el('summary', '', 'Selection rule'),
            el(
                'p',
                'small',
                'Conditional arguments first, then consumer modules and source order. These are source alternatives, not observed executions. All captured sites remain available.',
            ),
        );
        wrap.append(count, help);
        return wrap;
    }
    draw();
    return outer;
}
