// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import { projectSelection, deltaMark, moduleStatus, relationFamily } from '../review/project';
import { boundaries, moduleOf, type ModuleSummary } from '../review/queries';
import { element as el, button } from '../atlas-viewer/dom';
import type { Inspect } from './inspection';
import { routeRectangles } from '../review/orthogonal';

// @topic viewer-dom-inspection
export interface ProjectState {
    query: string;
    kind: string;
    all: boolean;
    list: boolean;
    limit: number;
}
const NS = 'http://www.w3.org/2000/svg';
// @topic viewer-dom-inspection
export function projectView(
    data: ReviewViewsData,
    state: ProjectState,
    inspect: Inspect,
    onState: (s: ProjectState) => void,
): HTMLElement {
    const root = el('section', 'project-view');
    root.id = 'project-view';
    appendProjectHeading(root, data);
    const tools = el('div', 'project-tools'),
        { search, kind } = projectFilters(state);
    const map = button(
        state.list ? 'Map' : 'List',
        () => {
            state.list = !state.list;
            onState(state);
            draw();
        },
        'text-button',
    );
    map.setAttribute('aria-label', 'Toggle project map and list');
    tools.append(search, kind, map);
    root.append(tools);
    appendProjectLegend(root);
    const { content, foot } = projectPanels(root);
    let generation = 0,
        cleanup = () => {};
    root.addEventListener('archlens-dispose', () => cleanup(), { once: true });
    function draw() {
        cleanup();
        const current = ++generation,
            selection = projectSelection(data, state.query, state.kind, state.all);
        content.replaceChildren();
        foot.replaceChildren();
        const { groups, visible, bs } = visibleProjectModules(selection, state);
        const stage = el('div', state.list ? 'project-list' : 'project-stage');
        stage.setAttribute('role', 'group');
        stage.setAttribute('aria-label', 'Module boundaries and changed declarations');
        content.append(stage);
        const cardMap = new Map<string, HTMLElement>();
        for (const m of visible) {
            const c = renderProjectModule(m, data, state, inspect, selection);
            stage.append(c);
            cardMap.set(m.id, c);
        }
        if (!visible.length)
            stage.append(el('p', 'muted', 'No matching changes. Clear the search or include unchanged context.'));
        const note = el(
            'span',
            'small muted',
            `${visible.length}/${groups.length} modules · ${selection.entities.length} matching declarations`,
        );
        foot.append(note);
        if (visible.length < groups.length)
            foot.append(
                button(
                    `Show ${Math.min(6, groups.length - visible.length)} more modules`,
                    () => {
                        state.limit += 6;
                        onState(state);
                        draw();
                    },
                    'text-button',
                ),
            );
        foot.append(
            button(
                state.all ? 'Changed scope' : 'Include unchanged context',
                () => {
                    state.all = !state.all;
                    onState(state);
                    draw();
                },
                'text-button',
            ),
        );
        if (!state.list && visible.length) {
            const svg = document.createElementNS(NS, 'svg');
            svg.classList.add('project-wires');
            svg.setAttribute('aria-hidden', 'true');
            stage.prepend(svg);
            const route = () => drawProjectRoutes(svg, stage, cardMap, bs, current, () => generation);
            const ro = new ResizeObserver(() => requestAnimationFrame(route));
            ro.observe(stage);
            for (const c of cardMap.values()) ro.observe(c);
            cleanup = () => ro.disconnect();
            requestAnimationFrame(route);
        } else {
            stage.dataset.layout = 'list';
            stage.dataset.ready = 'true';
        }
        for (const [id, c] of cardMap) {
            const light = () => {
                const adjacent = new Set([
                    id,
                    ...selection.boundaries.filter((b) => b.from === id || b.to === id).flatMap((b) => [b.from, b.to]),
                ]);
                for (const [k, node] of cardMap) node.classList.toggle('is-muted', !adjacent.has(k));
            };
            c.onmouseenter = light;
            c.onmouseleave = () => cardMap.forEach((c) => c.classList.remove('is-muted'));
        }
    }
    search.oninput = () => {
        state.query = search.value;
        state.limit = 6;
        onState(state);
        draw();
    };
    kind.onchange = () => {
        state.kind = kind.value;
        state.limit = 6;
        onState(state);
        draw();
    };
    draw();
    return root;
}

function appendProjectHeading(root: HTMLElement, data: ReviewViewsData): void {
    const title = el('div', 'project-heading');
    title.append(
        el('h2', '', 'Project changes'),
        el(
            'span',
            'small muted',
            `${data.artifacts.filter((f) => f.status !== 'unchanged').length} files · ${data.review.summary.changedSymbols} declarations`,
        ),
    );
    root.append(title);
}

function projectFilters(state: ProjectState) {
    const search = el('input');
    search.type = 'search';
    search.value = state.query;
    search.placeholder = 'Find type, class, function or file';
    search.setAttribute('aria-label', 'Search project changes');
    const kind = el('select');
    kind.setAttribute('aria-label', 'Project entity kind');
    for (const [value, name] of [
        ['all', 'All declarations'],
        ['types', 'Types & interfaces'],
        ['classes', 'Classes'],
        ['functions', 'Functions'],
    ]) {
        const o = el('option', '', name);
        o.value = value!;
        kind.append(o);
    }
    kind.value = state.kind;
    return { search, kind };
}

