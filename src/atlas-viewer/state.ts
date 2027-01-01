// @feature standalone-code-atlas

import { AtlasIndex, ROOT, occurrences } from '../atlas';
import { changedDeclarations } from '../atlas/changes';
import type { DisplayState, Preset, QueryOptions, Revision } from '../atlas/model';
interface Visit {
    selected?: string;
    preset: Preset;
    expanded: string[];
    revision: Revision;
}
// @topic viewer-dom-inspection
export class AtlasState {
    selected?: string;
    selectedEdge?: string;
    bundleIds?: string[];
    bundleOffset = 0;
    notes: Record<string, string> = {};
    expanded = new Set<string>();
    pins = new Set<string>();
    limits = new Map<string, number>();
    revealAll = new Set<string>();
    revision: Revision = 'head';
    preset: Preset = 'all';
    view: 'map' | 'list' = 'map';
    explorerView: 'changes' | 'project' = 'project';
    changeKind: 'functions' | 'all' = 'functions';
    changeStatus: 'all' | 'modified' | 'added' | 'removed' = 'all';
    changeOffset = 0;
    pane: 'explore' | 'map' | 'inspect' = 'map';
    lens: 'relationships' | 'depth' = 'relationships';
    includeTests = true;
    includeGenerated = true;
    isolate = false;
    group?: string;
    listOffset = 0;
    sourceSide: 'base' | 'head' = 'head';
    occurrenceIndex = 0;
    inspectorTab: 'usages' | 'code' | 'changes' = 'usages';
    declarationSide: 'diff' | 'base' | 'head' = 'diff';
    openGroups = new Set<string>();
    trail: Visit[] = [];
    constructor(readonly index: AtlasIndex) {
        if (changedDeclarations(index).total) {
            this.explorerView = 'changes';
            if (!changedDeclarations(index, { kind: 'functions' }).total) this.changeKind = 'all';
        }
        this.pane = 'explore';
    }
    selectChange(id: string) {
        this.select(id);
        const e = this.index.entities.get(id);
        if (!e) return;
        this.revision = e.head ? 'head' : 'base';
        this.sourceSide = this.revision;
        this.preset = this.index.query(this.query({ preset: 'consumers' })).total ? 'consumers' : 'dependencies';
        this.inspectorTab = 'changes';
        this.declarationSide = 'diff';
        this.pane = 'inspect';
    }
    query(extra: Partial<QueryOptions> = {}): QueryOptions {
        return {
            anchor: this.selected,
            revision: this.revision,
            preset: this.preset,
            includeTests: this.includeTests,
            includeGenerated: this.includeGenerated,
            ...extra,
        };
    }
    display(): DisplayState {
        return {
            selected: this.selected,
            focusEdge: this.selectedEdge && this.inspectorTab !== 'usages' ? this.selectedEdge : undefined,
            inspected: this.selectedEdge
                ? [this.index.edges.get(this.selectedEdge)!.source, this.index.edges.get(this.selectedEdge)!.target]
                : [],
            revealAll: this.revealAll,
            expanded: this.expanded,
            pins: this.pins,
            limits: this.limits,
        };
    }
    openPath(id: string) {
        for (const a of this.index.ancestors.get(id) ?? []) if (a !== ROOT) this.expanded.add(a);
    }
    select(id: string, saveTrail = true) {
        if (!this.index.entities.has(id)) return;
        if (saveTrail && this.selected !== id)
            this.trail.push({
                selected: this.selected,
                preset: this.preset,
                expanded: [...this.expanded],
                revision: this.revision,
            });
        this.selected = id;
        this.selectedEdge = undefined;
        this.bundleIds = undefined;
        this.group = undefined;
        this.listOffset = 0;
        this.occurrenceIndex = 0;
        this.inspectorTab = 'usages';
        this.openPath(id);
        const entity = this.index.entities.get(id)!;
        this.preset = ['directory', 'external-group', 'file', 'root'].includes(entity.kind) ? 'all' : 'consumers';
        // No fabricated relationships: when there are no incoming consumers, show its dependencies.
        if (this.preset === 'consumers' && !this.index.query(this.query()).total) this.preset = 'dependencies';
        this.sourceSide = this.revision === 'base' || !entity.head ? 'base' : 'head';
        this.openGroups.clear();
    }
    back() {
        const visit = this.trail.pop();
        if (!visit) return;
        this.selected = visit.selected;
        this.preset = visit.preset;
        this.expanded = new Set(visit.expanded);
        this.revision = visit.revision;
        for (const id of this.pins) this.openPath(id);
        this.selectedEdge = undefined;
        this.bundleIds = undefined;
        this.group = undefined;
        this.listOffset = 0;
        this.inspectorTab = 'usages';
    }
    inspectEdge(id: string, side?: 'base' | 'head', occurrenceIndex = 0) {
        const e = this.index.edges.get(id);
        if (!e) return;
        this.selectedEdge = id;
        this.openPath(e.source);
        this.openPath(e.target);
        this.sourceSide = side ?? (this.revision === 'base' || !e.after ? 'base' : 'head');
        this.occurrenceIndex = Math.min(occurrenceIndex, Math.max(0, occurrences(e, this.sourceSide).length - 1));
        this.inspectorTab = 'code';
    }
    revealGroup(id: string) {
        const g = this.index.query(this.query()).groups.find((g) => g.id === id);
        if (!g) return;
        this.expanded.add(id);
        this.openGroups.add(id);
        this.limits.set(id, Math.max(3, this.limits.get(id) ?? 3));
        for (const edgeId of g.edgeIds.slice(0, 3)) {
            const e = this.index.edges.get(edgeId)!;
            const endpoint = this.preset === 'dependencies' || this.preset === 'types' ? e.target : e.source;
            this.openPath(endpoint);
            // Keep the selected related endpoints visible beyond container pagination.
            const parent = this.index.entities.get(endpoint)?.parentId;
            if (parent) {
                const position = this.index.entities.get(parent)!.children.indexOf(endpoint);
                this.limits.set(parent, Math.max(this.limits.get(parent) ?? 10, position + 1));
            }
        }
    }
}
