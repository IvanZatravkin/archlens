// @feature workspace-review-viewer

import { badge, element as el } from '../atlas-viewer/dom';
import { partitionDeltaRows } from '../runtime/delta';
import type {
    RuntimeDeltaFacts,
    RuntimeDeltaFolderFact,
    RuntimeDeltaRouteFact,
    RuntimeDeltaVerdict,
} from '../runtime/model';

const DEFAULT_PANEL_ROWS = 10;

const fmtShare = (v: number | null): string => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
const fmtDeltaPp = (v: number | null): string => {
    if (v === null) return '—';
    const pp = v * 100;
    return `${pp >= 0 ? '+' : ''}${pp.toFixed(1)} pp`;
};
const fmtCalls = (v: number | null): string => (v === null ? '—' : v.toLocaleString('en-US'));

function verdictLabel(verdict: RuntimeDeltaVerdict): string {
    return verdict === 'within-noise' ? 'within noise' : verdict;
}

function appendCells(tr: HTMLTableRowElement, cells: (string | HTMLElement)[]): void {
    for (const c of cells) {
        const td = el('td');
        if (typeof c === 'string') td.textContent = c;
        else td.append(c);
        tr.append(td);
    }
}

function buildRouteRow(r: RuntimeDeltaRouteFact, isSnapshot: boolean): HTMLTableRowElement {
    const tr = el('tr');
    tr.dataset.runtimeDeltaRoute = `${r.callerFolder}->${r.calleeFolder}`;
    tr.dataset.verdict = r.verdict;
    const labelCell = el('div', 'rd-name');
    labelCell.append(el('span', '', `${r.callerFolder} → ${r.calleeFolder}`));
    if (r.presence === 'new' || r.presence === 'gone') {
        labelCell.append(badge(r.presence, r.presence === 'new' ? 'added' : 'removed'));
    }
    if (r.noImport) {
        labelCell.append(badge('no-import', 'unknown'));
    }
    if (isSnapshot) {
        appendCells(tr, [labelCell, fmtShare(r.headShare), `${r.headUnionMs.toFixed(1)} ms`, fmtCalls(r.headCalls)]);
        return tr;
    }
    appendCells(tr, [
        labelCell,
        fmtShare(r.baseShare),
        fmtShare(r.headShare),
        fmtDeltaPp(r.shareDelta),
        badge(verdictLabel(r.verdict), `rd-verdict-${r.verdict}`),
    ]);
    return tr;
}

function buildFolderRow(f: RuntimeDeltaFolderFact, isSnapshot: boolean): HTMLTableRowElement {
    const tr = el('tr');
    tr.dataset.runtimeDeltaFolder = f.folder;
    tr.dataset.verdict = f.verdict;
    const labelCell = el('div', 'rd-name');
    labelCell.append(el('span', '', f.folder));
    if (f.presence === 'new' || f.presence === 'gone') {
        labelCell.append(badge(f.presence, f.presence === 'new' ? 'added' : 'removed'));
    }
    if (isSnapshot) {
        appendCells(tr, [labelCell, fmtShare(f.headSelfShare), `${f.headSelfMs.toFixed(1)} ms`, fmtCalls(f.headCalls)]);
        return tr;
    }
    appendCells(tr, [
        labelCell,
        fmtShare(f.baseSelfShare),
        fmtShare(f.headSelfShare),
        fmtDeltaPp(f.selfShareDelta),
        badge(verdictLabel(f.verdict), `rd-verdict-${f.verdict}`),
    ]);
    return tr;
}

