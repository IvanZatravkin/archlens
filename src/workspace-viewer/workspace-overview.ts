// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import { selectedEvents, selectedPaths, activityForPaths } from '../workspace/history';
import type { HierarchyNode, WorkspaceProjection, WorkspaceState } from '../workspace/model';
import { ROOT, type WorkspaceIndex } from '../workspace/index';
import { buildGuide, type GuideCategory, type GuideItem } from '../workspace/guide';
import type { MapHandle } from './map';
import { mark } from './format';
import { choose } from './workspace-controls';

type WorkspaceOverviewOptions = {
    detail: HTMLElement;
    guidebar: HTMLElement;
    search: HTMLInputElement;
    searchResults: HTMLElement;
    trail: HTMLElement;
    center: HTMLButtonElement;
    index: WorkspaceIndex;
    guideCache: Map<string, ReturnType<typeof buildGuide>>;
    getState: () => WorkspaceState;
    getProjection: () => WorkspaceProjection;
    getAllProjection: () => WorkspaceProjection;
    getMap: () => MapHandle | undefined;
    layoutProjection: (state: WorkspaceState) => WorkspaceProjection;
    commit: (next: WorkspaceState, structure?: boolean, anchor?: string, revealId?: string) => void;
    updateHistoryButtons: () => void;
    selectEntity: (id: string) => void;
    renderHistory: (node?: HierarchyNode) => void;
};

// @topic viewer-dom-inspection
export function workspaceHeat(
    index: WorkspaceIndex,
    state: WorkspaceState,
    allProjection: WorkspaceProjection,
): Map<string, ReturnType<typeof activityForPaths>> {
    const events = selectedEvents(index.history, state);
    const heat = new Map<string, ReturnType<typeof activityForPaths>>();
    for (const node of allProjection.nodes) {
        const paths = new Set<string>();
        const ids = node.entityId ? [node.entityId] : node.represented;
        for (const id of ids) for (const path of selectedPaths(index, id)) paths.add(path);
        if (index.history) heat.set(node.id, activityForPaths(events, paths));
    }
    return heat;
}

function renderSearch(options: WorkspaceOverviewOptions): void {
    const { getState, searchResults, index, selectEntity, getMap, getProjection } = options;
    const state = getState();
    searchResults.replaceChildren();
    searchResults.hidden = !state.query.trim();
    if (searchResults.hidden) return;
    const found = index.search(state.query, 0, 30);
    searchResults.append(el('small', 'muted', `${found.total} matches · full index`));
    for (const node of found.rows) {
        const result = button(
            '',
            () => {
                searchResults.hidden = true;
                selectEntity(node.id);
                requestAnimationFrame(() => getMap()?.focus(getProjection().representatives.get(node.id) ?? node.id));
            },
            'ws-search-row',
        );
        result.dataset.searchResult = node.id;
        result.append(
            el('strong', '', `${mark(node.status)} ${node.node?.qualifiedName ?? node.name}`),
            el('small', 'filepath', node.path),
        );
        searchResults.append(result);
    }
    if (found.total > found.rows.length)
        searchResults.append(
            el('small', 'muted', 'First 30 matches. Refine the search to reach any indexed path or declaration.'),
        );
}

function renderTrail(options: WorkspaceOverviewOptions): void {
    const { getState, getProjection, trail, index, commit, selectEntity, center, updateHistoryButtons } = options;
    const state = getState();
    const projection = getProjection();
    trail.replaceChildren();
    trail.append(button('Project', () => commit({ ...getState(), selected: undefined }), 'crumb'));
    if (state.selected?.kind === 'node') {
        const node = index.nodes.get(state.selected.id);
        if (node)
            for (const id of [...(index.ancestors.get(node.id) ?? []), node.id].filter((item) => item !== ROOT)) {
                const crumb = index.nodes.get(id)!;
                const item = button(crumb.name, () => selectEntity(id), 'crumb');
                item.title = crumb.path;
                if (id === node.id) item.setAttribute('aria-current', 'location');
                trail.append(item);
            }
    } else if (state.selected?.kind === 'bundle') {
        const label = (id: string) =>
            projection.nodes.find((node) => node.id === id)?.path ||
            projection.nodes.find((node) => node.id === id)?.label ||
            index.nodes.get(id)?.path ||
            index.nodes.get(id)?.name ||
            'Grouped members';
        trail.append(el('span', 'ws-current', label(state.selected.source) + ' → ' + label(state.selected.target)));
    }
    center.hidden = state.selected?.kind !== 'node';
    updateHistoryButtons();
}

