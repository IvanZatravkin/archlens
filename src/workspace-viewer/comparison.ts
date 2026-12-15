import { element as el, button } from '../atlas-viewer/dom';
import type { WorkspaceIndex } from '../workspace/index';
import { structureLinks, structureTopology, type StructureArea, type StructureLink } from '../workspace/guide';
import { structureMap } from './structure-map';
import type { LayoutService } from '../atlas-viewer/layout';
import type { WorkspaceState } from '../workspace/model';
import type { Inspect } from '../review-viewer/inspection';

const PAGE = 2;
const testPath = (path: string) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\./.test(path);

/** Interval, area and owner projections retain canonical relationship membership at each endpoint. */
export function structuralComparison(
    index: WorkspaceIndex,
    areas: StructureArea[],
    state: WorkspaceState,
    change: (patch: Partial<WorkspaceState>) => void,
    select: (link: StructureLink) => void,
    selectEntity: (id: string) => void,
    inspect: Inspect,
    layoutService: LayoutService,
    saveCamera: (x: number, y: number) => void,
    width = 1000,
): HTMLElement {
    const host = el('section', 'ws-comparison');
    host.setAttribute('aria-label', 'Combined source structure changes');
    host.append(el('h2', '', 'Source structure'));
    host.append(
        el(
            'p',
            'small muted',
            'AST-derived declarations and relationships; incomplete syntax/runtime coverage. Fixed endpoints exclude WIP.',
        ),
    );
    const nav = el('nav', 'ws-area-nav');
    nav.setAttribute('aria-label', 'Changed source areas');
    const area = state.comparisonArea === undefined ? areas[0] : areas.find((a) => a.id === state.comparisonArea);
    const scope = state.comparisonScope ?? 'interval';
    const areaChoice = el('label', 'ws-area-choice', `Changed areas (${areas.length}) `),
        areaSelect = el('select');
    areaSelect.setAttribute('aria-label', 'Changed source area');
    const intervalOption = el('option', '', 'Entire interval');
    intervalOption.value = '@interval';
    areaSelect.append(intervalOption);
    for (const a of areas) {
        const option = el('option', '', a.name);
        option.value = a.id;
        areaSelect.append(option);
    }
    areaSelect.value = scope === 'interval' ? '@interval' : (area?.id ?? '');
    areaSelect.onchange = () =>
        change({
            comparisonArea: areaSelect.value === '@interval' ? undefined : areaSelect.value,
            comparisonScope: areaSelect.value === '@interval' ? 'interval' : 'area',
            comparisonContainer: undefined,
            comparisonOwner: undefined,
            comparisonPage: 0,
            comparisonScroll: 0,
        });
    areaChoice.append(areaSelect);
    nav.append(areaChoice);
    for (const a of areas) {
        const b = button(
            a.name,
            () =>
                change({
                    comparisonScope: 'area',
                    comparisonContainer: undefined,
                    comparisonArea: a.id,
                    comparisonOwner: undefined,
                    comparisonPage: 0,
                    comparisonScroll: 0,
                }),
            a === area && scope !== 'interval' ? 'active' : '',
        );
        b.dataset.structureArea = a.id;
        b.setAttribute('aria-pressed', String(a === area && scope !== 'interval'));
        nav.append(b);
    }
    host.append(nav);
    const scopeChoice = el('select', 'ws-topology-scope');
    scopeChoice.setAttribute('aria-label', 'Topology scope');
    for (const [value, text] of [
        ['interval', 'Entire interval · source areas'],
        ['area', 'Inside selected area'],
        ['owner', 'Owner neighborhood'],
    ]) {
        const option = el('option', '', text);
        option.value = value!;
        scopeChoice.append(option);
    }
    scopeChoice.value = scope;
    scopeChoice.onchange = () =>
        change({ comparisonScope: scopeChoice.value as 'interval' | 'area' | 'owner', comparisonScroll: 0 });
    host.append(scopeChoice);
    if (!area) {
        host.append(
            el(
                'p',
                'muted',
                areas.length
                    ? 'This source area is unavailable in this report.'
                    : 'No indexed endpoint structure changed. Map, search and Files retain the captured context.',
            ),
        );
        return host;
    }
    if (scope !== 'owner') {
        const path =
            scope === 'interval'
                ? undefined
                : (state.comparisonContainer ?? (area.name === 'Repository root' ? '' : area.name));
        const controls = el('div', 'ws-topology-controls');
        controls.append(
            el('strong', '', path === undefined ? 'Across source areas' : `Inside ${path || 'Repository root'}`),
        );
        const label = el('label'),
            checkbox = el('input');
        checkbox.type = 'checkbox';
        checkbox.checked = !!state.comparisonContext;
        checkbox.setAttribute('aria-label', 'Show unchanged-only topology');
        checkbox.onchange = () => change({ comparisonContext: checkbox.checked });
        label.append(checkbox, document.createTextNode('Unchanged context'));
        controls.append(label);
        if (state.comparisonContainer !== undefined)
            controls.append(
                button(
                    'Area root',
                    () => change({ comparisonContainer: undefined, comparisonScroll: 0 }),
                    'text-button',
                ),
            );
        host.append(controls);
        const before = structureTopology(index, 'before', state.filter, path),
            after = structureTopology(index, 'after', state.filter, path);
        const diagram = structureMap(
            index,
            before,
            after,
            {
                context: !!state.comparisonContext,
                scope: path,
                selected: state.selected,
                camera: state.comparisonCamera,
            },
            width,
            layoutService,
            select,
            (n) => {
                if (scope === 'interval') {
                    const target = areas.find((a) => a.id === n.id);
                    if (target)
                        change({
                            comparisonScope: 'area',
                            comparisonArea: target.id,
                            comparisonContainer: undefined,
                            comparisonScroll: 0,
                        });
                    else selectEntity(n.id);
                } else if (n.kind === 'directory' || n.kind === 'file') {
                    change({ comparisonContainer: n.path, comparisonScroll: 0 });
                } else if (n.kind === 'package' || n.kind === 'unresolved') selectEntity(n.id);
                else
                    change({
                        comparisonScope: 'owner',
                        comparisonLevel: 'declarations',
                        comparisonOwner: n.id,
                        comparisonPage: 0,
                        comparisonScroll: 0,
                    });
            },
            selectEntity,
            inspect,
            saveCamera,
        );
        diagram.dataset.topologyScope = scope;
        host.append(diagram);
        if (scope === 'interval') {
            host.append(
                el(
                    'p',
                    'small muted',
                    'Select a source area to see its internal owner structure and every recorded evidence-gap class. Unknown observations are separate from resolved dependency topology.',
                ),
            );
            return host;
        }
    }
    if (scope === 'owner') {
        const edges = (g: StructureLink) => g.edgeIds.map((id) => index.edges.get(id)!);
        const changed = (g: StructureLink) => edges(g).filter((e) => e.status !== 'unchanged').length;
        const level = state.comparisonLevel ?? 'files';
        const links = structureLinks(index, area, level);
        const scores = new Map<string, number>();
        for (const g of links)
            for (const id of new Set([g.source, g.target])) scores.set(id, (scores.get(id) ?? 0) + changed(g));
        const owners = (
            level === 'files'
                ? area.fileIds
                : [...index.nodes.values()]
                      .filter(
                          (n) =>
                              n.node &&
                              !['file', 'package', 'unresolved'].includes(n.kind) &&
                              area.fileIds.some((id) => index.within(n.id, id)),
                      )
                      .map((n) => n.id)
        ).sort(
            (a, b) =>
                Number(!!index.nodes.get(a)?.node?.test || testPath(index.file(a))) -
                    Number(!!index.nodes.get(b)?.node?.test || testPath(index.file(b))) ||
                (scores.get(b) ?? 0) - (scores.get(a) ?? 0) ||
                a.localeCompare(b),
        );
        const owner =
            state.comparisonOwner === undefined ? owners[0] : owners.find((id) => id === state.comparisonOwner);
        const controls = el('div', 'ws-structure-controls');
        const granularity = el('select');
        granularity.setAttribute('aria-label', 'Structure granularity');
        for (const [value, text] of [
            ['files', 'File owners'],
            ['declarations', 'Declarations / members'],
        ]) {
            const option = el('option', '', text);
            option.value = value!;
            granularity.append(option);
        }
        granularity.value = level;
        granularity.onchange = () =>
            change({
                comparisonLevel: granularity.value as 'files' | 'declarations',
                comparisonOwner: undefined,
                comparisonPage: 0,
                comparisonScroll: 0,
            });
        controls.append(granularity);
        const label = el('label', '', 'Source owner '),
            choose = el('select');
        choose.setAttribute('aria-label', 'Compare source owner');
        for (const id of owners) {
            const n = index.nodes.get(id)!,
                option = el(
                    'option',
                    '',
                    `${n.path}${level === 'declarations' ? ' · ' + n.node?.qualifiedName : ''} · ${n.status}`,
                );
            option.value = id;
            choose.append(option);
        }
        choose.value = owner ?? '';
        choose.onchange = () => change({ comparisonOwner: choose.value, comparisonPage: 0 });
        label.append(choose);
        controls.append(label);
        host.append(controls);
        if (owner) {
            const all = links.filter((g) => g.source === owner || g.target === owner);
            const eligible = all
                .map((g) => ({
                    ...g,
                    edgeIds: edges(g)
                        .filter((e) => index.accepts(e, state.filter))
                        .map((e) => e.id),
                }))
                .filter((g) => g.edgeIds.length)
                .sort((a, b) => changed(b) - changed(a) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
            const page = Math.max(
                0,
                Math.min(state.comparisonPage ?? 0, Math.max(0, Math.ceil(eligible.length / PAGE) - 1)),
            );
            const shown = eligible.slice(page * PAGE, (page + 1) * PAGE);
            const allIds = all.flatMap((g) => g.edgeIds),
                eligibleIds = eligible.flatMap((g) => g.edgeIds);
            const membership = el(
                'p',
                'small ws-membership',
                `${shown.length}/${eligible.length} connections drawn · ${eligibleIds.length} indexed links eligible · ${allIds.length - eligibleIds.length} filtered · ${eligible.length - shown.length} connections off-page`,
            );
            membership.dataset.structureMembership = JSON.stringify({
                all: allIds,
                eligible: eligibleIds,
                drawn: shown.flatMap((g) => g.edgeIds),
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
                    .map((g) => ({
                        ...g,
                        edgeIds: edges(g)
                            .filter((e) => e[side])
                            .map((e) => e.id),
                    }))
                    .filter((g) => g.edgeIds.length);
                const ids = new Set([owner, ...shown.flatMap((g) => [g.source, g.target])]);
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
        } else
            host.append(
                el(
                    'p',
                    'muted',
                    owners.length
                        ? 'The selected source owner is unavailable in this area.'
                        : 'No indexed declarations or members in this area. File owners and Files retain non-code and unavailable artifacts.',
                ),
            );
    }
    const changes = el('details', 'ws-area-changes');
    changes.append(el('summary', '', `${area.changedIds.length} changed files / declarations · all in this area`));
    appendPaged(changes, area.changedIds, (id) => {
        const n = index.nodes.get(id)!;
        return button(
            `${n.status} · ${n.node?.qualifiedName ?? n.name} · ${n.path}`,
            () => selectEntity(id),
            'ws-changed-file',
        );
    });
    host.append(changes);
    const gaps = el('details', 'ws-area-gaps');
    gaps.append(
        el(
            'summary',
            '',
            `Evidence gaps · ${area.unknowns.base.length} → ${area.unknowns.head.length} observations · ${area.unavailable.length} unavailable files`,
        ),
    );
    gaps.append(
        el(
            'p',
            'small muted',
            'Entire area, independent of relationship filters. Observations can overlap; counts are not distinct missing dependencies. Analyzer test tags are incomplete; other paths are not certified product code. tools/scripts paths identify tooling by convention.',
        ),
    );
    appendPaged(gaps, area.unavailable, ({ artifact: f, before, after }) => {
        return button(
            `${f.path} · Before: ${before} · After: ${after}`,
            () => inspect({ kind: 'file', path: f.path }),
            'ws-changed-file',
        );
    });
    for (const side of ['base', 'head'] as const) {
        const counts = new Map<string, number>();
        for (const u of area.unknowns[side]) counts.set(u.kind, (counts.get(u.kind) ?? 0) + 1);
        const population = el('details', 'ws-observation-population');
        population.dataset.observationSide = side;
        population.append(
            el(
                'summary',
                '',
                `${side === 'base' ? 'Before' : 'After'} · ${[...counts].map(([kind, n]) => `${kind}: ${n}`).join(' · ') || 'No recorded observations'}`,
            ),
        );
        appendPaged(population, area.unknowns[side], (u) => {
            const row = el('div', 'ws-gap-observation');
            row.append(
                button(
                    `${u.file}:${u.line}`,
                    () =>
                        inspect({
                            kind: 'decision-evidence',
                            id: index.byPath.get(u.file) ?? '',
                            label: u.kind,
                            [side === 'base' ? 'before' : 'after']: {
                                file: u.file,
                                line: u.line,
                                column: 1,
                                endLine: u.line,
                            },
                        }),
                    'text-button',
                ),
                el('span', 'small', `${u.kind} · ${u.detail}`),
            );
            return row;
        });
        gaps.append(population);
    }
    host.append(gaps);
    return host;
}

function appendPaged<T>(host: HTMLElement, items: T[], row: (item: T) => HTMLElement) {
    const rows = el('div'),
        more = button(
            'More evidence',
            () => {
                limit += 30;
                draw();
            },
            'text-button',
        );
    let limit = 30;
    function draw() {
        rows.replaceChildren(...items.slice(0, limit).map(row));
        more.hidden = limit >= items.length;
        more.textContent = `More evidence (${Math.min(limit, items.length)} / ${items.length})`;
    }
    host.append(rows, more);
    draw();
}
