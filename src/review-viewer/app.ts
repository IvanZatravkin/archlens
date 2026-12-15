import { ensureInspection, ensureFlow, hasFlow, openedReview } from './lazy';
import { hierarchyWorkspace } from '../workspace-viewer/workspace';
import { WorkspaceIndex, initialWorkspaceState } from '../workspace/index';
import type { WorkspaceState as HierarchyState } from '../workspace/model';
import type { ProjectState } from './project';
import { symbolOverview } from './symbol';
import { executionStrip } from './execution';
import type { Artifact, FileCategory } from '../review/model';
import type { EdgeDelta } from '../core/model';
import {
    modules,
    moduleOf,
    changedCallables,
    usages,
    selectExamples,
    callable,
    preferredSite,
    changedDeclarations,
    reviewable,
} from '../review/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { sourceDiff, evidenceSnippet, declarationText } from './source';
import { diagram, Card, Link } from './diagram';
import { ReviewNavigation } from './navigation';
import { renderInspection, targetTitle, type InspectionTarget } from './inspection';
import { fileDetail } from './file-detail';
import { flowReview } from './flow-comparison';
import { signatureDelta } from './signature';
import { smallEditCard } from './small-edit';
import { citationMembership, readCitation, requireIdentity, type ReportIdentity, type Citation } from './citation';
import { structuralAreas } from '../workspace/guide';
import { reviewImages } from '../workspace-viewer/review-images';
import { runtimeDeltaPanel } from './runtime-delta';
const data = openedReview();
const root = document.getElementById('workspace')!;
const byId = new Map(data.review.nodes.map((n) => [n.id, n]));
let view: 'composition' | 'function' | 'files' = data.initialFunction ? 'function' : 'composition';
let selectedFunction = data.initialFunction ?? changedCallables(data)[0]?.id ?? data.review.nodes.find(callable)?.id;
let selectedFile = data.artifacts.find((f) => f.status !== 'unchanged')?.path ?? data.artifacts[0]?.path;
let selectedModule = modules(data)[0]?.id;
let selectedBoundary: string | undefined;
let fileCategory = 'all',
    fileQuery = '',
    filePage = 0,
    onlyChanged = true;
let usageMode: 'calls' | 'all' = 'calls',
    usageScope = 'all',
    usageQuery = '',
    usagePage = 0,
    showEveryUsage = false;
let functionQuery = '',
    functionsAll = false;
let composeAll = false,
    modulePage = 0;
