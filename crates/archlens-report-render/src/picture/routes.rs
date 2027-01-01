mod calls;
mod cross;

use std::collections::HashMap;

use crate::picture_route::{
    GapBounds, PARALLEL_WIRE_GAP, PortFace, RouteSegment, gap_segment_y, parse_bracket_segments,
    points_to_segments, separate_vertical_segments,
};

use super::boxes::BoxPlan;
use super::columns::ColumnPlan;
use super::frames::FramePlan;
use super::gaps::label_gap_for;
use super::geometry::{Point, Rect};
use super::gutters::{GutterPlan, side_of};
use super::sizing::PreparedLayout;

pub(super) struct CallPlan {
    pub(super) from: Rect,
    pub(super) lane: Rect,
    pub(super) down: bool,
    pub(super) between: bool,
    pub(super) k: isize,
    pub(super) points: Vec<Point>,
}

pub(super) struct CallBundlePlan {
    pub(super) from: Rect,
    pub(super) lane: Rect,
    pub(super) down: bool,
    pub(super) k: isize,
    pub(super) points: Vec<Point>,
    pub(super) bracket_paths: Vec<String>,
}

pub(super) struct CrossPlan {
    pub(super) points: Vec<Point>,
    pub(super) pins: [Point; 2],
    pub(super) bracket_paths: Vec<String>,
    pub(super) gap: (f64, f64, f64),
    pub(super) seg_y: f64,
}

pub(super) struct RoutePlan {
    pub(super) call_plans: Vec<CallPlan>,
    pub(super) call_bundle_plans: Vec<CallBundlePlan>,
    pub(super) cross_plans: Vec<CrossPlan>,
    pub(super) cross_bundle_plans: Vec<CrossPlan>,
    pub(super) wire_segments: Vec<RouteSegment>,
    pub(super) bundle_segments: Vec<RouteSegment>,
    pub(super) height: f64,
}

struct RouteInput<'p, 'data> {
    prepared: &'p PreparedLayout<'data>,
    gutters: &'p GutterPlan,
    columns: &'p ColumnPlan,
    frames: &'p FramePlan,
    boxes: &'p BoxPlan,
}

struct RouteAllocator {
    down_turns: HashMap<isize, usize>,
    up_turns: HashMap<isize, usize>,
    gutter_slots: HashMap<(usize, char), usize>,
    src_jogs: HashMap<(usize, char), usize>,
    dst_jogs: HashMap<(usize, char), usize>,
    direct_counts: HashMap<(usize, usize), usize>,
    direct_seen: HashMap<(usize, usize), usize>,
    wire_segments: Vec<RouteSegment>,
    bundle_segments: Vec<RouteSegment>,
}

impl RouteAllocator {
    fn new() -> Self {
        Self {
            down_turns: HashMap::new(),
            up_turns: HashMap::new(),
            gutter_slots: HashMap::new(),
            src_jogs: HashMap::new(),
            dst_jogs: HashMap::new(),
            direct_counts: HashMap::new(),
            direct_seen: HashMap::new(),
            wire_segments: Vec::new(),
            bundle_segments: Vec::new(),
        }
    }

    fn turn_gap_y(&mut self, gap: isize, down: bool, from: Rect) -> f64 {
        let turns = if down {
            &mut self.down_turns
        } else {
            &mut self.up_turns
        };
        let count = turns.entry(gap).or_default();
        let step = *count as f64 * 14.0;
        *count += 1;
        if down {
            from.y + from.h + 10.0 + step
        } else {
            from.y - 10.0 - step
        }
    }

    fn alloc_gutter(&mut self, input: &RouteInput<'_, '_>, lane: usize, side: char) -> f64 {
        let slot = self.gutter_slots.entry((lane, side)).or_default();
        let offset = input.gutters.gutter_base(lane) + *slot as f64 * PARALLEL_WIRE_GAP;
        *slot += 1;
        let frame = input.frames.lanes[lane].frame;
        if side == 'L' {
            frame.x + input.gutters.side_pad_l[lane] - offset
        } else {
            frame.x + frame.w - input.gutters.side_pad_r[lane] + offset
        }
    }

    fn alloc_side_gutter(&mut self, input: &RouteInput<'_, '_>, lane: usize, east: bool) -> f64 {
        self.alloc_gutter(input, lane, if east { 'R' } else { 'L' })
    }

    fn gap_span(
        &self,
        input: &RouteInput<'_, '_>,
        from: usize,
        to: usize,
        src_side: PortFace,
    ) -> (f64, f64, f64) {
        // The left edge, right edge and middle of the gap a wire's label sits in.
        let gap = label_gap_for(input.prepared, from, to, src_side);
        let left = input.frames.lanes[gap].frame.x + input.frames.lanes[gap].frame.w;
        let right = input.frames.lanes[gap + 1].frame.x;
        (left, right, (left + right) / 2.0)
    }