function renderTableBlock<T extends { verdict: RuntimeDeltaVerdict; presence: string }>(
    title: string,
    headers: readonly string[],
    rows: readonly T[],
    shareOf: (row: T) => number,
    minShareFloor: number,
    makeRow: (row: T) => HTMLTableRowElement,
    emptyText: string,
): HTMLElement {
    const block = el('div', 'rd-block');
    block.append(el('h3', '', `${title} (${rows.length})`));
    if (!rows.length) {
        block.append(el('p', 'muted small', emptyText));
        return block;
    }
    const { shown, rest } = partitionDeltaRows(rows, shareOf, minShareFloor, DEFAULT_PANEL_ROWS);
    const makeTable = (items: readonly T[]) => {
        const wrap = el('div', 'table-wrap');
        const table = el('table', 'rd-table');
        const thead = el('thead');
        const htr = el('tr');
        for (const h of headers) htr.append(el('th', '', h));
        thead.append(htr);
        const tbody = el('tbody');
        for (const item of items) tbody.append(makeRow(item));
        table.append(thead, tbody);
        wrap.append(table);
        return wrap;
    };
    block.append(makeTable(shown));
    if (rest.length) {
        const more = el('details', 'rd-more');
        more.append(el('summary', '', `Show remaining ${rest.length} rows`), makeTable(rest));
        block.append(more);
    }
    return block;
}

// @topic [viewer-dom-inspection, source-map-runtime]
/** Small serializable panel summarizing runtime share deltas or a single-profile snapshot. */
export function runtimeDeltaPanel(delta: RuntimeDeltaFacts): HTMLElement {
    const isSnapshot = delta.mode === 'snapshot';
    const panel = el('section', 'panel runtime-delta-panel');
    panel.dataset.runtimeDeltaMode = delta.mode;
    panel.setAttribute('aria-label', isSnapshot ? 'Runtime profile snapshot' : 'Runtime share delta');

    const headRev = (delta.headRevision ?? 'head').slice(0, 9);
    const baseRev = (delta.baseRevision ?? 'base').slice(0, 9);
    const headLine = el('div', 'rd-header');
    const titleGroup = el('div');
    titleGroup.append(
        el('h2', '', isSnapshot ? 'Runtime snapshot' : 'Runtime delta'),
        el('p', 'rd-claim', delta.claimNote),
    );
    const metaBadges = el('div', 'badges');
    const relPct = Number((delta.threshold.relativeFactor * 100).toFixed(1));
    metaBadges.append(
        badge(isSnapshot ? `head ${headRev}` : `${baseRev} → ${headRev}`, 'selected'),
        badge(`threshold max(${(delta.threshold.absFloor * 100).toFixed(1)} pp, ${relPct}% × max)`),
    );
    headLine.append(titleGroup, metaBadges);
    panel.append(headLine);

    for (const w of delta.warnings) {
        panel.append(el('p', 'warning', w));
    }

    panel.append(
        el(
            'p',
            'small muted',
            `Threshold: |Δ| > max(${(delta.threshold.absFloor * 100).toFixed(1)} pp, ${relPct}% × max(base, head)) with min share ${(delta.threshold.minShareFloor * 100).toFixed(1)}% (route share and folder self-share). Source: ${delta.threshold.source}. Shares use stack-captured time in the profiled window.`,
        ),
    );

    const grid = el('div', 'split rd-grid');
    const floor = delta.threshold.minShareFloor;
    grid.append(
        renderTableBlock(
            'Routes',
            isSnapshot ? ['Route', 'Share', 'Union ms', 'Calls'] : ['Route', 'Base', 'Head', 'Delta', 'Status'],
            delta.routes,
            (r) => Math.max(r.baseShare ?? 0, r.headShare),
            floor,
            (r) => buildRouteRow(r, isSnapshot),
            'No cross-folder runtime routes captured.',
        ),
        renderTableBlock(
            'Folders',
            isSnapshot
                ? ['Folder', 'Self share', 'Self ms', 'Calls']
                : ['Folder', 'Base self', 'Head self', 'Delta', 'Status'],
            delta.folders,
            (f) => Math.max(f.baseSelfShare ?? 0, f.headSelfShare),
            floor,
            (f) => buildFolderRow(f, isSnapshot),
            'No active runtime folders captured.',
        ),
    );
    panel.append(grid);

    if (delta.statusLines.length) {
        const details = el('details', 'rd-status');
        details.append(el('summary', '', `Profile checks & window (${delta.statusLines.length})`));
        for (const line of delta.statusLines) {
            details.append(el('div', 'filepath', line));
        }
        panel.append(details);
    }

    return panel;
}
