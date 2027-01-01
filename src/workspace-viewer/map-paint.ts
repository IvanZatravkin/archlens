// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { LayoutResult } from '../atlas/model';
import type {
    ActivitySummary,
    ProjectedNode,
    RelationshipBundle,
    WorkspaceProjection,
    WorkspaceState,
} from '../workspace/model';
import { placeWireLabel } from '../workspace/spring';
import { bundleStatus, deltaText, metricValue } from './format';

const NS = 'http://www.w3.org/2000/svg';

interface MapPaintContext {
    projection: WorkspaceProjection;
    current: {
        state: WorkspaceState;
        filtered: WorkspaceProjection;
        heat: Map<string, ActivitySummary>;
        layout: LayoutResult | undefined;
        disposed: boolean;
    };
    clustered: boolean;
    mobile: boolean;
    host: HTMLElement;
    scene: HTMLElement;
    background: HTMLElement;
    cards: HTMLElement;
    svg: SVGSVGElement;
    loading: HTMLElement;
    unplacedList: HTMLElement;
    nodes: Map<string, ProjectedNode>;
    selectNode: (n: ProjectedNode) => void;
    selectBundle: (b: RelationshipBundle) => void;
    expand: (n: ProjectedNode) => void;
    announceLayout: () => void;
    pendingReveal: string | undefined;
    reveal: (id: string) => void;
}

// @topic svg-diagram-drawing
export function createMapPainter(context: MapPaintContext) {
    return new MapPainter(context);
}

class MapPainter {
    private readonly nodeEls = new Map<string, HTMLElement>();
    private readonly hits = new Map<string, SVGPathElement>();
    private readonly wires = new Map<string, SVGPathElement>();
    private readonly linkLabels = new Map<string, HTMLElement>();
    private readonly linkRoutes = new Map<string, { x: number; y: number }[]>();

    constructor(private readonly context: MapPaintContext) {}

    paint = (g: LayoutResult) => {
        const context = this.context;
        if (context.current.disposed) return;
        context.current.layout = g;
        context.background.replaceChildren();
        context.cards.replaceChildren();
        context.svg.replaceChildren();
        this.nodeEls.clear();
        this.wires.clear();
        this.linkLabels.clear();
        this.linkRoutes.clear();
        this.hits.clear();
        context.scene.style.width = `${g.width}px`;
        context.scene.style.height = `${g.height}px`;
        context.svg.setAttribute('viewBox', `0 0 ${g.width} ${g.height}`);
        context.svg.setAttribute('width', String(g.width));
        context.svg.setAttribute('height', String(g.height));
        const defs = document.createElementNS(NS, 'defs');
        for (const kind of ['unchanged', 'added', 'removed']) {
            const marker = document.createElementNS(NS, 'marker');
            marker.id = 'ws-arrow-' + kind;
            marker.setAttribute('markerWidth', '7');
            marker.setAttribute('markerHeight', '7');
            marker.setAttribute('refX', '6');
            marker.setAttribute('refY', '3.5');
            marker.setAttribute('orient', 'auto');
            marker.setAttribute('markerUnits', 'userSpaceOnUse');
            const tip = document.createElementNS(NS, 'path');
            tip.setAttribute('d', 'M0,0 L7,3.5 L0,7');
            tip.setAttribute('class', 'ws-arrow ' + kind);
            marker.append(tip);
            defs.append(marker);
        }
        context.svg.append(defs);
        for (const n of context.projection.nodes) {
            const r = g.nodes[n.id];
            if (!r) continue;
            const card = this.nodeCard(n, context.clustered ? false : n.expanded);
            Object.assign(card.style, {
                left: `${r.x}px`,
                top: `${r.y}px`,
                width: `${r.width}px`,
                height: `${r.height}px`,
            });
            (!context.clustered && n.expanded ? context.background : context.cards).append(card);
        }
        context.projection.bundles.forEach((b, i) => {
            const points = g.edges['ws-edge-' + i];
            if (!points?.length) return;
            const d = points.map((q, j) => `${j ? 'L' : 'M'}${q.x},${q.y}`).join(' ');
            const hit = document.createElementNS(NS, 'path');
            hit.setAttribute('d', d);
            hit.setAttribute('class', 'ws-wire-hit');
            hit.dataset.bundle = b.id;
            hit.onclick = () => context.selectBundle(context.current.filtered.bundles.find((x) => x.id === b.id) ?? b);
            context.svg.append(hit);
            this.hits.set(b.id, hit);
            const wire = document.createElementNS(NS, 'path');
            wire.setAttribute('d', d);
            wire.dataset.bundle = b.id;
            wire.dataset.source = b.source;
            wire.dataset.target = b.target;
            wire.setAttribute('class', 'ws-wire');
            context.svg.append(wire);
            this.wires.set(b.id, wire);
            // On phones, the relationship drawer replaces overlapping mid-rail labels.
            if (!context.mobile) {
                const label = button(
                    '',
                    () => context.selectBundle(context.current.filtered.bundles.find((x) => x.id === b.id) ?? b),
                    'ws-wire-label',
                );
                label.dataset.bundle = b.id;
                context.cards.append(label);
                this.linkLabels.set(b.id, label);
                this.linkRoutes.set(b.id, points);
            }
        });
        context.loading.remove();
        context.host.scrollLeft = context.current.state.camera.x;
        context.host.scrollTop = context.current.state.camera.y;
        context.host.dataset.ready = 'true';
        context.host.dataset.layout = context.clustered ? 'weighted-spring' : 'elk-compound';
        this.update(context.current.state, context.current.filtered, context.current.heat);
        context.announceLayout();
        if (context.pendingReveal) context.reveal(context.pendingReveal);
    };

