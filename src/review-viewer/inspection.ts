import { changeNodeDetail } from '../review/change-view';
import { symbolOverview } from './symbol';
import { flowReview } from './flow-comparison';
import { smallEditCard } from './small-edit';
import { signatureDelta } from './signature';
import { executionInspection, executionRouteInspection, executionStrip } from './execution';
import type { ReviewViewsData } from '../review/model';
import type { NodeDelta, EdgeDelta } from '../core/model';
import { modules, boundaries, usages, selectExamples, preferredSite, callable, moduleOf } from '../review/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { sourceDiff, evidenceSnippet, declarationText } from './source';
import { fileDetail } from './file-detail';
import type { Location } from '../core/model';
export interface OccurrencePosition {
    revision?: 'base' | 'head';
    site?: number;
}
export type InspectionTarget =
    | { kind: 'change-node'; id: string }
    | { kind: 'execution'; id: string }
    | { kind: 'execution-route'; id: string }
    | {
          kind: 'decision-evidence';
          id: string;
          label: string;
          before?: Location;
          after?: Location;
          fullDeclaration?: boolean;
      }
    | { kind: 'source-lines'; label: string; before?: Location; after?: Location }
    | {
          kind: 'symbol';
          id: string;
      }
    | {
          kind: 'file';
          path: string;
      }
    | {
          kind: 'folder';
          path: string;
      }
    | {
          kind: 'module';
          id: string;
      }
    | {
          kind: 'boundary';
          id: string;
      }
    | {
          kind: 'edge';
          id: string;
          revision?: 'base' | 'head';
          site?: number;
      }
    | {
          kind: 'uses';
          id: string;
          module?: string;
          direction?: 'in' | 'out';
          mode?: 'calls' | 'all';
          query?: string;
          page?: number;
          all?: boolean;
          positions?: Record<string, OccurrencePosition>;
      };
