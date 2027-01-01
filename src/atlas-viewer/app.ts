// @feature standalone-code-atlas

import { AtlasIndex, ROOT } from '../atlas';
import { changedDeclarations } from '../atlas/changes';
import type { AtlasData, Bundle, Projection, Revision } from '../atlas/model';
import { project } from '../atlas/projection';
import { element, button, badge } from './dom';
import { AtlasState } from './state';
import { exportSession, importSession } from './session';
import { LayoutService } from './layout';
import { AtlasMap } from './map';
import { relationRow, renderInspector } from './inspector';
const data = JSON.parse(document.getElementById('atlas-data')!.textContent!) as AtlasData;
const index = new AtlasIndex(data),
    state = new AtlasState(index),
    service = new LayoutService();
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let projection: Projection | undefined,
    generation = 0,
    ready = false,
    searchOffset = 0,
    storageAvailable = true;
const storageKey = 'archlens.atlas.' + data.review.fingerprint;
try {
    const stored = localStorage.getItem(storageKey);
    if (stored) state.notes = JSON.parse(stored);
    localStorage.setItem(storageKey, JSON.stringify(state.notes));
} catch {
    storageAvailable = false;
}
function saveNotes() {
    try {
        localStorage.setItem(storageKey, JSON.stringify(state.notes));
    } catch {
        storageAvailable = false;
    }
    $('storage-message').textContent = storageAvailable
        ? 'Notes saved on this device'
        : 'Browser storage unavailable · export your review to preserve notes';
}
const map = new AtlasMap($('atlas-map') as unknown as SVGSVGElement, state, { select, expand, more, bundle });
function toast(message: string) {
    $('toast').textContent = message;
    setTimeout(() => {
        if ($('toast').textContent === message) $('toast').textContent = '';
    }, 7000);
}
function select(id: string) {
    state.select(id);
    state.pane = 'inspect';
    ($('search') as HTMLInputElement).value = '';
    searchOffset = 0;
    $('search').blur();
    refresh(true, index.moduleFor(id).id, true);
}
function selectChange(id: string) {
    state.selectChange(id);
    ($('search') as HTMLInputElement).value = '';
    searchOffset = 0;
    $('search').blur();
    refresh(true, index.moduleFor(id).id, true);
    // This is an explicit navigation event, unlike changing a source occurrence.
    $('inspector').scrollTop = 0;
}
function setPane(pane: typeof state.pane) {
    state.pane = pane;
    if (pane === 'map' && state.view !== 'map') {
        state.view = 'map';
        refresh();
    } else renderPane();
    // Layout is shared. A show/resize is handled by the camera, not by relayout.
}
function renderPane() {
    $('workspace').dataset.pane = state.pane;
    for (const pane of ['explore', 'map', 'inspect'] as const) {
        const b = $('mobile-' + pane);
        b.classList.toggle('active', state.pane === pane);
        b.setAttribute('aria-pressed', String(state.pane === pane));
    }
    $('mobile-explore').textContent = state.explorerView === 'changes' ? 'Changes' : 'Project';
}
function expand(id: string) {
    if (state.expanded.has(id)) {
        state.expanded.delete(id);
        if (state.selected && index.within(state.selected, id) && state.selected !== id) {
            state.select(id);
            state.preset = 'all';
        }
    } else state.expanded.add(id);
    refresh(true, index.moduleFor(id).id);
}
function more(id: string) {
    state.revealAll.add(id);
    state.limits.set(id, (state.limits.get(id) ?? (id === ROOT ? 16 : 10)) + 10);
    const previousCount = projection?.nodes.length ?? 0;
    refresh(true, id === ROOT ? undefined : index.moduleFor(id).id).then(() => {
        if (projection?.nodes.length === previousCount)
            toast('Map budget reached. Collapse another area, or use the complete List and search.');
    });
}
function bundle(b: Bundle) {
    state.bundleIds = b.memberIds;
    state.bundleOffset = 0;
    state.selectedEdge = undefined;
    state.inspectorTab = 'usages';
    state.pane = 'inspect';
    const shown = b.memberIds.map((id) => index.edges.get(id)!).filter((e) => index.accepts(e, state.query()));
    if (shown.length === 1) state.inspectEdge(shown[0]!.id);
    refresh(true, state.selected ? index.moduleFor(state.selected).id : undefined, true);
}
function reveal(id: string) {
    state.revealGroup(id);
    state.pane = 'map';
    refresh(true, state.selected ? index.moduleFor(state.selected).id : undefined, true);
}
function showList(group?: string) {
    state.pane = 'map';
    state.view = 'list';
    state.group = group;
    state.listOffset = 0;
    refresh();
}
async function refresh(rebuild = false, anchor?: string, focus = false) {
    renderChrome();
    renderExplorer();
    renderInspector($('inspector'), state, {
        refresh: () => {
            if (state.selectedEdge) state.pane = 'inspect';
            refresh(true, state.selected ? index.moduleFor(state.selected).id : undefined);
        },
        select,
        selectChange,
        reveal,
        list: showList,
        saveNotes,
    });
    renderList();
    $('map-panel').hidden = state.view !== 'map';
    $('list-panel').hidden = state.view !== 'list';
    if (rebuild || !projection) {
        const next = project(index, state.display());
        if (!projection || next.key !== projection.key) {
            const ticket = ++generation;
            $('layout-status').textContent = 'Arranging visible containers…';
            $('layout-status').hidden = false;
            try {
                const result = await service.run(next);
                if (ticket !== generation) return;
                projection = next;
                map.set(next, result, anchor);
                ready = true;
                $('layout-status').hidden = true;
                if (focus || state.selectedEdge) map.focusSelection();
                renderProjectionCounts();
            } catch (e) {
                if (ticket !== generation) return;
                const message = String(e);
                if (!message.includes('superseded')) {
                    $('layout-status').textContent =
                        'Map unavailable: ' + message + ' · The complete List view still works.';
                    ready = true;
                }
            }
        } else {
            map.draw();
            renderProjectionCounts();
            if (focus) map.focusSelection();
        }
    } else map.draw();
}
function renderProjectionCounts() {
    if (!projection) return;
    document.querySelector('.canvas-hint')!.textContent = projection.focusEdge
        ? 'Focused connection · Relationships tab restores all matching connections'
        : 'Drag to pan · scroll to zoom · click a connection for evidence';
    $('projection-counts').textContent =
        `${projection.nodes.filter((n) => n.kind !== 'more').length} visible · ${projection.omittedEntities} grouped / not drawn · ${index.entities.size - 1} indexed entities`;
}
function renderChrome() {
    renderPane();
    $('project-title').textContent = data.title;
    const current = state.revision === 'base' ? data.review.base : data.review.head;
    $('index-counts').textContent =
        `${state.revision === 'base' ? 'Before' : 'After'} index · ${current.metrics.files} files · ${data.review.nodes.filter((n) => (state.revision === 'base' ? n.before : n.after) && !['file', 'package'].includes(n.kind)).length} symbols · ${current.metrics.edges} relations`;
    $('scope-label').textContent =
        data.review.head.scope === 'repository'
            ? 'Git source snapshot'
            : data.review.head.scope === 'fixture'
              ? 'Synthetic fixture'
              : 'PARTIAL SOURCE';
    $('scope-label').className = 'scope-badge ' + (data.review.head.scope === 'subset' ? 'warning' : '');
    $('scope-note').textContent =
        data.review.head.scopeNote ?? 'Static graph of the supplied inputs; dynamic relationships are not complete.';
    $('scope-note').title = $('scope-note').textContent ?? '';
    $('scope-note').hidden = data.review.head.scope === 'repository';
    ($('preset') as HTMLSelectElement).value = state.preset;
    ($('revision') as HTMLSelectElement).value = state.revision;
    ($('show-tests') as HTMLInputElement).checked = state.includeTests;
    ($('show-generated') as HTMLInputElement).checked = state.includeGenerated;
    ($('lens') as HTMLSelectElement).value = state.lens;
    $('view-map').classList.toggle('active', state.view === 'map');
    $('view-list').classList.toggle('active', state.view === 'list');
    ($('back') as HTMLButtonElement).disabled = state.trail.length === 0;
    ($('pin') as HTMLButtonElement).disabled = !state.selected;
    $('pin').textContent = state.selected && state.pins.has(state.selected) ? '● Kept open' : 'Keep open';
    $('isolate').classList.toggle('active', state.isolate);
    $('isolate').textContent = state.isolate ? 'Restore context' : 'Isolate';
    const path = $('breadcrumbs');
    path.replaceChildren(
        button(
            'Project',
            () => {
                state.trail.push({
                    selected: state.selected,
                    preset: state.preset,
                    expanded: [...state.expanded],
                    revision: state.revision,
                });
                state.selected = undefined;
                state.selectedEdge = undefined;
                state.bundleIds = undefined;
                state.preset = 'all';
                state.group = undefined;
                state.listOffset = 0;
                refresh();
            },
            'crumb',
        ),
    );
    if (state.selected) {
        for (const id of [...(index.ancestors.get(state.selected) ?? []), state.selected].filter((x) => x !== ROOT)) {
            path.append(
                element('span', 'crumb-separator', '/'),
                button(index.entities.get(id)!.name, () => select(id), 'crumb'),
            );
        }
    }
    const pinned = $('pinned');
    pinned.replaceChildren();
    for (const id of state.pins) {
        const e = index.entities.get(id);
        if (e) pinned.append(button('● ' + e.name, () => select(id), 'pin-chip'));
    }
    $('legend').textContent =
        state.lens === 'depth'
            ? 'Depth: cool 0 → warm 1 → red 2+ internal folders. Structural depth is not a violation.  ~ observed change.'
            : 'Arrows: consumer → dependency. Dashed: types. ~ observed change. Expand + to keep parent boundaries visible.';
    $('snapshot-label').textContent =
        state.revision === 'base'
            ? `Before · ${data.review.base.revision?.slice(0, 8) ?? data.review.base.label}`
            : state.revision === 'head'
              ? `After · ${data.review.head.revision?.slice(0, 8) ?? data.review.head.label}`
              : 'Before/after union · not a runtime path';
    saveNotes();
}
function renderExplorer() {
    const q = ($('search') as HTMLInputElement).value.trim(),
        list = $('explorer');
    list.replaceChildren();
    const changeCount = changedDeclarations(index, {
        kind: state.changeKind,
        includeTests: state.includeTests,
        includeGenerated: state.includeGenerated,
    }).total;
    $('explore-changes').textContent = `Changes · ${changeCount}`;
    $('explore-changes').classList.toggle('active', state.explorerView === 'changes' && !q);
    $('explore-project').classList.toggle('active', state.explorerView === 'project' && !q);
    $('change-filters').hidden = state.explorerView !== 'changes' || !!q;
    ($('change-kind') as HTMLSelectElement).value = state.changeKind;
    ($('change-status') as HTMLSelectElement).value = state.changeStatus;
    if (q) {
        const found = index.search(q, searchOffset, 30);
        $('explorer-title').textContent = `${found.total} results across the complete index`;
        for (const e of found.items) {
            const b = button('', () => select(e.id), 'search-result' + (state.selected === e.id ? ' selected' : ''));
            b.dataset.searchId = e.id;
            b.append(
                element('strong', '', e.node?.qualifiedName ?? e.name),
                element('small', '', e.kind + ' · ' + e.path),
            );
            if (e.status !== 'unchanged') b.append(badge(e.status, 'change-badge'));
            list.append(b);
        }
        const pager = element('div', 'pager');
        if (searchOffset)
            pager.append(
                button('← Previous', () => {
                    searchOffset = Math.max(0, searchOffset - 30);
                    renderExplorer();
                }),
            );
        if (found.next !== undefined)
            pager.append(
                button('Next 30 →', () => {
                    searchOffset = found.next!;
                    renderExplorer();
                }),
            );
        list.append(pager);
        return;
    }
    if (state.explorerView === 'changes') {
        const opts = {
            kind: state.changeKind,
            status: state.changeStatus,
            includeTests: state.includeTests,
            includeGenerated: state.includeGenerated,
            limit: 30,
        };
        const total = changedDeclarations(index, opts).total;
        state.changeOffset = Math.min(state.changeOffset, Math.max(0, Math.floor((total - 1) / 30) * 30));
        const found = changedDeclarations(index, { ...opts, offset: state.changeOffset });
        $('explorer-title').textContent =
            `${found.total} CHANGED ${state.changeKind === 'functions' ? 'FUNCTIONS / METHODS' : 'DECLARATIONS'}`;
        for (const e of found.items) {
            const b = button(
                '',
                () => selectChange(e.id),
                'change-result' + (state.selected === e.id ? ' selected' : ''),
            );
            b.dataset.changeId = e.id;
            const top = element('div', 'change-result-top');
            top.append(badge(e.status, 'change-badge ' + e.status), element('span', 'muted', e.kind));
            b.append(
                top,
                element('strong', '', e.node!.qualifiedName),
                element('small', '', `${e.path}:${e.node!.location.line}`),
            );
            b.setAttribute('aria-label', `${e.status} ${e.node!.qualifiedName}, open code changes`);
            list.append(b);
        }
        if (!found.total)
            list.append(
                element(
                    'p',
                    'empty',
                    'No changed declarations match these filters. Project and global search remain available.',
                ),
            );
        if (found.total > 30) {
            const pager = element('div', 'pager');
            pager.append(
                element(
                    'span',
                    'muted',
                    `${state.changeOffset + 1}–${Math.min(found.total, state.changeOffset + 30)} / ${found.total}`,
                ),
            );
            if (state.changeOffset)
                pager.append(
                    button('← Previous', () => {
                        state.changeOffset -= 30;
                        renderExplorer();
                    }),
                );
            if (found.next !== undefined)
                pager.append(
                    button('Next 30 →', () => {
                        state.changeOffset = found.next!;
                        renderExplorer();
                    }),
                );
            list.append(pager);
        }
        return;
    }
    $('explorer-title').textContent = 'PROJECT STRUCTURE';
    const tree = (id: string, depth: number) => {
        const e = index.entities.get(id)!;
        const row = element('div', 'tree-row' + (state.selected === id ? ' selected' : ''));
        row.style.paddingLeft = 10 + depth * 13 + 'px';
        if (e.children.length) row.append(button(state.expanded.has(id) ? '▾' : '▸', () => expand(id), 'tree-toggle'));
        else row.append(element('span', 'tree-spacer', '·'));
        const selectButton = button(e.name, () => select(id), 'tree-label');
        selectButton.title = e.path || e.name;
        row.append(selectButton, element('span', 'tree-count', String(e.children.length || '')));
        list.append(row);
        if (state.expanded.has(id)) {
            const limit = state.limits.get(id) ?? 10;
            const children = e.children.filter(
                (c, i) => i < limit || (state.selected && index.within(state.selected, c)) || state.pins.has(c),
            );
            for (const c of children) tree(c, depth + 1);
            if (children.length < e.children.length)
                list.append(button(`+ ${e.children.length - children.length} more`, () => more(id), 'tree-more'));
        }
    };
    const limit = state.limits.get(ROOT) ?? 16;
    for (const id of index.roots.filter((id, i) => i < limit || (state.selected && index.within(state.selected, id))))
        tree(id, 0);
    if (index.roots.length > limit)
        list.append(button(`Show ${index.roots.length - limit} more roots`, () => more(ROOT), 'tree-more'));
}
function renderList() {
    const host = $('relationship-list');
    host.replaceChildren();
    const all = index.sortedEdges.filter((e) => index.accepts(e, state.query()));
    const groups = index.query(state.query()).groups;
    const groupIds = state.group ? new Set(groups.find((g) => g.id === state.group)?.edgeIds ?? []) : undefined;
    const filtered = groupIds ? all.filter((e) => groupIds.has(e.id)) : all;
    state.listOffset = Math.min(state.listOffset, Math.max(0, Math.floor((filtered.length - 1) / 30) * 30));
    $('list-title').textContent = state.group
        ? `${index.entities.get(state.group)?.path ?? state.group} · ${filtered.length} relations`
        : `${filtered.length} relationships · complete query`;
    $('list-subtitle').textContent =
        'The list is not limited by the map budget. Select any row to inspect its exact usage sites.';
    if (state.group)
        host.append(
            button(
                'Show all modules',
                () => {
                    state.group = undefined;
                    state.listOffset = 0;
                    refresh();
                },
                'quiet',
            ),
        );
    let lastFile = '';
    for (const edge of filtered.slice(state.listOffset, state.listOffset + 30)) {
        const file = index.entities.get(edge.source)?.path ?? '';
        if (file !== lastFile) {
            host.append(element('h3', 'list-file', file));
            lastFile = file;
        }
        host.append(
            relationRow(edge, state, () => {
                state.inspectEdge(edge.id);
                state.pane = 'inspect';
                refresh(true, state.selected ? index.moduleFor(state.selected).id : undefined);
            }),
        );
    }
    if (!filtered.length)
        host.append(element('p', 'empty', 'No indexed relationships match the current selection and filters.'));
    const pager = $('list-pager');
    pager.replaceChildren(
        element(
            'span',
            'muted',
            filtered.length
                ? `${state.listOffset + 1}–${Math.min(filtered.length, state.listOffset + 30)} of ${filtered.length}`
                : '0 results',
        ),
    );
    if (state.listOffset)
        pager.append(
            button('← Previous', () => {
                state.listOffset = Math.max(0, state.listOffset - 30);
                refresh();
            }),
        );
    if (state.listOffset + 30 < filtered.length)
        pager.append(
            button('Next 30 →', () => {
                state.listOffset += 30;
                refresh();
            }),
        );
}
function coverage() {
    const d = $('coverage-dialog') as HTMLDialogElement,
        body = $('coverage-body');
    body.replaceChildren(
        element('h2', '', 'Coverage and boundaries'),
        element('p', '', data.review.head.scopeNote ?? ''),
    );
    for (const side of ['base', 'head'] as const) {
        const analysis = data.review[side],
            unknowns = data.review.unknowns[side];
        body.append(
            element('h3', '', side === 'base' ? 'Before' : 'After'),
            element(
                'p',
                '',
                `${analysis.metrics.files} files; ${analysis.metrics.nodes} declarations; ${analysis.metrics.resolvedCalls}/${analysis.metrics.calls} call expressions resolved to indexed declarations.`,
            ),
        );
        const counts = new Map<string, number>();
        for (const u of unknowns) counts.set(u.kind, (counts.get(u.kind) ?? 0) + 1);
        for (const [kind, count] of counts) body.append(element('p', 'muted', `${kind}: ${count}`));
        if (analysis.diagnostics.length) body.append(element('pre', 'diagnostics', analysis.diagnostics.join('\n')));
    }
    body.append(
        element(
            'p',
            'hint',
            'External import nodes describe observed imports, not package implementation graphs. One chosen tsconfig is used; project-reference workspaces are not yet calibrated. Worker messages, events, reflection and reactive subscriptions can have consumers missing from the static graph.',
        ),
        element(
            'p',
            'hint',
            'No model service, telemetry, remote assets or target-code execution is required. This report may contain private source; do not publish it.',
        ),
    );
    d.showModal();
}
function download(name: string, obj: unknown) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
    const a = element('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
}
for (const pane of ['explore', 'map', 'inspect'] as const)
    $('mobile-' + pane).addEventListener('click', () => setPane(pane));
