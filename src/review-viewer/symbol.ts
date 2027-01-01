// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { NodeDelta, EdgeDelta } from '../core/model';
import { moduleOf } from '../review/queries';
import { deltaMark, relationFamily } from '../review/project';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { diagram, type Card, type Link } from './diagram';
import type { Inspect } from './inspection';
import { memberships } from '../execution/queries';
// @topic viewer-dom-inspection
/** Types, class composition and member uses are first-class, not function-shaped empty screens. */
export function symbolOverview(data: ReviewViewsData, n: NodeDelta, inspect: Inspect): HTMLElement {
    const box = el('section', 'symbol-overview');
    box.dataset.symbolOverview = n.id;
    const map = new Map(data.review.nodes.map((n) => [n.id, n]));
    const direct = data.review.nodes.filter((c) => c.ownerId === n.id);
    const owned = new Set([n.id]);
    let changes = true;
    while (changes) {
        changes = false;
        for (const c of data.review.nodes)
            if (c.ownerId && owned.has(c.ownerId) && !owned.has(c.id)) {
                owned.add(c.id);
                changes = true;
            }
    }
    const incoming = data.review.edges.filter((e) => owned.has(e.target) && !owned.has(e.source));
    const outgoing = data.review.edges.filter((e) => owned.has(e.source) && !owned.has(e.target));
    const typeOnly = !!n.typeOnly || ['type', 'interface'].includes(n.kind);
    const title = el('div', 'symbol-title');
    title.append(el('h3', '', n.qualifiedName), badge(n.kind), badge(n.status, n.status));
    box.append(title);
    if (typeOnly) box.append(el('div', 'small muted', 'Type-only · not executed'));
    const members = el('div', 'symbol-members');
    if (direct.length) {
        members.append(el('div', 'small muted', `${direct.length} fields / members`));
        for (const c of direct.sort((a, b) => a.location.line - b.location.line)) {
            const uses = data.review.edges.filter((e) => e.target === c.id && !owned.has(e.source)).length;
            const row = button('', () => inspect({ kind: 'symbol', id: c.id }), 'symbol-member ' + c.status);
            row.dataset.member = c.id;
            row.append(el('span', 'member-name', `${deltaMark(c.status)} ${c.name}`));
            const content = el('span', 'member-contract');
            const txt = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
            if (c.before && c.after && c.before.signature !== c.after.signature) {
                content.append(
                    el('code', 'old-expression', '− ' + txt(c.before.signature)),
                    el('code', 'new-expression', '+ ' + txt(c.after.signature)),
                );
            } else content.append(el('code', '', txt(c.signature)));
            row.append(content, el('small', 'muted', `${uses} uses`));
            members.append(row);
        }
        box.append(members);
    }
    // Link groups include member consumers, but their endpoint source references remain separate.
    const group = new Map<string, EdgeDelta[]>();
    for (const e of incoming) {
        if (!group.has(e.source)) group.set(e.source, []);
        group.get(e.source)!.push(e);
    }
    const ordered = [...group].sort(
        (a, b) =>
            Number(map.get(a[0])?.kind === 'file') - Number(map.get(b[0])?.kind === 'file') ||
            Number(map.get(a[0])?.test) - Number(map.get(b[0])?.test) ||
            Number(a[1].every((e) => e.status === 'unchanged')) - Number(b[1].every((e) => e.status === 'unchanged')) ||
            a[0].localeCompare(b[0]),
    );
    const host = el('div', 'diagram-host symbol-relations');
    host.id = 'symbol-graph-' + Math.random().toString(36).slice(2);
    box.append(host);
    const cards: Card[] = [
        {
            id: n.id,
            title: n.name,
            detail: moduleOf(n.file, data),
            footer: typeOnly ? 'type-only contract' : n.kind,
            selected: true,
            status: n.status,
            action: () =>
                inspect({ kind: 'decision-evidence', id: n.id, label: 'Declaration source', fullDeclaration: true }),
        },
    ];
    const links: Link[] = [];
    for (const [id, edges] of ordered.slice(0, 4)) {
        const consumer = map.get(id);
        if (!consumer) continue;
        cards.push({
            id,
            title: consumer.qualifiedName,
            detail: consumer.file,
            footer: [...new Set(edges.map((e) => e.kind))].join(' / '),
            status: consumer.status,
            action: () => inspect({ kind: 'symbol', id }),
        });
        links.push({
            id: edges[0]!.id,
            source: id,
            target: n.id,
            label: `${edges.length} ${edges.every((e) => relationFamily(e.kind) === 'type') ? 'type uses' : 'uses'}`,
            changed: edges.some((e) => e.status !== 'unchanged'),
            action: () => inspect({ kind: 'edge', id: edges[0]!.id }),
        });
    }
    requestAnimationFrame(() => {
        if (host.isConnected) void diagram(host, cards, links, 'Consumers of declaration and its members', 'star');
    });
    appendSymbolConsumers(box, data, map, ordered, inspect);
    appendSymbolDependencies(box, outgoing, map, inspect);
    box.append(
        button(
            'Declaration source',
            () => inspect({ kind: 'decision-evidence', id: n.id, label: 'Declaration source', fullDeclaration: true }),
            'text-button',
        ),
        button('Containing file', () => inspect({ kind: 'file', path: n.file }), 'text-button'),
    );
    return box;
}

