// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { RuntimeEvent } from '../execution/model';
import { runtimeDeltas, type RuntimeDelta } from '../execution/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { evidenceSnippet } from './source';
import type { Inspect } from './inspection';
import { contextName, details, mark } from './execution-contexts';

const moveName = (m?: string) =>
    m === 'transfer-request'
        ? 'Transfer requested'
        : m === 'shared-memory-reference'
          ? 'Shared buffer reference'
          : m === 'structured-clone-request'
            ? 'Structured clone requested'
            : 'Movement unresolved';
function textSource(
    data: ReviewViewsData,
    s: 'base' | 'head',
    e: RuntimeEvent,
    inspect: Inspect,
    label: string,
): HTMLElement {
    const p = el('section', 'runtime-source');
    p.append(
        el('h4', '', label),
        el('div', 'filepath', `${e.location.file}:${e.location.line}`),
        evidenceSnippet(data, s, e.location),
    );
    p.append(button('Inspect full file', () => inspect({ kind: 'file', path: e.location.file }), 'text-button'));
    return p;
}
function routeCard(data: ReviewViewsData, d: RuntimeDelta, inspect: Inspect): HTMLElement {
    const ex = data.execution!,
        s = d.after ? 'head' : 'base',
        snap = ex[s],
        e = d.after ?? d.before!,
        link = d.afterLink ?? d.beforeLink;
    const from = snap.contexts.find((c) => c.id === e.contextId),
        to = snap.contexts.find((c) => c.id === (link?.targetContext ?? e.targetContextId));
    const card = el('article', 'runtime-route ' + d.status);
    card.dataset.runtimeRoute = d.id;
    card.dataset.kind = d.kind;
    card.append(badge(d.status, d.status));
    if (d.kind === 'message' && d.changes?.topology === 'retained' && d.status === 'modified') {
        card.append(
            el(
                'span',
                'small muted',
                ' Retained route · ' +
                    [
                        d.changes.send ? 'send source changed' : '',
                        d.changes.handler ? 'handler source changed' : '',
                        d.changes.movement ? 'data movement changed' : '',
                    ]
                        .filter(Boolean)
                        .join(' · '),
            ),
        );
    }
    const row = el('div', 'runtime-route-grid');
    const send = el('div', 'runtime-endpoint');
    send.append(
        el('strong', '', contextName(from)),
        el(
            'code',
            '',
            d.kind === 'spawn'
                ? 'create worker'
                : (snap.procedures.find((p) => p.id === e.procedureId)?.name ?? 'Sender'),
        ),
    );
    const bridge = button(
        d.kind === 'spawn' ? 'spawns →' : 'message ⇢',
        () => inspect({ kind: 'execution-route', id: d.id }),
        'runtime-bridge',
    );
    bridge.setAttribute('aria-label', d.kind === 'spawn' ? 'Inspect worker creation' : 'Inspect message and handler');
    const receive = el('div', 'runtime-endpoint');
    receive.append(el('strong', '', contextName(to)));
    if (link) {
        const r = snap.events.find((e) => e.id === link.receiveId);
        receive.append(el('code', '', snap.procedures.find((p) => p.id === r?.callbackId)?.name ?? 'Message handler'));
    } else receive.append(el('code', '', to?.entryFile ?? 'Entry not captured'));
    row.append(send, bridge, receive);
    card.append(row);
    card.append(
        el(
            'div',
            'small muted',
            d.kind === 'spawn'
                ? 'Creation topology · not the route for every message'
                : `${moveName(link?.movement)} · asynchronous, not a local call`,
        ),
    );
    card.append(el('code', 'runtime-payload', e.payload ?? e.text));
    card.append(
        button(
            d.kind === 'spawn' ? 'Creation source' : 'Send + receiving handler',
            () => inspect({ kind: 'execution-route', id: d.id }),
            'text-button',
        ),
    );
    return card;
}
// @topic viewer-dom-inspection
export function renderExecutionRoutes(
    box: HTMLElement,
    data: ReviewViewsData,
    inspect: Inspect,
    selected: boolean,
    selectedContexts: Set<string>,
): void {
    const ex = data.execution!;
    const deltas = runtimeDeltas(ex),
        relevant = deltas.filter(
            (d) =>
                !selected ||
                [d.before, d.after].some((e) => e && selectedContexts.has(e.contextId)) ||
                [d.beforeLink, d.afterLink].some(
                    (l) => l && (selectedContexts.has(l.sourceContext) || selectedContexts.has(l.targetContext)),
                ),
        );
    const channels = relevant.filter((d) => d.kind === 'message'),
        spawns = deltas.filter((d) => d.kind === 'spawn');
    const addRoutes = (title: string, rows: RuntimeDelta[], open: boolean) => {
        const panel = el('div'),
            list = el('div');
        let limit = 6;
        const sorted = [...rows].sort(
            (a, b) =>
                (a.status === 'unchanged' ? 1 : 0) - (b.status === 'unchanged' ? 1 : 0) || a.id.localeCompare(b.id),
        );
        const more = button(
            'Show more routes',
            () => {
                limit += 12;
                draw();
            },
            'text-button',
        );
        const draw = () => {
            list.replaceChildren(...sorted.slice(0, limit).map((d) => routeCard(data, d, inspect)));
            more.hidden = limit >= rows.length;
        };
        draw();
        panel.append(
            el(
                'p',
                'small muted',
                selected
                    ? 'Routes adjacent to a possible execution context; not every route is a dependency of the selected function.'
                    : 'Creation and data routes are different graphs. Only captured endpoint matches are shown.',
            ),
            list,
            more,
        );
        box.append(details(`${title} (${rows.length})`, panel, open));
    };
    addRoutes('Message routes', channels, channels.length > 0);
    addRoutes('Worker creation', spawns, !selected);
    const effects = relevant.filter((d) => !['spawn', 'message'].includes(d.kind)),
        changes = effects.filter((d) => d.status !== 'unchanged');
    const effectList = el('div');
    for (const d of effects) {
        const e = d.after ?? d.before!;
        effectList.append(
            button(
                `${mark(d.status)}${d.kind}: ${e.text}`,
                () => inspect({ kind: 'execution-route', id: d.id }),
                'runtime-effect ' + d.status,
            ),
        );
    }
    box.append(
        details(
            `Wait / scheduling / lifetime sites (${effects.length}; ${changes.length} additions or removals)`,
            effectList,
            changes.length > 0,
        ),
    );
    if (selected)
        box.append(
            button(
                'Inspect all execution contexts and routes',
                () => inspect({ kind: 'execution', id: '*' }),
                'text-button',
            ),
        );
}
// @topic viewer-dom-inspection
export function executionRouteInspection(data: ReviewViewsData, id: string, inspect: Inspect): HTMLElement {
    const box = el('section', 'execution-route-inspection'),
        ex = data.execution;
    const d = ex && runtimeDeltas(ex).find((d) => d.id === id);
    if (!d) {
        box.append(el('p', 'warning', 'Runtime evidence is not present.'));
        return box;
    }
    box.append(
        el('h3', '', `${d.kind === 'message' ? 'Message endpoints' : d.kind} · ${d.status}`),
        el(
            'p',
            'small muted',
            'Source-backed possible operation. This is not observed execution, ordering proof, or a guarantee of delivery.',
        ),
    );
    for (const side of ['base', 'head'] as const) {
        const snap = ex![side],
            e = side === 'base' ? d.before : d.after,
            link = side === 'base' ? d.beforeLink : d.afterLink;
        const part = el('section', 'runtime-revision');
        part.dataset.revision = side;
        part.append(el('h3', '', side === 'base' ? 'Before' : 'After'));
        if (!e) {
            part.append(el('p', 'muted', 'No matching operation on this side.'));
            box.append(part);
            continue;
        }
        const c = snap.contexts.find((c) => c.id === e.contextId);
        part.append(
            badge(contextName(c)),
            textSource(data, side, e, inspect, d.kind === 'message' ? 'Send source' : 'Operation source'),
        );
        if (link) {
            const r = snap.events.find((e) => e.id === link.receiveId)!,
                target = snap.contexts.find((c) => c.id === link.targetContext),
                handler = snap.procedures.find((p) => p.id === r.callbackId);
            part.append(el('div', 'runtime-crossing', `⇢ ${moveName(link.movement)} ⇢ ${contextName(target)}`));
            if (e.transfer?.length)
                part.append(
                    el(
                        'p',
                        '',
                        `Transfer list: ${e.transfer.join(', ')}. Requested, not observed; detachment and validity are not proven.`,
                    ),
                );
            part.append(textSource(data, side, r, inspect, 'Receiving handler registration'));
            if (handler) {
                const ev: RuntimeEvent = { ...r, location: handler.location };
                part.append(textSource(data, side, ev, inspect, 'Handler body · invoked by message delivery'));
            }
        } else if (e.targetContextId) {
            const target = snap.contexts.find((c) => c.id === e.targetContextId);
            part.append(el('p', '', `Target: ${contextName(target)} · ${target?.entryFile ?? 'unresolved'}`));
        }
        box.append(part);
    }
    return box;
}
