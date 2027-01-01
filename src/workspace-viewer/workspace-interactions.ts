// @feature workspace-review-viewer

import { FAMILIES, type WorkspaceState } from '../workspace/model';
import type { EdgeDelta } from '../core/model';
import type { HierarchyNode } from '../workspace/model';
import type { WorkspaceIndex } from '../workspace/index';
import type { Inspect } from '../review-viewer/inspection';
import { element as el, button } from '../atlas-viewer/dom';
import { mark } from './format';
import { createWorkspaceInputActions, type WorkspaceInputOptions } from './workspace-events';
import { type WorkspaceFilterKey, type WorkspaceShell } from './workspace-controls';
import { choose } from './workspace-controls';
export type { WorkspaceInputActions } from './workspace-events';

function controlButton(text: string, className = ''): HTMLButtonElement {
    const button = el('button', className, text);
    button.type = 'button';
    return button;
}

function createWorkspaceToolbar(toolbar: HTMLElement, state: WorkspaceState) {
    const searchResults = el('div', 'ws-search-results');
    searchResults.hidden = true;
    const representations = el('div', 'ws-representations');
    representations.setAttribute('role', 'group');
    representations.setAttribute('aria-label', 'Representations of the same hierarchy');
    const viewButtons = new Map<string, HTMLButtonElement>();
    for (const [value, label, suffix] of [
        ['change', 'Change', ' view'],
        ['comparison', 'Compare'],
        ['map', 'Map'],
        ['matrix', 'Matrix'],
        ['activity', 'Activity'],
        ['runtime', 'Runtime', ' flow'],
    ] as const) {
        const button = controlButton(label, 'ws-view');
        if (suffix) {
            button.append(el('span', 'ws-view-suffix', suffix));
            button.setAttribute('aria-label', label + suffix);
        }
        button.dataset.representation = value;
        viewButtons.set(value, button);
        representations.append(button);
    }
    const search = el('input');
    search.type = 'search';
    search.value = state.query;
    search.placeholder = 'Find file, type or function';
    search.setAttribute('aria-label', 'Search full hierarchy');
    const searchWrap = el('div', 'ws-search');
    searchWrap.append(search, searchResults);
    const family = choose(
        [
            ['all', 'All links'],
            ...FAMILIES.map((item) => [item, item[0]!.toUpperCase() + item.slice(1)] as [string, string]),
        ],
        state.filter.family,
        'Relationship family',
    );
    const measure = choose(
        [
            ['consumers', 'Width: sources'],
            ['files', 'Width: files'],
            ['sites', 'Width: sites per kind'],
            ['surface', 'Width: target surface'],
        ],
        state.measure,
        'Connection strength measure',
    );
    const layoutChoice = choose(
        [
            ['cluster', 'Clustered'],
            ['hierarchy', 'Hierarchy'],
        ],
        state.layout ?? 'cluster',
        'Map layout',
    );
    const filters = el('details', 'ws-filters');
    filters.append(el('summary', '', 'Filters'));
    const filterInputs = {} as Record<WorkspaceFilterKey, HTMLInputElement>;
    const check = (text: string, key: WorkspaceFilterKey) => {
        const label = el('label'),
            input = el('input');
        input.type = 'checkbox';
        input.checked = state.filter[key];
        input.setAttribute('aria-label', text);
        filterInputs[key] = input;
        label.append(input, document.createTextNode(text));
        filters.append(label);
    };
    check('Include tests', 'tests');
    check('Include generated', 'generated');
    check('Changed relationships only', 'changesOnly');
    filters.append(layoutChoice, family, measure);
    filters.append(
        el(
            'small',
            'muted',
            'Tests/generated use analyzer tags; untagged paths are not a certified product population.',
        ),
    );
    toolbar.append(representations, searchWrap, filters);
    return { searchResults, viewButtons, search, family, measure, layoutChoice, filterInputs };
}

