// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { LayoutService } from '../atlas-viewer/layout';
import type { WorkspaceSelection } from '../workspace/model';
import type { Inspect } from '../review-viewer/inspection';
import type { LayoutResult } from '../atlas/model';
import type { WorkspaceIndex } from '../workspace/index';
import { type StructureTopology, type StructureLink, type TopologyNode } from '../workspace/guide';
import { structureLinkKey as keyOf, structureLayoutInput, structureTopology } from './structure-layout';
import type { StructureMapTopology } from './structure-layout';
import { structurePaint } from './structure-paint';

type StructureMapView = {
    context: boolean;
    scope?: string;
    previousScope?: string;
    selected?: WorkspaceSelection;
    neighborhood?: boolean;
    camera?: { x: number; y: number };
    image?: boolean;
    imageNodeLimit?: number;
};

function appendStructureLegendAndContext(
    host: HTMLElement,
    topology: StructureMapTopology,
    view: StructureMapView,
    select: (g: StructureLink) => void,
    inspectNode: (id: string) => void,
): void {
    const { nodes, contextLinks, traced, pairDelta, local, localNodes, imageNodes, omittedNodes } = topology;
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
}

function appendStructurePairDeltas(
    host: HTMLElement,
    combined: StructureMapTopology,
    select: (g: StructureLink) => void,
): void {
    const { nodes, beforeLinks, afterLinks, pairDelta, eligible } = combined;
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
}

function appendStructureEvidence(
    host: HTMLElement,
    index: WorkspaceIndex,
    before: StructureTopology,
    after: StructureTopology,
    combined: StructureMapTopology,
    view: StructureMapView,
    select: (g: StructureLink) => void,
    inspect: Inspect,
): void {
    appendStructurePairDeltas(host, combined, select);
    const { contextLinks, shown } = combined;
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
}

// @topic viewer-dom-inspection
/** One union graph; each revision keeps its captured membership and physical owners. */
export function structureMap(
    index: WorkspaceIndex,
    before: StructureTopology,
    after: StructureTopology,
    view: StructureMapView,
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
    const topology = structureTopology(index, before, after, view);
    const { drawnNodes, graphNodes } = topology;
    appendStructureLegendAndContext(host, topology, view, select, inspectNode);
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
    appendStructureEvidence(host, index, before, after, topology, view, select, inspect);
    host.append(revision);
    if (!drawnNodes.length) {
        loading.textContent =
            'No indexed owner topology matches this scope. Unknown observations and unavailable source remain separate evidence.';
        host.dataset.ready = 'true';
        return host;
    }
    const route = structureLayoutInput(index, topology, view, width);
    const { input } = route;
    function paint(layout: LayoutResult) {
        structurePaint(layout, {
            canvas,
            scroll,
            index,
            before,
            after,
            view,
            topology,
            route,
            select,
            open,
            inspectNode,
            inspect,
        });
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
