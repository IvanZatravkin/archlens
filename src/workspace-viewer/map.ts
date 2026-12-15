import { element as el, button } from '../atlas-viewer/dom';
import { LayoutService } from '../atlas-viewer/layout';
import type { LayoutResult } from '../atlas/model';
import type { RustGraphData } from '../rust/model';
import type {
    ActivitySummary,
    ProjectedNode,
    RelationshipBundle,
    WorkspaceProjection,
    WorkspaceState,
} from '../workspace/model';
import { workspaceElkInput } from '../workspace/projection';
import { placeWireLabel, springLayout } from '../workspace/spring';
import { bundleStatus, deltaText, metricValue } from './format';
const NS = 'http://www.w3.org/2000/svg';
export interface MapHandle {
    host: HTMLElement;
    update(state: WorkspaceState, filtered: WorkspaceProjection, activity: Map<string, ActivitySummary>): void;
    focus(id: string): void;
    focusPair(source: string, target: string): void;
    reveal(id: string): void;
    geometry(): Record<string, { x: number; y: number; width: number; height: number }>;
    dispose(): void;
}
export interface CrateFitTargets {
    frame?: string;
    boxes: string[];
}
export function manifestDirectory(manifest: string): string {
    const slash = manifest.lastIndexOf('/');
    return slash < 0 ? '' : manifest.slice(0, slash);
}
export function sharedDirectoryPrefix(directories: string[]): string {
    if (!directories.length) return '';
    const paths = directories.map((d) => d.split('/').filter(Boolean));
    const first = paths[0]!;
    const common: string[] = [];
    for (let i = 0; i < first.length && paths.every((path) => path[i] === first[i]); i++) common.push(first[i]!);
    return common.join('/');
}
/** Common member directory of the primary captured Cargo workspace. */
export function cargoCratesRoot(rust: RustGraphData | undefined): string | undefined {
    const side = rust?.head?.crates.length ? rust.head : rust?.base;
    if (!side?.crates.length) return undefined;
    const hasWorkspace = side.workspaces.some(({ manifest }) => {
        const root = manifestDirectory(manifest);
        return side.crates.every(({ manifest: crate }) => {
            const crateDir = manifestDirectory(crate);
            return crateDir === root || (root ? crateDir.startsWith(`${root}/`) : true);
        });
    });
    if (!hasWorkspace) return undefined;
    return sharedDirectoryPrefix(side.crates.map(({ manifest }) => manifestDirectory(manifest)));
}
export function hierarchyMap(
    projection: WorkspaceProjection,
    initial: WorkspaceState,
    layoutService: LayoutService,
    selectNode: (n: ProjectedNode) => void,
    selectBundle: (b: RelationshipBundle) => void,
    expand: (n: ProjectedNode) => void,
    saveCamera: (x: number, y: number, scale: number) => void,
    crateFit?: CrateFitTargets,
): MapHandle {
    let state = initial,
        filtered = projection,
        heat = new Map<string, ActivitySummary>();
    let layout: LayoutResult | undefined,
        disposed = false,
        pendingReveal: string | undefined,
        scale = 1,
        layoutAnnounced = false,
        fitPending = initial.filter.family === 'crates';
    const host = el('div', 'ws-map-scroll project-stage');
    host.setAttribute('tabindex', '0');
    host.setAttribute('aria-label', 'Hierarchical dependency map');
    const scene = el('div', 'ws-scene');
    host.append(scene);
    const background = el('div', 'ws-frames'),
        cards = el('div', 'ws-cards');
    const svg = document.createElementNS(NS, 'svg');
    svg.classList.add('ws-wires');
    scene.append(background, svg, cards);
    const nodes = new Map(projection.nodes.map((n) => [n.id, n])),
        nodeEls = new Map<string, HTMLElement>();
    const hits = new Map<string, SVGPathElement>();
    const wires = new Map<string, SVGPathElement>(),
        linkLabels = new Map<string, HTMLElement>(),
        linkRoutes = new Map<string, { x: number; y: number }[]>();
    const mobile = matchMedia('(max-width: 760px)').matches;
    // Crate links join crate folders under a manifest parent; the flat cluster layout would drop that parent frame.
    const clustered = initial.layout !== 'hierarchy' && initial.filter.family !== 'crates';
    let measuredWidth = 0;
    // Connections whose label has no clear spot in the scene stay keyboard-reachable here, outside the cards.
    const unplacedList = el('nav', 'ws-unplaced');
    unplacedList.hidden = true;
    unplacedList.setAttribute('aria-label', 'Connections without a label');
    host.append(unplacedList);
    const loading = el('div', 'ws-loading', 'Routing visible relationships…');
    host.append(loading);
    function fitCrates(): boolean {
        if (!fitPending) return true;
        const targets = crateFit?.frame && layout?.nodes[crateFit.frame] ? [crateFit.frame] : (crateFit?.boxes ?? []);
        const rects = targets.flatMap((id) => {
            const rect = layout?.nodes[id];
            return rect ? [rect] : [];
        });
        if (!rects.length) {
            fitPending = false;
            return true;
        }
        if (!host.clientWidth || !host.clientHeight) return false;
        const bounds = rects.reduce(
            (box, rect) => {
                box.x = Math.min(box.x, rect.x);
                box.y = Math.min(box.y, rect.y);
                box.right = Math.max(box.right, rect.x + rect.width);
                box.bottom = Math.max(box.bottom, rect.y + rect.height);
                return box;
            },
            { x: Infinity, y: Infinity, right: -Infinity, bottom: -Infinity },
        );
        const r = { x: bounds.x, y: bounds.y, width: bounds.right - bounds.x, height: bounds.bottom - bounds.y };
        scale = Math.min(
            1,
            Math.max(1, host.clientWidth - 48) / Math.max(1, r.width),
            Math.max(1, host.clientHeight - 48) / Math.max(1, r.height),
        );
        scene.style.zoom = String(scale);
        host.scrollLeft = Math.max(0, (r.x + r.width / 2) * scale - host.clientWidth / 2);
        host.scrollTop = Math.max(0, (r.y + r.height / 2) * scale - host.clientHeight / 2);
        saveCamera(host.scrollLeft, host.scrollTop, scale);
        fitPending = false;
        return true;
    }
    function announceLayout() {
        if (layoutAnnounced || !layout || !fitCrates()) return;
        layoutAnnounced = true;
        host.dispatchEvent(new Event('workspace-layout'));
    }
    function nodeCard(n: ProjectedNode, frame: boolean) {
        const card = el('div', frame ? 'ws-frame' : 'ws-node');
        card.dataset.entity = n.entityId ?? n.id;
        card.dataset.projectModule = n.path;
        card.dataset.visualNode = n.id;
        card.classList.add(n.status);
        if (n.kind === 'remainder') card.classList.add('remainder');
        const head = el('div', 'ws-node-heading');
        const name = button(n.label, () => selectNode(n), 'ws-node-name');
        name.title = n.path || n.label;
        head.append(name);
        if (n.expanded || n.hiddenChildren || n.kind === 'remainder') {
            const b = button(n.expanded ? '−' : '+', () => expand(n), 'ws-expand');
            b.setAttribute('aria-label', (n.expanded ? 'Collapse ' : 'Expand ') + n.label);
            head.append(b);
        }
        card.append(head);
        if (clustered && !frame) {
            const context = n.path.includes('/')
                ? n.path.slice(0, n.path.lastIndexOf('/'))
                : n.kind === 'external-group'
                  ? 'declared / built-in'
                  : n.kind === 'unresolved-group'
                    ? 'input coverage'
                    : n.kind === 'remainder'
                      ? 'collapsed remainder'
                      : n.kind;
            const owner = el('div', 'ws-cluster-path', context);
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
        card.onmouseenter = () => mute(n.id);
        card.onmouseleave = () => mute();
        card.addEventListener('focusin', () => mute(n.id));
        card.addEventListener('focusout', () => mute());
        nodeEls.set(n.id, card);
        return card;
    }
    function mute(id?: string) {
        const connected = new Set(
            id
                ? [
                      id,
                      ...filtered.bundles
                          .filter((b) => b.source === id || b.target === id)
                          .flatMap((b) => [b.source, b.target]),
                  ]
                : [],
        );
        if (id) {
            let p = nodes.get(id)?.parent;
            while (p) {
                connected.add(p);
                p = nodes.get(p)?.parent;
            }
        }
        for (const [key, card] of nodeEls)
            card.classList.toggle('ws-muted', !!id && !connected.has(key) && !nodes.get(key)?.expanded);
        for (const b of filtered.bundles)
            wires.get(b.id)?.classList.toggle('ws-muted', !!id && b.source !== id && b.target !== id);
    }
    function paint(g: LayoutResult) {
        if (disposed) return;
        layout = g;
        background.replaceChildren();
        cards.replaceChildren();
        svg.replaceChildren();
        nodeEls.clear();
        wires.clear();
        linkLabels.clear();
        linkRoutes.clear();
        hits.clear();
        scene.style.width = `${g.width}px`;
        scene.style.height = `${g.height}px`;
        svg.setAttribute('viewBox', `0 0 ${g.width} ${g.height}`);
        svg.setAttribute('width', String(g.width));
        svg.setAttribute('height', String(g.height));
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
        svg.append(defs);
        for (const n of projection.nodes) {
            const r = g.nodes[n.id];
            if (!r) continue;
            const card = nodeCard(n, clustered ? false : n.expanded);
            Object.assign(card.style, {
                left: `${r.x}px`,
                top: `${r.y}px`,
                width: `${r.width}px`,
                height: `${r.height}px`,
            });
            (!clustered && n.expanded ? background : cards).append(card);
        }
        projection.bundles.forEach((b, i) => {
            const points = g.edges['ws-edge-' + i];
            if (!points?.length) return;
            const d = points.map((q, j) => `${j ? 'L' : 'M'}${q.x},${q.y}`).join(' ');
            const hit = document.createElementNS(NS, 'path');
            hit.setAttribute('d', d);
            hit.setAttribute('class', 'ws-wire-hit');
            hit.dataset.bundle = b.id;
            hit.onclick = () => selectBundle(filtered.bundles.find((x) => x.id === b.id) ?? b);
            svg.append(hit);
            hits.set(b.id, hit);
            const wire = document.createElementNS(NS, 'path');
            wire.setAttribute('d', d);
            wire.dataset.bundle = b.id;
            wire.dataset.source = b.source;
            wire.dataset.target = b.target;
            wire.setAttribute('class', 'ws-wire');
            svg.append(wire);
            wires.set(b.id, wire);
            // On phones, the relationship drawer replaces overlapping mid-rail labels.
            if (!mobile) {
                const label = button(
                    '',
                    () => selectBundle(filtered.bundles.find((x) => x.id === b.id) ?? b),
                    'ws-wire-label',
                );
                label.dataset.bundle = b.id;
                cards.append(label);
                linkLabels.set(b.id, label);
                linkRoutes.set(b.id, points);
            }
        });
        loading.remove();
        host.scrollLeft = state.camera.x;
        host.scrollTop = state.camera.y;
        host.dataset.ready = 'true';
        host.dataset.layout = clustered ? 'weighted-spring' : 'elk-compound';
        update(state, filtered, heat);
        announceLayout();
        if (pendingReveal) reveal(pendingReveal);
    }
    function update(s: WorkspaceState, p: WorkspaceProjection, activity: Map<string, ActivitySummary>) {
        state = s;
        filtered = p;
        heat = activity;
        const metric = (a: ActivitySummary) =>
            s.activity === 'changesets'
                ? a.events
                : s.activity === 'lines'
                  ? a.added + a.removed
                  : a.relationshipsAdded + a.relationshipsRemoved + a.relationshipsModified;
        const max = Math.max(1, ...[...activity.values()].map(metric));
        for (const n of projection.nodes) {
            const e = nodeEls.get(n.id);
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
        for (const b of projection.bundles) {
            const actual = visible.get(b.id),
                wire = wires.get(b.id),
                label = linkLabels.get(b.id);
            const inSelection = (id: string) => {
                if (s.selected?.kind !== 'node') return false;
                let cur: string | undefined = id;
                while (cur) {
                    const n = nodes.get(cur);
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
            const hit = hits.get(b.id);
            if (hit) hit.style.display = actual ? '' : 'none';
            const typeOnly = !!actual && Object.keys(actual.metrics.families).every((f) => f === 'types');
            if (wire) {
                const status = actual ? bundleStatus(actual) : 'unchanged';
                wire.setAttribute(
                    'class',
                    `ws-wire ${status}${selected ? ' selected' : ''}${!actual ? ' filtered' : ''}${mobile && !selected ? ' phone-quiet' : ''}${s.selected && !selected ? ' ws-context-muted' : ''}`,
                );
                // Local branch geometry is separate from dependency aggregation. Keep additions visible on retained bundles.
                wire.classList.toggle(
                    'ws-changed-bundle',
                    !!actual && actual.metrics.added + actual.metrics.removed + actual.metrics.modified > 0,
                );
                wire.setAttribute('marker-end', `url(#ws-arrow-${status})`);
                wire.style.strokeWidth = `${actual ? Math.min(mobile ? (selected ? 4.5 : 3) : 7, 1.1 + Math.log2(1 + metricValue(actual.metrics, s.measure)) * (mobile ? 0.36 : 0.7)) : 1}px`;
            }
            if (label) {
                label.hidden = !actual || (!!s.selected && !selected);
                label.className = `ws-wire-label ${actual ? bundleStatus(actual) : ''}${selected ? ' selected' : ''}`;
                label.dataset.text = actual
                    ? `${metricValue(actual.metrics, s.measure)} · ${deltaText(actual.metrics)}${typeOnly ? ' · type only' : ''}${actual.metrics.devOnly ? ' · dev only' : ''}`
                    : '';
                label.textContent = label.dataset.text;
                label.title = actual
                    ? `${nodes.get(b.source)!.label} → ${nodes.get(b.target)!.label}: ${actual.edgeIds.length} relationships`
                    : '';
            }
        }
        placeLabels();
    }
    /** Labels change width with the measure, so they are placed after their text, clear of every card. */
    function placeLabels() {
        if (!layout) return;
        const placed = projection.nodes
            .filter((n) => clustered || !n.expanded)
            .map((n) => layout!.nodes[n.id])
            .filter((r): r is NonNullable<typeof r> => !!r);
        for (const [id, label] of linkLabels) {
            // An undisplayed map measures 0; keep the last placement until it can be measured.
            if (label.hidden) continue;
            const text = label.dataset.text!;
            label.textContent = text;
            label.classList.remove('ws-wire-marker', 'ws-wire-unplaced');
            label.removeAttribute('aria-label');
            if (!label.offsetWidth) continue;
            const route = linkRoutes.get(id)!;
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
        const unplaced = [...linkLabels].filter(([, l]) => !l.hidden && l.classList.contains('ws-wire-unplaced'));
        unplacedList.hidden = !unplaced.length;
        unplacedList.replaceChildren(
            el('span', 'ws-unplaced-title', `Connections without a label (${unplaced.length})`),
            ...unplaced.map(([id, l]) => {
                const entry = button(
                    `${l.title} · ${l.dataset.text}`,
                    () => selectBundle(filtered.bundles.find((x) => x.id === id)!),
                    'ws-unplaced-entry',
                );
                entry.dataset.bundle = id;
                return entry;
            }),
        );
    }
    function bounds(id: string): { x: number; y: number; width: number; height: number } | undefined {
        if (layout?.nodes[id]) {
            const r = layout.nodes[id];
            return { x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale };
        }
        const descendants = (child: string): string[] => [
            child,
            ...(nodes.get(child)?.children ?? []).flatMap(descendants),
        ];
        const rs = descendants(id)
            .map((x) => layout?.nodes[x])
            .filter((x): x is NonNullable<typeof x> => !!x);
        if (!rs.length) return undefined;
        const x = Math.min(...rs.map((r) => r.x)),
            y = Math.min(...rs.map((r) => r.y));
        return {
            x: x * scale,
            y: y * scale,
            width: (Math.max(...rs.map((r) => r.x + r.width)) - x) * scale,
            height: (Math.max(...rs.map((r) => r.y + r.height)) - y) * scale,
        };
    }
    function reveal(id: string) {
        const r = bounds(id);
        if (!r || !host.clientWidth || !host.clientHeight) {
            pendingReveal = id;
            return;
        }
        pendingReveal = undefined;
        // Bring the selected card/header into view, not the whole enclosing module.
        const w = Math.min(r.width, Math.max(100, host.clientWidth - 48)),
            h = Math.min(r.height, 100);
        let x = host.scrollLeft,
            y = host.scrollTop;
        if (r.x < x + 8 || r.x + w > x + host.clientWidth - 8) x = Math.max(0, r.x - 24);
        if (r.y < y + 8 || r.y + h > y + host.clientHeight - 8) y = Math.max(0, r.y - 48);
        host.scrollTo({ left: x, top: y, behavior: 'instant' });
        saveCamera(host.scrollLeft, host.scrollTop, state.camera.scale);
    }
    const cluster = () => {
        if (!host.clientWidth) return;
        measuredWidth = host.clientWidth;
        // Phones show no wire labels, so only wider maps reserve room for them between linked cards.
        paint(springLayout(projection, measuredWidth, mobile ? {} : { labelRoom: { x: 100, y: 30 } }));
    };
    const resize = new ResizeObserver(() => {
        if (clustered && host.isConnected && host.clientWidth && Math.abs(host.clientWidth - measuredWidth) > 20)
            cluster();
        else {
            announceLayout();
            if (pendingReveal) reveal(pendingReveal);
        }
    });
    resize.observe(host);
    if (clustered) {
        requestAnimationFrame(cluster);
    } else
        void layoutService
            .runInput(projection.key, workspaceElkInput(projection))
            .then(paint)
            .catch((error) => {
                if (disposed || String(error).includes('superseded')) return;
                loading.textContent = `ELK layout unavailable: ${String(error)}. The matrix and complete relationship list remain usable.`;
                host.dataset.ready = 'error';
            });
    host.onscroll = () => {
        if (layout) saveCamera(host.scrollLeft, host.scrollTop, state.camera.scale);
    };
    return {
        host,
        update,
        reveal,
        focusPair(source, target) {
            const a = bounds(source),
                b = bounds(target);
            if (!a || !b) return;
            const left = Math.min(a.x, b.x),
                top = Math.min(a.y, b.y),
                right = Math.max(a.x + a.width, b.x + b.width);
            // Keep native text size. Pair evidence is also pinned in the drawer when a pair exceeds the viewport.
            host.scrollTo({
                left: Math.max(0, (left + right - host.clientWidth) / 2),
                top: Math.max(0, top - 18),
                behavior: 'instant',
            });
        },
        focus(id) {
            const r = bounds(id);
            if (!r) return;
            host.scrollTo({
                left: Math.max(0, r.x - 24),
                top: Math.max(0, r.y - 24),
                behavior: 'instant',
            });
        },
        geometry: () =>
            Object.fromEntries(
                Object.entries(layout?.nodes ?? {}).map(([id, r]) => [
                    id,
                    { x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale },
                ]),
            ),
        dispose() {
            disposed = true;
            resize.disconnect();
        },
    };
}