// @topic viewer-dom-inspection
export function createWorkspaceShell(state: WorkspaceState): WorkspaceShell {
    const root = el('section', 'ws-workspace');
    root.id = 'project-view';
    const toolbar = el('div', 'ws-toolbar');
    const navigation = el('div', 'ws-trailbar'),
        content = el('div', 'ws-content'),
        stage = el('div', 'ws-stage-host'),
        detail = el('aside', 'ws-detail');
    detail.setAttribute('aria-label', 'Selected interactions');
    const footer = el('div', 'ws-status');
    footer.setAttribute('role', 'status');
    root.append(toolbar, navigation, content, footer);
    content.append(stage, detail);
    const controls = createWorkspaceToolbar(toolbar, state);
    const guidebar = el('div', 'ws-guidebar');
    root.insertBefore(guidebar, content);
    const historyControls = el('div', 'ws-history-controls');
    historyControls.hidden = true;
    root.insertBefore(historyControls, content);
    const back = controlButton('←', 'ws-mini');
    back.setAttribute('aria-label', 'Previous investigation');
    const forward = controlButton('→', 'ws-mini');
    forward.setAttribute('aria-label', 'Next investigation');
    const trail = el('nav', 'ws-breadcrumbs');
    trail.setAttribute('aria-label', 'Hierarchy location');
    navigation.append(back, forward, trail);
    const center = controlButton('Locate selection', 'text-button');
    navigation.append(center);
    return {
        root,
        navigation,
        stage,
        detail,
        footer,
        ...controls,
        guidebar,
        historyControls,
        back,
        forward,
        trail,
        center,
    };
}

// @topic viewer-dom-inspection
export function bindWorkspaceInputs(shell: WorkspaceShell, options: WorkspaceInputOptions): void {
    const actions = createWorkspaceInputActions(shell, options);
    for (const [value, button] of shell.viewButtons) {
        button.addEventListener('click', () => actions.view(value as WorkspaceState['view']));
    }
    shell.search.oninput = actions.search;
    shell.search.onfocus = actions.search;
    shell.family.onchange = () => actions.family(shell.family.value);
    shell.measure.onchange = () => actions.measure(shell.measure.value);
    shell.layoutChoice.onchange = () => actions.layout(shell.layoutChoice.value);
    for (const [key, input] of Object.entries(shell.filterInputs) as [WorkspaceFilterKey, HTMLInputElement][]) {
        input.onchange = () => actions.filter(key, input.checked);
    }
    shell.back.addEventListener('click', () => actions.undo(-1));
    shell.forward.addEventListener('click', () => actions.undo(1));
    shell.center.addEventListener('click', actions.locate);
    shell.root.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') shell.searchResults.hidden = true;
    });
}

type ItemButton = (id: string, small?: boolean) => HTMLButtonElement;

function interactionRow(
    edge: EdgeDelta,
    node: HierarchyNode | undefined,
    index: WorkspaceIndex,
    itemButton: ItemButton,
    inspect: Inspect,
): HTMLElement {
    const row = el('div', 'ws-interaction ' + edge.status);
    row.dataset.relationship = edge.id;
    const crate = index.rust.get(edge.id);
    const line = el('div', 'ws-interaction-route');
    line.append(
        el('span', 'ws-delta', mark(edge.status)),
        itemButton(crate ? (index.nodes.get(edge.source)?.parent ?? edge.source) : edge.source, true),
        el('span', 'muted', '→'),
        itemButton(crate ? (index.nodes.get(edge.target)?.parent ?? edge.target) : edge.target, true),
    );
    row.append(line);
    const from = index.nodes.get(edge.source)!,
        to = index.nodes.get(edge.target)!;
    const counts = edge.changes
        ? `${edge.changes.beforeSites} → ${edge.changes.afterSites}`
        : String(edge.evidence.length);
    const metadata = el(
        'div',
        'small muted',
        crate
            ? `${edge.kind} · ${crate.from} → ${crate.to} · ${crate.dependencyKind}${crate.platform ? ' · ' + crate.platform : ''}${crate.features ? ' · optional: ' + (crate.features.join(', ') || 'no feature') : ''}`
            : `${edge.kind} · ${counts} sites${node ? (index.within(edge.source, node.id) && index.within(edge.target, node.id) ? ' · internal' : index.within(edge.target, node.id) ? ' · incoming' : ' · outgoing') : ''}`,
    );
    row.append(metadata, el('div', 'ws-interaction-paths', `${from?.path ?? '?'} → ${to?.path ?? '?'}`));
    if (!crate)
        row.append(
            el(
                'small',
                'ws-consumer-tags',
                (['before', 'after'] as const)
                    .filter((side) => edge[side])
                    .map((side) => {
                        const tag = from?.node?.[side]?.test;
                        return `${side}: ${tag === true ? 'test-tagged' : tag === false ? 'untagged' : 'tag unknown'}`;
                    })
                    .join(' · '),
            ),
        );
    const evidence = crate
        ? button(
              'Cargo.toml line',
              () =>
                  inspect({
                      kind: 'source-lines',
                      label: `Cargo.toml · ${crate.from} → ${crate.to} (${crate.dependencyKind})`,
                      before: edge.before?.evidence[0],
                      after: edge.after?.evidence[0],
                  }),
              'ws-evidence-button',
          )
        : button('Call / use', () => inspect({ kind: 'edge', id: edge.id }), 'ws-evidence-button');
    evidence.setAttribute(
        'aria-label',
        crate
            ? `Open Cargo.toml line of ${crate.from} depending on ${crate.to}`
            : `Inspect evidence for ${from?.name} to ${to?.name}`,
    );
    row.append(evidence);
    const identity = el('details', 'ws-evidence-identity');
    identity.append(el('summary', 'small muted', 'Canonical relationship ID'), el('code', 'filepath', edge.id));
    row.append(identity);
    return row;
}

