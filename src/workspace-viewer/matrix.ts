import { element as el, button } from '../atlas-viewer/dom';
import type { WorkspaceProjection, WorkspaceState, RelationshipBundle, ProjectedNode } from '../workspace/model';
import { WorkspaceIndex } from '../workspace/index';
import {
    buildModuleGrid,
    cellKey,
    deltaText,
    gridCellHoverDetail,
    gridColumnHoverDetail,
    gridRowHoverDetail,
    LEFT_SUMMARY_ID,
    metricValue,
    RIGHT_SUMMARY_ID,
    type GridCell,
    type GridColumn,
    type GridHoverDetail,
    type GridModel,
    type GridRow,
} from '../workspace/grid';

export interface MatrixHandle {
    host: HTMLElement;
    update(state: WorkspaceState, projection?: WorkspaceProjection): void;
    dispose(): void;
}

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
    let expandLeft = false;
    let expandRight = false;
    const unfoldedGroups = new Set<string>();
    let model: GridModel = buildGrid();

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

    const bandHeight = 28;
    let cellSize = 60,
        labelWidth = 204,
        colHeaderHeight = 114,
        topHeight = bandHeight + colHeaderHeight;
    let rafId = 0;

    function syncDimensions() {
        const w = host.clientWidth || 900;
        const compact = w < 560;
        cellSize = compact ? 54 : 60;
        labelWidth = compact ? 148 : 204;
        colHeaderHeight = compact ? 92 : 126;
        topHeight = bandHeight + colHeaderHeight;
    }

    host.append(bar, plane);

    function buildGrid(): GridModel {
        return buildModuleGrid(index, projection, {
            scopeId: state.matrixScope,
            expandLeft,
            expandRight,
            unfoldedGroups,
        });
    }

    function refreshModel(preserveScopeState = true) {
        if (!preserveScopeState) {
            expandLeft = false;
            expandRight = false;
            unfoldedGroups.clear();
        }
        nodes = new Map(projection.nodes.map((n) => [n.id, n]));
        model = buildGrid();
    }

    let hoverTarget: HTMLElement | null = null;
    let lastPointer: { x: number; y: number } | null = null;
    function clearHover() {
        hoverTarget = null;
        tooltip.hidden = true;
        for (const active of plane.querySelectorAll('.ws-hover-row, .ws-hover-col')) {
            active.classList.remove('ws-hover-row', 'ws-hover-col');
        }
    }

    function applyCrosshair(rowId?: string, colId?: string) {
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

    function renderTooltip(target: HTMLElement, detail: GridHoverDetail, rowId?: string, colId?: string) {
        hoverTarget = target;
        applyCrosshair(rowId, colId);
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

    function hoverDetailFor(target: HTMLElement): { detail: GridHoverDetail; rowId?: string; colId?: string } | null {
        const type = target.dataset.hoverType;
        const rowId = target.dataset.matrixRow;
        const colId = target.dataset.matrixCol;
        if (type === 'cell' && rowId && colId) {
            const cell = model.cells.get(cellKey(rowId, colId));
            const row = model.rows.find((r) => r.id === rowId);
            const col = model.columns.find((c) => c.id === colId);
            if (!cell || !row || !col) return null;
            return { detail: gridCellHoverDetail(index, cell, row, col, nodes, state.measure), rowId, colId };
        }
        if (type === 'row' && rowId) {
            const row = model.rows.find((r) => r.id === rowId);
            if (!row) return null;
            return { detail: gridRowHoverDetail(index, model, row, nodes, state.measure), rowId };
        }
        if (type === 'col' && colId) {
            const col = model.columns.find((c) => c.id === colId);
            if (!col) return null;
            return { detail: gridColumnHoverDetail(index, model, col, state.measure), colId };
        }
        return null;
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

    plane.addEventListener('pointerover', handleHoverEvent);
    plane.addEventListener('pointermove', handlePointerMove);
    plane.addEventListener('focusin', handleHoverEvent);
    plane.addEventListener('pointerleave', handlePointerLeave);
    plane.addEventListener('focusout', handleFocusOut);
    host.addEventListener('keydown', handleKeyDown);

    function renderBar() {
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

        if (unfoldedGroups.size > 0) {
            leftSide.append(
                button(
                    'Refold unchanged',
                    () => {
                        unfoldedGroups.clear();
                        refreshModel(true);
                        render();
                    },
                    'text-button',
                ),
            );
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

    function cellIsSelected(c: GridCell, row: GridRow, col: GridColumn): boolean {
        const selection = state.selected;
        if (selection?.kind !== 'bundle') return false;
        if (selection.edgeIds?.length) return c.edgeIds.some((id) => selection.edgeIds!.includes(id));
        return col.direction === 'used-by'
            ? col.nodeIds.includes(selection.source) && row.unitIds.includes(selection.target)
            : row.unitIds.includes(selection.source) && col.nodeIds.includes(selection.target);
    }

    function toggleLeftGroup() {
        expandLeft = !expandLeft;
        refreshModel(true);
        render();
    }
    function toggleRightGroup() {
        expandRight = !expandRight;
        refreshModel(true);
        render();
    }

    let scheduled = false;
    function focusDescriptor(): string | undefined {
        const active = document.activeElement as HTMLElement | null;
        if (!active || !plane.contains(active)) return undefined;
        if (active.dataset.matrixCell)
            return `.ws-matrix-cell[data-matrix-cell="${CSS.escape(active.dataset.matrixCell)}"]`;
        if (active.dataset.matrixGroup) return `[data-matrix-group="${CSS.escape(active.dataset.matrixGroup)}"]`;
        if (active.dataset.matrixCol)
            return `.ws-matrix-column[data-matrix-col="${CSS.escape(active.dataset.matrixCol)}"]`;
        const rowHost = active.closest<HTMLElement>('[data-matrix-row]');
        if (rowHost?.dataset.matrixRow)
            return `.ws-matrix-row-label[data-matrix-row="${CSS.escape(rowHost.dataset.matrixRow)}"] .${active.classList[0] ?? 'ws-matrix-row-name'}`;
        return undefined;
    }
    function render() {
        scheduled = false;
        const restoreFocus = focusDescriptor();
        hoverTarget = null;
        tooltip.hidden = true;
        syncDimensions();
        renderBar();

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

        const corner = el('div', 'ws-matrix-corner', 'Consumer ↓\nused by ↙ · uses →');
        Object.assign(corner.style, {
            left: `${host.scrollLeft}px`,
            top: `${host.scrollTop}px`,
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
            const leftPx = Math.max(labelWidth + g.start * cellSize, host.scrollLeft + labelWidth);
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
                top: `${host.scrollTop}px`,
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
            const h = button(
                col.label,
                onClick,
                `ws-matrix-column ${col.status}${col.collapsedCount ? ' summary' : ''}`,
            );
            h.title = col.fullLabel;
            h.dataset.matrixCol = col.id;
            h.dataset.hoverType = 'col';
            if (col.collapsedCount) {
                h.setAttribute('aria-expanded', 'false');
            }
            Object.assign(h.style, {
                left: `${labelWidth + c * cellSize}px`,
                top: `${host.scrollTop + bandHeight}px`,
                width: `${cellSize}px`,
                height: `${colHeaderHeight}px`,
            });
            plane.append(h);
        }

        for (let r = y0; r < y1; r++) {
            const row = rows[r]!;
            const h = el('div', `ws-matrix-row-label${row.foldedCount ? ' folded' : ''}`);
            h.dataset.matrixRow = row.id;
            h.dataset.hoverType = 'row';
            Object.assign(h.style, {
                left: `${host.scrollLeft}px`,
                top: `${topHeight + r * cellSize}px`,
                width: `${labelWidth}px`,
                height: `${cellSize}px`,
            });
            const toggleFold = () => {
                if (!row.foldKey) return;
                if (unfoldedGroups.has(row.foldKey)) unfoldedGroups.delete(row.foldKey);
                else unfoldedGroups.add(row.foldKey);
                refreshModel(true);
                render();
            };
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
                    const count = metricValue(dataCell.metrics, state.measure);
                    const dText = deltaText(dataCell.metrics);
                    q.append(el('strong', '', String(count)), el('small', '', dText));
                    const plusMinus = `+${dataCell.metrics.added} −${dataCell.metrics.removed}`;
                    q.setAttribute(
                        'aria-label',
                        `${row.label} ${dataCell.direction === 'used-by' ? 'used by' : 'uses'} ${col.label}: ${count} ${state.measure}, ${plusMinus}, ${dText}`,
                    );
                    q.title = `${row.label} ↔ ${col.label} · ${count} ${state.measure} · ${plusMinus}`;
                }
                plane.append(q);
            }
        }
        plane.append(tooltip);
        if (restoreFocus) {
            plane.querySelector<HTMLElement>(restoreFocus)?.focus({ preventScroll: true });
        } else if (lastPointer) {
            const under = (
                document.elementFromPoint(lastPointer.x, lastPointer.y) as HTMLElement | null
            )?.closest<HTMLElement>('[data-hover-type]');
            if (under && plane.contains(under)) {
                const resolved = hoverDetailFor(under);
                if (resolved) renderTooltip(under, resolved.detail, resolved.rowId, resolved.colId);
            }
        }
        host.dataset.renderedCells = String(Math.max(0, x1 - x0) * Math.max(0, y1 - y0));
        host.dataset.totalCells = String(rows.length * cols.length);
        host.dataset.foldedRows = String(model.summary.foldedGroupCount);
        host.dataset.foldedUnits = String(model.summary.foldedUnitCount);
        host.dataset.ready = 'true';
    }

    function revealSelection() {
        const selection = state.selected;
        if (selection?.kind !== 'bundle') return;
        for (let r = 0; r < model.rows.length; r++) {
            const row = model.rows[r]!;
            for (let c = 0; c < model.columns.length; c++) {
                const col = model.columns[c]!;
                const dataCell = model.cells.get(cellKey(row.id, col.id));
                if (dataCell && cellIsSelected(dataCell, row, col)) {
                    host.scrollTo(c * cellSize, r * cellSize);
                    return;
                }
            }
        }
    }

    const schedule = () => {
        if (!scheduled) {
            scheduled = true;
            rafId = requestAnimationFrame(render);
        }
    };
    const observer = new ResizeObserver(schedule);
    host.onscroll = () => {
        saveCamera?.(host.scrollLeft, host.scrollTop);
        schedule();
    };
    observer.observe(host);
    rafId = requestAnimationFrame(() => {
        host.scrollLeft = initial.matrixCamera?.x ?? 0;
        host.scrollTop = initial.matrixCamera?.y ?? 0;
        if (!initial.matrixCamera) revealSelection();
        render();
    });

    return {
        host,
        dispose() {
            if (rafId) cancelAnimationFrame(rafId);
            observer.disconnect();
            host.onscroll = null;
            plane.removeEventListener('pointerover', handleHoverEvent);
            plane.removeEventListener('pointermove', handlePointerMove);
            plane.removeEventListener('focusin', handleHoverEvent);
            plane.removeEventListener('pointerleave', handlePointerLeave);
            plane.removeEventListener('focusout', handleFocusOut);
            host.removeEventListener('keydown', handleKeyDown);
        },
        update(s, nextProjection) {
            const entering = s.view === 'matrix' && state.view !== 'matrix';
            const scopeChanged = s.matrixScope !== state.matrixScope;
            state = s;
            if (nextProjection || scopeChanged) {
                if (nextProjection) projection = nextProjection;
                refreshModel(!scopeChanged);
            }
            if (entering) revealSelection();
            render();
        },
    };
}