    fn jog_x(
        &mut self,
        input: &RouteInput<'_, '_>,
        source: bool,
        lane: usize,
        side: PortFace,
        has_rail: bool,
    ) -> f64 {
        let key = (lane, side_of(side));
        let map = if source {
            &mut self.src_jogs
        } else {
            &mut self.dst_jogs
        };
        let count = map.entry(key).or_default();
        let slot = *count;
        *count += 1;
        let step = slot as f64 * PARALLEL_WIRE_GAP;
        let drop_off = match side {
            PortFace::East => input.gutters.drop_off_r[lane],
            PortFace::West => input.gutters.drop_off_l[lane],
        };
        let base = if has_rail {
            (10.0 + PARALLEL_WIRE_GAP).max(drop_off)
        } else {
            drop_off
        };
        match side {
            PortFace::East => {
                input.columns.box_x[lane] + input.prepared.lane_box_w[lane] + base + step
            }
            PortFace::West => input.columns.box_x[lane] - (base + step),
        }
    }

    fn finish(
        mut self,
        input: &RouteInput<'_, '_>,
        call_plans: Vec<CallPlan>,
        call_bundle_plans: Vec<CallBundlePlan>,
        mut cross_plans: Vec<CrossPlan>,
        mut cross_bundle_plans: Vec<CrossPlan>,
    ) -> RoutePlan {
        let gap_bounds: Vec<GapBounds> = (0..input.prepared.active_lanes.len().saturating_sub(1))
            .map(|lane| GapBounds {
                min_x: input.columns.box_x[lane]
                    + input.prepared.lane_box_w[lane]
                    + input.gutters.drop_off_r[lane],
                max_x: input.columns.box_x[lane + 1] - input.gutters.drop_off_l[lane + 1],
            })
            .collect();
        let mut all_routes: Vec<Vec<Point>> = cross_plans
            .iter_mut()
            .chain(&mut cross_bundle_plans)
            .map(|plan| std::mem::take(&mut plan.points))
            .collect();
        separate_vertical_segments(&mut all_routes, &gap_bounds, None);
        for (plan, points) in cross_plans
            .iter_mut()
            .chain(&mut cross_bundle_plans)
            .zip(all_routes)
        {
            plan.points = points;
        }
        let max_wire_y = cross_plans
            .iter()
            .chain(&cross_bundle_plans)
            .flat_map(|plan| plan.points.iter().map(|point| point.y))
            .fold(0.0, f64::max);
        let content_h = input
            .frames
            .lanes
            .iter()
            .fold(max_wire_y + super::ports::PAD, |max, lane| {
                max.max(lane.frame.y + lane.frame.h)
            });
        // A wide picture is padded to 2:1 to preserve aspect ratio; rows still start directly below the
        // lane headers.
        let height = content_h.max((input.columns.width / super::ports::MAX_RATIO).ceil());
        for plan in &mut cross_plans {
            plan.seg_y = gap_segment_y(&plan.points, plan.gap.2);
            self.wire_segments.extend(points_to_segments(&plan.points));
        }
        for plan in &mut cross_bundle_plans {
            plan.seg_y = gap_segment_y(&plan.points, plan.gap.2);
            self.bundle_segments
                .extend(points_to_segments(&plan.points));
            self.wire_segments
                .extend(parse_bracket_segments(&plan.bracket_paths));
        }
        RoutePlan {
            call_plans,
            call_bundle_plans,
            cross_plans,
            cross_bundle_plans,
            wire_segments: self.wire_segments,
            bundle_segments: self.bundle_segments,
            height,
        }
    }
}

pub(super) fn plan_routes(
    prepared: &PreparedLayout<'_>,
    gutters: &GutterPlan,
    columns: &ColumnPlan,
    frames: &FramePlan,
    boxes: &BoxPlan,
) -> RoutePlan {
    let input = RouteInput {
        prepared,
        gutters,
        columns,
        frames,
        boxes,
    };
    let mut allocator = RouteAllocator::new();
    let call_plans = calls::single(&input, &mut allocator);
    let call_bundle_plans = calls::bundled(&input, &mut allocator);
    let cross_plans = cross::single(&input, &mut allocator);
    let cross_bundle_plans = cross::bundled(&input, &mut allocator);
    allocator.finish(
        &input,
        call_plans,
        call_bundle_plans,
        cross_plans,
        cross_bundle_plans,
    )
}
