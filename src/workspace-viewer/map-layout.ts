// @feature workspace-review-viewer

import type { LayoutResult } from '../atlas/model';
import type { ProjectedNode, WorkspaceProjection, WorkspaceState } from '../workspace/model';
import { workspaceElkInput } from '../workspace/projection';
import { springLayout } from '../workspace/spring';

// @topic elk-graph-layout
export function prepareMapLayout(projection: WorkspaceProjection, clustered: boolean, width: number, mobile: boolean) {
    if (clustered)
        return {
            kind: 'cluster' as const,
            layout: springLayout(projection, width, mobile ? {} : { labelRoom: { x: 100, y: 30 } }),
        };
    return { kind: 'elk' as const, input: workspaceElkInput(projection) };
}

// @topic rect-geometry
export interface MapCameraContext {
    host: HTMLElement;
    scene: HTMLElement;
    initial: WorkspaceState;
    crateFit?: { frame?: string; boxes: string[] };
    nodes: Map<string, ProjectedNode>;
    current: { layout: LayoutResult | undefined; state: WorkspaceState };
    saveCamera: (x: number, y: number, scale: number) => void;
}

// @topic rect-geometry
export function createMapCamera(context: MapCameraContext) {
    let scale = 1,
        fitPending = context.initial.filter.family === 'crates',
        pendingReveal: string | undefined;
    function fitCrates(): boolean {
        if (!fitPending) return true;
        const targets =
            context.crateFit?.frame && context.current.layout?.nodes[context.crateFit.frame]
                ? [context.crateFit.frame]
                : (context.crateFit?.boxes ?? []);
        const rects = targets.flatMap((id) => {
            const rect = context.current.layout?.nodes[id];
            return rect ? [rect] : [];
        });
        if (!rects.length) {
            fitPending = false;
            return true;
        }
        if (!context.host.clientWidth || !context.host.clientHeight) return false;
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
            Math.max(1, context.host.clientWidth - 48) / Math.max(1, r.width),
            Math.max(1, context.host.clientHeight - 48) / Math.max(1, r.height),
        );
        context.scene.style.zoom = String(scale);
        context.host.scrollLeft = Math.max(0, (r.x + r.width / 2) * scale - context.host.clientWidth / 2);
        context.host.scrollTop = Math.max(0, (r.y + r.height / 2) * scale - context.host.clientHeight / 2);
        context.saveCamera(context.host.scrollLeft, context.host.scrollTop, scale);
        fitPending = false;
        return true;
    }
    function bounds(id: string): { x: number; y: number; width: number; height: number } | undefined {
        const layout = context.current.layout;
        if (layout?.nodes[id]) {
            const r = layout.nodes[id];
            return { x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale };
        }
        const descendants = (child: string): string[] => [
            child,
            ...(context.nodes.get(child)?.children ?? []).flatMap(descendants),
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
        if (!r || !context.host.clientWidth || !context.host.clientHeight) {
            pendingReveal = id;
            return;
        }
        pendingReveal = undefined;
        // Bring the selected card/header into view, not the whole enclosing module.
        const w = Math.min(r.width, Math.max(100, context.host.clientWidth - 48)),
            h = Math.min(r.height, 100);
        let x = context.host.scrollLeft,
            y = context.host.scrollTop;
        if (r.x < x + 8 || r.x + w > x + context.host.clientWidth - 8) x = Math.max(0, r.x - 24);
        if (r.y < y + 8 || r.y + h > y + context.host.clientHeight - 8) y = Math.max(0, r.y - 48);
        context.host.scrollTo({ left: x, top: y, behavior: 'instant' });
        context.saveCamera(context.host.scrollLeft, context.host.scrollTop, context.current.state.camera.scale);
    }
    return {
        fitCrates,
        pendingReveal: () => pendingReveal,
        reveal,
        focusPair(source: string, target: string) {
            const a = bounds(source),
                b = bounds(target);
            if (!a || !b) return;
            const left = Math.min(a.x, b.x),
                top = Math.min(a.y, b.y),
                right = Math.max(a.x + a.width, b.x + b.width);
            // Keep native text size. Pair evidence is also pinned in the drawer when a pair exceeds the viewport.
            context.host.scrollTo({
                left: Math.max(0, (left + right - context.host.clientWidth) / 2),
                top: Math.max(0, top - 18),
                behavior: 'instant',
            });
        },
        focus(id: string) {
            const r = bounds(id);
            if (!r) return;
            context.host.scrollTo({
                left: Math.max(0, r.x - 24),
                top: Math.max(0, r.y - 24),
                behavior: 'instant',
            });
        },
        geometry: () =>
            Object.fromEntries(
                Object.entries(context.current.layout?.nodes ?? {}).map(([id, r]) => [
                    id,
                    { x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale },
                ]),
            ),
    };
}
