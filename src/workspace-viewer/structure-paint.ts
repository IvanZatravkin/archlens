// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { LayoutResult } from '../atlas/model';
import type { Inspect } from '../review-viewer/inspection';
import type { WorkspaceIndex } from '../workspace/index';
import { structureDelta, type StructureLink, type StructureTopology, type TopologyNode } from '../workspace/guide';
import { structureLinkKey as keyOf, type StructureMapRoute, type StructureMapTopology } from './structure-layout';

const NS = 'http://www.w3.org/2000/svg';

type StructurePaintContext = {
    canvas: HTMLElement;
    scroll: HTMLElement;
    index: WorkspaceIndex;
    before: StructureTopology;
    after: StructureTopology;
    view: { image?: boolean };
    topology: StructureMapTopology;
    route: StructureMapRoute;
    select: (g: StructureLink) => void;
    open: (n: TopologyNode) => void;
    inspectNode: (id: string) => void;
    inspect: Inspect;
};

// @topic svg-diagram-drawing
export function structurePaint(layout: LayoutResult, context: StructurePaintContext) {
    const { canvas, topology } = context;
    canvas.replaceChildren();
    canvas.style.width = `${layout.width}px`;
    canvas.style.height = `${layout.height}px`;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', String(layout.width));
    svg.setAttribute('height', String(layout.height));
    canvas.append(svg);
    const wires = new Map<string, SVGElement>();
    const cards = new Map<string, HTMLElement>();
    const highlight = (g?: StructureLink) => {
        for (const [key, wire] of wires) wire.classList.toggle('ws-muted', !!g && key !== keyOf(g));
        for (const [id, card] of cards) card.classList.toggle('ws-muted', !!g && id !== g.source && id !== g.target);
    };
    paintConnections(layout, context, svg, wires, highlight);
    const otherOwners = paintOwnerCards(layout, context, cards);
    if (topology.isolated.length) {
        const section = el('section', 'ws-isolated');
        section.append(
            el('strong', 'small', `${topology.isolated.length} owners without drawn between-owner connections`),
            otherOwners,
        );
        context.scroll.after(section);
    }
    paintGraphNavigation(layout, context, svg, cards);
}

function paintConnections(
    layout: LayoutResult,
    context: StructurePaintContext,
    svg: SVGElement,
    wires: Map<string, SVGElement>,
    highlight: (g?: StructureLink) => void,
) {
    const { topology, route, select } = context;
    for (const [i, g] of topology.between.entries()) {
        const points = layout.edges[`route-${i}`]!;
        const group = document.createElementNS(NS, 'g');
        const wire = document.createElementNS(NS, 'path'),
            hit = document.createElementNS(NS, 'path');
        const delta = topology.pairDelta(g);
        const d = points.map((p, j) => `${j ? 'L' : 'M'}${p.x},${p.y}`).join(' ');
        wire.setAttribute('d', d);
        wire.setAttribute('class', `ws-area-wire ${delta.style}`);
        wire.dataset.route = JSON.stringify(points);
        const end = points.at(-1)!,
            from = points.at(-2)!;
        const angle = Math.atan2(end.y - from.y, end.x - from.x),
            size = 8;
        const arrow = document.createElementNS(NS, 'path');
        arrow.setAttribute(
            'd',
            `M${end.x - size * Math.cos(angle - 0.5)},${end.y - size * Math.sin(angle - 0.5)} L${end.x},${end.y} L${end.x - size * Math.cos(angle + 0.5)},${end.y - size * Math.sin(angle + 0.5)}`,
        );
        arrow.setAttribute('class', `ws-area-wire ${delta.style}`);
        hit.setAttribute('d', d);
        hit.setAttribute('class', 'ws-area-wire-hit');
        hit.setAttribute('tabindex', '0');
        hit.setAttribute('role', 'button');
        hit.setAttribute(
            'aria-label',
            `${topology.nodes.get(g.source)!.label} → ${topology.nodes.get(g.target)!.label} · ${delta.text}`,
        );
        hit.dataset.topologyEdges = JSON.stringify(g.edgeIds);
        hit.dataset.beforeEdges = JSON.stringify(topology.beforeLinks.get(keyOf(g))?.edgeIds ?? []);
        hit.dataset.afterEdges = JSON.stringify(topology.afterLinks.get(keyOf(g))?.edgeIds ?? []);
        hit.dataset.topologySource = g.source;
        hit.dataset.topologyTarget = g.target;
        hit.dataset.pairPresence = delta.presence;
        hit.dataset.contextTrace = String(topology.contextLinks.includes(g));
        const title = document.createElementNS(NS, 'title');
        title.textContent = hit.getAttribute('aria-label');
        hit.append(title);
        hit.onclick = () => select(g);
        hit.onkeydown = (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                select(g);
            }
        };
        hit.onmouseenter = hit.onfocus = () => highlight(g);
        hit.onmouseleave = hit.onblur = () => highlight();
        group.append(wire, arrow, hit);
        for (const entry of route.routeLabels[i]!) {
            const r = layout.edgeLabels![entry.id]!;
            const label = document.createElementNS(NS, 'text');
            label.setAttribute('x', String(r.x + 4));
            label.setAttribute('y', String(r.y + route.fontSize + 3));
            label.setAttribute('class', 'ws-route-label');
            label.dataset.routeLabelPlacement = entry.layoutOptions['elk.edgeLabels.placement'];
            label.textContent = entry.text;
            group.append(label);
        }
        svg.append(group);
        wires.set(keyOf(g), group);
    }
}