    update = (s: WorkspaceState, p: WorkspaceProjection, activity: Map<string, ActivitySummary>) => {
        const context = this.context;
        context.current.state = s;
        context.current.filtered = p;
        context.current.heat = activity;
        const metric = (a: ActivitySummary) =>
            s.activity === 'changesets'
                ? a.events
                : s.activity === 'lines'
                  ? a.added + a.removed
                  : a.relationshipsAdded + a.relationshipsRemoved + a.relationshipsModified;
        const max = Math.max(1, ...[...activity.values()].map(metric));
        for (const n of context.projection.nodes) {
            const e = this.nodeEls.get(n.id);
            if (!e) continue;
            const selected =
                (s.selected?.kind === 'node' && (s.selected.id === n.entityId || s.selected.id === n.id)) ||
                (s.selected?.kind === 'bundle' && (s.selected.source === n.id || s.selected.target === n.id));
            const internal = e.querySelector<HTMLElement>('.ws-internal');
            if (internal) {
                const count = p.internal.find((b) => b.source === n.id)?.edgeIds.length ?? 0;
                internal.textContent = count ? `${count} internal` : '';
            }
            e.classList.toggle('selected', !!selected);
            e.classList.toggle('activity-mode', s.view === 'activity');
            const h = activity.get(n.id),
                value = h ? metric(h) : 0;
            const share = Math.log1p(value) / Math.log1p(max);
            e.dataset.heat = share < 1 / 3 ? 'low' : share < 2 / 3 ? 'mid' : 'high';
            const out = e.querySelector<HTMLElement>('.ws-node-activity')!;
            out.hidden = s.view !== 'activity';
            out.textContent = h
                ? `${h.events} commits · +${h.added} −${h.removed}${s.activity === 'relationships' ? ` · ${value} link changes` : ''}`
                : 'History not indexed';
        }
        const visible = new Map(p.bundles.map((b) => [b.id, b]));
        for (const b of context.projection.bundles) {
            const actual = visible.get(b.id),
                wire = this.wires.get(b.id),
                label = this.linkLabels.get(b.id);
            const inSelection = (id: string) => {
                if (s.selected?.kind !== 'node') return false;
                let cur: string | undefined = id;
                while (cur) {
                    const n = context.nodes.get(cur);
                    if (cur === s.selected.id || n?.entityId === s.selected.id) return true;
                    cur = n?.parent;
                }
                return false;
            };
            const selected =
                s.selected?.kind === 'bundle'
                    ? b.edgeIds.some((id) => s.selected?.kind === 'bundle' && s.selected.edgeIds?.includes(id)) ||
                      (s.selected.source === b.source && s.selected.target === b.target)
                    : inSelection(b.source) || inSelection(b.target);
            const hit = this.hits.get(b.id);
            if (hit) hit.style.display = actual ? '' : 'none';
            const typeOnly = !!actual && Object.keys(actual.metrics.families).every((f) => f === 'types');
            if (wire) {
                const status = actual ? bundleStatus(actual) : 'unchanged';
                wire.setAttribute(
                    'class',
                    `ws-wire ${status}${selected ? ' selected' : ''}${!actual ? ' filtered' : ''}${context.mobile && !selected ? ' phone-quiet' : ''}${s.selected && !selected ? ' ws-context-muted' : ''}`,
                );
                // Local branch geometry is separate from dependency aggregation. Keep additions visible on retained bundles.
                wire.classList.toggle(
                    'ws-changed-bundle',
                    !!actual && actual.metrics.added + actual.metrics.removed + actual.metrics.modified > 0,
                );
                wire.setAttribute('marker-end', `url(#ws-arrow-${status})`);
                wire.style.strokeWidth = `${actual ? Math.min(context.mobile ? (selected ? 4.5 : 3) : 7, 1.1 + Math.log2(1 + metricValue(actual.metrics, s.measure)) * (context.mobile ? 0.36 : 0.7)) : 1}px`;
            }
            if (label) {
                label.hidden = !actual || (!!s.selected && !selected);
                label.className = `ws-wire-label ${actual ? bundleStatus(actual) : ''}${selected ? ' selected' : ''}`;
                label.dataset.text = actual
                    ? `${metricValue(actual.metrics, s.measure)} · ${deltaText(actual.metrics)}${typeOnly ? ' · type only' : ''}${actual.metrics.devOnly ? ' · dev only' : ''}`
                    : '';
                label.textContent = label.dataset.text;
                label.title = actual
                    ? `${context.nodes.get(b.source)!.label} → ${context.nodes.get(b.target)!.label}: ${actual.edgeIds.length} relationships`
                    : '';
            }
        }
        this.placeLabels();
    };

