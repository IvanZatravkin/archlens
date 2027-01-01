// @feature workspace-review-viewer

import { element as el } from '../atlas-viewer/dom';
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
import { createMapCamera, prepareMapLayout } from './map-layout';
import { createMapPainter } from './map-paint';
const NS = 'http://www.w3.org/2000/svg';
// @topic viewer-dom-inspection
export interface MapHandle {
    host: HTMLElement;
    update(state: WorkspaceState, filtered: WorkspaceProjection, activity: Map<string, ActivitySummary>): void;
    focus(id: string): void;
    focusPair(source: string, target: string): void;
    reveal(id: string): void;
    geometry(): Record<string, { x: number; y: number; width: number; height: number }>;
    dispose(): void;
}
// @topic viewer-dom-inspection
export interface CrateFitTargets {
    frame?: string;
    boxes: string[];
}
// @topic path-safety-normalization
export function manifestDirectory(manifest: string): string {
    const slash = manifest.lastIndexOf('/');
    return slash < 0 ? '' : manifest.slice(0, slash);
}
// @topic path-safety-normalization
export function sharedDirectoryPrefix(directories: string[]): string {
    if (!directories.length) return '';
    const paths = directories.map((d) => d.split('/').filter(Boolean));
    const first = paths[0]!;
    const common: string[] = [];
    for (let i = 0; i < first.length && paths.every((path) => path[i] === first[i]); i++) common.push(first[i]!);
    return common.join('/');
}
// @topic rust-cargo-analysis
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
// @topic viewer-dom-inspection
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
    const current = {
        state: initial,
        filtered: projection,
        heat: new Map<string, ActivitySummary>(),
        layout: undefined as LayoutResult | undefined,
        disposed: false,
    };
    let layoutAnnounced = false;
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
    const nodes = new Map(projection.nodes.map((n) => [n.id, n]));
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
    const camera = createMapCamera({
        host,
        scene,
        initial,
        crateFit,
        nodes,
        current,
        saveCamera,
    });
    function announceLayout() {
        if (layoutAnnounced || !current.layout || !camera.fitCrates()) return;
        layoutAnnounced = true;
        host.dispatchEvent(new Event('workspace-layout'));
    }
    const painter = createMapPainter({
        projection,
        current,
        clustered,
        mobile,
        host,
        scene,
        background,
        cards,
        svg,
        loading,
        unplacedList,
        nodes,
        selectNode,
        selectBundle,
        expand,
        announceLayout,
        get pendingReveal() {
            return camera.pendingReveal();
        },
        reveal: camera.reveal,
    });
    const cluster = () => {
        if (!host.clientWidth) return;
        measuredWidth = host.clientWidth;
        // Phones show no wire labels, so only wider maps reserve room for them between linked cards.
        const prepared = prepareMapLayout(projection, true, measuredWidth, mobile);
        if (prepared.kind === 'cluster') painter.paint(prepared.layout);
    };
    const resize = new ResizeObserver(() => {
        if (clustered && host.isConnected && host.clientWidth && Math.abs(host.clientWidth - measuredWidth) > 20)
            cluster();
        else {
            announceLayout();
            const pendingReveal = camera.pendingReveal();
            if (pendingReveal) camera.reveal(pendingReveal);
        }
    });
    resize.observe(host);
    if (clustered) {
        requestAnimationFrame(cluster);
    } else {
        const prepared = prepareMapLayout(projection, false, 0, mobile);
        if (prepared.kind === 'elk')
            void layoutService
                .runInput(projection.key, prepared.input)
                .then(painter.paint)
                .catch((error) => {
                    if (current.disposed || String(error).includes('superseded')) return;
                    loading.textContent = `ELK layout unavailable: ${String(error)}. The matrix and complete relationship list remain usable.`;
                    host.dataset.ready = 'error';
                });
    }
    host.onscroll = () => {
        if (current.layout) saveCamera(host.scrollLeft, host.scrollTop, current.state.camera.scale);
    };
    return {
        host,
        update: painter.update,
        reveal: camera.reveal,
        focusPair: camera.focusPair,
        focus: camera.focus,
        geometry: camera.geometry,
        dispose() {
            current.disposed = true;
            resize.disconnect();
        },
    };
}
