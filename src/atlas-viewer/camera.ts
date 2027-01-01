// @feature standalone-code-atlas

/** Camera math is pure so viewport geometry can be regression tested without an SVG. */
import type { Rect } from '../atlas/model';
// @topic rect-geometry
export interface Camera {
    scale: number;
    tx: number;
    ty: number;
}
export const MAP_INSETS = { left: 20, right: 20, top: 38, bottom: 64 };
// @topic rect-geometry
export function rectUnion(rects: Rect[]): Rect | undefined {
    if (!rects.length) return;
    const x = Math.min(...rects.map((r) => r.x)),
        y = Math.min(...rects.map((r) => r.y));
    return {
        x,
        y,
        width: Math.max(...rects.map((r) => r.x + r.width)) - x,
        height: Math.max(...rects.map((r) => r.y + r.height)) - y,
    };
}
// @topic rect-geometry
export function fitCamera(rect: Rect, width: number, height: number, maxScale = 1.1): Camera | undefined {
    if (width <= MAP_INSETS.left + MAP_INSETS.right || height <= MAP_INSETS.top + MAP_INSETS.bottom) return;
    const w = width - MAP_INSETS.left - MAP_INSETS.right;
    const h = height - MAP_INSETS.top - MAP_INSETS.bottom;
    const scale = Math.min(maxScale, w / Math.max(1, rect.width), h / Math.max(1, rect.height));
    if (!Number.isFinite(scale) || scale <= 0) return;
    return {
        scale,
        tx: MAP_INSETS.left + (w - rect.width * scale) / 2 - rect.x * scale,
        ty: MAP_INSETS.top + (h - rect.height * scale) / 2 - rect.y * scale,
    };
}