function appendSymbolConsumers(
    box: HTMLElement,
    data: ReviewViewsData,
    map: Map<string, NodeDelta>,
    ordered: [string, EdgeDelta[]][],
    inspect: Inspect,
): void {
    const list = el('section', 'symbol-consumers');
    list.append(el('h4', '', `Consumers (${ordered.length})`));
    let limit = 8;
    const rows = el('div'),
        more = button(
            'Show more consumers',
            () => {
                limit += 16;
                draw();
            },
            'text-button',
        );
    function draw() {
        rows.replaceChildren();
        for (const [id, edges] of ordered.slice(0, limit)) {
            const consumer = map.get(id)!;
            const row = el('div', 'symbol-consumer-row');
            row.append(
                button(consumer.qualifiedName, () => inspect({ kind: 'symbol', id }), 'consumer-name'),
                el('span', 'filepath', consumer.file),
            );
            const kinds = [...new Set(edges.map((e) => e.kind))];
            const b = button(
                kinds.join(' / ') + ` · ${edges.length} relationships`,
                () => inspect({ kind: 'edge', id: edges[0]!.id }),
                'text-button',
            );
            row.append(b);
            if (data.execution) {
                const ms = memberships(data.execution, id);
                for (const m of ms) {
                    const c = m.context;
                    if (c)
                        row.append(
                            button(
                                c.kind === 'node-main' ? c.label + ' · Node' : c.label,
                                () => inspect({ kind: 'execution', id }),
                                'runtime-mini',
                            ),
                        );
                }
            }
            if (edges.length > 1) {
                const d = el('details');
                d.append(el('summary', 'small', `${edges.length} endpoints`));
                for (const e of edges)
                    d.append(
                        button(
                            `${e.kind}: ${map.get(e.target)?.qualifiedName ?? e.target}`,
                            () => inspect({ kind: 'edge', id: e.id }),
                            'text-button',
                        ),
                    );
                row.append(d);
            }
            rows.append(row);
        }
        more.hidden = limit >= ordered.length;
    }
    draw();
    list.append(rows, more);
    if (!ordered.length)
        list.append(el('p', 'small muted', 'No indexed consumers. Unresolved or uncaptured consumers may exist.'));
    box.append(list);
}

function appendSymbolDependencies(
    box: HTMLElement,
    outgoing: EdgeDelta[],
    map: Map<string, NodeDelta>,
    inspect: Inspect,
): void {
    if (outgoing.length) {
        const d = el('details', 'symbol-dependencies'),
            list = el('div');
        d.append(el('summary', '', `Dependencies (${outgoing.length})`), list);
        let shown = 40;
        const more = button(
            'Show more dependencies',
            () => {
                shown += 40;
                render();
            },
            'text-button',
        );
        function render() {
            list.replaceChildren();
            for (const e of outgoing.slice(0, shown))
                list.append(
                    button(
                        `${e.kind}: ${map.get(e.target)?.qualifiedName ?? e.target}`,
                        () => inspect({ kind: 'edge', id: e.id }),
                        'file-button',
                    ),
                );
            more.hidden = shown >= outgoing.length;
        }
        render();
        d.append(more);
        box.append(d);
    }
}
