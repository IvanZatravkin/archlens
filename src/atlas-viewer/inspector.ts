// @feature standalone-code-atlas

import { renderDeclarationChange } from './declaration';
import { isChanged, occurrences, sites } from '../atlas';
import type { EdgeDelta } from '../core/model';
import { AtlasState } from './state';
import { badge, button, declarationView, element, heading, kindLabel, sourceView } from './dom';
// @topic viewer-dom-inspection
export interface InspectorActions {
    refresh(): void;
    select(id: string): void;
    selectChange(id: string): void;
    reveal(id: string): void;
    list(group?: string): void;
    saveNotes(): void;
}
function relationTitle(edge: EdgeDelta, state: AtlasState): string {
    return `${state.index.entities.get(edge.source)?.node?.qualifiedName ?? state.index.entities.get(edge.source)?.name ?? edge.source} → ${state.index.entities.get(edge.target)?.name ?? edge.target}`;
}
// @topic viewer-dom-inspection
export function relationRow(edge: EdgeDelta, state: AtlasState, activate: () => void): HTMLElement {
    const row = button('', activate, 'relation-row');
    row.dataset.relationId = edge.id;
    const labels = element('div', 'relation-labels');
    labels.append(
        element('strong', '', relationTitle(edge, state)),
        element('span', 'muted', state.index.entities.get(edge.source)?.path ?? ''),
    );
    row.append(labels, badge(kindLabel(edge.kind)), badge(sites(edge, state.revision) + ' sites'));
    if (isChanged(edge)) row.append(badge(edge.status === 'unchanged' ? 'context ~' : edge.status, 'change-badge'));
    return row;
}
// @topic viewer-dom-inspection
export function renderInspector(host: HTMLElement, state: AtlasState, actions: InspectorActions): void {
    host.replaceChildren();
    const index = state.index,
        selected = state.selected ? index.entities.get(state.selected) : undefined;
    const intro = element('div', 'inspector-intro');
    intro.append(
        element(
            'div',
            'eyebrow',
            state.inspectorTab === 'changes' && !state.selectedEdge ? 'CODE REVIEW' : 'RELATIONSHIP WORKSPACE',
        ),
    );
    intro.append(element('h2', '', selected?.node?.qualifiedName ?? selected?.name ?? 'Explore the code atlas'));
    intro.append(
        element(
            'p',
            'muted',
            selected
                ? selected.path || 'Observed external dependency'
                : 'Select a function to see consumers grouped by module. Expand only the parts you need.',
        ),
    );
    if (selected) {
        const tags = element('div', 'tag-row');
        tags.append(
            badge(selected.kind),
            badge(selected.status),
            badge(selected.node?.component ? 'contains JSX' : 'static evidence'),
        );
        intro.append(tags);
    }
    host.append(intro);
    const tabs = element('div', 'inspector-tabs');
    for (const [id, label] of [
        ['usages', 'Relationships'],
        ['code', state.selectedEdge ? 'Consumer code' : 'Code'],
        ['changes', 'Change evidence'],
    ] as const) {
        const b = button(
            label,
            () => {
                state.inspectorTab = id;
                actions.refresh();
            },
            state.inspectorTab === id ? 'active' : '',
        );
        b.dataset.inspectorTab = id;
        tabs.append(b);
    }
    host.append(tabs);
    const content = element('div', 'inspector-body');
    host.append(content);
    const edge = state.selectedEdge ? index.edges.get(state.selectedEdge) : undefined;
    if (edge && !index.accepts(edge, state.query()))
        content.append(
            element(
                'p',
                'hint',
                'The selected relationship is outside the active filters. It remains available here as your investigation anchor.',
            ),
        );
    if (state.inspectorTab === 'code') {
        if (!edge) {
            content.append(element('p', 'hint', 'Choose a relationship or occurrence to inspect the consumer.'));
            if (selected?.node && selected.kind !== 'package') {
                content.append(heading('Selected declaration'), declarationView(index, selected.id, state.sourceSide));
            }
        } else renderCode(content, edge, state, actions);
    } else if (state.inspectorTab === 'changes') {
        if (edge) renderChanges(content, edge, state, actions);
        else if (!renderDeclarationChange(content, state, actions.refresh, actions.selectChange)) {
            content.append(
                heading('Comparison scope'),
                element('p', '', `${index.review.base.label} → ${index.review.head.label}`),
                element(
                    'p',
                    'hint',
                    'Select a relationship to inspect topology, usage, contract and import-route changes separately.',
                ),
            );
            const changed = index.query(state.query({ preset: 'changes', revision: 'delta', limit: 20 }));
            content.append(
                element('p', 'muted', changed.total + ' changed/context-changed relationships in this selection.'),
            );
            for (const e of changed.items)
                content.append(
                    relationRow(e, state, () => {
                        state.inspectEdge(e.id);
                        state.inspectorTab = 'changes';
                        actions.refresh();
                    }),
                );
        }
    } else if (state.bundleIds) {
        const all = state.bundleIds.map((id) => index.edges.get(id)!).filter((e) => index.accepts(e, state.query()));
        content.append(
            heading('Connection bundle'),
            element(
                'p',
                'muted',
                `${all.length} matching of ${state.bundleIds.length} underlying relations. Every member is inspectable.`,
            ),
            button(
                'Return to grouped relationships',
                () => {
                    state.bundleIds = undefined;
                    actions.refresh();
                },
                'quiet',
            ),
        );
        const start = state.bundleOffset;
        for (const e of all.slice(start, start + 12))
            content.append(
                relationRow(e, state, () => {
                    state.inspectEdge(e.id);
                    actions.refresh();
                }),
            );
        const pager = element('div', 'pager');
        if (start)
            pager.append(
                button('← Previous', () => {
                    state.bundleOffset = Math.max(0, start - 12);
                    actions.refresh();
                }),
            );
        if (start + 12 < all.length)
            pager.append(
                button('Next 12 →', () => {
                    state.bundleOffset += 12;
                    actions.refresh();
                }),
            );
        content.append(pager);
    } else {
        const query = index.query(state.query({ limit: 1 }));
        const metrics = element('div', 'usage-metrics');
        for (const [n, label] of [
            [query.consumers, 'consumers'],
            [query.total, 'relationships'],
            [query.occurrences, state.revision === 'delta' ? 'max sites / relation' : 'usage sites'],
        ] as const) {
            const c = element('div');
            c.append(element('strong', '', String(n)), element('span', '', label));
            metrics.append(c);
        }
        content.append(metrics);
        if (state.revision === 'delta')
            content.append(
                element(
                    'p',
                    'hint',
                    'Change view uses per-relationship maximum before/after site counts, not a combined runtime graph.',
                ),
            );
        if (!query.total)
            content.append(
                element(
                    'p',
                    'empty',
                    'No indexed relationships match this selection and these filters. This does not prove there are no dynamic consumers.',
                ),
            );
        else {
            content.append(
                heading(
                    state.preset === 'dependencies' || state.preset === 'types'
                        ? 'Dependencies by module'
                        : 'Consumers by module',
                ),
            );
            for (const group of query.groups) {
                const card = element('section', 'usage-group');
                card.dataset.group = group.id;
                const top = element('div', 'group-heading');
                top.append(
                    button(
                        (state.openGroups.has(group.id) ? '▾ ' : '▸ ') + group.name,
                        () => {
                            if (state.openGroups.has(group.id)) state.openGroups.delete(group.id);
                            else state.openGroups.add(group.id);
                            actions.refresh();
                        },
                        'group-title',
                    ),
                );
                top.append(button('Reveal', () => actions.reveal(group.id), 'small'));
                card.append(
                    top,
                    element(
                        'p',
                        'group-counts',
                        `${group.consumers} consumers · ${group.relations} relations · ${group.occurrences} sites`,
                    ),
                );
                if (state.openGroups.has(group.id)) {
                    for (const id of group.edgeIds.slice(0, 5)) {
                        const e = index.edges.get(id)!;
                        card.append(
                            relationRow(e, state, () => {
                                state.inspectEdge(id);
                                actions.refresh();
                            }),
                        );
                    }
                    card.append(
                        button(
                            `Inspect all ${group.relations} in list →`,
                            () => actions.list(group.id),
                            'quiet group-list',
                        ),
                    );
                }
                content.append(card);
            }
            content.append(button('Open complete relationship list', () => actions.list(), 'wide secondary'));
        }
    }
    if (state.selected || state.selectedEdge) {
        const noteId = state.selectedEdge ?? state.selected!;
        const notes = element('details', 'notes-box');
        notes.append(element('summary', '', 'Review note · saved locally when available'));
        const area = element('textarea');
        area.rows = 3;
        area.placeholder = 'What needs verification?';
        area.value = state.notes[noteId] ?? '';
        area.setAttribute('aria-label', 'Review note');
        area.addEventListener('input', () => {
            state.notes[noteId] = area.value;
            actions.saveNotes();
        });
        notes.append(area);
        host.append(notes);
    }
}
function renderCode(host: HTMLElement, edge: EdgeDelta, state: AtlasState, actions: InspectorActions) {
    host.append(heading(relationTitle(edge, state)));
    const toolbar = element('div', 'side-tabs');
    for (const side of ['base', 'head'] as const) {
        const n = occurrences(edge, side).length;
        const b = button(
            `${side === 'base' ? 'Before' : 'After'} · ${n} sites`,
            () => {
                state.sourceSide = side;
                state.occurrenceIndex = Math.min(state.occurrenceIndex, Math.max(0, n - 1));
                actions.refresh();
            },
            state.sourceSide === side ? 'active' : '',
        );
        b.dataset.sourceSide = side;
        toolbar.append(b);
    }
    host.append(toolbar);
    const occ = occurrences(edge, state.sourceSide),
        current = occ[state.occurrenceIndex];
    if (occ.length) {
        const pager = element('div', 'occurrence-pager');
        const prev = button('←', () => {
            state.occurrenceIndex = Math.max(0, state.occurrenceIndex - 1);
            actions.refresh();
        });
        prev.disabled = state.occurrenceIndex === 0;
        const next = button('→', () => {
            state.occurrenceIndex = Math.min(occ.length - 1, state.occurrenceIndex + 1);
            actions.refresh();
        });
        next.disabled = state.occurrenceIndex === occ.length - 1;
        const input = element('input');
        input.type = 'number';
        input.min = '1';
        input.max = String(occ.length);
        input.value = String(state.occurrenceIndex + 1);
        input.setAttribute('aria-label', 'Occurrence number');
        input.addEventListener('change', () => {
            state.occurrenceIndex = Math.min(occ.length - 1, Math.max(0, Number(input.value) - 1 || 0));
            actions.refresh();
        });
        pager.append(prev, element('span', '', 'Site'), input, element('span', '', `of ${occ.length}`), next);
        host.append(pager);
    }
    const route = current?.route;
    if (route) {
        const details = element('div', 'route-evidence');
        details.append(
            badge(edge.certainty === 'compiler' ? 'compiler-resolved declaration' : 'syntax-observed'),
            element(
                'p',
                '',
                route.via === 'reexport'
                    ? 'Imported through a re-export, not a direct reach into the implementation.'
                    : route.via === 'direct'
                      ? 'Direct import to the implementation file. Public/internal policy is not configured.'
                      : route.via === 'local'
                        ? 'Same-file reference.'
                        : route.via === 'external'
                          ? 'External package import; implementation not indexed.'
                          : 'Import route is not resolved for this usage.',
            ),
        );
        if (route.specifier) details.append(element('code', '', route.specifier));
        if (route.entryFile)
            details.append(
                element(
                    'small',
                    '',
                    route.entryFile +
                        (route.entryFile !== route.implementationFile ? ' → ' + route.implementationFile : ''),
                ),
            );
        host.append(details);
    }
    host.append(sourceView(state.index, edge, state.sourceSide, state.occurrenceIndex));
    const controls = element('div', 'source-actions');
    controls.append(
        button('Follow consumer', () => actions.select(edge.source), 'primary'),
        button('Follow dependency', () => actions.select(edge.target), 'secondary'),
        button(
            'Enclosing declaration',
            () => {
                const existing = host.querySelector('.owner-preview');
                if (existing) {
                    existing.remove();
                    return;
                }
                const owner = sourceView(state.index, edge, state.sourceSide, state.occurrenceIndex, true);
                owner.classList.add('owner-preview');
                host.append(owner);
            },
            'quiet',
        ),
    );
    host.append(controls);
    host.append(
        element(
            'p',
            'hint',
            'A compiler-resolved declaration is not proof of runtime dispatch. Follow the consumer to continue the investigation; Back restores the previous anchor.',
        ),
    );
}
function renderChanges(host: HTMLElement, edge: EdgeDelta, state: AtlasState, actions: InspectorActions) {
    host.append(heading(relationTitle(edge, state)));
    const c = edge.changes;
    const list = element('dl', 'change-facts');
    for (const [label, value] of [
        ['Topology', c?.topology ?? edge.status],
        [
            'Usage sites',
            `${c?.beforeSites ?? edge.before?.evidence.length ?? 0} → ${c?.afterSites ?? edge.after?.evidence.length ?? 0}`,
        ],
        ['Usage text', c?.usage ? 'Changed' : 'No observed change'],
        ['Caller body', c?.context ? 'Changed; inspect surrounding logic' : 'No observed source change'],
        [
            'Target signature',
            c && c.contract === null ? 'Comparison unavailable' : c?.contract ? 'Changed' : 'No observed change',
        ],
        ['Import route', c?.route ? 'Changed' : 'No observed change'],
    ]) {
        list.append(element('dt', '', label), element('dd', '', value));
    }
    host.append(list);
    host.append(
        heading('Observed history interval'),
        element('p', '', `${state.index.review.base.label} → ${state.index.review.head.label}`),
        element(
            'p',
            'hint',
            'Only these two snapshots were analyzed. This is not a claim about the first introducing commit, nor proof of behavioral equivalence.',
        ),
    );
    for (const side of ['base', 'head'] as const) {
        const occ = occurrences(edge, side);
        host.append(heading(side === 'base' ? 'Before usage' : 'After usage'));
        if (!occ.length) host.append(element('p', 'muted', 'Not present in this snapshot.'));
        for (const [i, o] of occ.slice(0, 4).entries()) {
            const box = element('div', 'change-snippet');
            box.append(
                element('pre', '', o.text || `${o.location.file}:${o.location.line}`),
                button(
                    'Inspect source',
                    () => {
                        state.inspectEdge(edge.id, side, i);
                        actions.refresh();
                    },
                    'quiet',
                ),
            );
            host.append(box);
        }
        if (occ.length > 4)
            host.append(
                element('p', 'hint', `Showing 4 of ${occ.length}. Consumer code can inspect every occurrence.`),
            );
    }
}
