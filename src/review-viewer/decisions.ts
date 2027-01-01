// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import { gateDeltas, gateScore, inputDeltas, operationDeltas } from '../decision/compare';
import { element as el } from '../atlas-viewer/dom';
import { callerDisclosure, chooser, decisionHeading, type DecisionRevision } from './decision-controls';
import { createDecisionGraphRenderer } from './decision-graph';
import type { SelectedDecisionCase } from './decision-cases';
import type { Inspect } from './inspection';
const NS = 'http://www.w3.org/2000/svg';
function connect(map: HTMLElement) {
    const svg = document.createElementNS(NS, 'svg');
    svg.classList.add('decision-wires');
    svg.setAttribute('aria-hidden', 'true');
    map.prepend(svg);
    const draw = () => {
        if (!map.isConnected) return;
        const r = map.getBoundingClientRect();
        if (!r.width) return;
        svg.setAttribute('viewBox', '0 0 ' + r.width + ' ' + r.height);
        svg.replaceChildren();
        const vertical = r.width < 820;
        for (const [from, to] of [
            ['inputs', 'gate'],
            ['gate', 'true'],
            ['gate', 'false'],
        ]) {
            const a = map.querySelector<HTMLElement>('[data-block="' + from + '"]')?.getBoundingClientRect(),
                b = map.querySelector<HTMLElement>('[data-block="' + to + '"]')?.getBoundingClientRect();
            if (!a || !b) continue;
            const x1 = (vertical ? a.left + a.width / 2 : a.right) - r.left,
                y1 = (vertical ? a.bottom : a.top + a.height / 2) - r.top;
            const x2 = (vertical ? b.left + b.width / 2 : b.left) - r.left,
                y2 = (vertical ? b.top : b.top + b.height / 2) - r.top;
            const middle = vertical ? (y1 + y2) / 2 : (x1 + x2) / 2;
            const p = document.createElementNS(NS, 'path');
            p.setAttribute(
                'd',
                vertical
                    ? 'M' + x1 + ',' + y1 + ' V' + middle + ' H' + x2 + ' V' + y2
                    : 'M' + x1 + ',' + y1 + ' H' + middle + ' V' + y2 + ' H' + x2,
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
                    ? 'M' + (x2 - 4) + ',' + (y2 - 7) + ' L' + x2 + ',' + y2 + ' L' + (x2 + 4) + ',' + (y2 - 7)
                    : 'M' + (x2 - 7) + ',' + (y2 - 4) + ' L' + x2 + ',' + y2 + ' L' + (x2 - 7) + ',' + (y2 + 4),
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
// @topic viewer-dom-inspection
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
        revision: DecisionRevision = 'compare';
    let quickCallId: string | undefined;
    let selectedCase: SelectedDecisionCase | undefined;
    const intro = decisionHeading(inputs, gates),
        controls = el('div', 'decision-controls'),
        body = el('div'),
        cases = el('section', 'decision-cases');
    const draw = createDecisionGraphRenderer(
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
        () => selection,
        (value) => {
            selection = value;
        },
        () => revision,
        () => quickCallId,
        (value) => {
            quickCallId = value;
        },
        () => selectedCase,
        (value) => {
            selectedCase = value;
        },
        () => cleanupMap?.(),
        (map) => {
            cleanupMap = connect(map);
        },
    );
    controls.append(
        chooser(
            gates.map((g) => [
                g.id,
                (g.status === 'unchanged' ? '·' : g.status === 'removed' ? '−' : '+') +
                    ' ' +
                    (g.after ?? g.before!).condition.text,
            ]),
            selection,
            'Decision to inspect',
            (value) => {
                selection = value;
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
            (value) => {
                revision = value as DecisionRevision;
                selectedCase = undefined;
                draw();
            },
        ),
    );
    const allCallersDisclosure = callerDisclosure(model, id, cases);
    outer.append(intro, controls, body, allCallersDisclosure);
    draw();
    return outer;
}