let filePinned = false;
let project: ProjectState = { query: '', kind: 'all', all: false, list: false, limit: 6 };
let hierarchyState: HierarchyState = initialWorkspaceState(new WorkspaceIndex(data));
function readState() {
    return {
        view,
        selectedFunction,
        selectedFile,
        selectedModule,
        selectedBoundary,
        fileCategory,
        fileQuery,
        filePage,
        onlyChanged,
        usageMode,
        usageScope,
        usageQuery,
        usagePage,
        showEveryUsage,
        functionQuery,
        functionsAll,
        composeAll,
        modulePage,
        filePinned,
        project,
        hierarchyState,
    };
}
export type WorkspaceState = ReturnType<typeof readState>;
function writeState(s: WorkspaceState) {
    ({
        view,
        selectedFunction,
        selectedFile,
        selectedModule,
        selectedBoundary,
        fileCategory,
        fileQuery,
        filePage,
        onlyChanged,
        usageMode,
        usageScope,
        usageQuery,
        usagePage,
        showEveryUsage,
        functionQuery,
        functionsAll,
        composeAll,
        modulePage,
        filePinned,
        project,
        hierarchyState,
    } = s);
}
let inspectionRequest = 0;
let inspectionStatusVisit: number | undefined;
function inspect(t: InspectionTarget) {
    if (!data.workspace?.lazy) {
        navigation.inspect(t);
        return;
    }
    const request = ++inspectionRequest;
    const origin = navigation.journal.current.id;
    const status = document.getElementById('navigation-status')!;
    inspectionStatusVisit = origin;
    status.textContent = 'Loading local evidence…';
    void ensureInspection(data, t)
        .then(() => {
            if (
                request === inspectionRequest &&
                inspectionStatusVisit === origin &&
                navigation.journal.current.id === origin
            ) {
                status.textContent = '';
                inspectionStatusVisit = undefined;
                navigation.inspect(t);
            }
            window.dispatchEvent(
                new CustomEvent('archlens:inspection-settled', { detail: { request, outcome: 'success', target: t } }),
            );
        })
        .catch((error) => {
            if (
                request === inspectionRequest &&
                inspectionStatusVisit === origin &&
                navigation.journal.current.id === origin
            ) {
                status.textContent = String(error);
            }
            window.dispatchEvent(
                new CustomEvent('archlens:inspection-settled', { detail: { request, outcome: 'error', target: t } }),
            );
        });
}
function reviewFunction(id: string) {
    navigation.navigate({
        ...readState(),
        view: 'function',
        selectedFunction: id,
        usagePage: 0,
        usageScope: 'all',
        showEveryUsage: false,
    });
}
const $ = (id: string) => document.getElementById(id)!;
function append(parent: HTMLElement, ...children: (HTMLElement | undefined)[]) {
    parent.append(...children.filter((c): c is HTMLElement => !!c));
    return parent;
}
function section(title: string, description?: string) {
    return append(
        el('div', 'section-head'),
        append(el('div'), el('h2', '', title), description ? el('p', 'muted', description) : undefined),
    );
}
function select(values: [string, string][], value: string, onChange: (v: string) => void, id?: string) {
    const s = el('select');
    if (id) s.id = id;
    for (const [v, t] of values) {
        const o = el('option', '', t);
        o.value = v;
        s.append(o);
    }
    s.value = value;
    s.onchange = () => onChange(s.value);
    return s;
}
function setView(v: typeof view) {
    navigation.switchView(v);
}
function goFile(path: string) {
    inspect({ kind: 'file', path });
}
function fileButton(f: Artifact, small = false) {
    const b = button(
        '',
        () => goFile(f.path),
        small ? 'text-button' : 'file-button' + (f.path === selectedFile ? ' active' : ''),
    );
    b.dataset.file = f.path;
    b.title = f.path;
    append(
        b,
        el('strong', '', f.path),
        append(
            el('div', 'badges'),
            badge(f.status, f.status),
            badge(f.category, 'file-category-label'),
            !hasSource(f) ? badge(f.patch ? 'diff only' : 'unavailable', 'unknown') : undefined,
        ),
    );
    return b;
}
function hasSource(f: Artifact) {
    return (
        (!f.before || f.before.availability === 'embedded') &&
        (!f.after || f.after.availability === 'embedded') &&
        !f.presenceUncertain
    );
}
function changedFiles() {
    return data.artifacts.filter((f) => f.status !== 'unchanged');
}
function render() {
    root.replaceChildren();
    if (view === 'composition') renderComposition();
    else if (view === 'function') renderFunction();
    else renderFiles();
    (window as any).archlensReviewDiagnostics = () => ({
        view,
        selectedFunction,
        selectedFile,
        selectedModule,
        navigation: navigation?.diagnostics(),
        artifactCount: data.artifacts.length,
        executionContexts: data.execution?.head.contexts.length ?? 0,
        changedFiles: changedFiles().length,
        usageCount: selectedFunction ? usages(data, selectedFunction, usageMode).length : 0,
    });
}
function renderComposition() {
    root.append(
        hierarchyWorkspace(data, hierarchyState, inspect, (next) => {
            hierarchyState = next;
        }),
    );
    if (data.runtimeDelta) {
        root.append(runtimeDeltaPanel(data.runtimeDelta));
    }
}