function paintOwnerCards(layout: LayoutResult, context: StructurePaintContext, cards: Map<string, HTMLElement>) {
    const { index, before, after, view, topology, open, select, inspectNode } = context;
    const otherOwners = el('div', 'ws-isolated-owners');
    for (const n of topology.drawnNodes) {
        const r = layout.nodes[n.id],
            old = before.nodes.find((v) => v.id === n.id),
            next = after.nodes.find((v) => v.id === n.id);
        const unknown = old?.presenceUnknown || next?.presenceUnknown;
        const status = unknown ? 'unknown' : !old ? 'added' : !next ? 'removed' : n.changed ? 'modified' : 'unchanged';
        const card = el('div', `ws-area-topology-node ${status}`);
        card.dataset.topologyNode = n.id;
        card.tabIndex = -1;
        card.dataset.topologyEntities = JSON.stringify({
            before: old?.entityIds ?? [],
            after: next?.entityIds ?? [],
        });
        if (r)
            Object.assign(card.style, {
                left: `${r.x}px`,
                top: `${r.y}px`,
                width: `${r.width}px`,
                height: `${r.height}px`,
            });
        const name = button(n.label, () => open(n), 'ws-area-topology-name');
        name.setAttribute('aria-label', `Open structure: ${n.label}`);
        name.title = n.path || n.label;
        card.append(
            name,
            el(
                'small',
                status,
                unknown
                    ? 'presence unknown'
                    : status === 'added'
                      ? '+ added owner'
                      : status === 'removed'
                        ? '− removed owner'
                        : n.changed
                          ? 'Δ changed'
                          : 'retained',
            ),
        );
        const own = topology.shown.find((g) => g.source === n.id && g.target === n.id);
        if (own) {
            const delta = topology.pairDelta(own);
            const d = structureDelta(
                index,
                topology.beforeLinks.get(keyOf(own))?.edgeIds ?? [],
                topology.afterLinks.get(keyOf(own))?.edgeIds ?? [],
            );
            const b = button('', () => select(own), `ws-area-internal ${delta.style}`);
            b.append(
                el(
                    'span',
                    '',
                    view.image
                        ? `Internal +${d.added} −${d.removed}`
                        : `${topology.beforeLinks.get(keyOf(own))?.edgeIds.length ?? 0} → ${topology.afterLinks.get(keyOf(own))?.edgeIds.length ?? 0} internal`,
                ),
                el('span', '', delta.changed ? 'Δ members' : 'retained'),
            );
            b.title = delta.text;
            b.dataset.topologyInternal = JSON.stringify(own.edgeIds);
            b.dataset.beforeEdges = JSON.stringify(topology.beforeLinks.get(keyOf(own))?.edgeIds ?? []);
            b.dataset.afterEdges = JSON.stringify(topology.afterLinks.get(keyOf(own))?.edgeIds ?? []);
            card.append(b);
            if (view.image)
                card.append(
                    el(
                        'span',
                        'ws-image-card-tags',
                        `T${d.before.testTagged}→${d.after.testTagged} · U${d.before.untagged}→${d.after.untagged} · ?${d.before.tagUnknown}→${d.after.tagUnknown}`,
                    ),
                );
        }
        if (index.nodes.has(n.id)) card.append(button('Inspect', () => inspectNode(n.id), 'ws-area-inspect'));
        (r ? context.canvas : otherOwners).append(card);
        cards.set(n.id, card);
    }
    return otherOwners;
}

function paintGraphNavigation(
    layout: LayoutResult,
    context: StructurePaintContext,
    svg: SVGElement,
    cards: Map<string, HTMLElement>,
) {
    const { scroll, topology, route } = context;
    const { graphNodes, between } = topology;
    const navigation = el(
            'label',
            'ws-graph-navigate',
            `Graph: ${graphNodes.length} owners · ${between.length} connections `,
        ),
        choose = el('select');
    choose.setAttribute('aria-label', 'Locate graph owner');
    const placeholder = el('option', '', 'Locate an owner');
    placeholder.value = '';
    choose.append(placeholder);
    for (const n of graphNodes) {
        const option = el('option', '', n.label);
        option.value = n.id;
        choose.append(option);
    }
    choose.value = '';
    const locate = (id: string) => {
        const r = layout.nodes[id]!;
        scroll.scrollTo({
            left: Math.max(0, r.x + r.width / 2 - scroll.clientWidth / 2),
            top: Math.max(0, r.y + r.height / 2 - scroll.clientHeight / 2),
        });
        scroll.scrollIntoView({ block: 'nearest' });
        cards.get(id)!.focus({ preventScroll: true });
    };
    choose.onchange = () => {
        if (choose.value) locate(choose.value);
    };
    navigation.append(choose);
    scroll.before(navigation);
    if (route.mobile && graphNodes.length) {
        const overview = document.createElementNS(NS, 'svg');
        overview.classList.add('ws-graph-overview');
        overview.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
        overview.setAttribute('aria-label', 'Full topology overview; use Locate graph owner to read any owner');
        for (const wire of svg.querySelectorAll('[data-route]')) overview.append(wire.cloneNode());
        for (const n of graphNodes) {
            const r = layout.nodes[n.id]!,
                rect = document.createElementNS(NS, 'rect');
            for (const [key, value] of Object.entries(r)) rect.setAttribute(key, String(value));
            rect.setAttribute('class', cards.get(n.id)!.className.replace('ws-area-topology-node', 'ws-overview-node'));
            const title = document.createElementNS(NS, 'title');
            title.textContent = n.label;
            rect.append(title);
            rect.onclick = () => {
                choose.value = n.id;
                locate(n.id);
            };
            overview.append(rect);
        }
        navigation.before(overview);
    }
}
