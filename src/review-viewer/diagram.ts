// @feature workspace-review-viewer

import { LayoutService } from '../atlas-viewer/layout';
import type { Projection, VisualNode, Bundle } from '../atlas/model';
import type { Status } from '../core/model';
import { element, button } from '../atlas-viewer/dom';
// @topic viewer-dom-inspection
export interface Card {
    id: string;
    title: string;
    detail: string;
    footer: string;
    status?: Status;
    selected?: boolean;
    action: () => void;
}
// @topic viewer-dom-inspection
export interface Link {
    id: string;
    source: string;
    target: string;
    label: string;
    changed?: boolean;
    action?: () => void;
}
const ns = 'http://www.w3.org/2000/svg';
function svg<K extends keyof SVGElementTagNameMap>(
    tag: K,
    attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
}
// @topic viewer-dom-inspection
export async function diagram(
    host: HTMLElement,
    cards: Card[],
    links: Link[],
    label: string,
    mode: 'general' | 'star' = 'general',
): Promise<void> {
    host.replaceChildren(element('p', 'muted', 'Arranging focused graph…'));
    if (!cards.length) {
        host.replaceChildren(element('p', 'muted', 'No indexed relationships in this scope.'));
        return;
    }
    const measuredWidth = host.getBoundingClientRect().width;
    const narrow = measuredWidth < 620;
    // Preserve a small, readable diagram, not an unbounded canvas scaled into a postage stamp.
    const width = narrow ? 254 : 248;
    const projection = diagramProjection(cards, links, narrow, width);
    // ELK's stock projection is a right-directed flat graph. For narrow screens use an equivalent
    // top-down geometric transform after layout, with cards kept upright and readable.
    const service = new LayoutService();
    try {
        const layout = await service.run(projection);
        const g = diagramSvg(host, label);
        // Keep coordinates literal. On small screens prefer a compact vertical linked-card view
        // generated from the same evidence, instead of shrinking this graph or requiring panning.
        if (narrow || measuredWidth / (layout.width + 18) < 0.8) {
            renderVertical(host, cards, links, label, true, mode);
            return;
        }
        for (const e of links) {
            const pts = layout.edges[e.id];
            if (!pts?.length) continue;
            const path = connectionPath(host, e, pts);
            g.append(path);
            if (e.action) {
                const hit = svg('path', {
                    d: path.getAttribute('d')!,
                    class: 'connection-hit',
                    tabindex: 0,
                    role: 'button',
                    'aria-label': e.label,
                });
                hit.addEventListener('click', e.action);
                hit.addEventListener('keydown', (ev) => {
                    if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault();
                        e.action!();
                    }
                });
                g.append(hit);
            }
            g.append(connectionLabel(e, pts));
        }
        for (const c of cards) {
            const r = layout.nodes[c.id];
            if (!r) continue;
            const group = graphCard(c, r);
            group.addEventListener('click', c.action);
            group.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    c.action();
                }
            });
            g.append(group);
        }
        const padding = 18;
        g.setAttribute('viewBox', `0 0 ${layout.width + padding} ${layout.height + padding}`);
        g.style.width = '100%';
        g.style.height = 'auto';
        g.style.display = 'block';
        g.style.maxHeight = '560px';
        g.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        host.replaceChildren(g);
        host.dataset.ready = 'true';
        bindContext(host, cards, links);
    } catch (error) {
        if (host.isConnected) {
            host.replaceChildren(
                element(
                    'p',
                    'warning',
                    'Layout unavailable. The same relationships remain in the linked cards below. ' + String(error),
                ),
            );
            renderVertical(host, cards, links, label, false, mode);
        }
    }
}
function diagramProjection(cards: Card[], links: Link[], narrow: boolean, width: number): Projection {
    const nodes: VisualNode[] = cards.map((c) => ({
        id: c.id,
        kind: 'file',
        label: c.title,
        detail: c.detail,
        status: c.status ?? 'unchanged',
        expanded: false,
        childIds: [],
        hidden: 0,
        internal: 0,
        width,
        height: 104,
    }));
    const bundles: Bundle[] = links.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        memberIds: [e.id],
        depth: { min: 0, max: 0 },
    }));
    return {
        nodes,
        roots: cards.map((c) => c.id),
        bundles,
        omittedEntities: 0,
        unrepresentedRelations: 0,
        layoutBundleIds: links.map((e) => e.id),
        key: JSON.stringify([cards.map((c) => [c.id, c.title]), links, narrow]),
    };
}
function diagramSvg(host: HTMLElement, label: string): SVGSVGElement {
    const g = svg('svg', { role: 'img', 'aria-label': label, class: 'focused-graph' });
    const title = svg('title');
    title.textContent = label;
    g.append(title);
    const defs = svg('defs'),
        marker = svg('marker', {
            id: 'arrow-' + host.id,
            viewBox: '0 0 10 10',
            refX: 9,
            refY: 5,
            markerWidth: 6,
            markerHeight: 6,
            orient: 'auto-start-reverse',
        }),
        tri = svg('path', { d: 'M0 0 L10 5 L0 10 Z', fill: 'currentColor' });
    marker.append(tri);
    defs.append(marker);
    g.append(defs);
    return g;
}
function connectionPath(host: HTMLElement, link: Link, points: { x: number; y: number }[]): SVGPathElement {
    return svg('path', {
        d: points.map((p, i) => (i ? 'L' : 'M') + p.x + ',' + p.y).join(' '),
        class: 'connection' + (link.changed ? ' changed' : ''),
        'marker-end': `url(#arrow-${host.id})`,
        'data-edge': link.id,
    });
}
function connectionLabel(link: Link, points: { x: number; y: number }[]): SVGTextElement {
    const segments = points
        .slice(1)
        .map((p, i) => ({ a: points[i]!, b: p }))
        .sort((a, b) => Math.hypot(b.a.x - b.b.x, b.a.y - b.b.y) - Math.hypot(a.a.x - a.b.x, a.a.y - a.b.y));
    const segment = segments[0];
    const middle = segment ? { x: (segment.a.x + segment.b.x) / 2, y: (segment.a.y + segment.b.y) / 2 } : points[0]!;
    const t = svg('text', {
        x: middle.x,
        y: middle.y - 9,
        class: 'edge-label',
        'text-anchor': 'middle',
    });
    t.textContent = link.label.replace(/ links$/, '');
    const tip = svg('title');
    tip.textContent = link.label;
    t.append(tip);
    return t;
}
function graphCard(card: Card, rect: { x: number; y: number; width: number; height: number }): SVGGElement {
    const group = svg('g', {
        class: 'graph-card ' + (card.status ?? 'unchanged') + (card.selected ? ' chosen' : ''),
        transform: `translate(${rect.x} ${rect.y})`,
        tabindex: 0,
        role: 'button',
        'aria-label': `${card.title}. ${card.detail}. ${card.footer}`,
        'data-card': card.id,
    });
    group.append(svg('rect', { width: rect.width, height: rect.height, rx: 10 }));
    const lines = [card.title, card.detail, card.footer];
    lines.forEach((text, i) => {
        const t = svg('text', { x: 14, y: 26 + i * 28, class: i === 0 ? 'card-title' : 'card-detail' });
        t.textContent = text.length > 34 ? text.slice(0, 31) + '…' : text;
        const tip = svg('title');
        tip.textContent = text;
        t.append(tip);
        group.append(t);
    });
    return group;
}
function renderVertical(
    host: HTMLElement,
    cards: Card[],
    links: Link[],
    label: string,
    clear = true,
    mode: 'general' | 'star' = 'general',
) {
    const box = element('div', 'vertical-graph');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', label);
    box.dataset.graph = 'compact';
    const selected = mode === 'star' ? cards.find((c) => c.selected) : undefined;
    const before = selected
        ? cards.filter((c) => c !== selected && links.some((l) => l.source === c.id && l.target === selected.id))
        : cards;
    const after = selected ? cards.filter((c) => c !== selected && !before.includes(c)) : [];
    const card = (c: Card) => {
        const b = button('', c.action, 'linked-card ' + (c.status ?? 'unchanged') + (c.selected ? ' chosen' : ''));
        b.dataset.card = c.id;
        b.append(
            element('strong', '', c.title),
            element('span', 'muted', c.detail),
            element('span', 'small', c.footer),
        );
        return b;
    };
    const rail = (count: number, down = true) => {
        const line = svg('svg', {
            viewBox: '0 0 100 22',
            preserveAspectRatio: 'none',
            class: 'branch-rail',
            'aria-hidden': 'true',
        });
        const xs = Array.from({ length: count }, (_, i) => ((i + 0.5) * 100) / count);
        const d = down
            ? xs.map((x) => `M${x} 0 V9 H50`).join(' ') + ` M50 9 V20 M47 16 L50 21 L53 16`
            : `M50 0 V9 ` + xs.map((x) => `M50 9 H${x} V20 M${x - 3} 16 L${x} 21 L${x + 3} 16`).join(' ');
        line.append(
            svg('path', {
                d,
                fill: 'none',
                'stroke-width': 1,
                'vector-effect': 'non-scaling-stroke',
            }),
        );
        return line;
    };
    if (selected) {
        if (before.length) {
            box.append(element('div', 'small muted', 'Consumer modules'));
            const row = element('div', 'graph-branches');
            before.forEach((c) => row.append(card(c)));
            box.append(row, rail(before.length));
        }
        box.append(card(selected));
        if (after.length) {
            box.append(rail(after.length, false));
            const row = element('div', 'graph-branches');
            after.forEach((c) => row.append(card(c)));
            box.append(row, element('div', 'small muted', 'Direct dependency modules'));
        }
    } else {
        const row = element('div', 'graph-members');
        cards.forEach((c) => row.append(card(c)));
        box.append(row);
        for (const e of links) {
            const b = button(
                `${cards.find((c) => c.id === e.source)?.title ?? e.source} → ${cards.find((c) => c.id === e.target)?.title ?? e.target} · ${e.label}`,
                e.action ?? (() => {}),
                'compact-edge',
            );
            b.dataset.edge = e.id;
            box.append(b);
        }
    }
    if (clear) host.replaceChildren(box);
    else host.append(box);
    host.dataset.ready = 'true';
    bindContext(host, cards, links);
}
/** Muting never removes nodes or changes their layout; keyboard focus has the same effect. */
function bindContext(host: HTMLElement, cards: Card[], links: Link[]) {
    function highlight(id?: string) {
        const related = new Set([
            id,
            ...links.filter((l) => l.source === id || l.target === id).flatMap((l) => [l.source, l.target]),
        ]);
        host.querySelectorAll<HTMLElement>('[data-card]').forEach((n) =>
            n.classList.toggle('is-muted', !!id && !related.has(n.dataset.card)),
        );
        host.querySelectorAll<HTMLElement>('[data-edge]').forEach((n) => {
            const e = links.find((e) => e.id === n.dataset.edge);
            n.classList.toggle('is-muted', !!id && !!e && e.source !== id && e.target !== id);
        });
    }
    for (const n of host.querySelectorAll<HTMLElement>('[data-card]')) {
        n.addEventListener('mouseenter', () => highlight(n.dataset.card));
        n.addEventListener('mouseleave', () => highlight());
        n.addEventListener('focus', () => highlight(n.dataset.card));
        n.addEventListener('blur', () => highlight());
    }
}