function renderFunction() {
    let allFunctions = functionsAll ? data.review.nodes.filter(reviewable) : changedDeclarations(data);
    const match = allFunctions.filter((n) =>
        (n.qualifiedName + ' ' + n.file).toLowerCase().includes(functionQuery.toLowerCase()),
    );
    const contextNode = byId.get(selectedFunction ?? '');
    if (contextNode && !match.some((n) => n.id === contextNode.id)) match.unshift(contextNode);
    const tools = el('div', 'toolbar'),
        search = el('input');
    search.id = 'function-search';
    search.type = 'search';
    search.placeholder = 'Find a declaration';
    search.value = functionQuery;
    search.setAttribute('aria-label', 'Find a function or method');
    const choose = select(
        match.map((n) => [
            n.id,
            `${n.status === 'unchanged' ? '·' : n.status === 'added' ? '+' : n.status === 'removed' ? '−' : '~'} ${n.qualifiedName} — ${n.file}`,
        ]),
        selectedFunction ?? '',
        (id) => {
            reviewFunction(id);
        },
        'function-select',
    );
    choose.className = 'function-select';
    search.oninput = () => {
        functionQuery = search.value;
        choose.replaceChildren();
        for (const n of allFunctions.filter((n) =>
            (n.qualifiedName + ' ' + n.file).toLowerCase().includes(functionQuery.toLowerCase()),
        )) {
            const o = el('option', '', `${n.qualifiedName} — ${n.file}`);
            o.value = n.id;
            choose.append(o);
        }
        choose.value = selectedFunction ?? '';
    };
    tools.classList.add('function-toolbar');
    const options = el('details', 'function-options');
    const population = button(functionsAll ? 'Changed callables only' : 'Include unchanged callables', () => {
        functionsAll = !functionsAll;
        allFunctions = functionsAll ? data.review.nodes.filter(reviewable) : changedDeclarations(data);
        population.textContent = functionsAll ? 'Changed callables only' : 'Include unchanged callables';
        search.dispatchEvent(new Event('input'));
    });
    options.append(el('summary', '', 'Find / filter'), search, population);
    tools.append(choose, options);
    root.append(tools);
    const n = byId.get(selectedFunction ?? '');
    if (!n) {
        root.append(el('p', 'empty', 'No declarations indexed. Other changes remain in Files.'));
        return;
    }
    if (data.workspace?.lazy && !hasFlow(data, n.id)) {
        const loading = el('p', 'muted', 'Loading local function evidence…');
        root.append(loading);
        void Promise.all([ensureFlow(data, n.id), ensureInspection(data, { kind: 'symbol', id: n.id })])
            .then(() => {
                if (view === 'function' && selectedFunction === n.id) render();
            })
            .catch((error) => {
                loading.textContent = String(error);
            });
        return;
    }
    if (!callable(n)) {
        root.append(symbolOverview(data, n, inspect));
        return;
    }
    const all = usages(data, n.id, usageMode),
        examples = selectExamples(all, 6);
    const allGroups = [...new Set(all.map((u) => u.module))];
    const card = smallEditCard(data, n, inspect);
    const decisions = card ?? flowReview(data, n.id, inspect);
    const info = el('div', 'function-identity');
    info.append(el('h2', '', n.qualifiedName));
    if (!card) info.append(signatureDelta(data, n, inspect));
    const runtime = executionStrip(data, n.id, inspect);
    if (runtime) info.append(runtime);
    root.append(info);
    if (decisions) root.append(decisions);
    const supplementary = el('div', 'function-evidence-tools');
    supplementary.append(el('div', 'small muted', `Source & references`));
    supplementary.append(
        append(
            el('div', 'section-links'),
            button('Source', () => inspect({ kind: 'symbol', id: n.id }), 'text-button'),
            button(`Call sites (${all.length})`, () => inspect({ kind: 'uses', id: n.id }), 'text-button'),
            button('File', () => goFile(n.file), 'text-button'),
        ),
    );
    ['Inspect declaration', 'Inspect call sites', 'Inspect containing file'].forEach((label, i) =>
        supplementary.querySelectorAll('button')[i]?.setAttribute('aria-label', label),
    );
    root.append(supplementary);
    const groups = allGroups.slice(0, 3).map((module) => ({ module, uses: all.filter((u) => u.module === module) }));
    const outgoing = data.review.edges.filter((e) => e.source === n.id),
        deps = new Map<string, EdgeDelta[]>();
    for (const e of outgoing) {
        const t = byId.get(e.target);
        if (!t) continue;
        const key = moduleOf(t.file, data);
        if (!deps.has(key)) deps.set(key, []);
        deps.get(key)!.push(e);
    }
    const depGroups = [...deps].slice(0, 2);
    const cards: Card[] = [
        {
            id: 'selected',
            title: n.qualifiedName,
            detail: n.file,
            footer: `${n.status} · ${!n.before ? 'new declaration' : !n.after ? 'removed' : n.apiChanged === null ? 'signature comparison unavailable' : n.apiChanged ? 'contract Δ' : 'same signature'}`,
            selected: true,
            status: n.status,
            action: () => inspect({ kind: 'symbol', id: n.id }),
        },
    ];
    const links: Link[] = [];
    groups.forEach((g, i) => {
        const id = 'caller' + i;
        const count = g.uses.reduce(
            (sum, u) => sum + (u.edge.after?.evidence.length ?? u.edge.before?.evidence.length ?? 0),
            0,
        );
        const action = () => {
            inspect({ kind: 'uses', id: n.id, module: g.module });
        };
        cards.push({
            id,
            title: g.module,
            detail: `${g.uses.length} consumer relationships`,
            footer: `${count} sites · ${g.uses.filter((u) => u.edge.status !== 'unchanged').length} changed links`,
            action,
        });
        links.push({
            id: id + 'edge',
            source: id,
            target: 'selected',
            label: `${g.uses.length} uses`,
            changed: g.uses.some((u) => u.edge.status !== 'unchanged'),
            action,
        });
    });
    depGroups.forEach(([module, edges], i) => {
        const id = 'dep' + i;
        const action = () => {
            inspect({
                kind: 'uses',
                id: n.id,
                module,
                direction: 'out',
            });
        };
        cards.push({
            id,
            title: module,
            detail: `${edges.length} dependency relationships`,
            footer: byId.get(edges[0]!.target)?.qualifiedName ?? '',
            action,
        });
        links.push({
            id: id + 'edge',
            source: 'selected',
            target: id,
            label: `${edges.length} links`,
            changed: edges.some((e) => e.status !== 'unchanged'),
            action,
        });
    });
    const host = el('div', 'diagram-host');
    host.id = 'function-graph';
    const graphColumn = el('div');
    graphColumn.append(host);
    const overview = el('div', 'split function-overview');
    overview.append(graphColumn);
    root.append(overview);
    void diagram(host, cards, links, 'Callers, selected function, and direct dependencies', 'star');
    graphColumn.append(
        el(
            'p',
            'selection-rule',
            `${groups.length}/${allGroups.length} consumer modules · ${depGroups.length}/${deps.size} dependency modules`,
        ),
    );
    const target = el('section', 'panel anchor');
    target.id = 'declaration-diff';
    target.append(el('h3', '', 'Declaration · before → after'));
    if (
        (n.before && declarationText(data, n, 'base') === undefined) ||
        (n.after && declarationText(data, n, 'head') === undefined)
    )
        target.append(el('p', 'warning', 'Declaration source unavailable for one or both sides.'));
    else
        target.append(
            sourceDiff(
                declarationText(data, n, 'base'),
                declarationText(data, n, 'head'),
                n.before?.location.line ?? 1,
                n.after?.location.line ?? 1,
            ),
        );
    if (outgoing.length) {
        const d = el('details');
        d.append(el('summary', '', `All direct dependencies (${outgoing.length})`));
        for (const e of outgoing) {
            const t = byId.get(e.target);
            if (t)
                d.append(
                    button(
                        `${e.kind}: ${t.qualifiedName} · ${e.status}`,
                        () => inspect({ kind: 'symbol', id: t.id }),
                        'file-button',
                    ),
                );
        }
        target.append(d);
    }
    const first = examples[0];
    if (first) {
        const p = preferredSite(first.edge),
            edge = p.side === 'head' ? first.edge.after : first.edge.before,
            loc = edge?.evidence[p.index];
        target.append(
            el('h3', '', 'Selected call site · ' + first.caller.qualifiedName),
            el('div', 'small muted', first.reason),
            evidenceSnippet(data, p.side, loc),
        );
    }
    overview.append(target);
    const actions = el('div', 'toolbar');
    actions.append(
        button(`Inspect ${all.length} indexed consumer relationships`, () => inspect({ kind: 'uses', id: n.id })),
        button(`Inspect ${outgoing.length} direct dependencies`, () =>
            inspect({ kind: 'uses', id: n.id, direction: 'out' }),
        ),
    );
    root.append(actions);
}
function renderFiles() {
    root.append(section('Files'));
    const toolbar = el('div', 'toolbar file-toolbar');
    const input = el('input');
    input.type = 'search';
    input.placeholder = 'Search file paths';
    input.value = fileQuery;
    input.setAttribute('aria-label', 'Search file paths');
    const cats: FileCategory[] = ['code', 'markdown', 'json', 'text', 'binary'];
    toolbar.append(
        input,
        select(
            [
                ['all', 'All types'],
                ...cats.map(
                    (c) =>
                        [
                            c,
                            `${c === 'markdown' ? 'Markdown' : c === 'json' ? 'JSON' : c} (${data.artifacts.filter((f) => f.category === c).length})`,
                        ] as [string, string],
                ),
            ],
            fileCategory,
            (v) => {
                fileCategory = v;
                filePage = 0;
                selectedFile = data.artifacts.find(
                    (f) => (v === 'all' || f.category === v) && (!onlyChanged || f.status !== 'unchanged'),
                )?.path;
                render();
            },
            'file-category',
        ),
        button(onlyChanged ? 'Changed only' : 'All paths', () => {
            onlyChanged = !onlyChanged;
            filePage = 0;
            render();
        }),
    );
    root.append(toolbar);
    const layout = el('div', 'files-layout'),
        left = el('aside'),
        list = el('div', 'file-list');
    list.id = 'file-list';
    const count = el('p', 'muted small'),
        pager = el('div', 'pagination');
    left.append(count, list, pager);
    layout.append(left);
    const filtered = () =>
        data.artifacts.filter(
            (f) =>
                (!onlyChanged || f.status !== 'unchanged') &&
                (fileCategory === 'all' || f.category === fileCategory) &&
                f.path.toLowerCase().includes(fileQuery.toLowerCase()),
        );
    const drawList = () => {
        const items = filtered();
        list.replaceChildren();
        pager.replaceChildren();
        count.textContent = `${items.length} ${onlyChanged ? 'changed' : 'matching'} / ${data.artifacts.length} paths`;
        for (const f of items.slice(filePage * 40, filePage * 40 + 40)) {
            const b = fileButton(f);
            b.onclick = null; // fileButton uses addEventListener; replace with a local selection preserving facets.
            const local = button(
                '',
                () => {
                    goFile(f.path);
                },
                b.className,
            );
            local.dataset.file = f.path;
            local.title = f.path;
            while (b.firstChild) local.append(b.firstChild);
            list.append(local);
        }
        if (!items.length)
            list.append(el('p', 'empty', 'No matching paths. Clear filters to recover the full inventory.'));
        if (items.length > 40) {
            const prev = button('Previous', () => {
                filePage = Math.max(0, filePage - 1);
                drawList();
            });
            const next = button('Next', () => {
                filePage++;
                drawList();
            });
            prev.disabled = filePage === 0;
            next.disabled = (filePage + 1) * 40 >= items.length;
            pager.append(prev, next);
        }
    };
    input.oninput = () => {
        fileQuery = input.value;
        filePage = 0;
        drawList();
    };
    drawList();
    if (filePinned) {
        const detail = fileDetail(
            data,
            data.artifacts.find((f) => f.path === selectedFile),
            inspect,
        );
        detail.id = 'file-detail';
        layout.append(detail);
    } else {
        layout.classList.add('inventory-only');
        // Inspection/return help lives in Scope & help, not above every file row.
    }
    root.append(layout);
}
$('report-title').textContent = data.title;
const capturedChanged = changedFiles().filter(hasSource).length;
const patchChanged = changedFiles().filter((f) => !hasSource(f) && f.patch).length;
$('scope').textContent =
    `${/synthetic/i.test(data.note) ? 'Synthetic test fixture' : data.inventoryComplete ? 'Repository comparison' : 'Real source · partial capture'} · ${changedFiles().length} changed · ${capturedChanged} source${patchChanged ? ` · ${patchChanged} diff only` : ''}${capturedChanged + patchChanged < changedFiles().length ? ` · ${changedFiles().length - capturedChanged - patchChanged} unavailable` : ''}`;
