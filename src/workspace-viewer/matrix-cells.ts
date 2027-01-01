// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { ProjectedNode, RelationshipBundle, WorkspaceState } from '../workspace/model';
import {
    cellKey,
    deltaText,
    metricValue,
    type GridCell,
    type GridColumn,
    type GridModel,
    type GridRow,
} from '../workspace/grid';

// @topic viewer-dom-inspection
export interface MatrixCellRenderOptions {
    x0: number;
    x1: number;
    y0: number;
    y1: number;
    labelWidth: number;
    topHeight: number;
    cellSize: number;
    scrollLeft: number;
    measure: WorkspaceState['measure'];
    unfoldedGroups: ReadonlySet<string>;
    cellIsSelected: (cell: GridCell, row: GridRow, col: GridColumn) => boolean;
    toggleFold: (row: GridRow) => void;
    selectNode: (n: ProjectedNode) => void;
    selectBundle: (b: RelationshipBundle) => void;
    expand: (n: ProjectedNode) => void;
}

// @topic viewer-dom-inspection
export function renderMatrixCells(plane: HTMLElement, model: GridModel, options: MatrixCellRenderOptions): void {
    const {
        x0,
        x1,
        y0,
        y1,
        labelWidth,
        topHeight,
        cellSize,
        scrollLeft,
        measure,
        unfoldedGroups,
        cellIsSelected,
        toggleFold: onToggleFold,
        selectNode,
        selectBundle,
        expand,
    } = options;
    const rows = model.rows;
    const cols = model.columns;

    for (let r = y0; r < y1; r++) {
        const row = rows[r]!;
        const h = el('div', `ws-matrix-row-label${row.foldedCount ? ' folded' : ''}`);
        h.dataset.matrixRow = row.id;
        h.dataset.hoverType = 'row';
        Object.assign(h.style, {
            left: `${scrollLeft}px`,
            top: `${topHeight + r * cellSize}px`,
            width: `${labelWidth}px`,
            height: `${cellSize}px`,
        });
        const toggleFold = () => onToggleFold(row);
        const title = button(
            row.label,
            row.foldedCount ? toggleFold : () => selectNode(row.primaryNode),
            'ws-matrix-row-name',
        );
        title.title = row.primaryNode.path || row.label;
        const names = el('div', 'ws-matrix-names');
        names.append(title);
        if (row.sublabel) names.append(el('small', 'ws-matrix-path', row.sublabel));
        h.append(names);
        if (row.foldedCount && row.foldKey) {
            const unfold = button('+', toggleFold, 'ws-mini');
            unfold.dataset.matrixUnfold = row.foldKey;
            unfold.setAttribute('aria-label', `Unfold ${row.label}`);
            h.append(unfold);
        } else if (row.foldKey && unfoldedGroups.has(row.foldKey)) {
            const foldBtn = button('−', toggleFold, 'ws-mini');
            foldBtn.dataset.matrixFold = row.foldKey;
            foldBtn.setAttribute('aria-label', `Fold identical unchanged group containing ${row.label}`);
            h.append(foldBtn);
        } else if (row.expandable) {
            const b = button('+', () => expand(row.primaryNode), 'ws-mini');
            b.setAttribute('aria-label', 'Expand ' + row.label);
            h.append(b);
        }
        plane.append(h);

        for (let c = x0; c < x1; c++) {
            const col = cols[c]!;
            const dataCell = model.cells.get(cellKey(row.id, col.id));
            const selected = dataCell ? cellIsSelected(dataCell, row, col) : false;
            const q = dataCell
                ? button(
                      '',
                      () => selectBundle(dataCell.bundle),
                      `ws-matrix-cell ${dataCell.status}${selected ? ' selected' : ''}`,
                  )
                : el('div', 'ws-matrix-cell empty');
            q.dataset.matrixRow = row.id;
            q.dataset.matrixCol = col.id;
            q.dataset.matrixCell = dataCell ? dataCell.id : `${row.id}->${col.id}`;
            if (dataCell) q.dataset.hoverType = 'cell';
            q.setAttribute('role', 'gridcell');
            q.setAttribute('aria-rowindex', String(r + 2));
            q.setAttribute('aria-colindex', String(c + 2));
            Object.assign(q.style, {
                left: `${labelWidth + c * cellSize}px`,
                top: `${topHeight + r * cellSize}px`,
                width: `${cellSize}px`,
                height: `${cellSize}px`,
            });
            if (dataCell) {
                const count = metricValue(dataCell.metrics, measure);
                const dText = deltaText(dataCell.metrics);
                q.append(el('strong', '', String(count)), el('small', '', dText));
                const plusMinus = `+${dataCell.metrics.added} −${dataCell.metrics.removed}`;
                q.setAttribute(
                    'aria-label',
                    `${row.label} ${dataCell.direction === 'used-by' ? 'used by' : 'uses'} ${col.label}: ${count} ${measure}, ${plusMinus}, ${dText}`,
                );
                q.title = `${row.label} ↔ ${col.label} · ${count} ${measure} · ${plusMinus}`;
            }
            plane.append(q);
        }
    }
}
