// @feature workspace-review-viewer

import { ensureFlow, hasFlow } from '../review-viewer/lazy';
import { element as el, button } from '../atlas-viewer/dom';
import type { EdgeDelta } from '../core/model';
import { callable } from '../review/queries';
import type { Inspect } from '../review-viewer/inspection';
import { flowReview } from '../review-viewer/flow-comparison';
import { signatureDelta } from '../review-viewer/signature';
import { executionStrip } from '../review-viewer/execution';
import {
    type HierarchyNode,
    type ProjectedNode,
    type WorkspaceProjection,
    type WorkspaceState,
} from '../workspace/model';
import type { ReviewViewsData } from '../review/model';
import type { WorkspaceIndex } from '../workspace/index';
import { deltaText, mark, sideText } from './format';
import { gridEndpointLabel } from '../workspace/grid';
import { toggleExpandedScope } from './workspace-selection';
import { renderWorkspaceInteractions } from './workspace-interactions';

type WorkspaceDetailOptions = {
    detail: HTMLElement;
    data: ReviewViewsData;
    inspect: Inspect;
    index: WorkspaceIndex;
    getState: () => WorkspaceState;
    getProjection: () => WorkspaceProjection;
    selectedEdges: () => EdgeDelta[];
    commit: (next: WorkspaceState, structure?: boolean, anchor?: string, revealId?: string) => void;
    save: () => void;
    selectEntity: (id: string) => void;
    renderOverview: () => void;
    renderHistory: (node?: HierarchyNode) => void;
};

function summaryText(node: HierarchyNode): string {
    return [
        node.files ? `${node.files} files` : node.kind,
        node.changedFiles ? `${node.changedFiles} changed files` : '',
        node.changedDeclarations ? `${node.changedDeclarations} changed declarations` : '',
    ]
        .filter(Boolean)
        .join(' · ');
}

function memberButton(
    index: WorkspaceIndex,
    selectEntity: (id: string) => void,
    id: string,
    small: boolean,
): HTMLButtonElement {
    const node = index.nodes.get(id);
    const item = button(
        node?.node?.qualifiedName ?? node?.name ?? id,
        () => selectEntity(id),
        small ? 'text-button' : 'ws-member',
    );
    item.dataset.memberEntity = id;
    return item;
}

function appendNodeDetails(
    detail: HTMLElement,
    node: HierarchyNode,
    state: WorkspaceState,
    data: ReviewViewsData,
    inspect: Inspect,
    index: WorkspaceIndex,
    getState: () => WorkspaceState,
    commit: WorkspaceDetailOptions['commit'],
): void {
    detail.append(el('div', 'small muted', summaryText(node)));
    if (state.detail !== 'flow' && node.node && !['file', 'package', 'unresolved'].includes(node.kind))
        detail.append(signatureDelta(data, node.node, inspect));
    if (node.node && node.kind !== 'unresolved' && node.kind !== 'package') {
        if (node.node.typeOnly || ['interface', 'type'].includes(node.kind))
            detail.append(el('span', 'small muted', 'Type-only · consumers below'));
        else {
            const runtime = executionStrip(data, node.node.id, inspect);
            if (runtime) detail.append(runtime);
        }
    }
    if (node.children.length) {
        const expanded = state.expanded.includes(node.id);
        detail.append(
            button(
                expanded ? 'Collapse this scope' : 'Expand this scope',
                () => {
                    const next = structuredClone(getState());
                    toggleExpandedScope(index, next, node.id);
                    commit(next, true, undefined, node.id);
                },
                'text-button',
            ),
        );
    }
    if (node.kind === 'unresolved') {
        detail.append(el('div', 'warning small', node.node?.signature ?? 'Source unavailable'));
        for (const target of node.node?.importCandidates ?? []) detail.append(el('code', 'filepath', target));
    }
}