$('scope').setAttribute('title', data.note);
$('file-count').textContent = String(changedFiles().length);
$('coverage-toggle').onclick = () => {
    const box = $('coverage');
    box.hidden = !box.hidden;
    if (!box.hidden) {
        box.replaceChildren(
            el('h3', '', 'Scope & help'),
            el('p', '', data.note),
            el(
                'p',
                '',
                `${data.artifacts.length} inventoried paths; ${changedFiles().length} changed. ${changedFiles().filter(hasSource).length} changed files have both applicable source sides captured. ${patchChanged} more have patch-only evidence; those hunks are not complete compiler inputs.`,
            ),
            el(
                'p',
                '',
                `${data.review.head.metrics.resolvedCalls}/${data.review.head.metrics.calls} call expressions resolve in the head input. Unresolved imports/calls, callbacks, runtime dispatch and generated resource routing can be missing.`,
            ),
            el(
                'p',
                'filepath',
                `Base ${data.review.base.revision ?? data.review.base.label} → Head ${data.review.head.revision ?? data.review.head.label}`,
            ),
        );
        box.append(
            el(
                'p',
                'recorded-policy',
                data.review.policy
                    ? `${data.review.policy.rules.length} configured boundary rules recorded. Disclosure is not policy certification.`
                    : 'Policy configuration not recorded in this historical report; findings do not establish whether rules were configured.',
            ),
            el(
                'p',
                '',
                'Select an item to inspect it alongside this review. Close or Escape returns to the same location. Back/Forward restore filters and scroll. Static graphs and path outcomes are not observed execution. Missing source stays listed; it is never an empty file.',
            ),
        );
        if (data.review.policy?.rules.length) {
            const rules = el('details');
            rules.append(
                el('summary', '', 'Recorded boundary rules'),
                el('pre', 'raw-evidence', JSON.stringify(data.review.policy.rules, null, 2)),
            );
            box.append(rules);
        }
        const details = el('details');
        details.append(el('summary', '', `Unresolved observations (${data.review.unknowns.head.length})`));
        for (const u of data.review.unknowns.head.slice(0, 100))
            details.append(el('div', 'filepath', `${u.file}:${u.line} ${u.kind}: ${u.detail}`));
        if (data.review.unknowns.head.length > 100)
            details.append(el('p', 'muted', 'First 100 shown here; full list is retained in the review report.'));
        box.append(details);
        if (data.execution) {
            const e = data.execution.head;
            box.append(
                el(
                    'p',
                    '',
                    `${e.contexts.length} execution-context families; ${e.messages.length} possible endpoint routes; ${e.gaps.length} execution gaps. ${e.converged ? 'Bounded propagation converged; not a completeness guarantee.' : 'Analysis limit reached; results are incomplete.'}`,
                ),
                button('Inspect execution evidence and gaps', () => inspect({ kind: 'execution', id: '*' })),
            );
        }
    }
};
document
    .querySelectorAll<HTMLButtonElement>('.view-tabs button[data-view]')
    .forEach((b) => (b.onclick = () => setView(b.dataset.view as typeof view)));