function appendProjectLegend(root: HTMLElement): void {
    const legend = el('div', 'delta-legend');
    for (const [s, t] of [
        ['unchanged', '· retained'],
        ['added', '+ added'],
        ['removed', '− removed'],
        ['modified', '± modified'],
    ])
        legend.append(el('span', s, t));
    root.append(legend);
}

function projectPanels(root: HTMLElement) {
    const content = el('div'),
        foot = el('div', 'project-foot');
    root.append(content, foot);
    return { content, foot };
}

function visibleProjectModules(selection: ReturnType<typeof projectSelection>, state: ProjectState) {
    const rank = (m: ModuleSummary) =>
        m.declarations.filter(
            (n) => !n.test && !n.generated && ['type', 'interface'].includes(n.kind) && n.status === 'added',
        ).length *
            20 +
        m.declarations.filter((n) => !n.test && !n.generated && n.kind === 'class').length * 8 +
        m.declarations.filter((n) => !n.test && !n.generated).length;
    const groups = selection.groups.sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id));
    const visible = state.list ? groups : groups.slice(0, state.limit),
        ids = new Set(visible.map((m) => m.id));
    const bs = selection.boundaries.filter((b) => ids.has(b.from) && ids.has(b.to));
    return { groups, visible, bs };
}

function renderProjectModule(
    m: ModuleSummary,
    data: ReviewViewsData,
    state: ProjectState,
    inspect: Inspect,
    selection: ReturnType<typeof projectSelection>,
): HTMLElement {
    const c = el('section', 'project-module ' + moduleStatus(data, m.id));
    c.dataset.projectModule = m.id;
    const heading = el('div', 'project-module-title');
    heading.append(
        button(m.id, () => inspect({ kind: 'module', id: m.id }), 'text-button'),
        el('span', 'small muted', `${m.changed.length}/${m.files.length} files`),
    );
    c.append(heading);
    appendProjectModuleMembers(c, m, data, state, inspect, selection.entities);
    appendProjectModuleBoundaries(c, m, data, inspect);
    return c;
}

function appendProjectModuleMembers(
    c: HTMLElement,
    m: ModuleSummary,
    data: ReviewViewsData,
    state: ProjectState,
    inspect: Inspect,
    entities: ReturnType<typeof projectSelection>['entities'],
): void {
    const candidates = entities.filter((n) => moduleOf(n.file, data) === m.id);
    const top = candidates.filter((n) => !candidates.some((p) => p.id === n.ownerId));
    const ranked = [...top].sort(
        (a, b) =>
            Number(a.test) - Number(b.test) ||
            Number(a.generated) - Number(b.generated) ||
            (['type', 'interface'].includes(a.kind) ? 0 : a.kind === 'class' ? 1 : 2) -
                (['type', 'interface'].includes(b.kind) ? 0 : b.kind === 'class' ? 1 : 2) ||
            a.location.line - b.location.line,
    );
    const chosen = ranked.slice(0, state.query || state.kind !== 'all' ? 12 : 3);
    const files = el('details', 'project-file-disclosure');
    files.append(el('summary', '', `${m.changed.length} changed files`));
    const fileGroups = new Map<string, typeof chosen>();
    for (const n of chosen) {
        if (!fileGroups.has(n.file)) fileGroups.set(n.file, []);
        fileGroups.get(n.file)!.push(n);
    }
    for (const [file, rows] of fileGroups) {
        const f = el('div', 'project-file');
        f.dataset.projectFile = file;
        f.append(
            button(
                file.startsWith(m.id + '/') ? file.slice(m.id.length + 1) : file,
                () => inspect({ kind: 'file', path: file }),
                'project-file-name',
            ),
        );
        for (const n of rows) {
            const row = button('', () => inspect({ kind: 'symbol', id: n.id }), 'project-entity ' + n.status);
            row.dataset.projectEntity = n.id;
            row.append(
                el('span', 'entity-mark', deltaMark(n.status)),
                el('span', 'entity-name', n.name),
                el('small', 'entity-kind', n.kind),
            );
            f.append(row);
        }
        files.append(f);
    }
    // Non-code changes remain first-class membership, not fake execution arrows.
    const noncode = m.changed.filter(
        (f) => f.category !== 'code' && (!state.query || f.path.toLowerCase().includes(state.query.toLowerCase())),
    );
    if (state.kind === 'all')
        for (const f of noncode.slice(0, 3)) {
            const row = button(
                `${deltaMark(f.status)} ${f.path.startsWith(m.id + '/') ? f.path.slice(m.id.length + 1) : f.path}`,
                () => inspect({ kind: 'file', path: f.path }),
                'project-artifact ' + f.status,
            );
            row.dataset.file = f.path;
            files.append(row);
        }
    const preview = el('div', 'project-preview');
    for (const n of chosen.slice(0, state.query || state.kind !== 'all' ? 12 : 2)) {
        const row = button('', () => inspect({ kind: 'symbol', id: n.id }), 'project-entity ' + n.status);
        row.dataset.projectEntity = n.id;
        row.append(
            el('span', 'entity-mark', deltaMark(n.status)),
            el('span', 'entity-name', n.name),
            el('small', 'entity-kind', n.kind),
        );
        preview.append(row);
    }
    if (!chosen.length)
        for (const f of noncode.slice(0, 2)) {
            const row = button(
                `${deltaMark(f.status)} ${f.path.split('/').pop()}`,
                () => inspect({ kind: 'file', path: f.path }),
                'project-artifact ' + f.status,
            );
            preview.append(row);
        }
    c.append(preview, files);
    const more = ranked.length - chosen.length + Math.max(0, noncode.length - 3);
    if (more > 0)
        c.append(
            button(`+ ${more} more changes`, () => inspect({ kind: 'module', id: m.id }), 'text-button more-changes'),
        );
    if (!chosen.length && !noncode.length)
        c.append(
            button(
                `${m.changed.length} changed files · inspect members`,
                () => inspect({ kind: 'module', id: m.id }),
                'text-button',
            ),
        );
}

