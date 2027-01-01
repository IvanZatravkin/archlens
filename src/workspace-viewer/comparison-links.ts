// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { WorkspaceIndex } from '../workspace/index';
import type { StructureLink } from '../workspace/guide';
import { structureMap } from './structure-map';
import type { LayoutService } from '../atlas-viewer/layout';
import type { WorkspaceState } from '../workspace/model';
import type { Inspect } from '../review-viewer/inspection';

const PAGE = 2;

// @topic viewer-dom-inspection
export interface OwnerLinkRenderOptions {
    index: WorkspaceIndex;
    state: WorkspaceState;
    owner: string;
    links: StructureLink[];
    width: number;
    layoutService: LayoutService;
    select: (link: StructureLink) => void;
    selectEntity: (id: string) => void;
    inspect: Inspect;
    saveCamera: (x: number, y: number) => void;
    change: (patch: Partial<WorkspaceState>) => void;
}

function edges(index: WorkspaceIndex, link: StructureLink) {
    return link.edgeIds.map((id) => index.edges.get(id)!);
}

function changed(index: WorkspaceIndex, link: StructureLink) {
    return edges(index, link).filter((edge) => edge.status !== 'unchanged').length;
}

// @topic viewer-dom-inspection
export function ownerLinkScores(index: WorkspaceIndex, links: StructureLink[]): Map<string, number> {
    const scores = new Map<string, number>();
    for (const link of links)
        for (const id of new Set([link.source, link.target]))
            scores.set(id, (scores.get(id) ?? 0) + changed(index, link));
    return scores;
}

// @topic viewer-dom-inspection
export function renderOwnerLinks(host: HTMLElement, options: OwnerLinkRenderOptions): void {
    const { index, state, owner, links, width, layoutService, select, selectEntity, inspect, saveCamera, change } =
        options;
    const all = links.filter((link) => link.source === owner || link.target === owner);
    const eligible = all
        .map((link) => ({
            ...link,
            edgeIds: edges(index, link)
                .filter((edge) => index.accepts(edge, state.filter))
                .map((edge) => edge.id),
        }))
        .filter((link) => link.edgeIds.length)
        .sort((a, b) => changed(index, b) - changed(index, a) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const page = Math.max(0, Math.min(state.comparisonPage ?? 0, Math.max(0, Math.ceil(eligible.length / PAGE) - 1)));
    const shown = eligible.slice(page * PAGE, (page + 1) * PAGE);
    const allIds = all.flatMap((link) => link.edgeIds),
        eligibleIds = eligible.flatMap((link) => link.edgeIds);
    const membership = el(
        'p',
        'small ws-membership',
        `${shown.length}/${eligible.length} connections drawn · ${eligibleIds.length} indexed links eligible · ${allIds.length - eligibleIds.length} filtered · ${eligible.length - shown.length} connections off-page`,
    );
    membership.dataset.structureMembership = JSON.stringify({
        all: allIds,
        eligible: eligibleIds,
        drawn: shown.flatMap((link) => link.edgeIds),
    });
    host.append(membership);
    const pager = el('div', 'ws-structure-pager');
    const previous = button('Previous connections', () => change({ comparisonPage: page - 1 })),
        next = button('Next connections', () => change({ comparisonPage: page + 1 }));
    previous.disabled = page === 0;
    next.disabled = (page + 1) * PAGE >= eligible.length;
    pager.append(
        previous,
        el('span', 'small', `${eligible.length ? page + 1 : 0} / ${Math.ceil(eligible.length / PAGE)}`),
        next,
    );
    host.append(pager);
    const topology = (side: 'before' | 'after') => {
        const sideLinks = shown
            .map((link) => ({
                ...link,
                edgeIds: edges(index, link)
                    .filter((edge) => edge[side])
                    .map((edge) => edge.id),
            }))
            .filter((link) => link.edgeIds.length);
        const ids = new Set([owner, ...shown.flatMap((link) => [link.source, link.target])]);
        return {
            nodes: [...ids].flatMap((id) => {
                const n = index.nodes.get(id)!;
                if (!n[side] && !n.artifact?.presenceUncertain) return [];
                return [
                    {
                        id,
                        path: n.path,
                        label: n.kind === 'file' ? n.path.slice(n.path.lastIndexOf('/') + 1) : n.name,
                        kind: n.kind,
                        entityIds: [id],
                        changed: n.status !== 'unchanged',
                        presenceUnknown: !!n.artifact?.presenceUncertain && !n[side],
                    },
                ];
            }),
            links: sideLinks,
            eligibleIds: eligibleIds.filter((id) => !!index.edges.get(id)![side]),
            filteredIds: allIds.filter((id) => !!index.edges.get(id)![side] && !eligibleIds.includes(id)),
            outsideIds: [],
            unmappedIds: [],
        };
    };
    const diagram = structureMap(
        index,
        topology('before'),
        topology('after'),
        { context: true, selected: state.selected, neighborhood: true, camera: state.comparisonCamera },
        width,
        layoutService,
        select,
        (n) => selectEntity(n.id),
        selectEntity,
        inspect,
        saveCamera,
    );
    diagram.dataset.topologyScope = 'owner';
    diagram.dataset.structureOwner = owner;
    host.append(diagram);
    if (!eligible.length)
        host.append(
            el(
                'p',
                'muted',
                'No indexed owner connections match these filters. Unknown observations and unavailable source below are separate evidence.',
            ),
        );
}
