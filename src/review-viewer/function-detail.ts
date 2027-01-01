// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { EdgeDelta, NodeDelta } from '../core/model';
import {
    changedDeclarations,
    callable,
    moduleOf,
    preferredSite,
    reviewable,
    selectExamples,
    usages,
} from '../review/queries';
import { element as el, button } from '../atlas-viewer/dom';
import { sourceDiff, evidenceSnippet, declarationText } from './source';
import { diagram, type Card, type Link } from './diagram';
import { executionStrip } from './execution';
import { flowReview } from './flow-comparison';
import { signatureDelta } from './signature';
import { smallEditCard } from './small-edit';
import { symbolOverview } from './symbol';
import type { Inspect } from './inspection';

type Select = (
    values: [string, string][],
    value: string,
    onChange: (v: string) => void,
    id?: string,
) => HTMLSelectElement;
type Append = (parent: HTMLElement, ...children: (HTMLElement | undefined)[]) => HTMLElement;
type Usage = ReturnType<typeof usages>[number];
type UsageGroup = { module: string; uses: Usage[] };

// @topic viewer-dom-inspection
export function functionToolbar(
    data: ReviewViewsData,
    byId: Map<string, NodeDelta>,
    functionQuery: string,
    functionsAll: boolean,
    selectedFunction: string | undefined,
    select: Select,
    reviewFunction: (id: string) => void,
    setFunctionQuery: (query: string) => void,
    toggleFunctionsAll: () => boolean,
): HTMLElement {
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
    let query = functionQuery;
    search.oninput = () => {
        query = search.value;
        setFunctionQuery(query);
        choose.replaceChildren();
        for (const n of allFunctions.filter((n) =>
            (n.qualifiedName + ' ' + n.file).toLowerCase().includes(query.toLowerCase()),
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
        const includeAll = toggleFunctionsAll();
        allFunctions = includeAll ? data.review.nodes.filter(reviewable) : changedDeclarations(data);
        population.textContent = includeAll ? 'Changed callables only' : 'Include unchanged callables';
        search.dispatchEvent(new Event('input'));
    });
    options.append(el('summary', '', 'Find / filter'), search, population);
    tools.append(choose, options);
    return tools;
}

// @topic viewer-dom-inspection
export function functionDetail(
    root: HTMLElement,
    data: ReviewViewsData,
    n: NodeDelta,
    byId: Map<string, NodeDelta>,
    usageMode: 'calls' | 'all',
    inspect: Inspect,
    append: Append,
): void {
    if (!callable(n)) {
        root.append(symbolOverview(data, n, inspect));
        return;
    }
    const all = usages(data, n.id, usageMode),
        examples = selectExamples(all, 6);
    const allGroups = [...new Set(all.map((u) => u.module))];
    renderFunctionIdentity(root, data, n, all, inspect, append);
    const groups = allGroups.slice(0, 3).map((module) => ({ module, uses: all.filter((u) => u.module === module) }));
    const outgoing = data.review.edges.filter((e) => e.source === n.id);
    const overview = renderFunctionDiagram(root, data, n, byId, allGroups, groups, outgoing, inspect);
    renderFunctionSource(overview, data, n, byId, outgoing, examples, inspect);
    renderFunctionActions(root, n, all.length, outgoing.length, inspect);
}

function renderFunctionIdentity(
    root: HTMLElement,
    data: ReviewViewsData,
    n: NodeDelta,
    all: ReturnType<typeof usages>,
    inspect: Inspect,
    append: Append,
): void {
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
            button('File', () => inspect({ kind: 'file', path: n.file }), 'text-button'),
        ),
    );
    ['Inspect declaration', 'Inspect call sites', 'Inspect containing file'].forEach((label, i) =>
        supplementary.querySelectorAll('button')[i]?.setAttribute('aria-label', label),
    );
    root.append(supplementary);
}

function renderFunctionDiagram(
    root: HTMLElement,
    data: ReviewViewsData,
    n: NodeDelta,
    byId: Map<string, NodeDelta>,
    allGroups: string[],
    groups: UsageGroup[],
    outgoing: EdgeDelta[],
    inspect: Inspect,
): HTMLElement {
    const deps = new Map<string, EdgeDelta[]>();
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
    return overview;
}

function renderFunctionSource(
    overview: HTMLElement,
    data: ReviewViewsData,
    n: NodeDelta,
    byId: Map<string, NodeDelta>,
    outgoing: EdgeDelta[],
    examples: ReturnType<typeof selectExamples>,
    inspect: Inspect,
): void {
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
}

function renderFunctionActions(
    root: HTMLElement,
    n: NodeDelta,
    allCount: number,
    outgoingCount: number,
    inspect: Inspect,
): void {
    const actions = el('div', 'toolbar');
    actions.append(
        button(`Inspect ${allCount} indexed consumer relationships`, () => inspect({ kind: 'uses', id: n.id })),
        button(`Inspect ${outgoingCount} direct dependencies`, () =>
            inspect({ kind: 'uses', id: n.id, direction: 'out' }),
        ),
    );
    root.append(actions);
}
