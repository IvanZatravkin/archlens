// @feature workspace-review-viewer

import type { WorkspaceState } from '../workspace/model';
import { syncWorkspaceLayoutChoice, type WorkspaceFilterKey, type WorkspaceShell } from './workspace-controls';

// @topic viewer-dom-inspection
export type WorkspaceInputActions = {
    view: (value: WorkspaceState['view']) => void;
    search: () => void;
    family: (value: string) => void;
    measure: (value: string) => void;
    layout: (value: string) => void;
    filter: (key: WorkspaceFilterKey, checked: boolean) => void;
    undo: (offset: number) => void;
    locate: () => void;
};

// @topic viewer-dom-inspection
export type WorkspaceInputOptions = {
    getState: () => WorkspaceState;
    setState: (state: WorkspaceState) => void;
    save: () => void;
    renderSearch: () => void;
    updateView: () => void;
    layoutProjection: (state: WorkspaceState) => { key: string };
    allProjectionKey: () => string;
    rebuild: () => void;
    updateQueries: () => void;
    undo: (offset: number) => void;
    getProjection: () => { representatives: Map<string, string> };
    focus: (id: string) => void;
};

// @topic viewer-dom-inspection
export function createWorkspaceInputActions(
    shell: WorkspaceShell,
    options: WorkspaceInputOptions,
): WorkspaceInputActions {
    const {
        getState,
        setState,
        save,
        renderSearch,
        updateView,
        layoutProjection,
        allProjectionKey,
        rebuild,
        updateQueries,
        undo,
        getProjection,
        focus,
    } = options;
    return {
        view(value) {
            setState({ ...getState(), view: value });
            save();
            updateView();
        },
        search() {
            getState().query = shell.search.value;
            save();
            renderSearch();
        },
        family(value) {
            const state = getState();
            const crossesCrates = (state.filter.family === 'crates') !== (value === 'crates');
            state.filter.family = value as typeof state.filter.family;
            syncWorkspaceLayoutChoice(state, shell.layoutChoice);
            save();
            if (crossesCrates || layoutProjection(state).key !== allProjectionKey()) rebuild();
            else updateQueries();
        },
        measure(value) {
            getState().measure = value as WorkspaceState['measure'];
            save();
            updateQueries();
        },
        layout(value) {
            const state = getState();
            state.layout = value as typeof state.layout;
            state.camera = { x: 0, y: 0, scale: 1 };
            save();
            rebuild();
        },
        filter(key, checked) {
            getState().filter[key] = checked;
            save();
            updateQueries();
        },
        undo,
        locate() {
            const selected = getState().selected;
            if (selected?.kind === 'node') focus(getProjection().representatives.get(selected.id) ?? selected.id);
        },
    };
}
