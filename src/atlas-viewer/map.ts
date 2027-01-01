// @feature standalone-code-atlas

import { sites, isChanged } from '../atlas';
import type { Bundle, LayoutResult, Projection, Rect } from '../atlas/model';
import { AtlasState } from './state';
import { fitCamera, rectUnion } from './camera';
const NS = 'http://www.w3.org/2000/svg';
function svg(tag: string, attrs: Record<string, string | number> = {}, text?: string): SVGElement {
    const n = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) n.setAttribute(key, String(value));
    if (text !== undefined) n.textContent = text;
    return n;
}
const textMeasure = document.createElement('canvas').getContext('2d');
/** Fit labels before SVG emission; preserve the complete value in the native title. */
function fitText(text: string, width: number, size = 15, weight = 550): string {
    if (!textMeasure)
        return text.length > width / 9 ? text.slice(0, Math.max(1, Math.floor(width / 9) - 1)) + '…' : text;
    textMeasure.font = `${weight} ${size}px ${getComputedStyle(document.documentElement).fontFamily}`;
    if (textMeasure.measureText(text).width <= width) return text;
    const chars = Array.from(text);
    let lo = 0,
        hi = chars.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (textMeasure.measureText(chars.slice(0, mid).join('') + '…').width <= width) lo = mid;
        else hi = mid - 1;
    }
    return chars.slice(0, lo).join('') + '…';
}
interface MapActions {
    select(id: string): void;
    expand(id: string): void;
    more(id: string): void;
    bundle(bundle: Bundle): void;
}
// @topic svg-diagram-drawing
export class AtlasMap {
    private projection?: Projection;
    private layout?: LayoutResult;
    private scale = 1;
    private tx = 0;
    private ty = 0;
    private initialized = false;
    private cameraMode: 'all' | 'selection' | 'manual' = 'all';
    private pendingFit = false;
    private viewportSize = { width: 0, height: 0 };
    private resizeObserver: ResizeObserver;
    private resizeFrame = 0;
    private viewport = svg('g');
    constructor(
        private canvas: SVGSVGElement,
        private state: AtlasState,
        private actions: MapActions,
    ) {
        canvas.append(this.viewport);
        canvas.addEventListener(
            'wheel',
            (e) => {
                e.preventDefault();
                const bounds = canvas.getBoundingClientRect();
                this.zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - bounds.left, e.clientY - bounds.top);
            },
            { passive: false },
        );
        this.installPointerControls();
        this.resizeObserver = new ResizeObserver(() => {
            cancelAnimationFrame(this.resizeFrame);
            this.resizeFrame = requestAnimationFrame(() => this.resized());
        });
        this.resizeObserver.observe(canvas);
        canvas.addEventListener('keydown', (e) => {
            if (e.key === '+' || e.key === '=') {
                this.zoom(1.2);
                e.preventDefault();
            }
            if (e.key === '-') {
                this.zoom(1 / 1.2);
                e.preventDefault();
            }
            if (e.key === '0') {
                this.fit();
                e.preventDefault();
            }
        });
    }
    set(projection: Projection, layout: LayoutResult, anchor?: string) {
        if (anchor && this.layout?.nodes[anchor] && layout.nodes[anchor]) {
            const old = this.layout.nodes[anchor]!,
                next = layout.nodes[anchor]!;
            this.tx += (old.x - next.x) * this.scale;
            this.ty += (old.y - next.y) * this.scale;
        }
        this.projection = projection;
        this.layout = layout;
        this.draw();
        if (!this.initialized) this.initialized = this.fit();
    }
    private transform() {
        this.viewport.setAttribute('transform', `translate(${this.tx},${this.ty}) scale(${this.scale})`);
        document.getElementById('zoom-value')!.textContent = Math.round(this.scale * 100) + '%';
    }
    private zoomAt(factor: number, x: number, y: number) {
        this.cameraMode = 'manual';
        const next = Math.max(0.005, Math.min(2.8, this.scale * factor));
        this.tx = x - ((x - this.tx) * next) / this.scale;
        this.ty = y - ((y - this.ty) * next) / this.scale;
        this.scale = next;
        this.transform();
    }
    zoom(factor: number) {
        const b = this.canvas.getBoundingClientRect();
        this.zoomAt(factor, b.width / 2, b.height / 2);
    }
    fit(ids?: string[], mode: 'all' | 'selection' = 'all'): boolean {
        this.cameraMode = mode;
        if (!this.layout) {
            this.pendingFit = true;
            return false;
        }
        const b = this.canvas.getBoundingClientRect();
        const rects = ids?.map((id) => this.layout!.nodes[id]).filter((r): r is Rect => !!r);
        const bounds = rectUnion(rects ?? []) ?? { x: 0, y: 0, width: this.layout.width, height: this.layout.height };
        const next = fitCamera(bounds, b.width, b.height);
        // A hidden map has no usable viewport. Fit when ResizeObserver sees it shown.
        if (!next) {
            this.pendingFit = true;
            return false;
        }
        this.pendingFit = false;
        this.scale = next.scale;
        this.tx = next.tx;
        this.ty = next.ty;
        this.viewportSize = { width: b.width, height: b.height };
        this.transform();
        return true;
    }
    focusSelection() {
        this.cameraMode = 'selection';
        if (!this.state.selected && !this.state.selectedEdge) {
            this.fit();
            return;
        }
        const inspected = this.state.selectedEdge ? this.state.index.edges.get(this.state.selectedEdge) : undefined;
        const anchor = inspected?.source ?? this.state.selected!;
        const endpoints = inspected
            ? [inspected.source, inspected.target]
            : [
                  anchor,
                  ...(this.projection?.bundles
                      .filter((b) =>
                          b.memberIds.some((id) =>
                              this.state.index.accepts(this.state.index.edges.get(id)!, this.state.query()),
                          ),
                      )
                      .flatMap((b) => [b.source, b.target]) ?? []),
              ];
        const ids = [...new Set(endpoints)].filter((id) => !!this.layout?.nodes[id]);
        const bounds = rectUnion(ids.map((id) => this.layout!.nodes[id]!));
        const b = this.canvas.getBoundingClientRect();
        const fit = bounds && fitCamera(bounds, b.width, b.height);
        // Parent containers remain drawn, but fitting every ancestor can shrink a selected
        // function to a few pixels. Preserve readable focus and expose context via Fit all.
        this.fit(fit && fit.scale >= 0.8 ? ids : [anchor], 'selection');
    }
    private resized() {
        const { width, height } = this.canvas.getBoundingClientRect();
        if (width <= 0 || height <= 0 || !this.layout) return;
        const old = this.viewportSize;
        if (!this.pendingFit && Math.abs(old.width - width) < 0.5 && Math.abs(old.height - height) < 0.5) return;
        this.viewportSize = { width, height };
        if (this.cameraMode === 'selection') this.focusSelection();
        else if (this.cameraMode === 'all' || !this.initialized) this.fit();
        else {
            // Preserve the world-space center when a manually positioned map resizes.
            this.tx += (width - old.width) / 2;
            this.ty += (height - old.height) / 2;
            this.transform();
        }
        this.initialized = true;
    }
    private installPointerControls() {
        const points = new Map<number, { x: number; y: number }>();
        let start: { x: number; y: number; tx: number; ty: number; scale: number; distance: number } | undefined;
        let suppressClick = false;
        const snapshot = () => {
            const [a, b] = [...points.values()];
            start = a
                ? {
                      x: b ? (a.x + b.x) / 2 : a.x,
                      y: b ? (a.y + b.y) / 2 : a.y,
                      tx: this.tx,
                      ty: this.ty,
                      scale: this.scale,
                      distance: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
                  }
                : undefined;
        };
        const point = (e: PointerEvent) => {
            const r = this.canvas.getBoundingClientRect();
            return { x: e.clientX - r.left, y: e.clientY - r.top };
        };
        this.canvas.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            if (!points.size) suppressClick = false;
            points.set(e.pointerId, point(e));
            snapshot();
        });
        this.canvas.addEventListener('pointermove', (e) => {
            if (!points.has(e.pointerId) || !start) return;
            points.set(e.pointerId, point(e));
            const [a, b] = [...points.values()];
            if (!a) return;
            const x = b ? (a.x + b.x) / 2 : a.x,
                y = b ? (a.y + b.y) / 2 : a.y;
            if (!b && !suppressClick && Math.hypot(x - start.x, y - start.y) < 5) return;
            suppressClick = true;
            this.canvas.setPointerCapture(e.pointerId);
            this.cameraMode = 'manual';
            const scale =
                b && start.distance
                    ? Math.max(0.005, Math.min(2.8, (start.scale * Math.hypot(a.x - b.x, a.y - b.y)) / start.distance))
                    : start.scale;
            this.tx = x - ((start.x - start.tx) * scale) / start.scale;
            this.ty = y - ((start.y - start.ty) * scale) / start.scale;
            this.scale = scale;
            this.transform();
        });
        const end = (e: PointerEvent) => {
            points.delete(e.pointerId);
            snapshot();
        };
        this.canvas.addEventListener('pointerup', end);
        this.canvas.addEventListener('pointercancel', end);
        this.canvas.addEventListener('lostpointercapture', end);
        this.canvas.addEventListener(
            'click',
            (e) => {
                if (suppressClick) {
                    e.preventDefault();
                    e.stopPropagation();
                    suppressClick = false;
                }
            },
            true,
        );
    }
    draw() {
        const p = this.projection,
            l = this.layout;
        if (!p || !l) return;
        this.viewport.replaceChildren();
        const defs = svg('defs'),
            marker = svg('marker', {
                id: 'arrow',
                viewBox: '0 0 10 10',
                refX: 9,
                refY: 5,
                markerWidth: 6,
                markerHeight: 6,
                orient: 'auto-start-reverse',
            });
        marker.append(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'context-stroke' }));
        defs.append(marker);
        this.viewport.append(defs);
        // Container fills go below connections; headers and leaves go above them.
        for (const n of p.nodes.filter((n) => n.expanded)) {
            const r = l.nodes[n.id];
            if (r) this.viewport.append(svg('rect', { ...r, rx: 12, class: 'container-fill' }));
        }
        const highlighted = new Set<string>();
        for (const b of p.bundles) {
            const members = b.memberIds
                .map((id) => this.state.index.edges.get(id)!)
                .filter(
                    (e) => this.state.index.accepts(e, this.state.query()) && (!p.focusEdge || e.id === p.focusEdge),
                );
            if (!members.length) continue;
            for (const endpoint of [b.source, b.target]) {
                highlighted.add(endpoint);
                for (const owner of this.state.index.ancestors.get(endpoint) ?? []) highlighted.add(owner);
            }
            const points = l.edges[b.id];
            if (!points?.length) continue;
            const inspected = !!this.state.selectedEdge && members.some((e) => e.id === this.state.selectedEdge);
            const changed = members.some(isChanged),
                kind = members.every((e) => ['type-import', 'type-reference', 'heritage'].includes(e.kind))
                    ? 'type'
                    : 'value';
            const depths = members.map((e) => this.state.index.depth(e.target));
            const depth = { min: Math.min(...depths), max: Math.max(...depths) };
            const warm = ['#84b5cf', '#deb068', '#ec8c59', '#ee615a', '#f04d69'][Math.min(4, depth.max)]!;
            const stroke = inspected
                ? '#a4edc5'
                : this.state.lens === 'depth'
                  ? warm
                  : changed
                    ? '#f2b96d'
                    : kind === 'type'
                      ? '#ac9aeb'
                      : '#75b7c9';
            const d = points.map((q, i) => (i ? 'L' : 'M') + q.x + ',' + q.y).join(' ');
            const g = svg('g', {
                'data-bundle': b.id,
                'data-source': b.source,
                'data-target': b.target,
                class: 'graph-edge',
                tabindex: 0,
                role: 'button',
                'aria-label': `${this.state.index.entities.get(b.source)?.name} to ${this.state.index.entities.get(b.target)?.name}, ${members.length} relationships`,
            });
            const path = svg('path', {
                d,
                fill: 'none',
                stroke,
                'stroke-width': inspected ? 3.8 : Math.min(4, 1.5 + Math.log2(members.length + 1) * 0.4),
                'stroke-dasharray': kind === 'type' ? '5 5' : '',
                'marker-end': 'url(#arrow)',
                class: 'connection',
            });
            g.append(
                path,
                svg('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': 16, class: 'edge-hit' }),
            );
            // Put counts on a segment, not at the target port underneath the target node.
            let mid = points[0]!,
                longest = -1;
            for (let i = 1; i < points.length; i++) {
                const a = points[i - 1]!,
                    z = points[i]!;
                const length = Math.hypot(z.x - a.x, z.y - a.y);
                if (length > longest) {
                    longest = length;
                    mid = { x: (a.x + z.x) / 2, y: (a.y + z.y) / 2 };
                }
            }
            const label = `${this.state.lens === 'depth' ? 'd' + depth.min + (depth.max !== depth.min ? '–' + depth.max : '') + ' · ' : ''}${members.reduce((s, e) => s + sites(e, this.state.revision), 0)}${changed ? ' ~' : ''}`;
            const w = label.length * 7 + 16;
            g.append(
                svg('rect', { x: mid.x - w / 2, y: mid.y - 12, width: w, height: 23, rx: 6, class: 'edge-badge' }),
                svg('text', { x: mid.x, y: mid.y + 4, 'text-anchor': 'middle', class: 'edge-label' }, label),
            );
            g.addEventListener('click', (e) => {
                e.stopPropagation();
                this.actions.bundle(b);
            });
            g.addEventListener('keydown', (e) => {
                if ((e as KeyboardEvent).key === 'Enter') this.actions.bundle(b);
            });
            this.viewport.append(g);
        }
        for (const n of p.nodes) {
            const r = l.nodes[n.id];
            if (!r) continue;
            const entity = this.state.index.entities.get(n.id),
                present = this.state.revision === 'delta' || !entity || entity[this.state.revision];
            const selected = this.state.selected === n.id;
            const related =
                !this.state.selected ||
                selected ||
                highlighted.has(n.id) ||
                this.state.index.within(this.state.selected, n.id) ||
                this.state.pins.has(n.id);
            const g = svg('g', {
                transform: `translate(${r.x},${r.y})`,
                'data-node': n.id,
                class: `graph-node ${n.expanded ? 'container' : 'leaf'} ${selected ? 'selected' : ''} ${!present ? 'absent' : ''} ${!related ? 'unrelated' : ''}`,
                tabindex: 0,
                role: 'button',
                'aria-label': `${n.kind} ${n.label}${n.expanded ? ', expanded' : ''}`,
            });
            if (this.state.isolate && !related) g.style.display = 'none';
            g.append(svg('rect', { width: r.width, height: r.height, rx: n.expanded ? 12 : 9, class: 'node-frame' }));
            if (n.expanded)
                g.append(
                    svg('rect', {
                        width: r.width,
                        height: 46,
                        rx: 12,
                        fill: 'transparent',
                        class: 'container-header-hit',
                    }),
                );
            if (n.expanded) g.append(svg('line', { x1: 0, x2: r.width, y1: 46, y2: 46, class: 'header-rule' }));
            const icon =
                n.kind === 'more'
                    ? '+'
                    : n.kind === 'directory'
                      ? '▣'
                      : n.kind === 'file'
                        ? '▤'
                        : n.kind === 'package' || n.kind === 'external-group'
                          ? '◈'
                          : n.kind === 'class' || n.kind === 'interface'
                            ? '◇'
                            : 'ƒ';
            g.append(svg('title', {}, n.label + (n.detail ? ' · ' + n.detail : '')));
            const labelY = n.expanded ? 21 : 26;
            g.append(
                svg('text', { x: 16, y: labelY, class: 'node-icon' }, icon),
                svg('text', { x: 39, y: labelY, class: 'node-label' }, fitText(n.label, r.width - 100)),
            );
            if (n.expanded) {
                const shown = n.childIds.filter((id) => !id.startsWith('@more/')).length;
                const summary = `${shown} shown${n.hidden ? ' · ' + n.hidden + ' grouped' : ''}`;
                g.append(svg('text', { x: 39, y: 38, class: 'node-detail' }, fitText(summary, r.width - 85, 11, 400)));
            } else if (n.kind !== 'more') {
                const summary = (n.internal ? `${n.internal} internal relations · ` : '') + n.detail;
                g.append(svg('text', { x: 16, y: 49, class: 'node-detail' }, fitText(summary, r.width - 32, 11, 400)));
            }
            if (entity?.children.length) {
                const expand = svg('g', {
                    'data-expand': n.id,
                    tabindex: 0,
                    role: 'button',
                    'aria-label': `${n.expanded ? 'Collapse' : 'Expand'} ${n.label}`,
                });
                expand.append(
                    svg('rect', { x: r.width - 34, y: 10, width: 24, height: 24, rx: 5, class: 'expand-bg' }),
                    svg(
                        'text',
                        { x: r.width - 22, y: 27, 'text-anchor': 'middle', class: 'expand-text' },
                        n.expanded ? '−' : '+',
                    ),
                );
                expand.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.actions.expand(n.id);
                });
                expand.addEventListener('keydown', (e) => {
                    if ((e as KeyboardEvent).key === 'Enter') {
                        e.stopPropagation();
                        this.actions.expand(n.id);
                    }
                });
                g.append(expand);
            }
            if (n.status !== 'unchanged')
                g.append(svg('circle', { cx: r.width - 9, cy: r.height - 9, r: 3.5, class: 'status-dot ' + n.status }));
            if (this.state.pins.has(n.id)) g.append(svg('text', { x: r.width - 48, y: 27, class: 'pin-icon' }, '●'));
            const activate = () => (n.moreFor ? this.actions.more(n.moreFor) : this.actions.select(n.id));
            g.addEventListener('click', (e) => {
                e.stopPropagation();
                activate();
            });
            g.addEventListener('keydown', (e) => {
                if ((e as KeyboardEvent).key === 'Enter') {
                    e.stopPropagation();
                    activate();
                }
            });
            g.addEventListener('pointerenter', () => this.emphasize(n.id));
            g.addEventListener('pointerleave', () => this.emphasize());
            g.addEventListener('focus', () => this.emphasize(n.id));
            g.addEventListener('blur', () => this.emphasize());
            this.viewport.append(g);
        }
        this.transform();
    }
    emphasize(id?: string) {
        const keep = new Set<string>();
        const edges = new Set<string>();
        if (id && this.projection) {
            keep.add(id);
            for (const a of this.state.index.ancestors.get(id) ?? []) keep.add(a);
            for (const b of this.projection.bundles) {
                if (
                    b.source === id ||
                    b.target === id ||
                    this.state.index.within(b.source, id) ||
                    this.state.index.within(b.target, id)
                ) {
                    keep.add(b.source);
                    keep.add(b.target);
                    edges.add(b.id);
                    for (const x of [b.source, b.target])
                        for (const a of this.state.index.ancestors.get(x) ?? []) keep.add(a);
                }
            }
        }
        this.canvas
            .querySelectorAll<SVGElement>('[data-node]')
            .forEach((n) => n.classList.toggle('hover-muted', !!id && !keep.has(n.dataset.node!)));
        this.canvas
            .querySelectorAll<SVGElement>('[data-bundle]')
            .forEach((n) => n.classList.toggle('hover-muted', !!id && !edges.has(n.dataset.bundle!)));
    }
    diagnostics() {
        return {
            scale: this.scale,
            tx: this.tx,
            ty: this.ty,
            viewport: this.viewportSize,
            cameraMode: this.cameraMode,
            nodes: this.layout?.nodes,
            edges: this.layout?.edges,
            projectionNodes: this.projection?.nodes.length,
            bundles: this.projection?.bundles.length,
        };
    }
}
