import { element as el, button } from '../atlas-viewer/dom';
import type { LayoutService } from '../atlas-viewer/layout';
import type { WorkspaceSelection } from '../workspace/model';
import type { Inspect } from '../review-viewer/inspection';
import type { LayoutResult } from '../atlas/model';
import type { WorkspaceIndex } from '../workspace/index';
import { structureDelta, type StructureTopology, type StructureLink, type TopologyNode } from '../workspace/guide';

const keyOf = (g: StructureLink) => JSON.stringify([g.source, g.target]);
const NS = 'http://www.w3.org/2000/svg';

/** One union graph; each revision keeps its captured membership and physical owners. */
export function structureMap(
    index: WorkspaceIndex,
    before: StructureTopology,
    after: StructureTopology,
    view: {
        context: boolean;
        scope?: string;
        previousScope?: string;
        selected?: WorkspaceSelection;
        neighborhood?: boolean;
        camera?: { x: number; y: number };
        image?: boolean;
        imageNodeLimit?: number;
    },
    width: number,
    layoutService: LayoutService,
    select: (g: StructureLink) => void,
    open: (n: TopologyNode) => void,
    inspectNode: (id: string) => void,
    inspect: Inspect,
    saveCamera: (x: number, y: number) => void,
): HTMLElement {
    const host = el('section', 'ws-structure-map');
    host.setAttribute('aria-label', 'Combined structural changes');
    const nodes = new Map([...before.nodes, ...after.nodes].map((n) => [n.id, n]));
    const links = new Map<string, StructureLink>();
    for (const g of [...before.links, ...after.links]) {
        const key = keyOf(g),
            previous = links.get(key);
        links.set(key, { ...g, edgeIds: [...new Set([...(previous?.edgeIds ?? []), ...g.edgeIds])] });
    }
    const beforeLinks = new Map(before.links.map((g) => [keyOf(g), g])),
        afterLinks = new Map(after.links.map((g) => [keyOf(g), g]));
    const pairDelta = (g: StructureLink) => {
        const delta = structureDelta(
            index,
            beforeLinks.get(keyOf(g))?.edgeIds ?? [],
            afterLinks.get(keyOf(g))?.edgeIds ?? [],
        );
        const { presence, added, removed, retained, modified, changed } = delta;
        return {
            presence,
            changed,
            style: presence === 'retained' ? (changed ? 'members-changed' : 'unchanged') : presence,
            text: `Pair ${presence} · members +${added} −${removed} · ${retained} retained (${modified} modified)`,
        };
    };
    const local = (n: TopologyNode) =>
        view.neighborhood ||
        (!['package', 'unresolved'].includes(n.kind) &&
            (view.scope === undefined ||
                (view.scope
                    ? n.path === view.scope || n.path.startsWith(view.scope + '/') || n.path === view.previousScope
                    : n.kind !== 'directory' && !n.path.includes('/'))));
    const eligible = [...links.values()].filter((g) => view.context || pairDelta(g).changed);
    const contextLinks = eligible.filter((g) => !local(nodes.get(g.source)!) || !local(nodes.get(g.target)!));
    const selected = view.selected;
    const traced = contextLinks.find(
        (g) => selected?.kind === 'bundle' && g.source === selected.source && g.target === selected.target,
    );
    const localNodes = [...nodes.values()].filter((n) => local(n) && (view.context || n.changed));
    const imageNodes =
        view.imageNodeLimit === undefined
            ? localNodes
            : [...localNodes]
                  .sort(
                      (a, b) =>
                          Number(!after.nodes.some((n) => n.id === b.id)) -
                              Number(!after.nodes.some((n) => n.id === a.id)) ||
                          eligible.filter((g) => g.target === b.id).length -
                              eligible.filter((g) => g.target === a.id).length ||
                          a.id.localeCompare(b.id),
                  )
                  .slice(0, view.imageNodeLimit);
    const omittedNodes = localNodes.filter((n) => !imageNodes.includes(n));
    const shown = eligible.filter(
        (g) =>
            (!contextLinks.includes(g) || g === traced) &&
            !omittedNodes.some((n) => n.id === g.source || n.id === g.target),
    );
    const visible = new Set(shown.flatMap((g) => [g.source, g.target]));
    const drawnNodes = [...nodes.values()].filter((n) => imageNodes.includes(n) || visible.has(n.id));
    const between = shown.filter((g) => g.source !== g.target);
    const connected = new Set(between.flatMap((g) => [g.source, g.target]));
    const isolated = drawnNodes.filter((n) => !connected.has(n.id));
    const graphNodes = drawnNodes.filter((n) => connected.has(n.id));
    const legend = el('div', 'ws-diff-legend');
    legend.append(
        el('strong', '', 'Consumer → dependency'),
        el('span', 'added', '+ added'),
        el('span', 'removed', '− removed'),
        el('span', 'members-changed', 'Δ retained · members changed'),
        el('span', 'unchanged', '· unchanged'),
    );
    host.append(legend);
    if (view.imageNodeLimit !== undefined) {
        host.dataset.imageNodeOmissions = JSON.stringify(omittedNodes.map((n) => n.id));
        host.append(
            el(
                'p',
                'small',
                `Owner diagram budget: ${imageNodes.length}/${localNodes.length} changed top-level owners shown (limit ${view.imageNodeLimit}; removals, incoming changed-pair breadth, lexical identity). ${omittedNodes.length} owners outside diagram; full topology in independent HTML, omitted identities in manifest. Detail tables have separate budgets.`,
            ),
        );
    }
    if (contextLinks.length) {
        const label = el('label', 'ws-context-choice', `Outside connections (${contextLinks.length}) `),
            choose = el('select');
        choose.setAttribute('aria-label', 'Trace outside connection');
        const placeholder = el('option', '', 'Choose one to trace');
        placeholder.value = '';
        placeholder.disabled = true;
        choose.append(placeholder);
        for (const g of contextLinks) {
            const option = el(
                'option',
                '',
                `${nodes.get(g.source)!.label} → ${nodes.get(g.target)!.label} · ${pairDelta(g).presence}`,
            );
            option.value = keyOf(g);
            choose.append(option);
        }
        choose.value = traced ? keyOf(traced) : '';
        choose.onchange = () => select(contextLinks.find((g) => keyOf(g) === choose.value)!);
        label.append(choose);
        host.append(label);
        const names = [
            ...new Set(contextLinks.flatMap((g) => [g.source, g.target]).filter((id) => !local(nodes.get(id)!))),
        ];
        const owners = el('details', 'small ws-context-summary');
        owners.append(
            el(
                'summary',
                '',
                `Context owners (${names.length})${names.some((id) => nodes.get(id)!.kind === 'unresolved') ? ' · includes unresolved inputs' : ''}`,
            ),
        );
        for (const id of names) owners.append(button(nodes.get(id)!.label, () => inspectNode(id), 'text-button'));
        host.append(owners);
    }
    const scroll = el('div', 'ws-area-topology-scroll'),
        canvas = el('div', 'ws-area-topology-canvas');
    scroll.setAttribute('aria-label', 'Combined change graph; scroll to explore');
    scroll.setAttribute('tabindex', '0');
    scroll.append(canvas);
    host.append(scroll);
    const loading = el('p', 'small', 'Routing structural changes…');
    canvas.append(loading);
    const revision = el('details', 'ws-comparison-revisions');
    revision.append(el('summary', '', 'Captured endpoints'));
    for (const side of ['base', 'head'] as const) {
        const r = index.data.review[side];
        revision.append(
            el('div', 'small filepath', `${side === 'base' ? 'Before' : 'After'}: ${r.revision ?? r.label}`),
        );
    }
    const members = el('details', 'ws-pair-deltas');
    members.append(el('summary', '', `Connections (${eligible.length}) · pair presence and member changes`));
    for (const [i, g] of eligible.entries()) {
        const delta = pairDelta(g),
            row = el('div', `small ws-pair-delta ${delta.style}`);
        row.dataset.pairSource = g.source;
        row.dataset.pairTarget = g.target;
        row.dataset.beforeEdges = JSON.stringify(beforeLinks.get(keyOf(g))?.edgeIds ?? []);
        row.dataset.afterEdges = JSON.stringify(afterLinks.get(keyOf(g))?.edgeIds ?? []);
        row.append(
            button(
                `${i + 1}. ${nodes.get(g.source)!.label} → ${nodes.get(g.target)!.label}`,
                () => select(g),
                'text-button',
            ),
            el('p', '', delta.text),
        );
        for (const [side, groups] of [
            ['Before', beforeLinks],
            ['After', afterLinks],
        ] as const) {
            const local = groups.get(keyOf(g));
            if (local)
                row.append(
                    button(
                        `Inspect ${side.toLowerCase()} members (${local.edgeIds.length})`,
                        () => select(local),
                        'text-button',
                    ),
                );
        }
        members.append(row);
    }
    members.append(
        el(
            'p',
            'small muted',
            'Retained adjacency does not establish unchanged architecture or behavior. Member addition/removal is not a semantic-move verdict.',
        ),
    );
    host.append(members);
    for (const [side, topology] of [
        ['before', before],
        ['after', after],
    ] as const) {
        const drawn = topology.links
                .filter((g) => g.source !== g.target && shown.some((s) => keyOf(s) === keyOf(g)))
                .flatMap((g) => g.edgeIds),
            internal = topology.links
                .filter((g) => g.source === g.target && shown.some((s) => keyOf(s) === keyOf(g)))
                .flatMap((g) => g.edgeIds);
        const context = topology.links
            .filter((g) => contextLinks.some((c) => keyOf(c) === keyOf(g)) && !shown.some((s) => keyOf(s) === keyOf(g)))
            .flatMap((g) => g.edgeIds);
        const accounted = new Set([...drawn, ...internal, ...context, ...topology.unmappedIds]);
        const omitted = topology.eligibleIds.filter((id) => !accounted.has(id));
        const account = el('details', 'ws-topology-account');
        account.dataset.topologySide = side;
        account.dataset.topologyMembership = JSON.stringify({
            eligible: topology.eligibleIds,
            drawn,
            internal,
            omitted,
            context,
            filtered: topology.filteredIds,
            outside: topology.outsideIds,
            unmapped: topology.unmappedIds,
        });
        account.append(
            el(
                'summary',
                '',
                `${side === 'before' ? 'Before' : 'After'}: ${drawn.length} drawn model links between owners (placeholders included) · ${internal.length} internal · ${context.length} context not drawn · ${omitted.length} ${view.imageNodeLimit !== undefined ? 'outside diagram / unchanged-only omitted' : view.neighborhood ? 'off-page' : 'unchanged-only omitted'} · ${topology.filteredIds.length} filtered · ${topology.unmappedIds.length} unmapped · ${topology.outsideIds.length} outside. Missing targets do not establish absent dependencies.`,
            ),
        );
        for (const [label, ids] of [
            [view.neighborhood ? 'Off-page' : 'Unchanged-only omitted', omitted],
            ['Context not drawn', context],
            ['Filtered', topology.filteredIds],
            ['Unmapped', topology.unmappedIds],
            ['Outside scope', topology.outsideIds],
        ] as const) {
            if (!ids.length) continue;
            const list = el('details');
            list.append(el('summary', '', `${label} (${ids.length}) · canonical evidence`));
            let limit = 0;
            const more = button('More evidence', () => append(), 'text-button');
            function append() {
                for (const id of ids.slice(limit, limit + 30)) {
                    const edge = index.edges.get(id)!;
                    const b = button(
                        `${edge.kind} · ${index.file(edge.source)} → ${index.file(edge.target)}`,
                        () => inspect({ kind: 'edge', id, revision: side === 'before' ? 'base' : 'head' }),
                        'text-button',
                    );
                    b.title = id;
                    list.insertBefore(b, more);
                }
                limit += 30;
                more.hidden = limit >= ids.length;
            }
            list.append(more);
            list.addEventListener('toggle', () => {
                if (list.open && !limit) append();
            });
            account.append(list);
        }
        host.append(account);
    }
    host.append(revision);
    if (!drawnNodes.length) {
        loading.textContent =
            'No indexed owner topology matches this scope. Unknown observations and unavailable source remain separate evidence.';
        host.dataset.ready = 'true';
        return host;
    }
    const mobile = width < 760;
    const fan = Math.max(
        0,
        ...graphNodes.map((n) =>
            Math.max(between.filter((g) => g.source === n.id).length, between.filter((g) => g.target === n.id).length),
        ),
    );
    const vertical = !mobile && fan === graphNodes.length - 1;
    const fontSize = view.image ? 18 : 11;
    const measure = document.createElement('canvas').getContext('2d')!;
    measure.font = `${fontSize}px ui-monospace, monospace`;
    const routeLabels = between.map((g, i) => {
        const d = structureDelta(
            index,
            beforeLinks.get(keyOf(g))?.edgeIds ?? [],
            afterLinks.get(keyOf(g))?.edgeIds ?? [],
        );
        const labels = [
            { placement: 'TAIL', text: `R${i + 1}` },
            { placement: 'HEAD', text: `R${i + 1}` },
            ...(view.image ? [{ placement: 'CENTER', text: `R${i + 1} +${d.added} −${d.removed}` }] : []),
        ];
        return labels.map((label) => ({
            id: `route-${i}-${label.placement}`,
            text: label.text,
            width: Math.ceil(measure.measureText(label.text).width) + 8,
            height: fontSize + 10,
            layoutOptions: { 'elk.edgeLabels.placement': label.placement },
        }));
    });
    const input = {
        id: 'comparison-root',
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.randomSeed': '42',
            'elk.direction': vertical ? 'DOWN' : 'RIGHT',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.layered.mergeEdges': 'false',
            'elk.spacing.nodeNode': '24',
            'elk.spacing.edgeNode': '22',
            'elk.spacing.edgeEdge': '18',
            'elk.layered.spacing.edgeEdgeBetweenLayers': '18',
            'elk.layered.spacing.nodeNodeBetweenLayers': mobile ? '40' : '60',
            'elk.padding': '[top=12,left=12,bottom=12,right=12]',
        },
        children: graphNodes.map((n) => {
            const ports = between.flatMap((g, i) => [
                ...(g.source === n.id
                    ? [
                          {
                              id: `source-${i}`,
                              width: 1,
                              height: 1,
                              layoutOptions: { 'elk.port.side': vertical ? 'SOUTH' : 'EAST' },
                          },
                      ]
                    : []),
                ...(g.target === n.id
                    ? [
                          {
                              id: `target-${i}`,
                              width: 1,
                              height: 1,
                              layoutOptions: { 'elk.port.side': vertical ? 'NORTH' : 'WEST' },
                          },
                      ]
                    : []),
            ]);
            return {
                id: n.id,
                width: view.image
                    ? 240
                    : vertical
                      ? Math.max(164, ports.length * 19)
                      : mobile
                        ? Math.max(104, Math.floor((width - 82) / 2))
                        : 164,
                height: view.image
                    ? Math.max(190, ports.length * 28)
                    : vertical
                      ? 100
                      : Math.max(100, ports.length * 19),
                layoutOptions: { 'elk.portConstraints': 'FIXED_ORDER' },
                ports,
            };
        }),
        edges: between.map((g, i) => ({
            id: `route-${i}`,
            sources: [`source-${i}`],
            targets: [`target-${i}`],
            labels: routeLabels[i],
        })),
    };
    function paint(layout: LayoutResult) {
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
            for (const [id, card] of cards)
                card.classList.toggle('ws-muted', !!g && id !== g.source && id !== g.target);
        };
        for (const [i, g] of between.entries()) {
            const points = layout.edges[`route-${i}`]!;
            const group = document.createElementNS(NS, 'g');
            const wire = document.createElementNS(NS, 'path'),
                hit = document.createElementNS(NS, 'path');
            const delta = pairDelta(g);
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
                `${nodes.get(g.source)!.label} → ${nodes.get(g.target)!.label} · ${delta.text}`,
            );
            hit.dataset.topologyEdges = JSON.stringify(g.edgeIds);
            hit.dataset.beforeEdges = JSON.stringify(beforeLinks.get(keyOf(g))?.edgeIds ?? []);
            hit.dataset.afterEdges = JSON.stringify(afterLinks.get(keyOf(g))?.edgeIds ?? []);
            hit.dataset.topologySource = g.source;
            hit.dataset.topologyTarget = g.target;
            hit.dataset.pairPresence = delta.presence;
            hit.dataset.contextTrace = String(contextLinks.includes(g));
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
            for (const entry of routeLabels[i]!) {
                const r = layout.edgeLabels![entry.id]!;
                const label = document.createElementNS(NS, 'text');
                label.setAttribute('x', String(r.x + 4));
                label.setAttribute('y', String(r.y + fontSize + 3));
                label.setAttribute('class', 'ws-route-label');
                label.dataset.routeLabelPlacement = entry.layoutOptions['elk.edgeLabels.placement'];
                label.textContent = entry.text;
                group.append(label);
            }
            svg.append(group);
            wires.set(keyOf(g), group);
        }
        const otherOwners = el('div', 'ws-isolated-owners');
        for (const n of drawnNodes) {
            const r = layout.nodes[n.id],
                old = before.nodes.find((v) => v.id === n.id),
                next = after.nodes.find((v) => v.id === n.id);
            const unknown = old?.presenceUnknown || next?.presenceUnknown;
            const status = unknown
                ? 'unknown'
                : !old
                  ? 'added'
                  : !next
                    ? 'removed'
                    : n.changed
                      ? 'modified'
                      : 'unchanged';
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
            const own = shown.find((g) => g.source === n.id && g.target === n.id);
            if (own) {
                const delta = pairDelta(own);
                const d = structureDelta(
                    index,
                    beforeLinks.get(keyOf(own))?.edgeIds ?? [],
                    afterLinks.get(keyOf(own))?.edgeIds ?? [],
                );
                const b = button('', () => select(own), `ws-area-internal ${delta.style}`);
                b.append(
                    el(
                        'span',
                        '',
                        view.image
                            ? `Internal +${d.added} −${d.removed}`
                            : `${beforeLinks.get(keyOf(own))?.edgeIds.length ?? 0} → ${afterLinks.get(keyOf(own))?.edgeIds.length ?? 0} internal`,
                    ),
                    el('span', '', delta.changed ? 'Δ members' : 'retained'),
                );
                b.title = delta.text;
                b.dataset.topologyInternal = JSON.stringify(own.edgeIds);
                b.dataset.beforeEdges = JSON.stringify(beforeLinks.get(keyOf(own))?.edgeIds ?? []);
                b.dataset.afterEdges = JSON.stringify(afterLinks.get(keyOf(own))?.edgeIds ?? []);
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
            (r ? canvas : otherOwners).append(card);
            cards.set(n.id, card);
        }
        if (isolated.length) {
            const section = el('section', 'ws-isolated');
            section.append(
                el('strong', 'small', `${isolated.length} owners without drawn between-owner connections`),
                otherOwners,
            );
            scroll.after(section);
        }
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
        if (mobile && graphNodes.length) {
            const overview = document.createElementNS(NS, 'svg');
            overview.classList.add('ws-graph-overview');
            overview.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
            overview.setAttribute('aria-label', 'Full topology overview; use Locate graph owner to read any owner');
            for (const wire of svg.querySelectorAll('[data-route]')) overview.append(wire.cloneNode());
            for (const n of graphNodes) {
                const r = layout.nodes[n.id]!,
                    rect = document.createElementNS(NS, 'rect');
                for (const [key, value] of Object.entries(r)) rect.setAttribute(key, String(value));
                rect.setAttribute(
                    'class',
                    cards.get(n.id)!.className.replace('ws-area-topology-node', 'ws-overview-node'),
                );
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
        const stage = host.closest<HTMLElement>('.ws-stage-host');
        if (stage)
            scroll.style.maxHeight = `${Math.max(220, stage.clientHeight - (scroll.getBoundingClientRect().top - stage.getBoundingClientRect().top) - 16)}px`;
        scroll.scrollTo(view.camera?.x ?? 0, view.camera?.y ?? 0);
        scroll.onscroll = () => {
            if (host.isConnected) saveCamera(scroll.scrollLeft, scroll.scrollTop);
        };
        host.dataset.ready = 'true';
        host.dispatchEvent(new Event('comparison-layout', { bubbles: true }));
    }
    if (!graphNodes.length) {
        paint({ nodes: {}, edges: {}, width: 0, height: 0 });
        scroll.hidden = true;
        return host;
    }
    layoutService
        .runInput(JSON.stringify(input), input)
        .then((layout) => {
            if (host.isConnected) paint(layout);
        })
        .catch((error: unknown) => {
            if (host.isConnected) {
                loading.textContent = `Topology layout unavailable: ${String(error)}. Connections and independent views remain available.`;
                loading.setAttribute('role', 'alert');
            }
        });
    return host;
}
