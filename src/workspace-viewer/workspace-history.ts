// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import {
    DEFAULT_CHANCE_CUTOFF,
    selectedEvents,
    selectedPaths,
    activityForPaths,
    intervalChurn,
} from '../workspace/history';
import type { HierarchyNode, WorkspaceState } from '../workspace/model';
import type { ReviewViewsData } from '../review/model';
import type { WorkspaceIndex } from '../workspace/index';
import { coChangeList } from './co-change';
import { choose } from './workspace-controls';

type WorkspaceHistoryOptions = {
    detail: HTMLElement;
    historyControls: HTMLElement;
    index: WorkspaceIndex;
    data: ReviewViewsData;
    getState: () => WorkspaceState;
    save: () => void;
    updateQueries: () => void;
    selectEntity: (id: string) => void;
};

// @topic viewer-dom-inspection
export function updateWorkspaceHistoryButtons(
    back: HTMLButtonElement,
    forward: HTMLButtonElement,
    historyAt: number,
    historyLength: number,
): void {
    back.disabled = historyAt === 0;
    forward.disabled = historyAt === historyLength - 1;
}

function renderChurn(
    detail: HTMLElement,
    churn: ReturnType<typeof intervalChurn>,
    events: ReturnType<typeof selectedEvents>,
) {
    if (!churn.length) return;
    const disclosure = el('details', 'ws-churn');
    disclosure.open = true;
    disclosure.append(el('summary', '', `${churn.length} relationships added and removed during interval`));
    const rows = el('div', 'ws-churn-rows');
    let shown = 30;
    const more = button(
        'More interval relationships',
        () => {
            shown += 30;
            draw();
        },
        'text-button',
    );
    const draw = () => {
        rows.replaceChildren();
        for (const relation of churn.slice(0, shown)) {
            const row = el('div', 'ws-transient');
            row.dataset.transient = relation.key;
            row.append(
                el('strong', '', `${relation.relation.source.name} → ${relation.relation.target.name}`),
                el(
                    'small',
                    'muted',
                    `${relation.relation.kind} · +${relation.addedIn.length} −${relation.removedIn.length} · ${relation.relation.source.file}`,
                ),
            );
            const evidence = el('details');
            evidence.append(el('summary', '', 'Commits & locations'));
            for (const id of relation.events) {
                const event = events.find((event) => event.id === id)!;
                evidence.append(el('div', 'small', `${event.id.slice(0, 8)} ${event.subject}`));
            }
            const locations = [
                ...(relation.relation.evidence.before ?? []),
                ...(relation.relation.evidence.after ?? []),
            ];
            for (const location of locations)
                evidence.append(el('div', 'filepath', `${location.file}:${location.line}`));
            row.append(evidence);
            rows.append(row);
        }
        more.hidden = shown >= churn.length;
    };
    draw();
    disclosure.append(rows, more);
    detail.append(disclosure);
}

function renderHistoryEvents(
    detail: HTMLElement,
    matched: ReturnType<typeof selectedEvents>,
    index: WorkspaceIndex,
    selectEntity: (id: string) => void,
): void {
    const list = el('div', 'ws-history-events');
    let limit = 24;
    const more = button(
        'More commits',
        () => {
            limit += 40;
            draw();
        },
        'text-button',
    );
    const draw = () => {
        list.replaceChildren();
        for (const event of matched.slice(0, limit)) {
            const row = el('details', 'ws-history-event');
            row.dataset.event = event.id;
            row.append(
                el('summary', '', `${event.id.slice(0, 8)} ${event.subject}${event.broad ? ' · broad' : ''}`),
                el('div', 'small muted', event.committedAt),
            );
            for (const fileChange of event.files) {
                const file = el('div', 'ws-history-file');
                const id = index.byPath.get(fileChange.path);
                file.append(
                    id
                        ? button(fileChange.path, () => selectEntity(id), 'text-button')
                        : el('span', '', fileChange.path),
                    el(
                        'span',
                        'small',
                        fileChange.added === null ? 'binary' : `+${fileChange.added} −${fileChange.removed}`,
                    ),
                );
                if (fileChange.recordedPath) file.title = `Recorded at this commit as ${fileChange.recordedPath}`;
                row.append(file);
            }
            list.append(row);
        }
        more.hidden = matched.length <= limit;
    };
    draw();
    detail.append(list, more);
}

