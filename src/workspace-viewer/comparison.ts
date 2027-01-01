// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { WorkspaceIndex } from '../workspace/index';
import { structureLinks, structureTopology, type StructureArea, type StructureLink } from '../workspace/guide';
import { structureMap } from './structure-map';
import { appendComparisonRows } from './comparison-rows';
import { ownerLinkScores, renderOwnerLinks } from './comparison-links';
import type { LayoutService } from '../atlas-viewer/layout';
import type { WorkspaceState } from '../workspace/model';
import type { Inspect } from '../review-viewer/inspection';

const testPath = (path: string) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\./.test(path);

// @topic viewer-dom-inspection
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
    const { area, scope } = appendComparisonSelection(host, areas, state, change);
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
    if (
        scope !== 'owner' &&
        appendAreaTopology(
            host,
            index,
            areas,
            area,
            state,
            scope,
            change,
            select,
            selectEntity,
            inspect,
            layoutService,
            saveCamera,
            width,
        )
    )
        return host;
    if (scope === 'owner')
        appendOwnerControls(
            host,
            index,
            area,
            state,
            change,
            select,
            selectEntity,
            inspect,
            layoutService,
            saveCamera,
            width,
        );
    appendComparisonRows(host, index, area, selectEntity, inspect);
    return host;
}

function appendComparisonSelection(
    host: HTMLElement,
    areas: StructureArea[],
    state: WorkspaceState,
    change: (patch: Partial<WorkspaceState>) => void,
): { area: StructureArea | undefined; scope: 'interval' | 'area' | 'owner' } {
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
    return { area, scope };
}

function appendAreaTopology(
    host: HTMLElement,
    index: WorkspaceIndex,
    areas: StructureArea[],
    area: StructureArea,
    state: WorkspaceState,
    scope: 'interval' | 'area',
    change: (patch: Partial<WorkspaceState>) => void,
    select: (link: StructureLink) => void,
    selectEntity: (id: string) => void,
    inspect: Inspect,
    layoutService: LayoutService,
    saveCamera: (x: number, y: number) => void,
    width: number,
): boolean {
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
            button('Area root', () => change({ comparisonContainer: undefined, comparisonScroll: 0 }), 'text-button'),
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
        return true;
    }
    return false;
}

function appendOwnerControls(
    host: HTMLElement,
    index: WorkspaceIndex,
    area: StructureArea,
    state: WorkspaceState,
    change: (patch: Partial<WorkspaceState>) => void,
    select: (link: StructureLink) => void,
    selectEntity: (id: string) => void,
    inspect: Inspect,
    layoutService: LayoutService,
    saveCamera: (x: number, y: number) => void,
    width: number,
): void {
    const level = state.comparisonLevel ?? 'files';
    const links = structureLinks(index, area, level);
    const scores = ownerLinkScores(index, links);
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
    const owner = state.comparisonOwner === undefined ? owners[0] : owners.find((id) => id === state.comparisonOwner);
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
    if (owner)
        renderOwnerLinks(host, {
            index,
            state,
            owner,
            links,
            width,
            layoutService,
            select,
            selectEntity,
            inspect,
            saveCamera,
            change,
        });
    else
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
