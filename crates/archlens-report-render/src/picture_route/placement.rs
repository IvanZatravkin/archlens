use std::collections::HashSet;

use archlens_core::js::{math_hypot, math_round};

use super::geometry::{
    LabelLine, LabelPlacement, MIN_BUNDLE_WIRE_CLEARANCE, MIN_WIRE_CLEARANCE, RoutePoint,
    RouteRect, RouteSegment,
};
use super::obstacles::{Obstacles, placement_rects, rect_dist_to_segments, rect_union};

const DEFAULT_MAX_ROUTE_DIST: f64 = 36.0;

// @topic orthogonal-edge-routing
pub struct PlaceLabelClearInput<'a, L> {
    pub anchor_x: f64,
    pub preferred_bottom: f64,
    pub opposite_bottom: Option<f64>,
    /// `1` or `-1`.
    pub preferred_dir: Option<f64>,
    pub min_x: Option<f64>,
    pub max_x: Option<f64>,
    pub within_rect: Option<RouteRect>,
    pub canvas_w: f64,
    pub canvas_h: f64,
    pub placed_rects: &'a mut Vec<RouteRect>,
    pub wire_segments: &'a [RouteSegment],
    pub bundle_segments: Option<&'a [RouteSegment]>,
    pub wire_clearance: Option<f64>,
    pub bundle_clearance: Option<f64>,
    pub own_bundle: Option<bool>,
    pub lane_borders: Option<&'a [RouteSegment]>,
    pub own_segments: Option<&'a [RouteSegment]>,
    pub max_route_dist: Option<f64>,
    pub font_size_of: &'a dyn Fn(&str) -> f64,
    pub build_at: &'a dyn Fn(f64, f64) -> LabelPlacement<L>,
}

/// A scored candidate position; `build_at` rebuilds the placement of the chosen one.
#[derive(Clone, Copy)]
struct Ranked {
    x: f64,
    bottom: f64,
    block: RouteRect,
    score: u32,
    route_dist: f64,
    anchor_dist: f64,
}

#[derive(Clone, Copy)]
struct CandidateMetrics {
    preferred_dir: f64,
    wire_clearance: f64,
    bundle_clearance: f64,
    max_route_dist: f64,
    block_h: f64,
    block_w: f64,
    align_offset: f64,
    tight_top_offset: f64,
    tight_bottom_offset: f64,
    bound_min_x: f64,
    bound_max_x: f64,
}

struct CandidateContext<'a, 'b, L> {
    obstacles: &'a Obstacles<'b>,
    own_segments: &'a [RouteSegment],
    max_route_dist: f64,
    anchor_x: f64,
    preferred_bottom: f64,
    font_size_of: &'a dyn Fn(&str) -> f64,
    build_at: &'a dyn Fn(f64, f64) -> LabelPlacement<L>,
}

enum CandidateChoice<L> {
    Immediate {
        placement: LabelPlacement<L>,
        block: RouteRect,
    },
    Best(Ranked),
}

fn add_candidate(
    candidates: &mut Vec<(f64, f64)>,
    seen: &mut HashSet<(u64, u64)>,
    x: f64,
    bottom: f64,
) {
    let x = math_round(x * 10.0) / 10.0;
    let bottom = math_round(bottom * 10.0) / 10.0;
    // Adding zero folds -0 into 0, which are one key in JavaScript.
    if seen.insert(((x + 0.0).to_bits(), (bottom + 0.0).to_bits())) {
        candidates.push((x, bottom));
    }
}

fn candidate_positions<L>(
    input: &PlaceLabelClearInput<'_, L>,
    metrics: CandidateMetrics,
) -> Vec<(f64, f64)> {
    let anchor_x = input.anchor_x;
    let preferred_bottom = input.preferred_bottom;
    let opposite_bottom = input.opposite_bottom;
    let own_segments = input.own_segments.unwrap_or(&[]);
    let clamp_anchor_x = |raw: f64| {
        let left = raw + metrics.align_offset;
        if metrics.bound_max_x - metrics.bound_min_x >= metrics.block_w {
            return left
                .max(metrics.bound_min_x)
                .min(metrics.bound_max_x - metrics.block_w)
                - metrics.align_offset;
        }
        if input.canvas_w >= metrics.block_w {
            return left.max(0.0).min(input.canvas_w - metrics.block_w) - metrics.align_offset;
        }
        raw
    };

    let mut dx_list: Vec<f64> = Vec::new();
    for raw_dx in [0.0, -18.0, 18.0, -36.0, 36.0, -54.0, 54.0] {
        let x = if raw_dx == 0.0 {
            anchor_x
        } else {
            clamp_anchor_x(anchor_x + raw_dx)
        };
        let rounded = math_round((x - anchor_x) * 100.0) / 100.0;
        if !dx_list.contains(&rounded) {
            dx_list.push(rounded);
        }
    }

    let mut candidates: Vec<(f64, f64)> = Vec::new();
    let mut seen = HashSet::new();
    let mut vertical = vec![preferred_bottom];
    vertical.extend(opposite_bottom);
    let max_offset = if own_segments.is_empty() {
        (metrics.block_h + 6.0) * 20.0
    } else {
        (metrics.max_route_dist + metrics.block_h).max(60.0)
    };
    let fine_step = if own_segments.is_empty() {
        metrics.block_h + 6.0
    } else {
        4.0
    };
    let mut offset = fine_step;
    while offset <= max_offset {
        match opposite_bottom {
            Some(opposite) => vertical.extend([preferred_bottom - offset, opposite + offset]),
            None => vertical.extend([
                preferred_bottom + metrics.preferred_dir * offset,
                preferred_bottom - metrics.preferred_dir * offset,
            ]),
        }
        offset += fine_step;
    }
    for dx in dx_list {
        for &bottom in &vertical {
            add_candidate(&mut candidates, &mut seen, anchor_x + dx, bottom);
        }
    }

    add_route_candidates(
        input,
        metrics,
        anchor_x,
        &clamp_anchor_x,
        &mut candidates,
        &mut seen,
    );
    candidates
}

