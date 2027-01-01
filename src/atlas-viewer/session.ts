// @feature standalone-code-atlas

import { AtlasState } from './state';
// @topic viewer-dom-inspection
/** A review session contains view state and notes, never duplicated project source. */
export function exportSession(s: AtlasState) {
    return {
        schemaVersion: 1,
        fingerprint: s.index.review.fingerprint,
        selected: s.selected,
        selectedEdge: s.selectedEdge,
        expanded: [...s.expanded],
        pins: [...s.pins],
        revealAll: [...s.revealAll],
        limits: [...s.limits],
        revision: s.revision,
        preset: s.preset,
        view: s.view,
        lens: s.lens,
        includeTests: s.includeTests,
        includeGenerated: s.includeGenerated,
        sourceSide: s.sourceSide,
        occurrenceIndex: s.occurrenceIndex,
        inspectorTab: s.inspectorTab,
        notes: s.notes,
        pane: s.pane,
        explorerView: s.explorerView,
        changeKind: s.changeKind,
        changeStatus: s.changeStatus,
        declarationSide: s.declarationSide,
    };
}
// @topic [schema-validation, viewer-dom-inspection]
/** Validate before mutating state. Unknown IDs from older projections are harmlessly ignored. */
export function importSession(s: AtlasState, value: unknown): void {
    const v = value as ReturnType<typeof exportSession>;
    if (
        !v ||
        typeof v !== 'object' ||
        v.schemaVersion !== 1 ||
        !Array.isArray(v.expanded) ||
        !Array.isArray(v.pins) ||
        !v.notes ||
        typeof v.notes !== 'object' ||
        Array.isArray(v.notes) ||
        Object.values(v.notes).some((x) => typeof x !== 'string')
    )
        throw new Error('Invalid session format');
    if (v.fingerprint !== s.index.review.fingerprint) throw new Error('Session belongs to a different analysis');
    const entities = (ids: unknown[]) =>
        ids.filter((id): id is string => typeof id === 'string' && s.index.entities.has(id));
    const limits = Array.isArray(v.limits)
        ? v.limits.filter(
              (x): x is [string, number] =>
                  Array.isArray(x) &&
                  typeof x[0] === 'string' &&
                  s.index.entities.has(x[0]) &&
                  Number.isSafeInteger(x[1]) &&
                  x[1] >= 1 &&
                  x[1] <= 100000,
          )
        : [];
    s.expanded = new Set(entities(v.expanded));
    s.pins = new Set(entities(v.pins));
    s.revealAll = new Set(entities(Array.isArray(v.revealAll) ? v.revealAll : []));
    s.limits = new Map(limits);
    s.selected = s.index.entities.has(v.selected!) ? v.selected : undefined;
    s.selectedEdge = s.index.edges.has(v.selectedEdge!) ? v.selectedEdge : undefined;
    if (['head', 'base', 'delta'].includes(v.revision)) s.revision = v.revision;
    if (['all', 'consumers', 'dependencies', 'changes', 'types', 'components', 'external'].includes(v.preset))
        s.preset = v.preset;
    if (['map', 'list'].includes(v.view)) s.view = v.view;
    if (['relationships', 'depth'].includes(v.lens)) s.lens = v.lens;
    if (['base', 'head'].includes(v.sourceSide)) s.sourceSide = v.sourceSide;
    if (['usages', 'code', 'changes'].includes(v.inspectorTab)) s.inspectorTab = v.inspectorTab;
    if (['explore', 'map', 'inspect'].includes(v.pane)) s.pane = v.pane;
    if (['changes', 'project'].includes(v.explorerView)) s.explorerView = v.explorerView;
    if (['functions', 'all'].includes(v.changeKind)) s.changeKind = v.changeKind;
    if (['all', 'modified', 'added', 'removed'].includes(v.changeStatus)) s.changeStatus = v.changeStatus;
    if (['diff', 'base', 'head'].includes(v.declarationSide)) s.declarationSide = v.declarationSide;
    if (typeof v.includeTests === 'boolean') s.includeTests = v.includeTests;
    if (typeof v.includeGenerated === 'boolean') s.includeGenerated = v.includeGenerated;
    s.occurrenceIndex = Number.isSafeInteger(v.occurrenceIndex) && v.occurrenceIndex >= 0 ? v.occurrenceIndex : 0;
    if (s.selectedEdge) {
        const e = s.index.edges.get(s.selectedEdge)!;
        const side = s.sourceSide === 'base' ? e.before : e.after;
        s.occurrenceIndex = Math.min(s.occurrenceIndex, Math.max(0, (side?.evidence.length ?? 0) - 1));
    }
    s.notes = Object.fromEntries(
        Object.entries(v.notes).filter(([id]) => s.index.entities.has(id) || s.index.edges.has(id)),
    );
    s.bundleIds = undefined;
    s.group = undefined;
    s.listOffset = 0;
    s.trail = [];
    s.openGroups.clear();
    if (s.selected) s.openPath(s.selected);
    for (const id of s.pins) s.openPath(id);
}
