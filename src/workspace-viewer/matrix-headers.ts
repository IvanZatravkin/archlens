// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { ProjectedNode } from '../workspace/model';
import { LEFT_SUMMARY_ID, RIGHT_SUMMARY_ID, type GridModel, type GridColumn } from '../workspace/grid';

// @topic viewer-dom-inspection
export interface MatrixHeaderRenderOptions {
    x0: number;
    x1: number;
    labelWidth: number;
    bandHeight: number;
    cellSize: number;
    colHeaderHeight: number;
    topHeight: number;
    scrollLeft: number;
    scrollTop: number;
    toggleLeftGroup: () => void;
    toggleRightGroup: () => void;
    selectNode: (n: ProjectedNode) => void;
}

// @topic viewer-dom-inspection
export function renderMatrixBar(
    bar: HTMLElement,
    model: GridModel,
    unfoldedGroupCount: number,
    onSwitchMap: (() => void) | undefined,
    onScopeChange: ((scopeId?: string) => void) | undefined,
    onRefoldUnchanged: () => void,
): void {
    bar.replaceChildren();
    const s = model.summary;
    const leftSide = el('div', 'ws-matrix-bar-scope');
    if (s.scopeLabel) {
        leftSide.append(el('strong', 'ws-matrix-scope-name', s.scopeLabel));
        if (onSwitchMap) leftSide.append(button('Back to Map', onSwitchMap, 'text-button'));
        if (onScopeChange) leftSide.append(button('All modules', () => onScopeChange(undefined), 'text-button'));
    } else {
        leftSide.append(el('strong', 'ws-matrix-scope-name', 'Project dependency grid'));
    }

    const countParts = [`${s.unitCount} units · ${s.rowCount} rows`];
    if (s.foldedUnitCount > 0)
        countParts.push(
            `${s.foldedUnitCount} folded into ${s.foldedGroupCount} row${s.foldedGroupCount === 1 ? '' : 's'}`,
        );
    if (s.hiddenMembers > 0) countParts.push(`${s.hiddenMembers} hidden members`);
    if (s.filteredRelations > 0) countParts.push(`${s.filteredRelations} filtered relations`);
    if (s.leftCallerCount > 0)
        countParts.push(`${s.leftCallerCount} outside callers (${s.leftExpanded ? 'open' : 'collapsed'})`);
    if (s.rightTargetCount > 0)
        countParts.push(`${s.rightTargetCount} outside targets (${s.rightExpanded ? 'open' : 'collapsed'})`);

    const counts = el('span', 'ws-matrix-counts', countParts.join(' · '));
    leftSide.append(counts);

    if (unfoldedGroupCount > 0) {
        leftSide.append(button('Refold unchanged', onRefoldUnchanged, 'text-button'));
    }

    const legend = el('div', 'ws-matrix-legend');
    legend.append(
        el('span', 'unchanged', '■ retained'),
        el('span', 'added', '■ added'),
        el('span', 'removed', '■ removed'),
        el('span', 'modified', '■ changed'),
    );
    bar.append(leftSide, legend);
}

// @topic viewer-dom-inspection
export function renderMatrixHeaders(plane: HTMLElement, model: GridModel, options: MatrixHeaderRenderOptions): void {
    const {
        x0,
        x1,
        labelWidth,
        bandHeight,
        cellSize,
        colHeaderHeight,
        topHeight,
        scrollLeft,
        scrollTop,
        toggleLeftGroup,
        toggleRightGroup,
        selectNode,
    } = options;
    const cols = model.columns;

    const corner = el('div', 'ws-matrix-corner', 'Consumer ↓\nused by ↙ · uses →');
    Object.assign(corner.style, {
        left: `${scrollLeft}px`,
        top: `${scrollTop}px`,
        width: `${labelWidth}px`,
        height: `${topHeight}px`,
    });
    plane.append(corner);

    // Render column group headers aligned to their visible column ranges.
    const groups: Array<{ group: GridColumn['group']; start: number; end: number }> = [];
    for (let i = 0; i < cols.length; i++) {
        const g = cols[i]!.group;
        const last = groups[groups.length - 1];
        if (last && last.group === g) last.end = i + 1;
        else groups.push({ group: g, start: i, end: i + 1 });
    }
    for (const g of groups) {
        const leftCol = Math.max(g.start, x0);
        const rightCol = Math.min(g.end, x1);
        if (leftCol >= rightCol) continue;
        const leftPx = Math.max(labelWidth + g.start * cellSize, scrollLeft + labelWidth);
        const rightPx = labelWidth + g.end * cellSize;
        const widthPx = Math.max(cellSize, rightPx - leftPx);
        const s = model.summary;
        let header: HTMLElement;
        if (g.group === 'left') {
            header = button(
                s.leftExpanded ? `▾ Callers (${s.leftCallerCount}) · used by` : `▸ +${s.leftCallerCount}`,
                toggleLeftGroup,
                'ws-matrix-group left' + (s.leftExpanded ? ' expanded' : ''),
            );
            header.title = s.leftExpanded
                ? `Collapse ${s.leftCallerCount} outside callers`
                : `Open ${s.leftCallerCount} outside callers (used by) in place`;
            header.setAttribute('aria-expanded', String(s.leftExpanded));
            header.dataset.matrixGroup = 'left';
        } else if (g.group === 'right') {
            header = button(
                s.rightExpanded ? `▾ Targets (${s.rightTargetCount}) · uses →` : `▸ +${s.rightTargetCount}`,
                toggleRightGroup,
                'ws-matrix-group right' + (s.rightExpanded ? ' expanded' : ''),
            );
            header.title = s.rightExpanded
                ? `Collapse ${s.rightTargetCount} outside targets`
                : `Open ${s.rightTargetCount} outside targets (uses) in place`;
            header.setAttribute('aria-expanded', String(s.rightExpanded));
            header.dataset.matrixGroup = 'right';
        } else {
            header = el(
                'div',
                'ws-matrix-group middle',
                `${s.scopeId ? 'Module units' : 'Units'} (${s.unitCount}) · uses →`,
            );
            header.dataset.matrixGroup = 'middle';
        }
        Object.assign(header.style, {
            left: `${leftPx}px`,
            top: `${scrollTop}px`,
            width: `${widthPx}px`,
            height: `${bandHeight}px`,
        });
        plane.append(header);
    }

    for (let c = x0; c < x1; c++) {
        const col = cols[c]!;
        const onClick =
            col.id === LEFT_SUMMARY_ID
                ? toggleLeftGroup
                : col.id === RIGHT_SUMMARY_ID
                  ? toggleRightGroup
                  : () => col.primaryNode && selectNode(col.primaryNode);
        const h = button(col.label, onClick, `ws-matrix-column ${col.status}${col.collapsedCount ? ' summary' : ''}`);
        h.title = col.fullLabel;
        h.dataset.matrixCol = col.id;
        h.dataset.hoverType = 'col';
        if (col.collapsedCount) {
            h.setAttribute('aria-expanded', 'false');
        }
        Object.assign(h.style, {
            left: `${labelWidth + c * cellSize}px`,
            top: `${scrollTop + bandHeight}px`,
            width: `${cellSize}px`,
            height: `${colHeaderHeight}px`,
        });
        plane.append(h);
    }
}
