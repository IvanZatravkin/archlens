// @feature workspace-review-viewer

import { Journal } from './journal';
import { element as el, button } from '../atlas-viewer/dom';
import type { InspectionTarget } from './inspection';
// @topic viewer-dom-inspection
export interface NavigationState {
    view: 'composition' | 'function' | 'files';
}
type Focusable = HTMLElement | SVGElement;
interface DomMemory {
    nodes: Node[];
    scroll: Array<{
        el: Element;
        top: number;
        left: number;
    }>;
    focus?: Focusable;
    x: number;
    y: number;
}
interface Workspace<S> {
    state: S;
    memory: DomMemory;
    label: string;
}
interface Peek {
    target: InspectionTarget;
    memory: DomMemory;
    title: string;
}
interface Place<S> {
    workspace: Workspace<S>;
    peek?: Peek;
}
interface Options<S extends NavigationState> {
    root: HTMLElement;
    read: () => S;
    write: (s: S) => void;
    render: () => void;
    title: (s: S) => string;
    renderInspection: (t: InspectionTarget) => HTMLElement;
    inspectionTitle: (t: InspectionTarget) => string;
    breadcrumbs: (state: S, target?: InspectionTarget) => HTMLElement;
    visitChanged: (id: number) => void;
    promote: (target: InspectionTarget, state: S) => S | undefined;
}
function capture(root: HTMLElement, previous?: DomMemory): DomMemory {
    const active = document.activeElement;
    return {
        nodes: [...root.childNodes],
        scroll: [root, ...root.querySelectorAll('*')]
            .filter((e) => e.scrollTop || e.scrollLeft)
            .map((e) => ({ el: e, top: e.scrollTop, left: e.scrollLeft })),
        focus: active && root.contains(active) ? (active as Focusable) : previous?.focus,
        x: window.scrollX,
        y: window.scrollY,
    };
}
function restore(root: HTMLElement, m: DomMemory, page = false) {
    root.replaceChildren(...m.nodes);
    root.scrollTop = 0;
    root.scrollLeft = 0;
    for (const s of m.scroll) {
        s.el.scrollTop = s.top;
        s.el.scrollLeft = s.left;
    }
    if (page) window.scrollTo({ left: m.x, top: m.y, behavior: 'instant' });
}
// @topic viewer-dom-inspection
/** Session-local navigation. No source, locations or telemetry leave the report. */
export class ReviewNavigation<S extends NavigationState> {
    readonly journal = new Journal<Place<S>>(48);
    private readonly tabs = new Map<S['view'], Workspace<S>>();
    private readonly session = Math.random().toString(36).slice(2);
    private native = true;
    private moving = false;
    private readonly pane = document.getElementById('inspection')!;
    private readonly paneBody = document.getElementById('inspection-body')!;
    private readonly background = document.getElementById('review-background')!;
    private readonly screen = window.matchMedia('(max-width: 900px)');
    private renderedWorkspace?: Workspace<S>;
    private renderedPeek?: Peek;
    constructor(private readonly o: Options<S>) {
        const state = o.read(),
            workspace = { state, memory: capture(o.root), label: o.title(state) };
        this.tabs.set(state.view, workspace);
        this.journal.push({ workspace }, workspace.label);
        this.renderedWorkspace = workspace;
        try {
            history.replaceState({ archlensNavigation: { session: this.session, id: this.journal.current.id } }, '');
            history.scrollRestoration = 'manual';
        } catch {
            this.native = false;
        }
        window.addEventListener('popstate', (e) => {
            const marker = e.state?.archlensNavigation;
            if (marker?.session !== this.session) return;
            this.remember();
            this.moving = false;
            if (this.journal.move(marker.id)) this.display(true);
            else {
                document.getElementById('navigation-status')!.textContent =
                    'This location is outside the last 48 retained navigation steps. Current evidence remains open.';
                this.native = false;
            }
        });
        document.getElementById('nav-back')!.onclick = () => this.back();
        document.getElementById('nav-forward')!.onclick = () => this.forward();
        document.getElementById('inspection-close')!.onclick = () => this.close();
        document.getElementById('inspection-back')!.onclick = () => this.back();
        document.getElementById('inspection-promote')!.onclick = () => this.promote();
        document.addEventListener('keydown', (e) => {
            if (e.defaultPrevented) return;
            if (e.key === 'Escape' && this.journal.current.value.peek) {
                e.preventDefault();
                this.close();
                return;
            }
            if (e.altKey && e.key === 'ArrowLeft' && this.journal.canBack) {
                e.preventDefault();
                this.back();
                return;
            }
            if (e.altKey && e.key === 'ArrowRight' && this.journal.canForward) {
                e.preventDefault();
                this.forward();
                return;
            }
            if (e.key === 'Tab' && this.screen.matches && this.journal.current.value.peek) {
                const focus = [
                    ...this.pane.querySelectorAll<HTMLElement>(
                        'button:not(:disabled),input,select,summary,[tabindex="0"]',
                    ),
                ].filter((n) => !n.closest('[hidden]') && n.getClientRects().length > 0);
                const first = focus[0],
                    last = focus.at(-1);
                if (
                    e.shiftKey &&
                    (document.activeElement === first || !focus.includes(document.activeElement as HTMLElement))
                ) {
                    e.preventDefault();
                    last?.focus({ preventScroll: true });
                } else if (
                    !e.shiftKey &&
                    (document.activeElement === last || !this.pane.contains(document.activeElement))
                ) {
                    e.preventDefault();
                    first?.focus({ preventScroll: true });
                }
            }
        });
        this.screen.addEventListener('change', () => {
            this.modality();
            if (this.screen.matches && this.journal.current.value.peek && !this.pane.contains(document.activeElement))
                document.getElementById('inspection-title')!.focus({ preventScroll: true });
        });
        this.refresh();
    }
    private remember() {
        const place = this.journal.current.value;
        place.workspace.state = this.o.read();
        place.workspace.label = this.o.title(place.workspace.state);
        place.workspace.memory = capture(this.o.root, place.workspace.memory);
        if (place.peek) place.peek.memory = capture(this.paneBody, place.peek.memory);
    }
    private push(place: Place<S>, label: string) {
        const entry = this.journal.push(place, label);
        if (this.native)
            try {
                history.pushState({ archlensNavigation: { session: this.session, id: entry.id } }, '');
            } catch {
                this.native = false;
            }
        this.display(false);
    }
    inspect(target: InspectionTarget) {
        if (this.moving) return;
        this.remember();
        const workspace = this.journal.current.value.workspace;
        const body = this.o.renderInspection(target);
        const memory: DomMemory = {
            nodes: [body],
            scroll: [],
            x: 0,
            y: 0,
        };
        this.push(
            { workspace, peek: { target, memory, title: this.o.inspectionTitle(target) } },
            this.o.inspectionTitle(target),
        );
    }
    navigate(state: S) {
        if (this.moving) return;
        this.remember();
        // Explicit new review target: a new workspace, not a hidden side effect of Inspect.
        this.o.write(state);
        this.o.render();
        const workspace = { state, memory: capture(this.o.root), label: this.o.title(state) };
        workspace.memory.x = 0;
        workspace.memory.y = 0;
        this.tabs.set(state.view, workspace);
        this.renderedWorkspace = workspace;
        this.push({ workspace }, workspace.label);
    }
    switchView(view: S['view']) {
        if (this.moving) return;
        const current = this.journal.current.value;
        if (current.workspace.state.view === view) {
            if (current.peek) this.close();
            return;
        }
        this.remember();
        const cached = this.tabs.get(view);
        if (cached) this.push({ workspace: cached }, cached.label);
        else this.navigate({ ...this.o.read(), view });
    }
    private display(restoring: boolean) {
        const place = this.journal.current.value;
        this.o.write(place.workspace.state);
        this.tabs.set(place.workspace.state.view, place.workspace);
        const mainChanged = this.renderedWorkspace !== place.workspace;
        if (mainChanged) restore(this.o.root, place.workspace.memory);
        this.renderedWorkspace = place.workspace;
        this.pane.hidden = !place.peek;
        if (place.peek) {
            if (this.renderedPeek !== place.peek) restore(this.paneBody, place.peek.memory);
            this.renderedPeek = place.peek;
            document.getElementById('inspection-title')!.textContent = place.peek.title;
            document.getElementById('inspection-anchor')!.textContent = 'Review stays on: ' + place.workspace.label;
        } else {
            this.renderedPeek = undefined;
            this.paneBody.replaceChildren();
        }
        this.modality();
        this.refresh();
        this.o.visitChanged(this.journal.current.id);
        // No graph layout or document scrolling when opening/following a temporary inspection.
        // Restoring a primary visit returns its recorded window and nested scroll offsets.
        if (mainChanged || !place.peek) {
            window.scrollTo({ left: place.workspace.memory.x, top: place.workspace.memory.y, behavior: 'instant' });
        }
        if (place.peek) {
            const focus = restoring ? place.peek.memory.focus : undefined;
            (focus?.isConnected ? focus : document.getElementById('inspection-title')!).focus({ preventScroll: true });
        } else if (restoring) {
            place.workspace.memory.focus?.focus({ preventScroll: true });
        }
    }
    private modality() {
        const open = !!this.journal.current.value.peek,
            modal = open && this.screen.matches;
        this.background.inert = modal;
        document.body.classList.toggle('inspection-modal', modal);
        this.pane.setAttribute('role', modal ? 'dialog' : 'complementary');
        if (modal) this.pane.setAttribute('aria-modal', 'true');
        else this.pane.removeAttribute('aria-modal');
    }
    private go(id: number) {
        if (this.moving) return;
        const distance = this.journal.distance(id);
        if (distance === undefined || !distance) return;
        this.remember();
        if (this.native) {
            this.moving = true;
            history.go(distance);
        } else if (this.journal.move(id)) this.display(true);
    }
    back() {
        const entry = this.journal.entries[this.journal.index - 1];
        if (entry) this.go(entry.id);
    }
    forward() {
        const entry = this.journal.entries[this.journal.index + 1];
        if (entry) this.go(entry.id);
    }
    close() {
        const place = this.journal.current.value;
        if (!place.peek) return;
        const origin = this.journal.entries
            .slice(0, this.journal.index)
            .reverse()
            .find((e) => e.value.workspace === place.workspace && !e.value.peek);
        if (origin) this.go(origin.id);
        else {
            this.remember();
            this.push({ workspace: place.workspace }, place.workspace.label);
        }
    }
    private promote() {
        const place = this.journal.current.value;
        if (!place.peek) return;
        const state = this.o.promote(place.peek.target, this.o.read());
        if (state) this.navigate(state);
    }
    refresh() {
        const place = this.journal.current.value;
        document.body.dataset.reviewView = place.workspace.state.view;
        document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => {
            b.classList.toggle('active', b.dataset.view === place.workspace.state.view);
            b.setAttribute('aria-current', b.dataset.view === place.workspace.state.view ? 'page' : 'false');
        });
        (document.getElementById('nav-back') as HTMLButtonElement).disabled = !this.journal.canBack;
        (document.getElementById('nav-forward') as HTMLButtonElement).disabled = !this.journal.canForward;
        document.getElementById('location')!.replaceChildren(this.o.breadcrumbs(this.o.read()));
        const trail = document.getElementById('inspection-trail')!;
        trail.replaceChildren();
        if (place.peek) {
            document
                .getElementById('inspection-location')!
                .replaceChildren(this.o.breadcrumbs(this.o.read(), place.peek.target));
            let start = this.journal.index;
            while (
                start > 0 &&
                this.journal.entries[start - 1]?.value.workspace === place.workspace &&
                this.journal.entries[start - 1]?.value.peek
            )
                start--;
            const entries = this.journal.entries.slice(start, this.journal.index + 1);
            for (const e of entries) {
                if (e.id === this.journal.current.id) trail.append(el('span', 'current', e.label));
                else trail.append(button(e.label, () => this.go(e.id), 'text-button'));
            }
            (document.getElementById('inspection-back') as HTMLButtonElement).disabled = !this.journal.canBack;
            document.getElementById('inspection-promote')!.hidden = !this.o.promote(place.peek.target, this.o.read());
        }
    }
    diagnostics() {
        return {
            historyEntries: this.journal.entries.length,
            historyIndex: this.journal.index,
            canBack: this.journal.canBack,
            canForward: this.journal.canForward,
            nativeHistory: this.native,
            inspection: this.journal.current.value.peek?.target ?? null,
            workspace: this.journal.current.value.workspace.label,
            modal: this.screen.matches && !!this.journal.current.value.peek,
        };
    }
    snapshot() {
        this.remember();
        return {
            state: structuredClone(this.o.read()),
            inspection: structuredClone(this.journal.current.value.peek?.target),
            inspectionScroll: this.paneBody.scrollTop,
        };
    }
}