function appendProjectModuleBoundaries(
    c: HTMLElement,
    m: ModuleSummary,
    data: ReviewViewsData,
    inspect: Inspect,
): void {
    // Adjacent-boundary labels are the accessible counterpart to routed lines, not inferred data flow.
    const adjacent = boundaries(data)
        .filter((b) => b.from === m.id || b.to === m.id)
        .sort((a, b) => b.changed - a.changed);
    const relation = el('div', 'project-ports');
    for (const b of adjacent.slice(0, 2)) {
        const outbound = b.from === m.id,
            other = outbound ? b.to : b.from;
        const add = b.edges.filter((e) => e.status === 'added').length,
            remove = b.edges.filter((e) => e.status === 'removed').length;
        const family = [...new Set(b.edges.map((e) => relationFamily(e.kind)))];
        const btn = button(
            `${outbound ? '→' : '←'} ${other} · ${add ? '+' + add + ' ' : ''}${remove ? '−' + remove + ' ' : ''}${family.join('/')}`,
            () => inspect({ kind: 'boundary', id: b.id }),
            'project-port',
        );
        btn.dataset.boundary = b.id;
        relation.append(btn);
    }
    if (adjacent.length > 2)
        relation.append(
            button(`${adjacent.length} boundaries`, () => inspect({ kind: 'module', id: m.id }), 'text-button'),
        );
    if (adjacent.length) c.append(relation);
}

function drawProjectRoutes(
    svg: SVGSVGElement,
    stage: HTMLElement,
    cardMap: Map<string, HTMLElement>,
    bs: ReturnType<typeof projectSelection>['boundaries'],
    current: number,
    generation: () => number,
): void {
    if (current !== generation() || !stage.isConnected) return;
    const r = stage.getBoundingClientRect(),
        rects = [...cardMap].map(([id, c]) => {
            const b = c.getBoundingClientRect();
            return { id, x: b.left - r.left, y: b.top - r.top, width: b.width, height: b.height };
        });
    svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
    svg.replaceChildren();
    const routed = routeRectangles(
        rects,
        bs.map((b) => ({ id: b.id, source: b.from, target: b.to })),
        r.width,
        r.height,
    );
    for (const link of routed) {
        const b = bs.find((b) => b.id === link.id)!,
            pts = link.points;
        const p = document.createElementNS(NS, 'path');
        p.setAttribute('d', pts.map((p, i) => (i ? 'L' : 'M') + p.x + ',' + p.y).join(' '));
        p.setAttribute(
            'class',
            'project-wire ' +
                (b.before === 0 ? 'added' : b.after === 0 ? 'removed' : b.changed ? 'modified' : 'unchanged') +
                (b.edges.every((e) => relationFamily(e.kind) === 'type') ? ' type-only' : ''),
        );
        p.dataset.boundary = b.id;
        p.dataset.source = b.from;
        p.dataset.target = b.to;
        svg.append(p);
        const end = pts.at(-1)!,
            prior = pts.at(-2)!,
            angle = Math.atan2(end.y - prior.y, end.x - prior.x),
            tip = document.createElementNS(NS, 'path');
        tip.setAttribute(
            'd',
            `M${end.x - 6 * Math.cos(angle - 0.5)},${end.y - 6 * Math.sin(angle - 0.5)} L${end.x},${end.y} L${end.x - 6 * Math.cos(angle + 0.5)},${end.y - 6 * Math.sin(angle + 0.5)}`,
        );
        tip.setAttribute('class', p.getAttribute('class')!);
        svg.append(tip);
    }
    stage.dataset.routed = String(routed.length);
    stage.dataset.links = String(bs.length);
    stage.dataset.layout = 'measured-orthogonal';
    stage.dataset.ready = 'true';
}