for (const view of ['changes', 'project'] as const)
    $('explore-' + view).addEventListener('click', () => {
        state.explorerView = view;
        ($('search') as HTMLInputElement).value = '';
        searchOffset = 0;
        state.pane = 'explore';
        renderPane();
        renderExplorer();
    });
$('change-kind').addEventListener('change', () => {
    state.changeKind = ($('change-kind') as HTMLSelectElement).value as typeof state.changeKind;
    state.changeOffset = 0;
    renderExplorer();
});
$('change-status').addEventListener('change', () => {
    state.changeStatus = ($('change-status') as HTMLSelectElement).value as typeof state.changeStatus;
    state.changeOffset = 0;
    renderExplorer();
});
$('filter-toggle').addEventListener('click', () => {
    const open = $('main-panel').classList.toggle('filters-open');
    $('filter-toggle').setAttribute('aria-expanded', String(open));
    $('filter-toggle').classList.toggle('active', open);
});
$('search').addEventListener('input', () => {
    searchOffset = 0;
    renderExplorer();
});
$('preset').addEventListener('change', () => {
    state.preset = ($('preset') as HTMLSelectElement).value as typeof state.preset;
    state.group = undefined;
    state.listOffset = 0;
    state.bundleIds = undefined;
    refresh();
});
$('revision').addEventListener('change', () => {
    state.revision = ($('revision') as HTMLSelectElement).value as Revision;
    state.group = undefined;
    state.listOffset = 0;
    state.sourceSide = state.revision === 'base' ? 'base' : 'head';
    state.occurrenceIndex = 0;
    refresh();
});
$('lens').addEventListener('change', () => {
    state.lens = ($('lens') as HTMLSelectElement).value as typeof state.lens;
    refresh();
});
$('show-tests').addEventListener('change', () => {
    state.includeTests = ($('show-tests') as HTMLInputElement).checked;
    state.listOffset = 0;
    refresh();
});
$('show-generated').addEventListener('change', () => {
    state.includeGenerated = ($('show-generated') as HTMLInputElement).checked;
    state.listOffset = 0;
    refresh();
});
$('view-map').addEventListener('click', () => {
    state.view = 'map';
    refresh();
});
$('view-list').addEventListener('click', () => showList(state.group));
$('fit').addEventListener('click', () => map.fit());
$('focus').addEventListener('click', () => map.focusSelection());
$('zoom-in').addEventListener('click', () => map.zoom(1.2));
$('zoom-out').addEventListener('click', () => map.zoom(1 / 1.2));
$('back').addEventListener('click', () => {
    state.back();
    refresh(true, undefined, true);
});
$('pin').addEventListener('click', () => {
    if (!state.selected) return;
    if (state.pins.has(state.selected)) state.pins.delete(state.selected);
    else state.pins.add(state.selected);
    refresh(true);
});
$('isolate').addEventListener('click', () => {
    state.isolate = !state.isolate;
    refresh();
});
$('overview').addEventListener('click', () => {
    state.expanded.clear();
    state.revealAll.clear();
    for (const id of state.pins) state.openPath(id);
    state.selected = undefined;
    state.selectedEdge = undefined;
    state.bundleIds = undefined;
    state.preset = 'all';
    state.group = undefined;
    refresh(true).then(() => map.fit());
});
$('coverage').addEventListener('click', coverage);
$('close-coverage').addEventListener('click', () => ($('coverage-dialog') as HTMLDialogElement).close());
$('export-session').addEventListener('click', () => download('archlens-review-session.json', exportSession(state)));
$('import-session').addEventListener('click', () => ($('session-file') as HTMLInputElement).click());
$('session-file').addEventListener('change', async () => {
    try {
        const file = ($('session-file') as HTMLInputElement).files?.[0];
        if (!file) return;
        if (file.size > 8 * 1024 * 1024) throw new Error('Session exceeds 8 MB');
        importSession(state, JSON.parse(await file.text()));
        saveNotes();
        await refresh(true);
        toast('Review session imported.');
    } catch (e) {
        toast(String(e));
    } finally {
        ($('session-file') as HTMLInputElement).value = '';
    }
});
document.addEventListener('keydown', (e) => {
    const tag = (e.target as HTMLElement).tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
    if (e.key === '/') {
        e.preventDefault();
        setPane('explore');
        $('search').focus();
    }
    if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        state.back();
        refresh(true, undefined, true);
    }
    if (e.key === 'Escape') map.emphasize();
});
(window as any).archlensAtlasDiagnostics = () => ({
    ready,
    version: '0.2.1',
    pane: state.pane,
    explorerView: state.explorerView,
    fingerprint: data.review.fingerprint,
    selected: state.selected,
    selectedEdge: state.selectedEdge,
    preset: state.preset,
    revision: state.revision,
    view: state.view,
    expanded: [...state.expanded],
    pins: [...state.pins],
    entityCount: index.entities.size,
    edgeCount: index.edges.size,
    projection: projection
        ? {
              nodes: projection.nodes.map((n) => ({ id: n.id, parentId: n.parentId, expanded: n.expanded })),
              omitted: projection.omittedEntities,
          }
        : undefined,
    map: map.diagnostics(),
    storageAvailable,
    query: index.query(state.query({ limit: 1 })),
    layoutBusy: !$('layout-status').hidden,
});
refresh(true);
