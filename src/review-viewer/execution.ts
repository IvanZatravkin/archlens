import type { ReviewViewsData } from '../review/model';
import type { ExecutionContext, RuntimeEvent } from '../execution/model';
import { memberships, evidencePath, runtimeDeltas, changedPlacements, type RuntimeDelta } from '../execution/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { evidenceSnippet } from './source';
import type { Inspect } from './inspection';

const kindName = (c: ExecutionContext) =>
    c.kind === 'browser-main'
        ? 'Main'
        : c.kind === 'node-main'
          ? 'Node main'
          : c.kind === 'node-worker'
            ? 'Node worker'
            : c.kind === 'shared-worker'
              ? 'Shared worker'
              : c.kind === 'dedicated-worker'
                ? 'Worker'
                : 'Unclassified';
const contextName = (c?: ExecutionContext) =>
    c
        ? c.label.startsWith(kindName(c) + ' ·')
            ? c.label
            : kindName(c) + (c.kind.endsWith('main') && ['Main', 'Node main'].includes(c.label) ? '' : ' · ' + c.label)
        : 'Unknown context';
const mark = (status: string) => (status === 'added' ? '+ ' : status === 'removed' ? '− ' : '');
const moveName = (m?: string) =>
    m === 'transfer-request'
        ? 'Transfer requested'
        : m === 'shared-memory-reference'
          ? 'Shared buffer reference'
          : m === 'structured-clone-request'
            ? 'Structured clone requested'
            : 'Movement unresolved';
