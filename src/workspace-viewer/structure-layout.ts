// @feature workspace-review-viewer

import type { WorkspaceIndex } from '../workspace/index';
import type { WorkspaceSelection } from '../workspace/model';
import { structureDelta, type StructureLink, type StructureTopology, type TopologyNode } from '../workspace/guide';

// @topic elk-graph-layout
export const structureLinkKey = (g: StructureLink) => JSON.stringify([g.source, g.target]);

type StructureView = {
    context: boolean;
    scope?: string;
    previousScope?: string;
    selected?: WorkspaceSelection;
    neighborhood?: boolean;
    image?: boolean;
    imageNodeLimit?: number;
};

// @topic elk-graph-layout
export function structureTopology(
    index: WorkspaceIndex,
    before: StructureTopology,
    after: StructureTopology,
    view: StructureView,
) {
    const nodes = new Map([...before.nodes, ...after.nodes].map((n) => [n.id, n]));
    const links = new Map<string, StructureLink>();
    for (const g of [...before.links, ...after.links]) {
        const key = structureLinkKey(g),
            previous = links.get(key);
        links.set(key, { ...g, edgeIds: [...new Set([...(previous?.edgeIds ?? []), ...g.edgeIds])] });
    }
    const beforeLinks = new Map(before.links.map((g) => [structureLinkKey(g), g])),
        afterLinks = new Map(after.links.map((g) => [structureLinkKey(g), g]));
    const pairDelta = (g: StructureLink) => {
        const delta = structureDelta(
            index,
            beforeLinks.get(structureLinkKey(g))?.edgeIds ?? [],
            afterLinks.get(structureLinkKey(g))?.edgeIds ?? [],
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
    return {
        nodes,
        beforeLinks,
        afterLinks,
        pairDelta,
        local,
        eligible,
        contextLinks,
        traced,
        localNodes,
        imageNodes,
        omittedNodes,
        shown,
        drawnNodes,
        between,
        isolated,
        graphNodes,
    };
}

// @topic elk-graph-layout
export type StructureMapTopology = ReturnType<typeof structureTopology>;

// @topic elk-graph-layout
export function structureLayoutInput(
    index: WorkspaceIndex,
    topology: StructureMapTopology,
    view: Pick<StructureView, 'image'>,
    width: number,
) {
    const { graphNodes, between, beforeLinks, afterLinks } = topology;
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
            beforeLinks.get(structureLinkKey(g))?.edgeIds ?? [],
            afterLinks.get(structureLinkKey(g))?.edgeIds ?? [],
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
    return { mobile, fontSize, routeLabels, input };
}

// @topic elk-graph-layout
export type StructureMapRoute = ReturnType<typeof structureLayoutInput>;