function appendBundleEndpoints(
    detail: HTMLElement,
    selection: Extract<WorkspaceState['selected'], { kind: 'bundle' }>,
    projection: WorkspaceProjection,
    index: WorkspaceIndex,
): void {
    const ends = el('div', 'ws-pair');
    for (const id of [selection.source, selection.target]) {
        const endpoint = projection.nodes.find((node) => node.id === id) ?? index.nodes.get(id);
        ends.append(
            el(
                'code',
                '',
                endpoint?.path ||
                    ('label' in (endpoint ?? {}) ? (endpoint as ProjectedNode).label : undefined) ||
                    gridEndpointLabel(id) ||
                    id,
            ),
        );
    }
    detail.append(ends);
}

function appendRelationshipMetrics(detail: HTMLElement, index: WorkspaceIndex, edges: EdgeDelta[]): void {
    if (!edges.length) return;
    const metrics = index.metrics(edges),
        holder = el('div', 'ws-metrics');
    holder.append(
        el('strong', '', deltaText(metrics)),
        el('span', '', sideText(metrics.after.relations ? metrics.after : metrics.before)),
    );
    for (const [kind, counts] of Object.entries(metrics.families))
        holder.append(el('small', '', `${kind}: ${counts!.before.sites} → ${counts!.after.sites} sites`));
    for (const [label, side] of [
        ['Before', metrics.before],
        ['After', metrics.after],
    ] as const)
        holder.append(
            el(
                'small',
                'ws-test-contribution',
                `${label} relationships by consumer tag: ${side.testTagged} test-tagged · ${side.untagged} untagged · ${side.tagUnknown} tag unknown`,
            ),
        );
    holder.append(
        el(
            'small',
            'muted',
            'Observed source tags per relationship; untagged is not certified product. Inspect any member below.',
        ),
    );
    detail.append(holder);
    if (metrics.newDirectRoutes)
        detail.append(
            el(
                'div',
                'ws-novel',
                `${metrics.newDirectRoutes} new direct file route${metrics.newDirectRoutes === 1 ? '' : 's'}`,
            ),
        );
    if (metrics.configuredViolations)
        detail.append(el('div', 'warning', `${metrics.configuredViolations} configured boundary violations`));
}

function appendDetailTabs(
    detail: HTMLElement,
    state: WorkspaceState,
    projection: WorkspaceProjection,
    node: HierarchyNode | undefined,
    save: () => void,
    getState: () => WorkspaceState,
    renderDetail: () => void,
): void {
    const tabs = el('div', 'ws-detail-tabs');
    for (const [value, label] of [
        ['interactions', 'Interactions'],
        ['members', 'Members'],
        ['flow', 'Flow'],
        ['history', 'History'],
    ] as const) {
        if (
            value === 'members' &&
            !node?.children.length &&
            !projection.nodes.find((item) => item.id === (state.selected?.kind === 'node' ? state.selected.id : ''))
                ?.represented.length
        )
            continue;
        if (value === 'flow' && (!node?.node || !callable(node.node))) continue;
        const tab = button(
            label,
            () => {
                const current = getState();
                current.detail = value;
                current.detailScroll = 0;
                save();
                renderDetail();
            },
            state.detail === value ? 'active' : '',
        );
        tab.dataset.detailTab = value;
        tabs.append(tab);
    }
    detail.append(tabs);
}

function appendFlow(
    detail: HTMLElement,
    data: ReviewViewsData,
    node: HierarchyNode,
    inspect: Inspect,
    getState: () => WorkspaceState,
    renderDetail: () => void,
): boolean {
    if (!hasFlow(data, node.node!.id)) {
        const loading = el('p', 'muted', 'Loading local flow evidence…');
        detail.append(loading);
        void ensureFlow(data, node.node!.id)
            .then(() => {
                const current = getState();
                if (current.selected?.kind === 'node' && current.selected.id === node.id && current.detail === 'flow')
                    renderDetail();
            })
            .catch((error) => {
                loading.textContent = String(error);
            });
        return false;
    }
    detail.append(signatureDelta(data, node.node!, inspect));
    const flow = flowReview(data, node.node!.id, inspect);
    detail.append(
        flow ?? el('div', 'muted', 'No indexed local control-flow change. Interactions may still have changed.'),
    );
    return true;
}