function details(title: string, body: HTMLElement, open = false) {
    const d = el('details', 'runtime-disclosure');
    d.open = open;
    d.append(el('summary', '', title), body);
    return d;
}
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
function contextPaths(data: ReviewViewsData, id: string, context: ExecutionContext, inspect: Inspect): HTMLElement {
    const block = el('section', 'runtime-paths');
    const a = evidencePath(data.execution!.base, context.id, id),
        b = evidencePath(data.execution!.head, context.id, id);
    const sig = (x: typeof a) => x.map((r) => [r.procedureId, r.via, r.trigger].join(':')).join('|');
    // Equal source paths are shown once, but each source link retains its revision.
    const pairs: Array<['base' | 'head', typeof a, string]> =
        a.length && b.length && sig(a) === sig(b)
            ? [['head', b, 'Retained path · after source']]
            : [
                  ['base', a, 'Before'],
                  ['head', b, 'After'],
              ];
    for (const [side, rs, title] of pairs) {
        const lane = el('section', 'runtime-path');
        lane.dataset.revision = side;
        lane.append(el('h4', '', title));
        if (!rs.length) {
            lane.append(el('p', 'small muted', 'No captured path to this declaration on this side.'));
            block.append(lane);
            continue;
        }
        const snap = data.execution![side],
            list = el('ol', 'runtime-steps');
        rs.forEach((r, i) => {
            const p = snap.procedures.find((p) => p.id === r.procedureId),
                li = el('li', 'runtime-step');
            const source = button(
                p?.name ?? r.procedureId,
                () =>
                    inspect({
                        kind: 'decision-evidence',
                        id: p?.symbolId ?? id,
                        label: `${kindName(context)} · ${r.via} evidence`,
                        ...(side === 'head' ? { after: r.location } : { before: r.location }),
                    }),
                'text-button',
            );
            li.append(
                el('span', 'runtime-step-index', String(i + 1)),
                source,
                el('span', 'small muted', r.trigger || r.via),
            );
            if (r.policy) li.append(badge('Configured contract', 'unknown'));
            list.append(li);
        });
        lane.append(
            list,
            el(
                'p',
                'small muted',
                'One shortest captured source path; branch feasibility and delivery are not proven.',
            ),
        );
        block.append(lane);
    }
    const bs = [
        ...data
            .execution!.head.bindings.filter((b) => b.targetId === id && b.contextId === context.id)
            .map((b) => ({ ...b, side: 'head' as const })),
        ...data
            .execution!.base.bindings.filter((b) => b.targetId === id && b.contextId === context.id)
            .map((b) => ({ ...b, side: 'base' as const })),
    ];
    if (bs.length) {
        const rows = el('div', 'runtime-bindings');
        rows.append(
            el(
                'p',
                'small muted',
                'Argument expressions are local source provenance. Names such as state or replica are not ownership proofs.',
            ),
        );
        let shown = 12;
        const body = el('div'),
            more = button(
                'Show more bindings',
                () => {
                    shown += 24;
                    draw();
                },
                'text-button',
            );
        const draw = () => {
            body.replaceChildren();
            for (const b of bs.slice(0, shown)) {
                const row = button(
                    '',
                    () =>
                        inspect({
                            kind: 'decision-evidence',
                            id,
                            label: 'Local argument origin',
                            ...(b.side === 'head' ? { after: b.location } : { before: b.location }),
                        }),
                    'runtime-binding',
                );
                row.append(
                    badge(b.side === 'head' ? 'After' : 'Before'),
                    el('strong', '', b.parameter),
                    el('code', '', b.argument),
                );
                body.append(row);
            }
            more.hidden = shown >= bs.length;
        };
        draw();
        rows.append(body, more);
        block.append(details(`Local argument origins (${bs.length} across both revisions)`, rows));
    }
    return block;
}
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
    if (selected) {
        if (!ms.length)
            box.append(
                el(
                    'p',
                    'warning',
                    'No execution path was established for this declaration. This does not mean it is unused or safe; check entries and analysis gaps below.',
                ),
            );
        for (const m of ms) {
            const row = el('article', 'runtime-membership ' + m.status);
            row.dataset.runtimeContext = m.context.id;
            row.append(
                el('strong', '', mark(m.status) + contextName(m.context)),
                badge(m.status === 'unchanged' ? 'Retained context' : m.status + ' context', m.status),
                el('div', 'small muted', m.context.mode + ' · ' + m.context.entrySource),
            );
            row.append(contextPaths(data, id, m.context, inspect));
            box.append(row);
        }
    } else {
        const rows = el('div', 'runtime-contexts');
        for (const c of contexts.values()) {
            const b = el('div', 'runtime-context-card');
            b.append(
                el('strong', '', contextName(c)),
                el('code', '', c.entryFile),
                el('span', 'small muted', c.mode + ' · ' + c.entrySource),
            );
            rows.append(b);
        }
        box.append(rows);
        const changed = changedPlacements(ex),
            body = el('div');
        let count = 20;
        const list = el('div'),
            more = button(
                'More placement changes',
                () => {
                    count += 40;
                    draw();
                },
                'text-button',
            );
        const draw = () => {
            list.replaceChildren();
            for (const p of changed.slice(0, count)) {
                const n = data.review.nodes.find((n) => n.id === p.symbolId);
                const b = button('', () => inspect({ kind: 'execution', id: p.symbolId }), 'runtime-placement');
                b.append(
                    el('strong', '', n?.qualifiedName ?? p.symbolId),
                    badge(n?.status === 'unchanged' ? 'Source unchanged' : (n?.status ?? 'Source identity')),
                    el(
                        'span',
                        '',
                        p.memberships
                            .filter((m) => m.status !== 'unchanged')
                            .map((m) => mark(m.status) + contextName(m.context))
                            .join(' · '),
                    ),
                );
                list.append(b);
            }
            more.hidden = count >= changed.length;
        };
        draw();
        body.append(list, more);
        box.append(details(`Execution placement changes (${changed.length}) · includes unchanged code`, body, true));
    }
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
    const gapBox = el('div');
    for (const side of ['base', 'head'] as const) {
        const snap = ex[side];
        const section = el('section');
        section.append(el('h4', '', side === 'base' ? 'Before' : 'After'));
        section.append(
            el(
                'p',
                'small muted',
                `${snap.contexts.length} context families · ${snap.reachable.length} captured reachability facts · ${snap.converged ? 'fixed point reached' : 'propagation stopped at limit'}. Not a complete runtime graph.`,
            ),
        );
        for (const g of snap.gaps) {
            const row = el('div', 'runtime-gap');
            row.append(badge(g.code, 'unknown'), el('span', '', g.detail));
            if (g.location) {
                const l = g.location;
                row.append(
                    button(
                        `${l.file}:${l.line}`,
                        () =>
                            inspect({
                                kind: 'decision-evidence',
                                id: g.procedureId ?? id,
                                label: g.code,
                                ...(side === 'head' ? { after: l } : { before: l }),
                            }),
                        'text-button',
                    ),
                );
            }
            section.append(row);
        }
        gapBox.append(section);
    }
    const gaps = ex.base.gaps.length + ex.head.gaps.length;
    box.append(details(`Analysis gaps (${gaps} across both revisions)`, gapBox, !contexts.size));
    const help = el('div');
    help.append(
        el(
            'p',
            '',
            'Declare real entry points in a trusted local JSON config and pass --config to the review CLI. A callable symbol is an explicit possible-entry assertion, not automatically detected invocation.',
        ),
        el(
            'pre',
            '',
            JSON.stringify(
                { execution: { entries: [{ file: 'src/main.ts', kind: 'browser-main', mode: 'app' }] } },
                null,
                2,
            ),
        ),
        el(
            'p',
            'small muted',
            'Standard literal Worker URL constructions, direct ports, local call chains and selected callback contracts are supported. Arbitrary framework routing, virtual dispatch, exceptions, synchronization correctness and authoritative/replica ownership are not proven.',
        ),
    );
    box.append(details('Entry configuration & interpretation', help, !contexts.size));
    return box;
}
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
