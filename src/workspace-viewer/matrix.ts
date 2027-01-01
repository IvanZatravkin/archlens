// @feature workspace-review-viewer

import { element as el } from '../atlas-viewer/dom';
import type { WorkspaceProjection, WorkspaceState, RelationshipBundle, ProjectedNode } from '../workspace/model';
import { WorkspaceIndex } from '../workspace/index';
import {
    buildModuleGrid,
    cellKey,
    type GridCell,
    type GridColumn,
    type GridModel,
    type GridRow,
} from '../workspace/grid';
import { createMatrixHoverHandlers, matrixFocusDescriptor } from './matrix-hover';
import { renderMatrixCells, type MatrixCellRenderOptions } from './matrix-cells';
import { renderMatrixBar, renderMatrixHeaders } from './matrix-headers';
import type { MatrixHeaderRenderOptions } from './matrix-headers';

// @topic viewer-dom-inspection
export interface MatrixHandle {
    host: HTMLElement;
    update(state: WorkspaceState, projection?: WorkspaceProjection): void;
    dispose(): void;
}

interface MatrixElements {
    host: HTMLElement;
    bar: HTMLElement;
    plane: HTMLElement;
    tooltip: HTMLElement;
}

interface MatrixDimensions {
    cellSize: number;
    labelWidth: number;
    colHeaderHeight: number;
    topHeight: number;
}

interface MatrixPlaneRenderOptions {
    bandHeight: number;
    cellSize: number;
    labelWidth: number;
    colHeaderHeight: number;
    topHeight: number;
    measure: WorkspaceState['measure'];
    unfoldedGroups: ReadonlySet<string>;
    cellIsSelected: MatrixCellRenderOptions['cellIsSelected'];
    toggleLeftGroup: () => void;
    toggleRightGroup: () => void;
    toggleFold: (row: GridRow) => void;
    selectNode: (node: ProjectedNode) => void;
    selectBundle: (bundle: RelationshipBundle) => void;
    expand: (node: ProjectedNode) => void;
    restoreFocus: string | undefined;
    restorePointer: () => void;
}

function matrixDimensions(host: HTMLElement, bandHeight: number): MatrixDimensions {
    const w = host.clientWidth || 900;
    const compact = w < 560;
    const cellSize = compact ? 54 : 60;
    const labelWidth = compact ? 148 : 204;
    const colHeaderHeight = compact ? 92 : 126;
    return { cellSize, labelWidth, colHeaderHeight, topHeight: bandHeight + colHeaderHeight };
}

function initializeMatrixViewport(
    host: HTMLElement,
    camera: WorkspaceState['matrixCamera'],
    revealSelection: () => void,
    render: () => void,
): void {
    host.scrollLeft = camera?.x ?? 0;
    host.scrollTop = camera?.y ?? 0;
    if (!camera) revealSelection();
    render();
}

function saveMatrixCameraOnScroll(
    host: HTMLElement,
    saveCamera: ((x: number, y: number) => void) | undefined,
    schedule: () => void,
): void {
    saveCamera?.(host.scrollLeft, host.scrollTop);
    schedule();
}

function createMatrixElements(): MatrixElements {
    const host = el('div', 'ws-matrix-scroll');
    host.setAttribute('tabindex', '0');
    host.setAttribute(
        'aria-label',
        'Dependency grid. Rows use internal and outside targets; left columns show outside callers (used by). Scroll for more cells.',
    );

    const bar = el('div', 'ws-matrix-bar');
    const plane = el('div', 'ws-matrix-plane');
    const tooltip = el('div', 'ws-matrix-tooltip');
    tooltip.hidden = true;
    tooltip.setAttribute('role', 'status');
    tooltip.setAttribute('aria-live', 'polite');
    return { host, bar, plane, tooltip };
}

function deriveMatrixGrid(
    index: WorkspaceIndex,
    projection: WorkspaceProjection,
    scopeId: WorkspaceState['matrixScope'],
    expandLeft: boolean,
    expandRight: boolean,
    unfoldedGroups: ReadonlySet<string>,
): GridModel {
    return buildModuleGrid(index, projection, { scopeId, expandLeft, expandRight, unfoldedGroups });
}

function isMatrixCellSelected(
    cell: GridCell,
    row: GridRow,
    col: GridColumn,
    selection: WorkspaceState['selected'],
): boolean {
    if (selection?.kind !== 'bundle') return false;
    if (selection.edgeIds?.length) return cell.edgeIds.some((id) => selection.edgeIds!.includes(id));
    return col.direction === 'used-by'
        ? col.nodeIds.includes(selection.source) && row.unitIds.includes(selection.target)
        : row.unitIds.includes(selection.source) && col.nodeIds.includes(selection.target);
}