function guideItems(options: WorkspaceOverviewOptions) {
    const { getState, guideCache, index } = options;
    const state = getState();
    const key = [state.filter.family, state.filter.tests, state.filter.generated].join('|');
    let guide = guideCache.get(key);
    if (!guide) {
        guide = buildGuide(index, state.filter);
        guideCache.set(key, guide);
    }
    const category = (state.guideCategory ?? 'boundaries') as GuideCategory;
    return { guide, category, items: guide.items.filter((item) => item.category === category) };
}

function activateGuide(options: WorkspaceOverviewOptions, item: GuideItem, position: number): void {
    const { getState, index, layoutProjection, commit, getAllProjection, getProjection, getMap } = options;
    const next = structuredClone(getState());
    next.guideCursor = position;
    next.guideCategory = item.category;
    next.detail = 'interactions';
    next.pins = [...new Set([...next.pins, ...item.entityIds])];
    for (const id of item.entityIds)
        next.expanded = [...new Set([...next.expanded, ...(index.ancestors.get(id) ?? [])])];
    next.selected = item.selection;
    const projection = layoutProjection(next);
    commit(next, projection.key !== getAllProjection().key);
    const focus = () => {
        const currentProjection = getProjection();
        const map = getMap();
        if (item.selection.kind === 'bundle')
            map?.focusPair(
                currentProjection.representatives.get(item.selection.source) ?? item.selection.source,
                currentProjection.representatives.get(item.selection.target) ?? item.selection.target,
            );
        else map?.reveal(currentProjection.representatives.get(item.selection.id) ?? item.selection.id);
    };
    if (getMap()?.host.dataset.ready === 'true') focus();
    else getMap()?.host.addEventListener('workspace-layout', focus, { once: true });
}

function renderGuidebar(options: WorkspaceOverviewOptions): void {
    const { getState, guidebar, commit } = options;
    const state = getState();
    guidebar.replaceChildren();
    if (state.view === 'change') return;
    const { guide, category, items } = guideItems(options);
    const choices = choose(
        [
            ['boundaries', `Connections (${guide.counts.boundaries})`],
            ['contracts', `Contracts (${guide.counts.contracts})`],
            ['areas', `Changed areas (${guide.counts.areas})`],
            ['inputs', `Missing inputs (${guide.counts.inputs})`],
        ],
        category,
        'Review entry points',
    );
    choices.onchange = () =>
        commit({ ...getState(), guideCategory: choices.value, guideCursor: undefined, selected: undefined });
    const show = button('Change guide', () => commit({ ...getState(), selected: undefined }), 'ws-guide-home');
    const prev = button(
        '‹',
        () => {
            const position = Math.max(0, (getState().guideCursor ?? 1) - 1);
            if (items[position]) activateGuide(options, items[position]!, position);
        },
        'ws-mini',
    );
    prev.setAttribute('aria-label', 'Previous review group');
    prev.disabled = state.guideCursor === undefined || state.guideCursor === 0;
    const next = button(
        '›',
        () => {
            const position = (getState().guideCursor ?? -1) + 1;
            if (items[position]) activateGuide(options, items[position]!, position);
        },
        'ws-mini',
    );
    next.setAttribute('aria-label', 'Next review group');
    next.disabled = !items.length || (state.guideCursor ?? -1) >= items.length - 1;
    const position = el(
        'span',
        'small muted',
        state.guideCursor === undefined ? `${items.length} groups` : `${state.guideCursor + 1} / ${items.length}`,
    );
    guidebar.append(show, choices, prev, position, next);
}

