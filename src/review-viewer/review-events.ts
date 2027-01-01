// @feature workspace-review-viewer

import type { Artifact, ReviewViewsData } from '../review/model';
import type { NodeDelta } from '../core/model';
import type { WorkspaceState as HierarchyState } from '../workspace/model';
import { element as el, button } from '../atlas-viewer/dom';
import { WorkspaceIndex } from '../workspace/index';
import { structuralAreas } from '../workspace/guide';
import type { Inspect, InspectionTarget } from './inspection';

type ReportIdentity = { model: string; renderer: string };
type CitationMembership = (index: WorkspaceIndex, state: HierarchyState) => { entities: string[]; edges: string[] };
type CitationReader = (value: unknown, identity: ReportIdentity, data: ReviewViewsData) => unknown;

export const citationLimit = 32 * 1024 * 1024;

// @topic viewer-dom-inspection
export function hasSource(f: Artifact): boolean {
    return (
        (!f.before || f.before.availability === 'embedded') &&
        (!f.after || f.after.availability === 'embedded') &&
        !f.presenceUncertain
    );
}

// @topic viewer-dom-inspection
export function changedFiles(data: ReviewViewsData): Artifact[] {
    return data.artifacts.filter((f) => f.status !== 'unchanged');
}

type WorkspaceTitleState = {
    view: 'composition' | 'function' | 'files';
    selectedFunction: string | undefined;
    selectedFile: string | undefined;
    filePinned: boolean;
};

// @topic viewer-dom-inspection
export function workspaceTitle(s: WorkspaceTitleState, byId: Map<string, NodeDelta>): string {
    return s.view === 'function'
        ? (byId.get(s.selectedFunction ?? '')?.qualifiedName ?? 'Function review')
        : s.view === 'files'
          ? s.filePinned
              ? (s.selectedFile ?? 'All files')
              : 'All files'
          : 'Project changes';
}

// @topic viewer-dom-inspection
export function breadcrumbs(
    s: WorkspaceTitleState,
    target: InspectionTarget | undefined,
    byId: Map<string, NodeDelta>,
    inspect: Inspect,
): HTMLElement {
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
                target?.kind === 'boundary'
                    ? 'Boundary'
                    : target?.kind === 'edge'
                      ? 'Relationship'
                      : workspaceTitle(s, byId),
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

// @topic viewer-dom-inspection
export function exactIdentity(reportIdentity: ReportIdentity | undefined): ReportIdentity {
    if (!reportIdentity)
        throw new Error('This historical export has no exact report identity. Regenerate a standalone HTML report.');
    return reportIdentity;
}

// @topic viewer-dom-inspection
export function citationMessage(citationStatus: HTMLElement, message: string): void {
    document.getElementById('citation-message')!.textContent = message;
    citationStatus.hidden = false;
}

// @topic viewer-dom-inspection
export function saveCitation<State extends { hierarchyState: HierarchyState }>(
    data: ReviewViewsData,
    root: HTMLElement,
    identity: ReportIdentity,
    snapshot: { state: State; inspection?: InspectionTarget; inspectionScroll: number },
    citationLimit: number,
    citationStatus: HTMLElement,
    citationMembership: CitationMembership,
    readCitation: CitationReader,
): void {
    const index = new WorkspaceIndex(data),
        h = snapshot.state.hierarchyState;
    h.comparisonArea ??= structuralAreas(index)[0]?.id;
    const owner = root.querySelector<HTMLSelectElement>('[aria-label="Compare source owner"]')?.value;
    if (owner) h.comparisonOwner = owner;
    const membership = citationMembership(index, h);
    if (h.selected?.kind === 'bundle') h.selected.edgeIds = membership.edges;
    const citation = { schemaVersion: 1, identity, ...snapshot, membership };
    readCitation(citation, identity, data);
    const blob = new Blob([JSON.stringify(citation)], { type: 'application/json' });
    if (blob.size > citationLimit)
        throw new Error('Citation exceeds the 32 MiB local file limit. Select a smaller canonical evidence group.');
    const url = URL.createObjectURL(blob),
        link = el('a');
    link.href = url;
    link.download = `archlens-citation-${identity.model.slice(0, 12)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    citationMessage(
        citationStatus,
        'Citation saved locally. Keep it with this exact report; both contain private identifiers.',
    );
}

// @topic viewer-dom-inspection
export function renderReviewEvents(
    box: HTMLElement,
    data: ReviewViewsData,
    patchChanged: number,
    inspect: Inspect,
): void {
    box.replaceChildren(
        el('h3', '', 'Scope & help'),
        el('p', '', data.note),
        el(
            'p',
            '',
            `${data.artifacts.length} inventoried paths; ${changedFiles(data).length} changed. ${changedFiles(data).filter(hasSource).length} changed files have both applicable source sides captured. ${patchChanged} more have patch-only evidence; those hunks are not complete compiler inputs.`,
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