function drawInteractionRows(
    list: HTMLElement,
    more: HTMLButtonElement,
    ordered: EdgeDelta[],
    count: number,
    query: string,
    node: HierarchyNode | undefined,
    edges: EdgeDelta[],
    index: WorkspaceIndex,
    itemButton: ItemButton,
    inspect: Inspect,
): void {
    list.replaceChildren();
    const matches = ordered.filter((edge) =>
        `${index.nodes.get(edge.source)?.node?.qualifiedName} ${index.file(edge.source)} ${index.nodes.get(edge.target)?.node?.qualifiedName} ${index.file(edge.target)} ${edge.kind}`
            .toLowerCase()
            .includes(query),
    );
    for (const edge of matches.slice(0, count)) list.append(interactionRow(edge, node, index, itemButton, inspect));
    more.hidden = matches.length <= count;
    if (!matches.length)
        list.append(
            el(
                'p',
                'muted',
                edges.length
                    ? 'No matching interactions.'
                    : 'No indexed interaction in this scope. Missing or unresolved source can hide consumers.',
            ),
        );
}

// @topic viewer-dom-inspection
export function renderWorkspaceInteractions(
    detail: HTMLElement,
    index: WorkspaceIndex,
    node: HierarchyNode | undefined,
    edges: EdgeDelta[],
    itemButton: ItemButton,
    inspect: Inspect,
    showMembers: () => void,
): void {
    if (node?.children.length) {
        const preview = el('div', 'ws-members-preview');
        for (const id of [...node.children]
            .sort(
                (a, b) =>
                    Number(index.nodes.get(a)!.status === 'unchanged') -
                    Number(index.nodes.get(b)!.status === 'unchanged'),
            )
            .slice(0, 8))
            preview.append(itemButton(id, true));
        if (node.children.length > 8)
            preview.append(button(`${node.children.length} members`, showMembers, 'text-button'));
        detail.append(preview);
    }
    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Filter interactions';
    search.setAttribute('aria-label', 'Search selected interactions');
    const list = el('div', 'ws-interactions');
    let count = 20;
    const more = button(
        'More interactions',
        () => {
            count += 30;
            drawInteractionRows(
                list,
                more,
                ordered,
                count,
                search.value.toLowerCase(),
                node,
                edges,
                index,
                itemButton,
                inspect,
            );
        },
        'text-button',
    );
    const ordered = [...edges].sort(
        (a, b) =>
            Number(a.status === 'unchanged') - Number(b.status === 'unchanged') ||
            Number(a.status === 'modified') - Number(b.status === 'modified') ||
            a.id.localeCompare(b.id),
    );
    search.oninput = () => {
        count = 20;
        drawInteractionRows(
            list,
            more,
            ordered,
            count,
            search.value.toLowerCase(),
            node,
            edges,
            index,
            itemButton,
            inspect,
        );
    };
    detail.append(search, list, more);
    drawInteractionRows(
        list,
        more,
        ordered,
        count,
        search.value.toLowerCase(),
        node,
        edges,
        index,
        itemButton,
        inspect,
    );
}
