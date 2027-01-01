// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import { memberships } from '../execution/queries';
import { element as el, button } from '../atlas-viewer/dom';
import type { Inspect } from './inspection';
import { contextName, mark, renderExecutionContexts, renderExecutionContextNotes } from './execution-contexts';
import { renderExecutionRoutes } from './execution-routes';
export { executionRouteInspection } from './execution-routes';
// @topic viewer-dom-inspection
/** A compact addition beside the signature, never a replacement for the branch delta. */
export function executionStrip(data: ReviewViewsData, id: string, inspect: Inspect): HTMLElement | undefined {
    if (!data.execution) return undefined;
    const ms = memberships(data.execution, id),
        strip = el('div', 'runtime-strip');
    strip.id = 'execution-context';
    if (ms.length) {
        for (const m of ms.slice(0, 4)) {
            const btn = button(
                mark(m.status) + contextName(m.context),
                () => inspect({ kind: 'execution', id }),
                'runtime-context-button ' + m.status,
            );
            btn.setAttribute('aria-label', 'Inspect execution context');
            btn.dataset.contextId = m.context.id;
            btn.title = m.context.mode + ' · ' + m.context.entrySource;
            strip.append(btn);
        }
        if (ms.length > 4)
            strip.append(
                button(
                    `+${ms.length - 4} contexts`,
                    () => inspect({ kind: 'execution', id }),
                    'runtime-context-button',
                ),
            );
    } else {
        const btn = button(
            'Execution not established',
            () => inspect({ kind: 'execution', id }),
            'runtime-context-button',
        );
        btn.setAttribute('aria-label', 'Inspect execution context');
        strip.append(btn);
    }
    const n = data.review.nodes.find((n) => n.id === id);
    const caption =
        ms.some((m) => m.status !== 'unchanged') && n?.status === 'unchanged'
            ? 'Source unchanged · execution changed'
            : ms.length
              ? 'Possible contexts · inspect paths'
              : 'Set entries / inspect gaps';
    strip.append(el('span', 'small muted', caption));
    return strip;
}
// @topic viewer-dom-inspection
export function executionInspection(data: ReviewViewsData, id: string, inspect: Inspect): HTMLElement {
    const box = el('section', 'execution-inspection'),
        ex = data.execution;
    if (!ex) {
        box.append(el('p', 'warning', 'This report predates execution analysis. Regenerate it with the current CLI.'));
        return box;
    }
    const selected = id !== '*',
        ms = selected ? memberships(ex, id) : [],
        contexts = new Map([...ex.base.contexts, ...ex.head.contexts].map((c) => [c.id, c]));
    const selectedContexts = new Set(ms.map((m) => m.context.id));
    box.append(el('h3', '', selected ? 'Where this can execute' : 'Execution & communication changes'));
    box.append(
        el(
            'p',
            'runtime-boundary',
            'Static possible reachability, not a trace. Entries and callback contracts may be configured. Worker cards represent creation-site families, not a measured thread count.',
        ),
    );
    renderExecutionContexts(box, data, id, inspect, selected, ms, contexts);
    renderExecutionRoutes(box, data, inspect, selected, selectedContexts);
    renderExecutionContextNotes(box, data, id, inspect, contexts);
    return box;
}
