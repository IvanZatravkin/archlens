// @feature workspace-review-viewer

import { element as el } from '../atlas-viewer/dom';
import type { WorkspaceState, ProjectedNode } from '../workspace/model';
import { WorkspaceIndex } from '../workspace/index';
import {
    cellKey,
    gridCellHoverDetail,
    gridColumnHoverDetail,
    gridRowHoverDetail,
    type GridHoverDetail,
    type GridModel,
} from '../workspace/grid';

// @topic viewer-dom-inspection
export interface MatrixHoverHandlers {
    handleHoverEvent(ev: Event): void;
    handlePointerMove(ev: PointerEvent): void;
    handlePointerLeave(): void;
    handleFocusOut(ev: FocusEvent): void;
    handleKeyDown(ev: KeyboardEvent): void;
    reset(): void;
    restoreAfterRender(): void;
}

// @topic viewer-dom-inspection
export function matrixFocusDescriptor(plane: HTMLElement): string | undefined {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !plane.contains(active)) return undefined;
    if (active.dataset.matrixCell)
        return `.ws-matrix-cell[data-matrix-cell="${CSS.escape(active.dataset.matrixCell)}"]`;
    if (active.dataset.matrixGroup) return `[data-matrix-group="${CSS.escape(active.dataset.matrixGroup)}"]`;
    if (active.dataset.matrixCol) return `.ws-matrix-column[data-matrix-col="${CSS.escape(active.dataset.matrixCol)}"]`;
    const rowHost = active.closest<HTMLElement>('[data-matrix-row]');
    if (rowHost?.dataset.matrixRow)
        return `.ws-matrix-row-label[data-matrix-row="${CSS.escape(rowHost.dataset.matrixRow)}"] .${active.classList[0] ?? 'ws-matrix-row-name'}`;
    return undefined;
}

function matrixHoverDetail(
    index: WorkspaceIndex,
    model: GridModel,
    nodes: Map<string, ProjectedNode>,
    measure: WorkspaceState['measure'],
    target: HTMLElement,
): { detail: GridHoverDetail; rowId?: string; colId?: string } | null {
    const type = target.dataset.hoverType;
    const rowId = target.dataset.matrixRow;
    const colId = target.dataset.matrixCol;
    if (type === 'cell' && rowId && colId) {
        const cell = model.cells.get(cellKey(rowId, colId));
        const row = model.rows.find((r) => r.id === rowId);
        const col = model.columns.find((c) => c.id === colId);
        if (!cell || !row || !col) return null;
        return { detail: gridCellHoverDetail(index, cell, row, col, nodes, measure), rowId, colId };
    }
    if (type === 'row' && rowId) {
        const row = model.rows.find((r) => r.id === rowId);
        if (!row) return null;
        return { detail: gridRowHoverDetail(index, model, row, nodes, measure), rowId };
    }
    if (type === 'col' && colId) {
        const col = model.columns.find((c) => c.id === colId);
        if (!col) return null;
        return { detail: gridColumnHoverDetail(index, model, col, measure), colId };
    }
    return null;
}

function applyMatrixCrosshair(plane: HTMLElement, rowId?: string, colId?: string): void {
    for (const active of plane.querySelectorAll('.ws-hover-row, .ws-hover-col')) {
        active.classList.remove('ws-hover-row', 'ws-hover-col');
    }
    if (rowId) {
        for (const item of plane.querySelectorAll(`[data-matrix-row="${CSS.escape(rowId)}"]`)) {
            item.classList.add('ws-hover-row');
        }
    }
    if (colId) {
        for (const item of plane.querySelectorAll(`[data-matrix-col="${CSS.escape(colId)}"]`)) {
            item.classList.add('ws-hover-col');
        }
    }
}