render();
function workspaceTitle(s: WorkspaceState) {
    return s.view === 'function'
        ? (byId.get(s.selectedFunction ?? '')?.qualifiedName ?? 'Function review')
        : s.view === 'files'
          ? s.filePinned
              ? (s.selectedFile ?? 'All files')
              : 'All files'
          : 'Project changes';
}
function breadcrumbs(s: WorkspaceState, target?: InspectionTarget): HTMLElement {
    const nav = el('nav', 'breadcrumbs');
    nav.setAttribute('aria-label', 'Source location');
    let path: string | undefined, symbol: string | undefined;
    if (
        target?.kind === 'symbol' ||
        target?.kind === 'change-node' ||
        target?.kind === 'uses' ||
        target?.kind === 'decision-evidence' ||
        (target?.kind === 'execution' && target.id !== '*')
    ) {
        const n = byId.get(target.id);
        path = n?.file;
        symbol = n?.qualifiedName;
    } else if (target?.kind === 'file' || target?.kind === 'folder') path = target.path;
    else if (target?.kind === 'module') path = target.id === 'Repository root' ? '.' : target.id;
    else if (!target && s.view === 'function') {
        const n = byId.get(s.selectedFunction ?? '');
        path = n?.file;
        symbol = n?.qualifiedName;
    } else if (!target && s.view === 'files' && s.filePinned) path = s.selectedFile;
    nav.append(button('Repository', () => inspect({ kind: 'folder', path: '.' }), 'crumb'));
    if (!path || path === '.') {
        nav.append(
            el(
                'span',
                'current',
                target?.kind === 'boundary' ? 'Boundary' : target?.kind === 'edge' ? 'Relationship' : workspaceTitle(s),
            ),
        );
        return nav;
    }
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
        const full = parts.slice(0, i + 1).join('/'),
            last = i === parts.length - 1,
            folder = target?.kind === 'folder' || target?.kind === 'module';
        if (last && !symbol) nav.append(el('span', 'current', parts[i]));
        else {
            const crumb = button(
                parts[i]!,
                () => inspect(last && !folder ? { kind: 'file', path: full } : { kind: 'folder', path: full }),
                'crumb',
            );
            crumb.setAttribute('aria-label', parts[i]!);
            nav.append(crumb);
        }
    }
    if (symbol) nav.append(el('span', 'current', symbol));
    return nav;
}
const navigation = new ReviewNavigation<WorkspaceState>({
    root,
    read: readState,
    write: writeState,
    render,
    title: workspaceTitle,
    renderInspection: (t) => renderInspection(data, t, inspect),
    inspectionTitle: (t) => targetTitle(data, t),
    breadcrumbs,
    visitChanged: (id) => {
        if (inspectionStatusVisit === undefined || inspectionStatusVisit === id) return;
        $('navigation-status').textContent = '';
        inspectionStatusVisit = undefined;
    },
    promote: (t, s) => {
        if (t.kind === 'symbol' && byId.has(t.id) && !['file', 'package'].includes(byId.get(t.id)!.kind))
            return {
                ...s,
                view: 'function',
                selectedFunction: t.id,
                usageScope: 'all',
                usagePage: 0,
                showEveryUsage: false,
            };
        if (t.kind === 'file')
            return {
                ...s,
                view: 'files',
                selectedFile: t.path,
                filePinned: true,
            };
        return undefined;
    },
});