function appendGuideList(
    list: HTMLElement,
    more: HTMLButtonElement,
    items: GuideItem[],
    options: WorkspaceOverviewOptions,
    limit: number,
): void {
    list.replaceChildren();
    items.slice(0, limit).forEach((item, i) => {
        const row = button('', () => activateGuide(options, item, i), 'ws-boundary ws-guide-item');
        row.dataset.guideId = item.id;
        if (item.selection.kind === 'bundle')
            row.dataset.connection = JSON.stringify([item.selection.source, item.selection.target]);
        row.append(el('strong', '', item.title), el('span', '', item.facts));
        list.append(row);
    });
    more.hidden = items.length <= limit;
    if (!items.length)
        list.append(
            el('p', 'muted', 'No indexed changes in this category. Other categories and all files remain available.'),
        );
}

function appendOverviewFiles(detail: HTMLElement, index: WorkspaceIndex, selectEntity: (id: string) => void): void {
    const changed = [...index.nodes.values()].filter((node) => node.kind === 'file' && node.status !== 'unchanged');
    const files = el('details', 'ws-overview-files');
    files.append(el('summary', '', `All ${changed.length} changed files`));
    const fileSearch = el('input');
    fileSearch.type = 'search';
    fileSearch.placeholder = 'Find changed file';
    fileSearch.setAttribute('aria-label', 'Find changed file in overview');
    const rows = el('div');
    const render = () => {
        rows.replaceChildren();
        const matches = changed.filter((node) => node.path.toLowerCase().includes(fileSearch.value.toLowerCase()));
        for (const node of matches.slice(0, 60)) {
            const item = button(`${mark(node.status)} ${node.path}`, () => selectEntity(node.id), 'ws-changed-file');
            item.dataset.changedFile = node.path;
            rows.append(item);
        }
        if (matches.length > 60)
            rows.append(
                el('small', 'muted', `${matches.length} matches; refine search or use Files for paged inventory.`),
            );
    };
    fileSearch.oninput = render;
    render();
    files.append(fileSearch, rows);
    detail.append(files);
}

function renderOverview(options: WorkspaceOverviewOptions): void {
    const { detail, index, selectEntity, renderHistory, getState } = options;
    const state = getState();
    const { guide, category, items } = guideItems(options);
    detail.append(
        el('h2', '', 'Review changes'),
        el(
            'div',
            'small muted',
            `${guide.changedFiles} changed files · ${items.length} ${category === 'inputs' ? 'input gaps' : 'review groups'}`,
        ),
    );
    const labels = {
        boundaries: 'Cross-module interaction changes',
        contracts: 'New, removed or edited contracts',
        areas: 'Change footprint by module',
        inputs: 'Missing input is not an external dependency',
    };
    detail.append(el('h3', '', labels[category]));
    const list = el('div', 'ws-boundary-list ws-guide-list');
    let limit = 16;
    const more = button(
        'More review groups',
        () => {
            limit += 24;
            appendGuideList(list, more, items, options, limit);
        },
        'text-button',
    );
    detail.append(list, more);
    appendGuideList(list, more, items, options, limit);
    appendOverviewFiles(detail, index, selectEntity);
    if (state.view === 'activity') renderHistory();
}

// @topic viewer-dom-inspection
export function createWorkspaceOverview(options: WorkspaceOverviewOptions) {
    return {
        renderSearch: () => renderSearch(options),
        renderTrail: () => renderTrail(options),
        renderGuidebar: () => renderGuidebar(options),
        renderOverview: () => renderOverview(options),
    };
}