// @topic viewer-dom-inspection
export function createWorkspaceDetail(options: WorkspaceDetailOptions): () => void {
    const {
        detail,
        data,
        inspect,
        index,
        getState,
        getProjection,
        selectedEdges,
        commit,
        save,
        selectEntity,
        renderOverview,
        renderHistory,
    } = options;
    const itemButton = (id: string, small = false) => memberButton(index, selectEntity, id, small);
    const renderMembers = (node: HierarchyNode | undefined, state: WorkspaceState, projection: WorkspaceProjection) => {
        const grouped = projection.nodes.find(
            (item) => state.selected?.kind === 'node' && item.id === state.selected.id,
        );
        const members = node?.children ?? grouped?.represented ?? [];
        const search = el('input');
        search.type = 'search';
        search.placeholder = 'Filter members';
        search.setAttribute('aria-label', 'Filter selected members');
        const rows = el('div', 'ws-member-list');
        let count = 30;
        const more = button(
            'More members',
            () => {
                count += 50;
                draw();
            },
            'text-button',
        );
        const draw = () => {
            rows.replaceChildren();
            const found = members.filter((id) => {
                const member = index.nodes.get(id)!;
                return (member.name + ' ' + member.path).toLowerCase().includes(search.value.toLowerCase());
            });
            for (const id of found.slice(0, count)) {
                const member = index.nodes.get(id)!,
                    row = el('div', 'ws-member-row');
                row.append(
                    el('span', member.status, mark(member.status)),
                    itemButton(id),
                    el('small', 'muted', member.kind),
                );
                rows.append(row);
            }
            more.hidden = found.length <= count;
        };
        search.oninput = () => {
            count = 30;
            draw();
        };
        detail.append(search, rows, more);
        draw();
    };
    function renderDetail() {
        const state = getState();
        const scroll = state.detailScroll ?? 0;
        detail.replaceChildren();
        const node = state.selected?.kind === 'node' ? index.nodes.get(state.selected.id) : undefined;
        const edges = selectedEdges();
        if (!state.selected) {
            renderOverview();
            detail.scrollTop = scroll;
            return;
        }
        const heading = el('div', 'ws-detail-head');
        const clear = button('×', () => commit({ ...getState(), selected: undefined }), 'ws-mini');
        clear.setAttribute('aria-label', 'Clear selection');
        const title =
            node?.node?.qualifiedName ??
            node?.path ??
            (state.selected.kind === 'bundle' ? 'Connection surface' : 'Grouped members');
        heading.append(el('h2', '', title || 'Project'), clear);
        detail.append(heading);
        if (node) appendNodeDetails(detail, node, state, data, inspect, index, getState, commit);
        if (state.selected.kind === 'bundle') appendBundleEndpoints(detail, state.selected, getProjection(), index);
        appendRelationshipMetrics(detail, index, edges);
        appendDetailTabs(detail, state, getProjection(), node, save, getState, renderDetail);
        if (state.detail === 'flow' && node?.node && callable(node.node)) {
            if (!appendFlow(detail, data, node, inspect, getState, renderDetail)) return;
        } else if (state.detail === 'history' || state.view === 'activity') renderHistory(node);
        else if (state.detail === 'members') renderMembers(node, state, getProjection());
        else
            renderWorkspaceInteractions(detail, index, node, edges, itemButton, inspect, () => {
                const current = getState();
                current.detail = 'members';
                save();
                renderDetail();
            });
        const sources = el('div', 'ws-source-actions');
        if (node?.node && node.kind !== 'file' && node.kind !== 'package' && node.kind !== 'unresolved')
            sources.append(
                button(
                    'Source',
                    () =>
                        inspect({
                            kind: 'decision-evidence',
                            id: node.node!.id,
                            label: 'Declaration',
                            fullDeclaration: true,
                        }),
                    'text-button',
                ),
            );
        if (node?.kind === 'file' || (node?.node?.file && node.kind !== 'package' && node.kind !== 'unresolved'))
            sources.append(button('File diff', () => inspect({ kind: 'file', path: node!.path }), 'text-button'));
        detail.append(sources);
        detail.scrollTop = scroll;
    }
    return renderDetail;
}