const citationStatus = $('citation-status');
const identityNode = document.getElementById('report-identity');
const reportIdentity: ReportIdentity | undefined = identityNode ? JSON.parse(identityNode.textContent!) : undefined;
if (reportIdentity && !data.workspace?.lazy) (window as any).archlensReviewImages = reviewImages(data, reportIdentity);
const citationLimit = 32 * 1024 * 1024;
function exactIdentity() {
    if (!reportIdentity)
        throw new Error('This historical export has no exact report identity. Regenerate a standalone HTML report.');
    return reportIdentity;
}
function citationMessage(message: string) {
    $('citation-message').textContent = message;
    citationStatus.hidden = false;
}
$('citation-dismiss').onclick = () => {
    citationStatus.hidden = true;
};
document.querySelectorAll<HTMLButtonElement>('[data-cite]').forEach(
    (button) =>
        (button.onclick = () => {
            try {
                const identity = exactIdentity(),
                    snapshot = navigation.snapshot();
                const index = new WorkspaceIndex(data),
                    h = snapshot.state.hierarchyState;
                h.comparisonArea ??= structuralAreas(index)[0]?.id;
                const owner = root.querySelector<HTMLSelectElement>('[aria-label="Compare source owner"]')?.value;
                if (owner) h.comparisonOwner = owner;
                const membership = citationMembership(index, h);
                if (h.selected?.kind === 'bundle') h.selected.edgeIds = membership.edges;
                const citation: Citation = { schemaVersion: 1, identity, ...snapshot, membership };
                readCitation(citation, identity, data);
                const blob = new Blob([JSON.stringify(citation)], { type: 'application/json' });
                if (blob.size > citationLimit)
                    throw new Error(
                        'Citation exceeds the 32 MiB local file limit. Select a smaller canonical evidence group.',
                    );
                const url = URL.createObjectURL(blob),
                    link = el('a');
                link.href = url;
                link.download = `archlens-citation-${identity.model.slice(0, 12)}.json`;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1500);
                citationMessage(
                    'Citation saved locally. Keep it with this exact report; both contain private identifiers.',
                );
            } catch (error) {
                citationMessage(String(error));
            }
        }),
);
const citationFile = $('citation-file') as HTMLInputElement;
let citationRequest = 0;
document
    .querySelectorAll<HTMLButtonElement>('[data-reopen]')
    .forEach((button) => (button.onclick = () => citationFile.click()));
citationFile.onchange = async () => {
    const request = ++citationRequest;
    const file = citationFile.files?.[0];
    citationFile.value = '';
    if (!file) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const identity = exactIdentity();
        if (file.size > citationLimit) throw new Error('Citation exceeds the 32 MiB local file limit.');
        const text = await Promise.race([
            file.text(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('Reading the citation timed out. Investigation unchanged.')),
                    15000,
                );
            }),
        ]);
        if (request !== citationRequest) return;
        const value: unknown = JSON.parse(text);
        requireIdentity(value, identity);
        if (value.inspection) await ensureInspection(data, value.inspection);
        if (request !== citationRequest) return;
        const citation = readCitation(value, identity, data);
        navigation.navigate(citation.state);
        if (citation.inspection) {
            navigation.inspect(citation.inspection);
            $('inspection-body').scrollTop = citation.inspectionScroll;
        }
        citationMessage(
            'Exact investigation reopened. Unavailable source remains explicitly unavailable; disclosure and list paging are local to this visit.',
        );
    } catch (error) {
        if (request === citationRequest) citationMessage(String(error));
    } finally {
        clearTimeout(timer);
    }
};
