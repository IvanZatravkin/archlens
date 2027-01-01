// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { ExecutionContext } from '../execution/model';
import { memberships, evidencePath, changedPlacements } from '../execution/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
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
// @topic viewer-dom-inspection
export const contextName = (c?: ExecutionContext) =>
    c
        ? c.label.startsWith(kindName(c) + ' ·')
            ? c.label
            : kindName(c) + (c.kind.endsWith('main') && ['Main', 'Node main'].includes(c.label) ? '' : ' · ' + c.label)
        : 'Unknown context';
// @topic viewer-dom-inspection
export const mark = (status: string) => (status === 'added' ? '+ ' : status === 'removed' ? '− ' : '');
// @topic viewer-dom-inspection
export function details(title: string, body: HTMLElement, open = false) {
    const d = el('details', 'runtime-disclosure');
    d.open = open;
    d.append(el('summary', '', title), body);
    return d;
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
// @topic viewer-dom-inspection
export function renderExecutionContexts(
    box: HTMLElement,
    data: ReviewViewsData,
    id: string,
    inspect: Inspect,
    selected: boolean,
    ms: ReturnType<typeof memberships>,
    contexts: Map<string, ExecutionContext>,
): void {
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
        const changed = changedPlacements(data.execution!),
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
}
// @topic viewer-dom-inspection
export function renderExecutionContextNotes(
    box: HTMLElement,
    data: ReviewViewsData,
    id: string,
    inspect: Inspect,
    contexts: Map<string, ExecutionContext>,
): void {
    const ex = data.execution!;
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
}