function renderHistoryControls(options: WorkspaceHistoryOptions): void {
    const { historyControls, index, getState, save, updateQueries } = options;
    const state = getState();
    historyControls.hidden = state.view !== 'activity';
    historyControls.replaceChildren();
    if (state.view !== 'activity') return;
    const history = index.history;
    if (!history) {
        historyControls.append(
            el('span', 'muted', 'No history indexed. Use --history; source endpoint changes remain in Map.'),
        );
        return;
    }
    const events = history.events;
    historyControls.append(
        el('span', 'small', `${selectedEvents(history, state).length}/${events.length} first-parent commits`),
    );
    const items: [string, string][] = events.map((event, i) => [
        String(i),
        `${i + 1}. ${event.committedAt.slice(0, 10)} ${event.subject.slice(0, 38)}`,
    ]);
    const from = choose(items, String(state.historyFrom), 'Activity range start');
    from.onchange = () => {
        const current = getState();
        current.historyFrom = Number(from.value);
        current.historyTo = Math.max(current.historyFrom, current.historyTo);
        save();
        updateQueries();
        renderHistoryControls(options);
    };
    const to = choose(items, String(state.historyTo), 'Activity range end');
    to.onchange = () => {
        const current = getState();
        current.historyTo = Number(to.value);
        current.historyFrom = Math.min(current.historyFrom, current.historyTo);
        save();
        updateQueries();
        renderHistoryControls(options);
    };
    from.title = 'Activity starts here. Net comparison endpoints do not change.';
    to.title = 'Activity ends here. Net comparison endpoints do not change.';
    const metric = choose(
        [
            ['changesets', 'Heat: commits'],
            ['lines', 'Heat: line churn'],
            ['relationships', 'Heat: relationship changes'],
        ],
        state.activity,
        'Activity measure',
    );
    metric.onchange = () => {
        getState().activity = metric.value as typeof state.activity;
        save();
        updateQueries();
    };
    historyControls.append(from, to, metric);
    const label = el('label', 'small'),
        broad = el('input');
    broad.type = 'checkbox';
    broad.checked = state.includeBroad;
    broad.setAttribute('aria-label', 'Include broad commits');
    broad.onchange = () => {
        getState().includeBroad = broad.checked;
        save();
        updateQueries();
        renderHistoryControls(options);
    };
    label.append(broad, document.createTextNode(`Include broad commits (≥${history.broadThreshold} files)`));
    historyControls.append(label);
    if (!history.structuralComplete)
        historyControls.append(
            el('span', 'warning small', 'File activity only; intermediate relationships not indexed.'),
        );
}

function renderHistory(options: WorkspaceHistoryOptions, node?: HierarchyNode): void {
    const { detail, index, data, getState, save, selectEntity } = options;
    const state = getState();
    const history = index.history;
    if (!history) {
        detail.append(
            el(
                'p',
                'muted',
                'History not indexed for this report. Generate with --history to distinguish activity from net changes.',
            ),
        );
        return;
    }
    const events = selectedEvents(history, state),
        paths = node ? selectedPaths(index, node.id) : new Set(index.byPath.keys());
    const summary = activityForPaths(events, paths);
    detail.append(
        el('div', 'ws-history-summary', `${summary.events} commits · +${summary.added} −${summary.removed} lines`),
    );
    if (node?.node && node.kind !== 'file')
        detail.append(el('small', 'muted', 'Activity for the containing file, not an inferred function-edit count.'));
    if (node && events.length) {
        const list = coChangeList(
            index,
            events,
            paths,
            {
                capture: data.title,
                graph: data.review.head.revision ?? 'unknown',
                window: {
                    first: history.events[state.historyFrom]!.id,
                    last: history.events[state.historyTo]!.id,
                    commits: events.length,
                    broadIncluded: state.includeBroad,
                },
                selection: node.path || node.name,
                cutoff: state.historyCutoff ?? DEFAULT_CHANCE_CUTOFF,
            },
            (cutoff) => {
                getState().historyCutoff = cutoff;
                save();
            },
            selectEntity,
        );
        if (list) detail.append(list);
    }
    const churn = intervalChurn(events).filter(
        (relation) => paths.has(relation.relation.source.file) || paths.has(relation.relation.target.file),
    );
    renderChurn(detail, churn, events);
    const matched = events.filter((event) => event.files.some((file) => paths.has(file.path)));
    renderHistoryEvents(detail, matched, index, selectEntity);
}

// @topic viewer-dom-inspection
export function createWorkspaceHistory(options: WorkspaceHistoryOptions) {
    return {
        renderHistoryControls: () => renderHistoryControls(options),
        renderHistory: (node?: HierarchyNode) => renderHistory(options, node),
    };
}

type WorkspaceTimelineOptions = {
    getState: () => WorkspaceState;
    setState: (state: WorkspaceState) => void;
    save: () => void;
    rebuild: (anchor?: string, revealId?: string) => void;
    updateQueries: () => void;
    renderTrail: () => void;
    reveal: (id: string) => void;
    search: HTMLInputElement;
    family: HTMLSelectElement;
    measure: HTMLSelectElement;
    back: HTMLButtonElement;
    forward: HTMLButtonElement;
};

// @topic viewer-dom-inspection
export function createWorkspaceTimeline(initial: WorkspaceState, options: WorkspaceTimelineOptions) {
    const history: WorkspaceState[] = [structuredClone(initial)];
    let historyAt = 0;
    const updateHistoryButtons = () =>
        updateWorkspaceHistoryButtons(options.back, options.forward, historyAt, history.length);
    const commit = (next: WorkspaceState, structure = false, anchor?: string, revealId?: string) => {
        const current = options.getState();
        history[historyAt] = structuredClone(current);
        if (JSON.stringify(current.selected) !== JSON.stringify(next.selected)) {
            next.detailScroll = 0;
            next.matrixCamera = undefined;
        }
        options.setState(next);
        history.splice(historyAt + 1);
        history.push(structuredClone(next));
        historyAt++;
        if (history.length > 64) {
            history.shift();
            historyAt--;
        }
        options.save();
        if (structure) options.rebuild(anchor, revealId);
        else {
            options.updateQueries();
            options.renderTrail();
            if (revealId) options.reveal(revealId);
        }
        updateHistoryButtons();
    };
    const undo = (offset: number) => {
        const at = historyAt + offset;
        if (at < 0 || at >= history.length) return;
        history[historyAt] = structuredClone(options.getState());
        historyAt = at;
        options.setState(structuredClone(history[at]!));
        options.save();
        options.search.value = options.getState().query;
        options.family.value = options.getState().filter.family;
        options.measure.value = options.getState().measure;
        options.rebuild();
        updateHistoryButtons();
    };
    return { commit, undo, updateHistoryButtons };
}
