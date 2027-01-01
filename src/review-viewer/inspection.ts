// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import { element as el, button } from '../atlas-viewer/dom';
import { fileDetail } from './file-detail';
import { executionInspection, executionRouteInspection } from './execution';
import { usesPanel, usageCard as renderUsageCard } from './inspection-uses';
import {
    changeDeclaration,
    declarationEvidence as renderDeclarationEvidence,
    evidenceRevisions,
} from './inspection-declarations';
import { boundarySummary, folderPanel, moduleSummary, symbolSummary } from './inspection-summary';
import type { InspectionTarget, Inspect } from './inspection-summary';
export type { Inspect, InspectionTarget, OccurrencePosition } from './inspection-summary';
export { declarationEvidence } from './inspection-declarations';
export { usageCard } from './inspection-uses';
// @topic viewer-dom-inspection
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
// @topic viewer-dom-inspection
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
        if (t.fullDeclaration && n) box.append(renderDeclarationEvidence(data, n));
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
    if (t.kind === 'symbol') return symbolSummary(data, t, inspect, box, nodes);
    if (t.kind === 'edge') {
        const e = data.review.edges.find((e) => e.id === t.id);
        if (e) box.append(renderUsageCard(data, e, inspect, t, true));
        return box;
    }
    if (t.kind === 'module') return moduleSummary(data, t, inspect, box);
    if (t.kind === 'boundary') return boundarySummary(data, t, inspect, box, nodes);
    return box;
}