fn add_route_candidates<L, F: Fn(f64) -> f64>(
    input: &PlaceLabelClearInput<'_, L>,
    metrics: CandidateMetrics,
    anchor_x: f64,
    clamp_anchor_x: &F,
    candidates: &mut Vec<(f64, f64)>,
    seen: &mut HashSet<(u64, u64)>,
) {
    let own_segments = input.own_segments.unwrap_or(&[]);
    let own_clear = if input.own_bundle.unwrap_or(false) {
        metrics.bundle_clearance
    } else {
        metrics.wire_clearance
    };
    // Also anchor directly along the route's own segments (midpoints and corners).
    for &(p, q) in own_segments {
        if (p.y - q.y).abs() <= 0.5 {
            let (lo, hi) = (p.x.min(q.x), p.x.max(q.x));
            let mid = (lo + hi) / 2.0;
            let xs = [
                anchor_x,
                clamp_anchor_x(mid - metrics.block_w / 2.0 - metrics.align_offset),
                clamp_anchor_x(lo + 6.0 - metrics.align_offset),
                clamp_anchor_x(hi - metrics.block_w - 6.0 - metrics.align_offset),
            ];
            let bottoms = [
                p.y - own_clear - metrics.tight_bottom_offset,
                p.y - (own_clear + 4.0) - metrics.tight_bottom_offset,
                p.y - (own_clear + 10.0) - metrics.tight_bottom_offset,
                p.y - (own_clear + 18.0) - metrics.tight_bottom_offset,
                p.y + own_clear + metrics.tight_top_offset,
                p.y + (own_clear + 4.0) + metrics.tight_top_offset,
                p.y + (own_clear + 10.0) + metrics.tight_top_offset,
                p.y + (own_clear + 18.0) + metrics.tight_top_offset,
            ];
            for x in xs {
                for bottom in bottoms {
                    add_candidate(candidates, seen, x, bottom);
                }
            }
        } else if (p.x - q.x).abs() <= 0.5 {
            let (lo, hi) = (p.y.min(q.y), p.y.max(q.y));
            let mid = (lo + hi) / 2.0;
            let xs = [
                clamp_anchor_x(p.x + own_clear + 1.0 - metrics.align_offset),
                clamp_anchor_x(p.x - own_clear - 1.0 - metrics.block_w - metrics.align_offset),
                anchor_x,
            ];
            let bottoms = [
                mid + metrics.tight_top_offset / 2.0,
                lo + metrics.tight_top_offset + 4.0,
                hi - metrics.tight_bottom_offset - 4.0,
                mid + metrics.tight_top_offset / 2.0 - 12.0,
                mid + metrics.tight_top_offset / 2.0 + 12.0,
            ];
            for x in xs {
                for bottom in bottoms {
                    add_candidate(candidates, seen, x, bottom);
                }
            }
        }
    }
}

fn choose_candidate<L: LabelLine>(
    candidates: Vec<(f64, f64)>,
    context: CandidateContext<'_, '_, L>,
) -> Option<CandidateChoice<L>> {
    let mut best_in_range: Option<Ranked> = None;
    let mut best_any: Option<Ranked> = None;
    for (x, bottom) in candidates {
        let placed = (context.build_at)(x, bottom);
        let rects = placement_rects(&placed, context.font_size_of, false);
        if rects.is_empty() {
            continue;
        }
        let block = rect_union(&rects);
        let tight = rect_union(&placement_rects(&placed, context.font_size_of, true));
        let ranked = Ranked {
            x,
            bottom,
            block,
            score: context.obstacles.score(block, tight),
            route_dist: if context.own_segments.is_empty() {
                0.0
            } else {
                rect_dist_to_segments(tight, context.own_segments)
            },
            anchor_dist: math_hypot(x - context.anchor_x, bottom - context.preferred_bottom),
        };
        let in_range =
            context.own_segments.is_empty() || ranked.route_dist <= context.max_route_dist;
        if ranked.score == 0 && in_range {
            return Some(CandidateChoice::Immediate {
                placement: placed,
                block,
            });
        }
        if in_range
            && best_in_range.is_none_or(|best| {
                (ranked.score, ranked.anchor_dist) < (best.score, best.anchor_dist)
            })
        {
            best_in_range = Some(ranked);
        }
        if best_any
            .is_none_or(|best| (ranked.score, ranked.route_dist) < (best.score, best.route_dist))
        {
            best_any = Some(ranked);
        }
    }

    best_in_range.or(best_any).map(CandidateChoice::Best)
}

