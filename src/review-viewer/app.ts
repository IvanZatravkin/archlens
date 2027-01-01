// @feature workspace-review-viewer

import { ensureInspection, ensureFlow, hasFlow, openedReview } from './lazy';
import { hierarchyWorkspace } from '../workspace-viewer/workspace';
import { WorkspaceIndex, initialWorkspaceState } from '../workspace/index';
import type { WorkspaceState as HierarchyState } from '../workspace/model';
import type { ProjectState } from './project';
import { modules, changedCallables, usages, callable } from '../review/queries';
import { element as el } from '../atlas-viewer/dom';
import { ReviewNavigation } from './navigation';
import { renderInspection, targetTitle, type InspectionTarget } from './inspection';
import type { ReportIdentity } from './citation';
import { bindCitationEvents } from './app-events';
import { reviewImages } from '../workspace-viewer/review-images';
import { runtimeDeltaPanel } from './runtime-delta';
import { functionDetail, functionToolbar } from './function-detail';
import { renderFiles } from './file-list';
import { breadcrumbs, changedFiles, hasSource, renderReviewEvents, workspaceTitle } from './review-events';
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
// @topic viewer-dom-inspection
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
function render() {
    root.replaceChildren();
    if (view === 'composition') renderComposition();
    else if (view === 'function') renderFunction();
    else
        renderFiles(
            data,
            root,
            fileCategory,
            fileQuery,
            filePage,
            onlyChanged,
            selectedFile,
            filePinned,
            select,
            (category) => {
                fileCategory = category;
                filePage = 0;
                selectedFile = data.artifacts.find(
                    (f) =>
                        (category === 'all' || f.category === category) && (!onlyChanged || f.status !== 'unchanged'),
                )?.path;
                render();
            },
            () => {
                onlyChanged = !onlyChanged;
                filePage = 0;
                render();
            },
            (query) => {
                fileQuery = query;
            },
            (page) => {
                filePage = page;
            },
            inspect,
            hasSource,
            append,
        );
    (window as any).archlensReviewDiagnostics = () => ({
        view,
        selectedFunction,
        selectedFile,
        selectedModule,
        navigation: navigation?.diagnostics(),
        artifactCount: data.artifacts.length,
        executionContexts: data.execution?.head.contexts.length ?? 0,
        changedFiles: changedFiles(data).length,
        usageCount: selectedFunction ? usages(data, selectedFunction, usageMode).length : 0,
    });
}
function renderComposition() {
    root.append(
        hierarchyWorkspace(
            data,
            hierarchyState,
            inspect,
            (next) => {
                hierarchyState = next;
            },
            () =>
                navigation.navigate({
                    ...readState(),
                    view: 'files',
                    fileCategory: 'all',
                    fileQuery: '',
                    filePage: 0,
                    onlyChanged: true,
                    filePinned: false,
                }),
        ),
    );
    if (data.runtimeDelta) {
        root.append(runtimeDeltaPanel(data.runtimeDelta));
    }
}

function renderFunction() {
    root.append(
        functionToolbar(
            data,
            byId,
            functionQuery,
            functionsAll,
            selectedFunction,
            select,
            reviewFunction,
            (query) => {
                functionQuery = query;
            },
            () => {
                functionsAll = !functionsAll;
                return functionsAll;
            },
        ),
    );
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
    functionDetail(root, data, n, byId, usageMode, inspect, append);
}
$('report-title').textContent = data.title;
const capturedChanged = changedFiles(data).filter(hasSource).length;
const patchChanged = changedFiles(data).filter((f) => !hasSource(f) && f.patch).length;
$('scope').textContent =
    `${/synthetic/i.test(data.note) ? 'Synthetic test fixture' : data.inventoryComplete ? 'Repository comparison' : 'Real source · partial capture'} · ${changedFiles(data).length} changed · ${capturedChanged} source${patchChanged ? ` · ${patchChanged} diff only` : ''}${capturedChanged + patchChanged < changedFiles(data).length ? ` · ${changedFiles(data).length - capturedChanged - patchChanged} unavailable` : ''}`;
$('scope').setAttribute('title', data.note);
$('file-count').textContent = String(changedFiles(data).length);
$('coverage-toggle').onclick = () => {
    const box = $('coverage');
    box.hidden = !box.hidden;
    if (!box.hidden) renderReviewEvents(box, data, patchChanged, inspect);
};
document
    .querySelectorAll<HTMLButtonElement>('.view-tabs button[data-view]')
    .forEach((b) => (b.onclick = () => navigation.switchView(b.dataset.view as typeof view)));
render();
const navigation = new ReviewNavigation<WorkspaceState>({
    root,
    read: readState,
    write: writeState,
    render,
    title: (s) => workspaceTitle(s, byId),
    renderInspection: (t) => renderInspection(data, t, inspect),
    inspectionTitle: (t) => targetTitle(data, t),
    breadcrumbs: (s, target) => breadcrumbs(s, target, byId, inspect),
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

const identityNode = document.getElementById('report-identity');
const reportIdentity: ReportIdentity | undefined = identityNode ? JSON.parse(identityNode.textContent!) : undefined;
if (reportIdentity && !data.workspace?.lazy) (window as any).archlensReviewImages = reviewImages(data, reportIdentity);
bindCitationEvents(data, root, navigation, reportIdentity);