function revealMatrixSelection(
    host: HTMLElement,
    model: GridModel,
    selection: WorkspaceState['selected'],
    cellSize: number,
): void {
    if (selection?.kind !== 'bundle') return;
    for (let r = 0; r < model.rows.length; r++) {
        const row = model.rows[r]!;
        for (let c = 0; c < model.columns.length; c++) {
            const col = model.columns[c]!;
            const dataCell = model.cells.get(cellKey(row.id, col.id));
            if (dataCell && isMatrixCellSelected(dataCell, row, col, selection)) {
                host.scrollTo(c * cellSize, r * cellSize);
                return;
            }
        }
    }
}

function toggleMatrixFold(
    row: GridRow,
    unfoldedGroups: Set<string>,
    refreshModel: (preserveScopeState?: boolean) => void,
    render: () => void,
): void {
    if (!row.foldKey) return;
    if (unfoldedGroups.has(row.foldKey)) unfoldedGroups.delete(row.foldKey);
    else unfoldedGroups.add(row.foldKey);
    refreshModel(true);
    render();
}

function refoldMatrixGroups(
    unfoldedGroups: Set<string>,
    refreshModel: (preserveScopeState?: boolean) => void,
    render: () => void,
): void {
    unfoldedGroups.clear();
    refreshModel(true);
    render();
}

interface MatrixGroupExpansion {
    left: boolean;
    right: boolean;
}

interface MatrixGroupToggles {
    left: () => void;
    right: () => void;
}

function createMatrixGroupToggles(
    expansion: MatrixGroupExpansion,
    refreshModel: (preserveScopeState?: boolean) => void,
    render: () => void,
): MatrixGroupToggles {
    const toggle = (side: keyof MatrixGroupExpansion) => () => {
        expansion[side] = !expansion[side];
        refreshModel(true);
        render();
    };
    return { left: toggle('left'), right: toggle('right') };
}

function renderMatrixPlane(
    host: HTMLElement,
    plane: HTMLElement,
    tooltip: HTMLElement,
    model: GridModel,
    options: MatrixPlaneRenderOptions,
): void {
    const {
        bandHeight,
        cellSize,
        labelWidth,
        colHeaderHeight,
        topHeight,
        measure,
        unfoldedGroups,
        cellIsSelected,
        toggleLeftGroup,
        toggleRightGroup,
        toggleFold,
        selectNode,
        selectBundle,
        expand,
        restoreFocus,
        restorePointer,
    } = options;
    const rows = model.rows;
    const cols = model.columns;
    plane.replaceChildren();
    plane.style.width = `${labelWidth + cols.length * cellSize}px`;
    plane.style.height = `${topHeight + rows.length * cellSize}px`;
    plane.setAttribute('role', 'grid');
    plane.setAttribute('aria-rowcount', String(rows.length + 1));
    plane.setAttribute('aria-colcount', String(cols.length + 1));

    const x0 = Math.max(0, Math.floor(host.scrollLeft / cellSize) - 2),
        y0 = Math.max(0, Math.floor(host.scrollTop / cellSize) - 2);
    const x1 = Math.min(cols.length, x0 + Math.ceil((host.clientWidth || 900) / cellSize) + 5),
        y1 = Math.min(rows.length, y0 + Math.ceil((host.clientHeight || 500) / cellSize) + 5);

    const headerOptions: MatrixHeaderRenderOptions = {
        x0,
        x1,
        labelWidth,
        bandHeight,
        cellSize,
        colHeaderHeight,
        topHeight,
        scrollLeft: host.scrollLeft,
        scrollTop: host.scrollTop,
        toggleLeftGroup,
        toggleRightGroup,
        selectNode,
    };
    renderMatrixHeaders(plane, model, headerOptions);

    const cellOptions: MatrixCellRenderOptions = {
        x0,
        x1,
        y0,
        y1,
        labelWidth,
        topHeight,
        cellSize,
        scrollLeft: host.scrollLeft,
        measure,
        unfoldedGroups,
        cellIsSelected,
        toggleFold,
        selectNode,
        selectBundle,
        expand,
    };
    renderMatrixCells(plane, model, cellOptions);
    plane.append(tooltip);
    if (restoreFocus) {
        plane.querySelector<HTMLElement>(restoreFocus)?.focus({ preventScroll: true });
    } else {
        restorePointer();
    }
    host.dataset.renderedCells = String(Math.max(0, x1 - x0) * Math.max(0, y1 - y0));
    host.dataset.totalCells = String(rows.length * cols.length);
    host.dataset.foldedRows = String(model.summary.foldedGroupCount);
    host.dataset.foldedUnits = String(model.summary.foldedUnitCount);
    host.dataset.ready = 'true';
}