export type Inspect = (target: InspectionTarget) => void;
export function targetTitle(data: ReviewViewsData, t: InspectionTarget): string {
    const n = 'id' in t ? data.review.nodes.find((n) => n.id === t.id) : undefined;
    if (t.kind === 'execution') return t.id === '*' ? 'Execution map' : 'Execution · ' + (n?.qualifiedName ?? t.id);
    if (t.kind === 'execution-route') return 'Runtime source evidence';
    if (t.kind === 'source-lines') return t.label;
    if (t.kind === 'decision-evidence') return t.label + ' · ' + (n?.qualifiedName ?? 'source');
    if (t.kind === 'file' || t.kind === 'folder') return t.path;
    if (t.kind === 'uses')
        return (
            (t.direction === 'out' ? 'Dependencies of ' : 'Consumers of ') +
            (n?.qualifiedName ?? t.id) +
            (t.module ? ' · ' + t.module : '')
        );
    if (t.kind === 'edge') {
        const e = data.review.edges.find((e) => e.id === t.id);
        return e
            ? `${data.review.nodes.find((n) => n.id === e.source)?.qualifiedName} → ${data.review.nodes.find((n) => n.id === e.target)?.qualifiedName}`
            : 'Relationship';
    }
    return n?.qualifiedName ?? t.id;
}
export function declarationEvidence(data: ReviewViewsData, n: NodeDelta): HTMLElement {
    const box = el('section', 'declaration-evidence');
    box.append(el('h3', '', 'Declaration · before → after'));
    if (
        (n.before && declarationText(data, n, 'base') === undefined) ||
        (n.after && declarationText(data, n, 'head') === undefined)
    )
        box.append(el('p', 'warning', 'Declaration source unavailable for one or both sides.'));
    else
        box.append(
            sourceDiff(
                declarationText(data, n, 'base'),
                declarationText(data, n, 'head'),
                n.before?.location.line ?? 1,
                n.after?.location.line ?? 1,
            ),
        );
    return box;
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
        if (full) {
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
                el(
                    'p',
                    'small muted',
                    'Definition targets alone do not establish a deep import or public-entry bypass.',
                ),
            );
            source.append(readable);
        }
        if (full && edge?.occurrences?.[site]) {
            const occurrence = edge.occurrences[site]!;
            const route = el('details');
            route.append(
                el('summary', '', 'Raw occurrence / import-route evidence'),
                el('pre', 'raw-evidence', JSON.stringify(occurrence, null, 2)),
            );
            source.append(route);
        }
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
function usesPanel(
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
    const items = () =>
        out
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
    function draw() {
        const allItems = items(),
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
            const prev = button('Previous 8', () => {
                page--;
                draw();
                box.scrollIntoView({ block: 'nearest' });
            });
            const next = button('Next 8', () => {
                page++;
                draw();
                box.scrollIntoView({ block: 'nearest' });
            });
            prev.disabled = page === 0;
            next.disabled = (page + 1) * 8 >= filtered.length;
            pager.append(prev, el('span', '', `Page ${page + 1}/${Math.ceil(filtered.length / 8)}`), next);
        }
        box.dataset.total = String(allItems.length);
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
/** Folder disclosure retains each parent. The complete filtered membership remains paged and searchable. */
function folderPanel(data: ReviewViewsData, path: string, inspect: Inspect): HTMLElement {
    const box = el('section', 'folder-panel');
    const files =
        path === 'Repository root'
            ? data.artifacts.filter((f) => !f.path.includes('/'))
            : path === '.'
              ? data.artifacts
              : data.artifacts.filter((f) => f.path === path || f.path.startsWith(path + '/'));
    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Filter this folder';
    search.setAttribute('aria-label', 'Filter folder membership');
    const count = el('p', 'muted'),
        tree = el('div', 'membership-tree'),
        more = button(
            'Show more members',
            () => {
                shown += 80;
                draw();
            },
            'text-button',
        );
    let shown = 80;
    function draw() {
        tree.replaceChildren();
        const matches = files.filter((f) => f.path.toLowerCase().includes(search.value.toLowerCase()));
        count.textContent = `${matches.length} members; ${files.filter((f) => f.status !== 'unchanged').length} changed. Folders stay visible when expanded.`;
        const roots = new Map<string, HTMLElement>();
        for (const f of matches.slice(0, shown)) {
            const relative = path === '.' || path === 'Repository root' ? f.path : f.path.slice(path.length + 1);
            const parts = relative.split('/');
            let parent: HTMLElement = tree;
            let prefix = '';
            for (const segment of parts.slice(0, -1)) {
                prefix += (prefix ? '/' : '') + segment;
                if (!roots.has(prefix)) {
                    const folder = el('details', 'folder');
                    folder.open = true;
                    folder.append(el('summary', '', segment + '/'));
                    parent.append(folder);
                    roots.set(prefix, folder);
                }
                parent = roots.get(prefix)!;
            }
            const b = button('', () => inspect({ kind: 'file', path: f.path }), 'file-button');
            b.dataset.file = f.path;
            b.append(el('strong', '', parts.at(-1) ?? f.path), badge(f.status, f.status), badge(f.category));
            parent.append(b);
        }
        more.hidden = matches.length <= shown;
    }
    search.oninput = () => {
        shown = 80;
        draw();
    };
    box.append(search, count, tree, more);
    draw();
    return box;
}
function changeDeclaration(data: ReviewViewsData, node: NodeDelta, inspect: Inspect) {
    const detail = changeNodeDetail(data, node);
    const box = el('section', 'change-declaration');
    const badges = el('div', 'badges');
    badges.append(badge(detail.status, detail.status));
    if (detail.apiChanged === null) badges.append(badge('Signature unavailable', 'unknown'));
    else if (node.before && node.after && node.kind !== 'file')
        badges.append(badge(detail.apiChanged ? 'Signature changed' : 'Signature unchanged'));
    box.append(badges);
    if (detail.rename) box.append(el('p', '', `Git rename: ${detail.rename.before} → ${detail.rename.after}`));
    for (const [label, count] of [
        ['Before', detail.base],
        ['After', detail.head],
    ] as const)
        box.append(
            el(
                'p',
                'small',
                `${label} sites · call ${count.call} · construct ${count.construct} · reference ${count.reference} · jsx ${count.jsx}`,
            ),
        );
    for (const [label, side, source] of [
        ['Before', 'base', node.before],
        ['After', 'head', node.after],
    ] as const) {
        if (!source) continue;
        const location = { ...source.location, endLine: source.location.line };
        box.append(
            el('h3', '', label),
            el('div', 'filepath', `${source.file}:${location.line}`),
            evidenceSnippet(data, side, location),
        );
    }
    const full = el('details');
    full.append(el('summary', '', 'Full declaration diff'), declarationEvidence(data, node));
    box.append(full);
    if (callable(node)) {
        box.append(el('h3', '', 'Syntax deltas'));
        if (!detail.syntax) box.append(el('p', 'muted', 'Syntax index unavailable for one or both declarations.'));
        else {
            const changes = [
                ...detail.syntax.gates.map((d) => ({
                    ...d,
                    label: 'Condition',
                    text: (d.after ?? d.before)!.condition.text,
                })),
                ...detail.syntax.operations.map((d) => ({
                    ...d,
                    label: 'Operation',
                    text: (d.after ?? d.before)!.text,
                })),
                ...detail.syntax.inputs.map((d) => ({ ...d, label: 'Input', text: (d.after ?? d.before)!.name })),
            ];
            if (!changes.length) box.append(el('p', 'muted', 'No indexed syntax deltas.'));
            for (const d of changes)
                box.append(
                    button(
                        `${d.label} · ${d.status} · ${d.text}`,
                        () =>
                            inspect({
                                kind: 'decision-evidence',
                                id: node.id,
                                label: d.label + ' syntax',
                                before: d.before?.location,
                                after: d.after?.location,
                            }),
                        'file-button',
                    ),
                );
        }
    }
    return box;
}
function evidenceRevisions(
    data: ReviewViewsData,
    t: { before?: Location; after?: Location },
    inspect: Inspect,
): HTMLElement[] {
    return (
        [
            ['Before', 'base', t.before],
            ['After', 'head', t.after],
        ] as const
    ).map(([label, side, location]) => {
        const p = el('section', 'evidence-revision');
        p.append(el('h3', '', label));
        if (location) {
            p.append(el('div', 'filepath', `${location.file}:${location.line}`), evidenceSnippet(data, side, location));
            p.append(button('Inspect full file', () => inspect({ kind: 'file', path: location.file }), 'text-button'));
        } else
            p.append(
                el(
                    'p',
                    'muted',
                    'No source block linked on this side. For single-revision call evidence this does not imply the call is absent in the other revision.',
                ),
            );
        return p;
    });
}
export function renderInspection(data: ReviewViewsData, t: InspectionTarget, inspect: Inspect): HTMLElement {
    const box = el('div', 'inspection-evidence');
    box.dataset.kind = t.kind;
    const nodes = new Map(data.review.nodes.map((n) => [n.id, n]));
    if (t.kind === 'change-node') {
        const node = nodes.get(t.id);
        if (node) box.append(changeDeclaration(data, node, inspect));
        return box;
    }
    if (t.kind === 'execution') return executionInspection(data, t.id, inspect);
    if (t.kind === 'execution-route') return executionRouteInspection(data, t.id, inspect);
    if (t.kind === 'decision-evidence') {
        box.append(
            el(
                'p',
                'small muted',
                'Compiler/AST source evidence. Inspecting this block leaves the primary decision map unchanged.',
            ),
        );
        const n = nodes.get(t.id);
        if (t.fullDeclaration && n) box.append(declarationEvidence(data, n));
        else {
            box.append(...evidenceRevisions(data, t, inspect));
        }
        if (n) box.append(button('Inspect declaration', () => inspect({ kind: 'symbol', id: t.id }), 'text-button'));
        return box;
    }
    if (t.kind === 'source-lines') {
        box.append(...evidenceRevisions(data, t, inspect));
        return box;
    }
    if (t.kind === 'file')
        return fileDetail(
            data,
            data.artifacts.find((f) => f.path === t.path),
            inspect,
        );
    if (t.kind === 'uses') return usesPanel(data, t, inspect);
    if (t.kind === 'folder') return folderPanel(data, t.path, inspect);
    if (t.kind === 'symbol') {
        const n = nodes.get(t.id);
        if (!n) {
            box.append(el('p', 'warning', 'Entity not present in this index.'));
            return box;
        }
        if (n.kind === 'file')
            return fileDetail(
                data,
                data.artifacts.find((f) => f.path === n.file),
                inspect,
            );
        if (n.kind === 'package') {
            box.append(
                el('h3', '', n.packageName ?? n.name),
                el(
                    'p',
                    'muted',
                    'Observed external package. Package version and remote API behavior are not resolved by this index.',
                ),
                button('Inspect all observed references', () => inspect({ kind: 'uses', id: n.id, mode: 'all' })),
            );
            return box;
        }
        if (n.kind === 'unresolved') {
            const current = n.after ?? n.before;
            box.append(
                el('h3', '', n.name),
                el(
                    'p',
                    'warning',
                    current?.importResolution === 'local-missing'
                        ? 'Project import target not captured or resolved.'
                        : 'Import origin is not established.',
                ),
                el('p', 'muted', current?.signature ?? ''),
            );
            for (const candidate of current?.importCandidates ?? []) box.append(el('div', 'filepath', candidate));
            box.append(button('Inspect importing sources', () => inspect({ kind: 'uses', id: n.id, mode: 'all' })));
            return box;
        }
        if (!callable(n)) {
            box.append(symbolOverview(data, n, inspect));
            return box;
        }
        // The inspector header already contains the declaration name and source breadcrumbs.
        // Put the change ahead of secondary navigation controls.
        const actions = el('div', 'section-links');
        actions.append(
            button(
                `Consumers (${usages(data, n.id, 'all').length})`,
                () => inspect({ kind: 'uses', id: n.id, mode: 'all' }),
                'text-button',
            ),
            button(
                `Dependencies (${data.review.edges.filter((e) => e.source === n.id).length})`,
                () => inspect({ kind: 'uses', id: n.id, direction: 'out' }),
                'text-button',
            ),
            button('Containing file', () => inspect({ kind: 'file', path: n.file }), 'text-button'),
        );
        const card = smallEditCard(data, n, inspect);
        if (!card) box.append(signatureDelta(data, n, inspect));
        const execution = executionStrip(data, n.id, inspect);
        if (execution) box.append(execution);
        const decisions = card ?? flowReview(data, n.id, inspect);
        if (decisions) box.append(decisions);
        box.append(actions);
        const raw = el('details');
        raw.append(el('summary', '', 'Full declaration diff'), declarationEvidence(data, n));
        box.append(raw);
        return box;
    }
    if (t.kind === 'edge') {
        const e = data.review.edges.find((e) => e.id === t.id);
        if (e) box.append(usageCard(data, e, inspect, t, true));
        return box;
    }
    if (t.kind === 'module') {
        const m = modules(data).find((m) => m.id === t.id);
        if (!m) return folderPanel(data, t.id, inspect);
        box.append(
            el(
                'p',
                '',
                `${m.changed.length} changed / ${m.files.length} member files · declarations +${m.added} −${m.removed} ~${m.modified}`,
            ),
        );
        const functions = el('details', 'disclosure');
        functions.open = true;
        functions.append(el('summary', '', `Changed declarations (${m.declarations.length})`));
        for (const n of m.declarations) {
            const b = button(n.qualifiedName, () => inspect({ kind: 'symbol', id: n.id }), 'file-button');
            b.dataset.symbol = n.id;
            functions.append(b);
        }
        box.append(functions);
        const member = el('details', 'disclosure');
        member.open = true;
        member.append(el('summary', '', `Files and folders (${m.files.length})`), folderPanel(data, m.id, inspect));
        box.append(member);
        const edges = boundaries(data).filter((b) => b.from === m.id || b.to === m.id),
            boundary = el('details', 'disclosure');
        boundary.append(el('summary', '', `Cross-module connections (${edges.length})`));
        for (const b of edges)
            boundary.append(
                button(
                    `${b.id} · ${b.before} → ${b.after}`,
                    () => inspect({ kind: 'boundary', id: b.id }),
                    'file-button',
                ),
            );
        box.append(boundary);
        return box;
    }
    if (t.kind === 'boundary') {
        const b = boundaries(data).find((b) => b.id === t.id);
        if (!b) return box;
        box.append(
            el('p', '', `${b.before} relationships before → ${b.after} after; ${b.changed} changed.`),
            el(
                'p',
                'muted small',
                'Select a relationship for its actual source occurrences and change dimensions. All relationships in this boundary are searchable.',
            ),
        );
        const input = el('input');
        input.type = 'search';
        input.placeholder = 'Filter relationships';
        input.setAttribute('aria-label', 'Filter boundary relationships');
        const rows = el('div');
        let shown = 60;
        const more = button(
            'Show more relationships',
            () => {
                shown += 60;
                draw();
            },
            'text-button',
        );
        function draw() {
            rows.replaceChildren();
            const matches = b!.edges.filter((e) =>
                `${nodes.get(e.source)?.qualifiedName} ${nodes.get(e.target)?.qualifiedName} ${e.kind}`
                    .toLowerCase()
                    .includes(input.value.toLowerCase()),
            );
            for (const e of matches.slice(0, shown)) {
                const btn = button(
                    `${nodes.get(e.source)?.qualifiedName} → ${nodes.get(e.target)?.qualifiedName} · ${e.kind} · ${e.status}`,
                    () => inspect({ kind: 'edge', id: e.id }),
                    'file-button',
                );
                btn.dataset.relationship = e.id;
                rows.append(btn);
            }
            more.hidden = matches.length <= shown;
        }
        input.oninput = () => {
            shown = 60;
            draw();
        };
        box.append(input, rows, more);
        draw();
        return box;
    }
    return box;
}