    private mute(id?: string) {
        const context = this.context;
        const connected = new Set(
            id
                ? [
                      id,
                      ...context.current.filtered.bundles
                          .filter((b) => b.source === id || b.target === id)
                          .flatMap((b) => [b.source, b.target]),
                  ]
                : [],
        );
        if (id) {
            let p = context.nodes.get(id)?.parent;
            while (p) {
                connected.add(p);
                p = context.nodes.get(p)?.parent;
            }
        }
        for (const [key, card] of this.nodeEls)
            card.classList.toggle('ws-muted', !!id && !connected.has(key) && !context.nodes.get(key)?.expanded);
        for (const b of context.current.filtered.bundles)
            this.wires.get(b.id)?.classList.toggle('ws-muted', !!id && b.source !== id && b.target !== id);
    }

    private nodeCard(n: ProjectedNode, frame: boolean) {
        const context = this.context;
        const card = el('div', frame ? 'ws-frame' : 'ws-node');
        card.dataset.entity = n.entityId ?? n.id;
        card.dataset.projectModule = n.path;
        card.dataset.visualNode = n.id;
        card.classList.add(n.status);
        if (n.kind === 'remainder') card.classList.add('remainder');
        const head = el('div', 'ws-node-heading');
        const name = button(n.label, () => context.selectNode(n), 'ws-node-name');
        name.title = n.path || n.label;
        head.append(name);
        if (n.expanded || n.hiddenChildren || n.kind === 'remainder') {
            const b = button(n.expanded ? '−' : '+', () => context.expand(n), 'ws-expand');
            b.setAttribute('aria-label', (n.expanded ? 'Collapse ' : 'Expand ') + n.label);
            head.append(b);
        }
        card.append(head);
        if (context.clustered && !frame) {
            const ownerContext = n.path.includes('/')
                ? n.path.slice(0, n.path.lastIndexOf('/'))
                : n.kind === 'external-group'
                  ? 'declared / built-in'
                  : n.kind === 'unresolved-group'
                    ? 'input coverage'
                    : n.kind === 'remainder'
                      ? 'collapsed remainder'
                      : n.kind;
            const owner = el('div', 'ws-cluster-path', ownerContext);
            owner.title = n.path;
            card.append(owner);
        }
        const stats = el('div', 'ws-node-stats');
        stats.append(
            el(
                'span',
                '',
                n.kind === 'remainder'
                    ? `${n.hiddenChildren} grouped`
                    : n.files
                      ? `${n.files} file${n.files === 1 ? '' : 's'}`
                      : n.kind === 'external-group' || n.kind === 'unresolved-group'
                        ? `${n.hiddenChildren} targets`
                        : n.kind,
            ),
        );
        if (n.changedFiles || n.changedDeclarations)
            stats.append(el('span', 'ws-change-count', `${n.changedFiles || n.changedDeclarations} changed`));
        if (!frame) card.append(stats);
        const activity = el('div', 'ws-node-activity');
        activity.hidden = true;
        card.append(activity);
        if (!frame) card.append(el('span', 'ws-internal', n.internal ? `${n.internal} internal` : ''));
        card.onmouseenter = () => this.mute(n.id);
        card.onmouseleave = () => this.mute();
        card.addEventListener('focusin', () => this.mute(n.id));
        card.addEventListener('focusout', () => this.mute());
        this.nodeEls.set(n.id, card);
        return card;
    }

