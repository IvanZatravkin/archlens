use archlens_core::js::math_hypot;

use super::geometry::{
    LabelLine, LabelPlacement, RoutePoint, RouteRect, RouteSegment, line_hit_rect, line_tight_rect,
    rects_overlap, segment_crosses_rect,
};

pub(super) fn placement_rects<L: LabelLine>(
    placed: &LabelPlacement<L>,
    font_size_of: &dyn Fn(&str) -> f64,
    tight: bool,
) -> Vec<RouteRect> {
    placed
        .lines
        .iter()
        .map(|line| {
            let size = font_size_of(line.class_name());
            if tight {
                line_tight_rect(line, size)
            } else {
                line_hit_rect(line, size)
            }
        })
        .chain(placed.proof_pill.as_ref().map(|pill| pill.rect))
        .collect()
}

pub(super) fn rect_union(rects: &[RouteRect]) -> RouteRect {
    let (min_x, max_x) = rects
        .iter()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), r| {
            (lo.min(r.x), hi.max(r.x + r.w))
        });
    let (min_y, max_y) = rects
        .iter()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), r| {
            (lo.min(r.y), hi.max(r.y + r.h))
        });
    RouteRect {
        x: min_x,
        y: min_y,
        w: max_x - min_x,
        h: max_y - min_y,
    }
}

fn point_to_segment_dist(px: f64, py: f64, a: RoutePoint, b: RoutePoint) -> f64 {
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    let len_sq = dx * dx + dy * dy;
    if len_sq <= 1e-9 {
        return math_hypot(px - a.x, py - a.y);
    }
    let t = (((px - a.x) * dx + (py - a.y) * dy) / len_sq).clamp(0.0, 1.0);
    math_hypot(px - (a.x + t * dx), py - (a.y + t * dy))
}

fn point_to_rect_dist(px: f64, py: f64, r: RouteRect) -> f64 {
    let dx = (r.x - px).max(0.0).max(px - (r.x + r.w));
    let dy = (r.y - py).max(0.0).max(py - (r.y + r.h));
    math_hypot(dx, dy)
}

fn segment_intersects_closed_rect(r: RouteRect, a: RoutePoint, b: RoutePoint) -> bool {
    let (mut t0, mut t1) = (0.0, 1.0);
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    for (edge, q) in [
        (-dx, a.x - r.x),
        (dx, r.x + r.w - a.x),
        (-dy, a.y - r.y),
        (dy, r.y + r.h - a.y),
    ] {
        if f64::abs(edge) <= 1e-9 {
            if q < 0.0 {
                return false;
            }
        } else {
            let t = q / edge;
            if edge < 0.0 {
                if t > t1 {
                    return false;
                }
                if t > t0 {
                    t0 = t;
                }
            } else {
                if t < t0 {
                    return false;
                }
                if t < t1 {
                    t1 = t;
                }
            }
        }
    }
    t0 <= t1
}

// @topic rect-geometry
pub fn rect_dist_to_segments(rect: RouteRect, segments: &[RouteSegment]) -> f64 {
    let r = rect;
    let mut best = f64::INFINITY;
    for &(a, b) in segments {
        if segment_intersects_closed_rect(r, a, b) {
            return 0.0;
        }
        let d = point_to_rect_dist(a.x, a.y, r)
            .min(point_to_rect_dist(b.x, b.y, r))
            .min(point_to_segment_dist(r.x, r.y, a, b))
            .min(point_to_segment_dist(r.x + r.w, r.y, a, b))
            .min(point_to_segment_dist(r.x, r.y + r.h, a, b))
            .min(point_to_segment_dist(r.x + r.w, r.y + r.h, a, b));
        if d < best {
            best = d;
        }
    }
    best
}

/// Everything a candidate label block is scored against.
pub(super) struct Obstacles<'a> {
    pub(super) canvas_w: f64,
    pub(super) canvas_h: f64,
    pub(super) placed: &'a [RouteRect],
    pub(super) wires: &'a [RouteSegment],
    pub(super) bundles: &'a [RouteSegment],
    pub(super) wire_clearance: f64,
    pub(super) bundle_clearance: f64,
    pub(super) lane_borders: &'a [RouteSegment],
    pub(super) within: Option<RouteRect>,
}

impl<'a> Obstacles<'a> {
    pub(super) fn score(&self, hit: RouteRect, tight: RouteRect) -> u32 {
        const HARD: u32 = 100;
        let mut outside = vec![
            hit.x < 0.0,
            hit.y < 0.0,
            hit.x + hit.w > self.canvas_w,
            hit.y + hit.h > self.canvas_h,
        ];
        if let Some(within) = self.within {
            outside.extend([
                hit.x < within.x - 0.5,
                hit.y < within.y - 0.5,
                hit.x + hit.w > within.x + within.w + 0.5,
                hit.y + hit.h > within.y + within.h + 0.5,
            ]);
        }
        let mut score = HARD * outside.into_iter().filter(|&out| out).count() as u32;
        score += HARD
            * self
                .placed
                .iter()
                .filter(|&&other| rects_overlap(hit, other))
                .count() as u32;
        score += HARD
            * self
                .lane_borders
                .iter()
                .filter(|&&(p, q)| segment_crosses_rect(hit, p, q))
                .count() as u32;
        for (segments, clearance) in [
            (self.wires, self.wire_clearance),
            (self.bundles, self.bundle_clearance),
        ] {
            for &(p, q) in segments {
                if segment_crosses_rect(hit, p, q) {
                    score += HARD;
                } else if clearance > 0.0
                    && rect_dist_to_segments(tight, &[(p, q)]) < clearance - 0.5
                {
                    score += 1;
                }
            }
        }
        score
    }
}
