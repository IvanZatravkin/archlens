// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import { LayoutService } from '../atlas-viewer/layout';
import { WorkspaceIndex } from '../workspace/index';
import { reviewImagePlan, type ReviewImagePlan } from '../workspace/review-images';
import type { ReviewViewsData } from '../review/model';
import type { ReportIdentity } from '../review-viewer/citation';
import { renderImageOverview } from './image-overview';

const imageTable = (headers: string[], rows: string[][], className = '') => {
    const result = el('table', `ws-image-table ${className}`),
        heading = el('thead'),
        body = el('tbody'),
        head = el('tr');
    for (const h of headers) head.append(el('th', '', h));
    heading.append(head);
    result.append(heading, body);
    for (const cells of rows) {
        const row = el('tr');
        for (const text of cells) row.append(el('td', '', text));
        body.append(row);
    }
    return result;
};

// @topic viewer-dom-inspection
export function reviewImages(data: ReviewViewsData, identity: ReportIdentity) {
    const index = new WorkspaceIndex(data),
        layout = new LayoutService();
    let host: HTMLElement | undefined;
    let cached: ReviewImagePlan | undefined;
    const plan = (budget = 4) => {
        if (cached?.budget !== budget) cached = reviewImagePlan(index, budget);
        return cached;
    };
    const name = (id: string) => {
        const n = index.nodes.get(id)!;
        return `${n.path}${n.kind === 'file' ? '' : ' · ' + (n.node?.qualifiedName ?? n.name)}`;
    };
    function close() {
        layout.cancel();
        host?.remove();
        host = undefined;
        document.body.classList.remove('ws-image-mode');
    }
    function render(id = 'overview', budget = 4) {
        const p = plan(budget);
        const owner = id === 'overview' ? undefined : p.selected.find((f) => f.id === id);
        if (id !== 'overview' && !owner) throw new Error('Image owner is not in the selected drill pool.');
        close();
        host = el('article', 'ws-review-image');
        host.dataset.reviewImage = id;
        document.body.classList.add('ws-image-mode');
        document.body.append(host);
        host.append(button('Return to independent review', close, 'ws-image-return'));
        renderImageOverview(host, p, owner, data, identity, index, layout, imageTable, name);
        return { id, identity, budget, owner: owner?.path };
    }
    return { plan, render, close };
}