    /** Labels change width with the measure, so they are placed after their text, clear of every card. */
    private placeLabels() {
        const context = this.context;
        const layout = context.current.layout;
        if (!layout) return;
        const placed = context.projection.nodes
            .filter((n) => context.clustered || !n.expanded)
            .map((n) => layout.nodes[n.id])
            .filter((r): r is NonNullable<typeof r> => !!r);
        for (const [id, label] of this.linkLabels) {
            // An undisplayed map measures 0; keep the last placement until it can be measured.
            if (label.hidden) continue;
            const text = label.dataset.text!;
            label.textContent = text;
            label.classList.remove('ws-wire-marker', 'ws-wire-unplaced');
            label.removeAttribute('aria-label');
            if (!label.offsetWidth) continue;
            const route = this.linkRoutes.get(id)!;
            let r = placeWireLabel(route, label.offsetWidth, label.offsetHeight, placed, layout.width);
            if (!r) {
                // No clear spot for the text: a marker keeps the label reachable (hover, focus, inspector) without covering a card.
                label.textContent = '•';
                label.setAttribute('aria-label', text);
                label.classList.add('ws-wire-marker');
                r = placeWireLabel(route, label.offsetWidth, label.offsetHeight, placed, layout.width);
            }
            if (!r) {
                label.classList.add('ws-wire-unplaced');
                continue;
            }
            label.style.left = `${r.x + r.width / 2}px`;
            label.style.top = `${r.y + r.height / 2}px`;
            placed.push(r);
        }
        const unplaced = [...this.linkLabels].filter(([, l]) => !l.hidden && l.classList.contains('ws-wire-unplaced'));
        context.unplacedList.hidden = !unplaced.length;
        context.unplacedList.replaceChildren(
            el('span', 'ws-unplaced-title', `Connections without a label (${unplaced.length})`),
            ...unplaced.map(([id, l]) => {
                const entry = button(
                    `${l.title} · ${l.dataset.text}`,
                    () => context.selectBundle(context.current.filtered.bundles.find((x) => x.id === id)!),
                    'ws-unplaced-entry',
                );
                entry.dataset.bundle = id;
                return entry;
            }),
        );
    }
}
