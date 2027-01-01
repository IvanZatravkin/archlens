use crate::picture_route::{
    InLaneBundleRouteInput, InLaneCallRouteInput, parse_bracket_segments, points_to_segments,
    route_in_lane_bundle, route_in_lane_call,
};

use super::super::geometry::{Point, Rect};
use super::super::sizing::{Link, has_port};
use super::super::stack::{gap_of, is_down};
use super::{CallBundlePlan, CallPlan, RouteAllocator, RouteInput};

pub(super) fn single(input: &RouteInput<'_, '_>, allocator: &mut RouteAllocator) -> Vec<CallPlan> {
    let direct_gap = |link: Link<'_>| {
        (link.to.abs_diff(link.from) == 1 && !has_port(input.prepared, link))
            .then(|| (link.from.min(link.to), link.from.max(link.to)))
    };
    for key in input
        .prepared
        .calls
        .iter()
        .filter_map(|&link| direct_gap(link))
    {
        *allocator.direct_counts.entry(key).or_default() += 1;
    }
    let plans: Vec<CallPlan> = input
        .prepared
        .calls
        .iter()
        .map(|&link| {
            let from = input
                .boxes
                .frame_of(input.prepared, input.frames, link.from);
            let to = input.boxes.frame_of(input.prepared, input.frames, link.to);
            let down = is_down(link.from, link.to);
            let k = gap_of(link.from, link.to);
            let lane_at = input.prepared.sizing.boxes[link.from].lane;
            let lane = input.frames.lanes[lane_at].frame;
            let between = input.boxes.box_geometry.iter().any(|box_geometry| {
                box_geometry.frame.x == from.x
                    && box_geometry.frame.y > from.y.min(to.y)
                    && box_geometry.frame.y < from.y.max(to.y)
            });
            let from_pin = input.boxes.out_pin(link.from, &link.arrow.from_port);
            let to_pin = input.boxes.in_pin(link.to, &link.arrow.to_port);
            let mut left_gutter =
                lane.x + input.gutters.side_pad_l[lane_at] - input.gutters.gutter_base(lane_at);
            let mut right_gutter = lane.x + lane.w - input.gutters.side_pad_r[lane_at]
                + input.gutters.gutter_base(lane_at);
            let mut gap_y = None;
            let mut center_offset = None;
            if from_pin.is_some() || to_pin.is_some() {
                let start_east =
                    from_pin.map_or(from.x + from.w, |point| point.x) >= from.x + from.w / 2.0;
                let end_east = to_pin.map_or(to.x, |point| point.x) >= to.x + to.w / 2.0;
                let gutter = allocator.alloc_side_gutter(input, lane_at, start_east);
                if start_east {
                    right_gutter = gutter;
                } else {
                    left_gutter = gutter;
                }
                if end_east != start_east {
                    let end_gutter = allocator.alloc_side_gutter(input, lane_at, end_east);
                    if end_east {
                        right_gutter = end_gutter;
                    } else {
                        left_gutter = end_gutter;
                    }
                    gap_y = Some(allocator.turn_gap_y(k, down, from));
                }
            } else if between {
                left_gutter = allocator.alloc_gutter(input, lane_at, 'L');
            } else if let Some(key) = direct_gap(link) {
                let total = allocator.direct_counts.get(&key).copied().unwrap_or(1);
                if total > 1 {
                    let slot = allocator.direct_seen.entry(key).or_default();
                    center_offset = Some((*slot as f64 - (total - 1) as f64 / 2.0) * 20.0);
                    *slot += 1;
                }
            }
            let points = route_in_lane_call(InLaneCallRouteInput {
                from,
                to,
                down,
                between,
                left_gutter,
                right_gutter,
                from_pin,
                to_pin,
                gap_y,
                center_offset,
            });
            allocator.wire_segments.extend(points_to_segments(&points));
            CallPlan {
                from,
                lane,
                down,
                between,
                k,
                points,
            }
        })
        .collect();
    plans
}

pub(super) fn bundled(
    input: &RouteInput<'_, '_>,
    allocator: &mut RouteAllocator,
) -> Vec<CallBundlePlan> {
    let mut plans = Vec::new();
    for bundle in &input.prepared.call_bundles {
        let from = input
            .boxes
            .frame_of(input.prepared, input.frames, bundle.from);
        let to = input
            .boxes
            .frame_of(input.prepared, input.frames, bundle.to);
        let down = is_down(bundle.from, bundle.to);
        let k = gap_of(bundle.from, bundle.to);
        let lane_at = input.prepared.sizing.boxes[bundle.from].lane;
        let lane = input.frames.lanes[lane_at].frame;
        let side_middle = |frame: Rect| Point {
            x: frame.x + frame.w,
            y: frame.y + frame.h / 2.0,
        };
        let src_pins: Vec<Point> = bundle
            .arrows
            .iter()
            .map(|arrow| {
                input
                    .boxes
                    .out_pin(bundle.from, &arrow.from_port)
                    .unwrap_or_else(|| side_middle(from))
            })
            .collect();
        let dst_pins: Vec<Point> = bundle
            .arrows
            .iter()
            .map(|arrow| {
                input
                    .boxes
                    .in_pin(bundle.to, &arrow.to_port)
                    .unwrap_or_else(|| side_middle(to))
            })
            .collect();
        let src_east = src_pins[0].x >= from.x + from.w / 2.0;
        let dst_east = dst_pins[0].x >= to.x + to.w / 2.0;
        let mut left_gutter = lane.x + input.gutters.side_pad_l[lane_at] - 18.0;
        let mut right_gutter = lane.x + lane.w - input.gutters.side_pad_r[lane_at] + 18.0;
        let src_gutter = allocator.alloc_side_gutter(input, lane_at, src_east);
        if src_east {
            right_gutter = src_gutter;
        } else {
            left_gutter = src_gutter;
        }
        if dst_east != src_east {
            let dst_gutter = allocator.alloc_side_gutter(input, lane_at, dst_east);
            if dst_east {
                right_gutter = dst_gutter;
            } else {
                left_gutter = dst_gutter;
            }
        }
        let gap_y = (src_east != dst_east).then(|| allocator.turn_gap_y(k, down, from));
        let route = route_in_lane_bundle(InLaneBundleRouteInput {
            from_frame: from,
            to_frame: to,
            down,
            left_gutter,
            right_gutter,
            src_pins: &src_pins,
            dst_pins: &dst_pins,
            gap_y,
        });
        allocator
            .bundle_segments
            .extend(points_to_segments(&route.points));
        allocator
            .wire_segments
            .extend(parse_bracket_segments(&route.bracket_paths));
        plans.push(CallBundlePlan {
            from,
            lane,
            down,
            k,
            points: route.points,
            bracket_paths: route.bracket_paths,
        });
    }
    plans
}