// @topic orthogonal-edge-routing
/// Places a wire or bundle label (plus optional proof pill) after all wire and rail segments are
/// routed. Searches bounded offsets around the preferred anchor and the label's own route segments
/// (never crossing lane borders or straying beyond `max_route_dist` from its own wire), preferring
/// zero-collision placements that keep clear of all wires.
pub fn place_label_clear<L: LabelLine>(input: PlaceLabelClearInput<'_, L>) -> LabelPlacement<L> {
    let preferred_dir = input.preferred_dir.unwrap_or(-1.0);
    let wire_clearance = input.wire_clearance.unwrap_or(MIN_WIRE_CLEARANCE);
    let bundle_clearance = input.bundle_clearance.unwrap_or(MIN_BUNDLE_WIRE_CLEARANCE);
    let own_segments = input.own_segments.unwrap_or(&[]);
    let max_route_dist = input.max_route_dist.unwrap_or(DEFAULT_MAX_ROUTE_DIST);

    let sample = (input.build_at)(input.anchor_x, input.preferred_bottom);
    let sample_rects = placement_rects(&sample, input.font_size_of, false);
    if sample_rects.is_empty() {
        return sample;
    }

    // The whole label group (pill and all lines) is one solid obstacle, so wires never slip between
    // lines.
    let sample_block = rect_union(&sample_rects);
    let sample_tight = rect_union(&placement_rects(&sample, input.font_size_of, true));
    let block_h = sample_block.h.ceil();
    let block_w = sample_block.w;
    let align_offset = sample_block.x - input.anchor_x;
    let tight_top_offset = input.preferred_bottom - sample_tight.y;
    let tight_bottom_offset = sample_tight.y + sample_tight.h - input.preferred_bottom;
    let bound_min_x = input.min_x.unwrap_or(0.0).max(0.0);
    let bound_max_x = input.max_x.unwrap_or(input.canvas_w).min(input.canvas_w);
    let metrics = CandidateMetrics {
        preferred_dir,
        wire_clearance,
        bundle_clearance,
        max_route_dist,
        block_h,
        block_w,
        align_offset,
        tight_top_offset,
        tight_bottom_offset,
        bound_min_x,
        bound_max_x,
    };

    let obstacles = Obstacles {
        canvas_w: input.canvas_w,
        canvas_h: input.canvas_h,
        placed: input.placed_rects,
        wires: input.wire_segments,
        bundles: input.bundle_segments.unwrap_or(&[]),
        wire_clearance,
        bundle_clearance,
        lane_borders: input.lane_borders.unwrap_or(&[]),
        within: input.within_rect,
    };
    if obstacles.score(sample_block, sample_tight) == 0
        && (own_segments.is_empty()
            || rect_dist_to_segments(sample_tight, own_segments) <= max_route_dist)
    {
        input.placed_rects.push(sample_block);
        return sample;
    }

    let candidates = candidate_positions(&input, metrics);
    let choice = choose_candidate(
        candidates,
        CandidateContext {
            obstacles: &obstacles,
            own_segments,
            max_route_dist,
            anchor_x: input.anchor_x,
            preferred_bottom: input.preferred_bottom,
            font_size_of: input.font_size_of,
            build_at: input.build_at,
        },
    );
    match choice {
        Some(CandidateChoice::Immediate { placement, block }) => {
            input.placed_rects.push(block);
            placement
        }
        Some(CandidateChoice::Best(chosen)) => {
            input.placed_rects.push(chosen.block);
            (input.build_at)(chosen.x, chosen.bottom)
        }
        None => sample,
    }
}

// @topic orthogonal-edge-routing
/// Collapses redundant intermediate collinear vertices from an orthogonal polyline while preserving
/// endpoints.
pub fn simplify_orthogonal(points: &[RoutePoint]) -> Vec<RoutePoint> {
    let mut dedup: Vec<RoutePoint> = Vec::new();
    for &p in points {
        if dedup
            .last()
            .is_none_or(|prev| (prev.x - p.x).abs() > 0.5 || (prev.y - p.y).abs() > 0.5)
        {
            dedup.push(p);
        }
    }
    let mut out: Vec<RoutePoint> = Vec::new();
    for p in dedup {
        while let [.., a, b] = out[..] {
            let same_x = (a.x - b.x).abs() <= 0.5 && (b.x - p.x).abs() <= 0.5;
            let same_y = (a.y - b.y).abs() <= 0.5 && (b.y - p.y).abs() <= 0.5;
            if same_x || same_y {
                out.pop();
            } else {
                break;
            }
        }
        out.push(p);
    }
    out
}