function showMatrixTooltip(
    tooltip: HTMLElement,
    target: HTMLElement,
    detail: GridHoverDetail,
    rowId: string | undefined,
    colId: string | undefined,
    plane: HTMLElement,
    host: HTMLElement,
    bar: HTMLElement,
): void {
    applyMatrixCrosshair(plane, rowId, colId);
    tooltip.replaceChildren();
    tooltip.append(
        el('strong', 'ws-matrix-tip-title', detail.title),
        el('div', 'ws-matrix-tip-meta', `${detail.subtitle} · ${detail.countLabel} · ${detail.deltaLabel}`),
    );
    if (detail.sites.length) {
        const list = el('div', 'ws-matrix-tip-sites');
        for (const site of detail.sites) list.append(el('code', '', site));
        if (detail.totalSites > detail.sites.length)
            list.append(el('small', 'muted', `… +${detail.totalSites - detail.sites.length} more sites`));
        tooltip.append(list);
    }
    tooltip.hidden = false;
    const barH = bar.offsetHeight || 0;
    const planeRect = plane.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const tipW = tooltip.offsetWidth || 280;
    const tipH = tooltip.offsetHeight || 90;
    const minX = host.scrollLeft + 8;
    const maxX = Math.max(minX, host.scrollLeft + (host.clientWidth || 900) - tipW - 12);
    const minY = host.scrollTop + Math.max(barH, 8) + 4;
    const maxY = Math.max(minY, host.scrollTop + (host.clientHeight || 500) - tipH - 12);
    const rawX = tRect.right - planeRect.left + 8;
    const rawY = tRect.top - planeRect.top + 8;
    tooltip.style.left = `${Math.max(minX, Math.min(maxX, rawX))}px`;
    tooltip.style.top = `${Math.max(minY, Math.min(maxY, rawY))}px`;
}

// @topic viewer-dom-inspection
export function createMatrixHoverHandlers(
    index: WorkspaceIndex,
    getModel: () => GridModel,
    getNodes: () => Map<string, ProjectedNode>,
    getMeasure: () => WorkspaceState['measure'],
    host: HTMLElement,
    plane: HTMLElement,
    bar: HTMLElement,
    tooltip: HTMLElement,
): MatrixHoverHandlers {
    let hoverTarget: HTMLElement | null = null;
    let lastPointer: { x: number; y: number } | null = null;

    function clearHover() {
        hoverTarget = null;
        tooltip.hidden = true;
        for (const active of plane.querySelectorAll('.ws-hover-row, .ws-hover-col')) {
            active.classList.remove('ws-hover-row', 'ws-hover-col');
        }
    }

    function renderTooltip(target: HTMLElement, detail: GridHoverDetail, rowId?: string, colId?: string) {
        hoverTarget = target;
        showMatrixTooltip(tooltip, target, detail, rowId, colId, plane, host, bar);
    }

    function hoverDetailFor(target: HTMLElement) {
        return matrixHoverDetail(index, getModel(), getNodes(), getMeasure(), target);
    }

    function handleHoverEvent(ev: Event) {
        if (ev.type !== 'focusin') {
            const pe = ev as PointerEvent;
            if (pe.clientX || pe.clientY) lastPointer = { x: pe.clientX, y: pe.clientY };
        }
        const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-hover-type]');
        if (!target || !plane.contains(target)) {
            if (ev.type === 'focusin') clearHover();
            return;
        }
        if (target === hoverTarget && !tooltip.hidden) return;
        const resolved = hoverDetailFor(target);
        if (resolved) renderTooltip(target, resolved.detail, resolved.rowId, resolved.colId);
        else clearHover();
    }

    function handlePointerMove(ev: PointerEvent) {
        lastPointer = { x: ev.clientX, y: ev.clientY };
    }
    function handlePointerLeave() {
        lastPointer = null;
        clearHover();
    }
    function handleFocusOut(ev: FocusEvent) {
        const next = ev.relatedTarget as Node | null;
        if (!next || !plane.contains(next)) clearHover();
    }
    function handleKeyDown(ev: KeyboardEvent) {
        if (ev.key === 'Escape') clearHover();
    }

    return {
        handleHoverEvent,
        handlePointerMove,
        handlePointerLeave,
        handleFocusOut,
        handleKeyDown,
        reset() {
            hoverTarget = null;
            tooltip.hidden = true;
        },
        restoreAfterRender() {
            if (!lastPointer) return;
            const under = (
                document.elementFromPoint(lastPointer.x, lastPointer.y) as HTMLElement | null
            )?.closest<HTMLElement>('[data-hover-type]');
            if (under && plane.contains(under)) {
                const resolved = hoverDetailFor(under);
                if (resolved) renderTooltip(under, resolved.detail, resolved.rowId, resolved.colId);
            }
        },
    };
}
