use archlens_core::js::math_round;

use super::geometry::{GapBounds, PARALLEL_WIRE_GAP, PIN_CLEARANCE, RoutePoint};

// @topic orthogonal-edge-routing
/// Separates y-overlapping vertical segments of distinct cross-lane routes by at least
/// `min_spacing` horizontally while keeping every moved segment inside its lane-gap clearance bounds.
pub fn separate_vertical_segments(
    routes: &mut [Vec<RoutePoint>],
    gaps: &[GapBounds],
    min_spacing: Option<f64>,
) {
    let min_spacing = min_spacing.unwrap_or(PARALLEL_WIRE_GAP);
    if gaps.is_empty() {
        return;
    }
    struct Vertical {
        route: usize,
        segment: usize,
        x: f64,
        y_min: f64,
        y_max: f64,
        lo: f64,
        hi: f64,
    }
    let mut movables = Vec::new();
    for (route, points) in routes.iter().enumerate() {
        for (i, four) in points.windows(4).enumerate() {
            let [prev, a, b, next] = [four[0], four[1], four[2], four[3]];
            if (a.x - b.x).abs() > 0.5 || (a.y - b.y).abs() <= 0.5 {
                continue;
            }
            if (prev.y - a.y).abs() > 0.5 || (b.y - next.y).abs() > 0.5 {
                continue;
            }
            let Some(gap) = gaps
                .iter()
                .find(|g| a.x >= g.min_x - PIN_CLEARANCE && a.x <= g.max_x + PIN_CLEARANCE)
            else {
                continue;
            };
            let (mut lo, mut hi) = (gap.min_x, gap.max_x);
            let (prev_dx, next_dx) = (a.x - prev.x, next.x - b.x);
            if prev_dx > 0.5 {
                lo = lo.max(prev.x + 4.0);
            } else if prev_dx < -0.5 {
                hi = hi.min(prev.x - 4.0);
            }
            if next_dx > 0.5 {
                hi = hi.min(next.x - 4.0);
            } else if next_dx < -0.5 {
                lo = lo.max(next.x + 4.0);
            }
            if lo > hi {
                continue;
            }
            movables.push(Vertical {
                route,
                segment: i + 1,
                x: a.x,
                y_min: a.y.min(b.y),
                y_max: a.y.max(b.y),
                lo,
                hi,
            });
        }
    }
    movables.sort_by(|a, b| a.x.total_cmp(&b.x).then(a.y_min.total_cmp(&b.y_min)));
    // (route, x, y_min, y_max) of every segment already placed.
    let mut placed: Vec<(usize, f64, f64, f64)> = Vec::new();
    for seg in movables {
        let conflicts: Vec<f64> = placed
            .iter()
            .filter(|&&(route, _, y_min, y_max)| {
                route != seg.route && !(seg.y_max + 2.0 < y_min || y_max + 2.0 < seg.y_min)
            })
            .map(|&(_, x, ..)| x)
            .collect();
        let is_clear = |x: f64| {
            conflicts
                .iter()
                .all(|&o| (x - o).abs() >= min_spacing - 0.01)
        };
        let clamped = seg.x.max(seg.lo).min(seg.hi);
        let mut chosen = clamped;
        if !is_clear(clamped) {
            let mut candidates = vec![seg.lo, seg.hi];
            for &o in &conflicts {
                candidates.push(o + min_spacing);
                candidates.push(o - min_spacing);
            }
            let mut x = seg.lo;
            while x <= seg.hi {
                candidates.push(x);
                x += min_spacing;
            }
            let mut best = f64::INFINITY;
            for c in candidates {
                if c < seg.lo - 0.01 || c > seg.hi + 0.01 {
                    continue;
                }
                let rounded = math_round(c.max(seg.lo).min(seg.hi) * 10.0) / 10.0;
                if !is_clear(rounded) {
                    continue;
                }
                let distance = (rounded - seg.x).abs();
                if distance < best {
                    best = distance;
                    chosen = rounded;
                }
            }
        }
        routes[seg.route][seg.segment].x = chosen;
        routes[seg.route][seg.segment + 1].x = chosen;
        placed.push((seg.route, chosen, seg.y_min, seg.y_max));
    }
}

// @topic orthogonal-edge-routing
pub fn gap_segment_y(points: &[RoutePoint], gap_mid: f64) -> f64 {
    points
        .windows(2)
        .find(|pair| {
            let (p, q) = (pair[0], pair[1]);
            (p.y - q.y).abs() <= 0.5 && p.x.min(q.x) <= gap_mid && p.x.max(q.x) >= gap_mid
        })
        .map_or(points[0].y, |pair| pair[0].y)
}

pub(super) fn at(x: f64, y: f64) -> RoutePoint {
    RoutePoint { x, y }
}
