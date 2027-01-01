// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { EdgeDelta, NodeDelta } from '../core/model';
import { usages, selectExamples, preferredSite, moduleOf } from '../review/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { evidenceSnippet } from './source';
import type { InspectionTarget, Inspect, OccurrencePosition } from './inspection-summary';

function usageItems(
    data: ReviewViewsData,
    t: Extract<InspectionTarget, { kind: 'uses' }>,
    nodes: Map<string, NodeDelta>,
    mode: 'calls' | 'all',
    out: boolean,
) {
    return out
        ? data.review.edges
              .filter((e) => e.source === t.id && (mode === 'all' || ['call', 'construct'].includes(e.kind)))
              .map((edge) => ({
                  edge,
                  caller: nodes.get(edge.target)!,
                  module: moduleOf(nodes.get(edge.target)?.file ?? '', data),
                  reason: edge.status,
              }))
              .filter((u) => u.caller)
        : usages(data, t.id, mode);
}
function appendImportRoute(source: HTMLElement, edge: EdgeDelta['before'] | EdgeDelta['after'], site: number): void {
    const route = edge?.occurrences?.[site]?.route;
    const readable = el('section', 'recorded-import-route');
    readable.append(
        el('h4', '', 'Recorded import route'),
        el(
            'p',
            'small',
            route ? `Specifier: ${route.specifier} · via: ${route.via}` : 'Route not recorded; origin unknown.',
        ),
        el('div', 'filepath', `Entry: ${route?.entryFile ?? 'unknown'}`),
        el('div', 'filepath', `Implementation: ${route?.implementationFile ?? 'unknown'}`),
        el('p', 'small muted', 'Definition targets alone do not establish a deep import or public-entry bypass.'),
    );
    source.append(readable);
}
type EdgeOccurrence = NonNullable<NonNullable<EdgeDelta['before']>['occurrences']>[number];
function appendOccurrenceDetails(source: HTMLElement, occurrence: EdgeOccurrence): void {
    const route = el('details');
    route.append(
        el('summary', '', 'Raw occurrence / import-route evidence'),
        el('pre', 'raw-evidence', JSON.stringify(occurrence, null, 2)),
    );
    source.append(route);
}
function choose(
    items: [string, string][],
    value: string,
    change: (s: string) => void,
    label: string,
): HTMLSelectElement {
    const s = el('select');
    s.setAttribute('aria-label', label);
    for (const [v, text] of items) {
        const o = el('option', '', text);
        o.value = v;
        s.append(o);
    }
    s.value = value;
    s.onchange = () => change(s.value);
    return s;
}
// @topic viewer-dom-inspection
/** Each relationship exposes the actual consumer span, with its own retained revision/site controls. */
export function usageCard(
    data: ReviewViewsData,
    e: EdgeDelta,
    inspect: Inspect,
    position: OccurrencePosition,
    full = false,
): HTMLElement {
    const nodes = new Map(data.review.nodes.map((n) => [n.id, n]));
    const caller = nodes.get(e.source),
        target = nodes.get(e.target);
    const card = el('article', 'usage-card');
    card.dataset.usage = e.id;
    const title = el('div', 'usage-title');
    title.append(el('strong', '', caller?.qualifiedName ?? e.source));
    if (caller) title.append(button('Inspect caller', () => inspect({ kind: 'symbol', id: caller.id }), 'text-button'));
    card.append(title, el('div', 'filepath', caller?.file ?? ''));
    const badges = el('div', 'badges');
    badges.append(badge(e.status, e.status), badge(e.kind));
    if (e.changes) {
        for (const [key, label] of [
            ['usage', 'Call-site change'],
            ['context', 'Caller body changed'],
            ['contract', 'Contract changed'],
            ['route', 'Import route changed'],
        ] as const)
            if (e.changes[key]) badges.append(badge(label, 'modified'));
    }
    if (e.changes?.contract === null) badges.append(badge('Signature unavailable', 'unknown'));
    card.append(badges);
    if (full) {
        card.append(
            el(
                'p',
                'muted',
                `Consumer → dependency: ${caller?.qualifiedName} → ${target?.qualifiedName}. ${e.before?.evidence.length ?? 0} sites before / ${e.after?.evidence.length ?? 0} after.`,
            ),
        );
        card.append(
            el(
                'p',
                'small muted',
                'This comparison establishes changes between its two snapshots; it does not identify the introducing commit or prove execution.',
            ),
        );
        if (target)
            card.append(button('Inspect dependency', () => inspect({ kind: 'symbol', id: target.id }), 'text-button'));
    }
    const preferred = preferredSite(e);
    let revision = position.revision ?? preferred.side,
        site = position.site ?? preferred.index;
    const controls = el('div', 'site-toolbar'),
        source = el('div');
    const draw = () => {
        controls.replaceChildren();
        const edge = revision === 'head' ? e.after : e.before,
            locs = edge?.evidence ?? [];
        site = Math.min(site, Math.max(0, locs.length - 1));
        position.revision = revision;
        position.site = site;
        controls.append(
            choose(
                [
                    ['base', `Before (${e.before?.evidence.length ?? 0} sites)`],
                    ['head', `After (${e.after?.evidence.length ?? 0} sites)`],
                ],
                revision,
                (v) => {
                    revision = v as typeof revision;
                    site = 0;
                    draw();
                },
                'Occurrence revision',
            ),
        );
        if (locs.length)
            controls.append(
                choose(
                    locs.map((l, i) => [String(i), `Site ${i + 1} · line ${l.line}`]),
                    String(site),
                    (v) => {
                        site = Number(v);
                        draw();
                    },
                    'Occurrence site',
                ),
            );
        const loc = edge?.occurrences?.[site]?.location ?? locs[site];
        source.replaceChildren();
        if (loc) source.append(el('div', 'filepath', `${loc.file}:${loc.line}`));
        source.append(evidenceSnippet(data, revision, loc));
        if (full) appendImportRoute(source, edge, site);
        if (full && edge?.occurrences?.[site]) appendOccurrenceDetails(source, edge.occurrences[site]!);
    };
    draw();
    card.append(controls, source);
    const actions = el('div', 'section-links');
    if (!full)
        actions.append(button('Relationship evidence', () => inspect({ kind: 'edge', id: e.id }), 'text-button'));
    if (caller)
        actions.append(button('Full caller file', () => inspect({ kind: 'file', path: caller.file }), 'text-button'));
    card.append(actions);
    return card;
}
// @topic viewer-dom-inspection
export function usesPanel(
    data: ReviewViewsData,
    t: Extract<
        InspectionTarget,
        {
            kind: 'uses';
        }
    >,
    inspect: Inspect,
): HTMLElement {
    const box = el('section', 'uses-panel');
    box.id = 'inspection-usages';
    const nodes = new Map(data.review.nodes.map((n) => [n.id, n]));
    let mode: 'calls' | 'all' = t.mode ?? 'calls',
        scope = t.module ?? 'all',
        query = t.query ?? '',
        page = t.page ?? 0,
        all = t.all ?? !!t.module;
    const out = t.direction === 'out';
    if (out) mode = 'all';
    const tools = el('div', 'toolbar'),
        body = el('div'),
        notice = el('p', 'selection-rule'),
        pager = el('div', 'pagination');
    const input = el('input');
    input.type = 'search';
    input.placeholder = 'Name, path or call text';
    input.value = query;
    input.setAttribute('aria-label', 'Filter consumers');
    const moduleSelect = el('select');
    moduleSelect.id = 'usage-module';
    moduleSelect.setAttribute('aria-label', 'Consumer module');
    const modeSelect = choose(
        [
            ['calls', 'Calls & constructions'],
            ['all', 'All indexed use kinds'],
        ],
        mode,
        (v) => {
            mode = v as typeof mode;
            page = 0;
            scope = 'all';
            draw();
        },
        'Usage kinds',
    );
    modeSelect.id = 'usage-mode';
    const toggle = button('', () => {
        all = !all;
        scope = 'all';
        query = '';
        input.value = '';
        page = 0;
        draw();
    });
    toggle.id = 'all-usages';
    function draw() {
        renderUsageList(
            data,
            t,
            nodes,
            mode,
            scope,
            query,
            page,
            all,
            out,
            inspect,
            box,
            moduleSelect,
            notice,
            toggle,
            body,
            pager,
            (step) => {
                page += step;
                draw();
                box.scrollIntoView({ block: 'nearest' });
            },
        );
    }
    moduleSelect.onchange = () => {
        scope = moduleSelect.value;
        all = true;
        page = 0;
        draw();
    };
    const apply = () => {
        query = input.value;
        all = true;
        page = 0;
        draw();
    };
    input.onkeydown = (e) => {
        if (e.key === 'Enter') apply();
    };
    tools.append(modeSelect, moduleSelect, input, button('Apply', apply, 'text-button'));
    box.append(tools, notice, toggle, body, pager);
    draw();
    return box;
}
function renderUsageList(
    data: ReviewViewsData,
    t: Extract<InspectionTarget, { kind: 'uses' }>,
    nodes: Map<string, NodeDelta>,
    mode: 'calls' | 'all',
    scope: string,
    query: string,
    page: number,
    all: boolean,
    out: boolean,
    inspect: Inspect,
    box: HTMLElement,
    moduleSelect: HTMLSelectElement,
    notice: HTMLElement,
    toggle: HTMLButtonElement,
    body: HTMLElement,
    pager: HTMLElement,
    changePage: (step: number) => void,
): void {
    const allItems = usageItems(data, t, nodes, mode, out),
        groups = [...new Set(allItems.map((u) => u.module))];
    Object.assign(t, { mode, module: scope, query, page, all });
    moduleSelect.replaceChildren();
    for (const m of ['all', ...groups]) {
        const o = el('option', '', m === 'all' ? 'All modules' : m);
        o.value = m;
        moduleSelect.append(o);
    }
    moduleSelect.value = scope;
    const filtered = allItems.filter(
        (u) =>
            (scope === 'all' || scope === u.module) &&
            `${u.caller.qualifiedName} ${u.caller.file} ${u.edge.occurrences?.map((o) => o.text).join(' ')}`
                .toLowerCase()
                .includes(query.toLowerCase()),
    );
    const display = all ? filtered.slice(page * 8, page * 8 + 8) : selectExamples(allItems, 6);
    notice.textContent = all
        ? `Showing ${filtered.length ? page * 8 + 1 : 0}–${Math.min((page + 1) * 8, filtered.length)} of ${filtered.length} matches (${allItems.length} total).`
        : `${display.length} examples of ${allItems.length} indexed relationships: changed usages first, spread across modules. These examples are not a safety verdict.`;
    toggle.textContent = all ? 'Return to selected examples' : `Browse all ${allItems.length} indexed uses`;
    body.replaceChildren();
    pager.replaceChildren();
    for (const u of display) {
        if (out) {
            const row = el('div', 'dependency-row');
            row.append(
                button(u.caller.qualifiedName, () => inspect({ kind: 'symbol', id: u.caller.id }), 'file-button'),
                button(`${u.edge.kind} · evidence`, () => inspect({ kind: 'edge', id: u.edge.id }), 'text-button'),
            );
            body.append(row);
        } else {
            t.positions ??= {};
            const position = (t.positions[u.edge.id] ??= {});
            body.append(usageCard(data, u.edge, inspect, position));
        }
    }
    if (!display.length)
        body.append(el('p', 'empty', 'No matching indexed relationships. Unresolved or dynamic uses may exist.'));
    if (all && filtered.length > 8) {
        const prev = button('Previous 8', () => changePage(-1));
        const next = button('Next 8', () => changePage(1));
        prev.disabled = page === 0;
        next.disabled = (page + 1) * 8 >= filtered.length;
        pager.append(prev, el('span', '', `Page ${page + 1}/${Math.ceil(filtered.length / 8)}`), next);
    }
    box.dataset.total = String(allItems.length);
}