function bindMatrixHoverEvents(
    host: HTMLElement,
    plane: HTMLElement,
    hover: ReturnType<typeof createMatrixHoverHandlers>,
): () => void {
    plane.addEventListener('pointerover', hover.handleHoverEvent);
    plane.addEventListener('pointermove', hover.handlePointerMove);
    plane.addEventListener('focusin', hover.handleHoverEvent);
    plane.addEventListener('pointerleave', hover.handlePointerLeave);
    plane.addEventListener('focusout', hover.handleFocusOut);
    host.addEventListener('keydown', hover.handleKeyDown);
    return () => {
        plane.removeEventListener('pointerover', hover.handleHoverEvent);
        plane.removeEventListener('pointermove', hover.handlePointerMove);
        plane.removeEventListener('focusin', hover.handleHoverEvent);
        plane.removeEventListener('pointerleave', hover.handlePointerLeave);
        plane.removeEventListener('focusout', hover.handleFocusOut);
        host.removeEventListener('keydown', hover.handleKeyDown);
    };
}

// @topic viewer-dom-inspection
/** Windowed who-uses-whom grid with row folding, collapsible outside groups, and on-demand hover text. */
export function dependencyMatrix(
    initialProjection: WorkspaceProjection,
    initial: WorkspaceState,
    index: WorkspaceIndex,
    selectNode: (n: ProjectedNode) => void,
    selectBundle: (b: RelationshipBundle) => void,
    expand: (n: ProjectedNode) => void,
    saveCamera?: (x: number, y: number) => void,
    onScopeChange?: (scopeId?: string) => void,
    onSwitchMap?: () => void,
): MatrixHandle {
    let state = initial;
    let projection = initialProjection;
    let nodes = new Map(projection.nodes.map((n) => [n.id, n]));
    const expansion: MatrixGroupExpansion = { left: false, right: false };
    const unfoldedGroups = new Set<string>();
    let model = deriveMatrixGrid(index, projection, state.matrixScope, expansion.left, expansion.right, unfoldedGroups);

    const { host, bar, plane, tooltip } = createMatrixElements();
    const bandHeight = 28;
    let dimensions: MatrixDimensions = {
        cellSize: 60,
        labelWidth: 204,
        colHeaderHeight: 114,
        topHeight: bandHeight + 114,
    };
    let rafId = 0;

    host.append(bar, plane);

    function refreshModel(preserveScopeState = true) {
        if (!preserveScopeState) {
            expansion.left = false;
            expansion.right = false;
            unfoldedGroups.clear();
        }
        nodes = new Map(projection.nodes.map((n) => [n.id, n]));
        model = deriveMatrixGrid(index, projection, state.matrixScope, expansion.left, expansion.right, unfoldedGroups);
    }

    const hover = createMatrixHoverHandlers(
        index,
        () => model,
        () => nodes,
        () => state.measure,
        host,
        plane,
        bar,
        tooltip,
    );
    const disposeHover = bindMatrixHoverEvents(host, plane, hover);

    let scheduled = false;
    const groupToggles = createMatrixGroupToggles(expansion, refreshModel, render);
    function render() {
        scheduled = false;
        const restoreFocus = matrixFocusDescriptor(plane);
        hover.reset();
        dimensions = matrixDimensions(host, bandHeight);
        renderMatrixBar(bar, model, unfoldedGroups.size, onSwitchMap, onScopeChange, () =>
            refoldMatrixGroups(unfoldedGroups, refreshModel, render),
        );
        renderMatrixPlane(host, plane, tooltip, model, {
            bandHeight,
            ...dimensions,
            measure: state.measure,
            unfoldedGroups,
            cellIsSelected: (cell, row, col) => isMatrixCellSelected(cell, row, col, state.selected),
            toggleLeftGroup: groupToggles.left,
            toggleRightGroup: groupToggles.right,
            toggleFold: (row) => toggleMatrixFold(row, unfoldedGroups, refreshModel, render),
            selectNode,
            selectBundle,
            expand,
            restoreFocus,
            restorePointer: hover.restoreAfterRender,
        });
    }

    const schedule = () => {
        if (!scheduled) {
            scheduled = true;
            rafId = requestAnimationFrame(render);
        }
    };
    const observer = new ResizeObserver(schedule);
    host.onscroll = () => saveMatrixCameraOnScroll(host, saveCamera, schedule);
    observer.observe(host);
    rafId = requestAnimationFrame(() =>
        initializeMatrixViewport(
            host,
            initial.matrixCamera,
            () => revealMatrixSelection(host, model, state.selected, dimensions.cellSize),
            render,
        ),
    );

    return {
        host,
        dispose() {
            if (rafId) cancelAnimationFrame(rafId);
            observer.disconnect();
            host.onscroll = null;
            disposeHover();
        },
        update(s, nextProjection) {
            const entering = s.view === 'matrix' && state.view !== 'matrix';
            const scopeChanged = s.matrixScope !== state.matrixScope;
            state = s;
            if (nextProjection || scopeChanged) {
                if (nextProjection) projection = nextProjection;
                refreshModel(!scopeChanged);
            }
            if (entering) revealMatrixSelection(host, model, state.selected, dimensions.cellSize);
            render();
        },
    };
}
