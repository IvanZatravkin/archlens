use crate::picture_route::{CrossLaneRouteInput, build_cross_lane_route};
use archlens_report_model::records::PortDirection;

use super::super::geometry::Point;
use super::super::ports::find_box_port;
use super::super::sizing::BundleGroup;
use super::super::svg::cross_bundle_brackets;
use super::{CrossPlan, RouteAllocator, RouteInput};

pub(super) fn single(input: &RouteInput<'_, '_>, allocator: &mut RouteAllocator) -> Vec<CrossPlan> {
    let mut plans = Vec::new();
    for &link in &input.prepared.sizing.cross {
        let (src_side, dst_side) = input.prepared.sizing.cross_sides(link);
        let src = input
            .boxes
            .out_pin(link.from, &link.arrow.from_port)
            .unwrap_or_else(|| {
                let id = input.prepared.sizing.cross_src_port(link);
                input.prepared.sizing.resolve_port_pos(
                    &input.frames.frames,
                    &input.columns.elk_ports,
                    link.from,
                    &id,
                    None,
                    src_side,
                )
            });
        let dst = input
            .boxes
            .in_pin(link.to, &link.arrow.to_port)
            .unwrap_or_else(|| {
                let id = input.prepared.sizing.cross_dst_port(link);
                input.prepared.sizing.resolve_port_pos(
                    &input.frames.frames,
                    &input.columns.elk_ports,
                    link.to,
                    &id,
                    None,
                    dst_side,
                )
            });
        let src_jog_x = allocator.jog_x(
            input,
            true,
            input.prepared.sizing.boxes[link.from].lane,
            src_side,
            false,
        );
        let dst_jog_x = allocator.jog_x(
            input,
            false,
            input.prepared.sizing.boxes[link.to].lane,
            dst_side,
            false,
        );
        plans.push(CrossPlan {
            points: build_cross_lane_route(CrossLaneRouteInput {
                src_pin: src,
                dst_pin: dst,
                src_side,
                dst_side,
                src_jog_x,
                dst_jog_x,
                crossed: input
                    .frames
                    .routes
                    .get(link.arrow.id.as_str())
                    .map_or(&[][..], Vec::as_slice),
            }),
            pins: [src, dst],
            bracket_paths: Vec::new(),
            gap: allocator.gap_span(input, link.from, link.to, src_side),
            seg_y: 0.0,
        });
    }
    plans
}

pub(super) fn bundled(
    input: &RouteInput<'_, '_>,
    allocator: &mut RouteAllocator,
) -> Vec<CrossPlan> {
    let mut plans = Vec::new();
    for bundle in &input.prepared.sizing.cross_bundles {
        let from = input
            .boxes
            .frame_of(input.prepared, input.frames, bundle.from);
        let to = input
            .boxes
            .frame_of(input.prepared, input.frames, bundle.to);
        let src_pins = bundle_pins(input, bundle, PortDirection::Output);
        let dst_pins = bundle_pins(input, bundle, PortDirection::Input);
        let (src_mid, dst_end, has_dst_rail, bracket_paths) = cross_bundle_brackets(
            from,
            to,
            bundle.src_side,
            bundle.dst_side,
            &src_pins,
            &dst_pins,
        );
        let src_jog_x = allocator.jog_x(
            input,
            true,
            input.prepared.sizing.boxes[bundle.from].lane,
            bundle.src_side,
            true,
        );
        let dst_jog_x = allocator.jog_x(
            input,
            false,
            input.prepared.sizing.boxes[bundle.to].lane,
            bundle.dst_side,
            has_dst_rail,
        );
        let gap = allocator.gap_span(input, bundle.from, bundle.to, bundle.src_side);
        plans.push(CrossPlan {
            points: build_cross_lane_route(CrossLaneRouteInput {
                src_pin: src_mid,
                dst_pin: dst_end,
                src_side: bundle.src_side,
                dst_side: bundle.dst_side,
                src_jog_x,
                dst_jog_x,
                crossed: input
                    .frames
                    .routes
                    .get(bundle.summary.id.as_str())
                    .map_or(&[][..], Vec::as_slice),
            }),
            pins: [src_mid, dst_end],
            bracket_paths,
            gap,
            seg_y: 0.0,
        });
    }
    plans
}

fn bundle_pins(
    input: &RouteInput<'_, '_>,
    bundle: &BundleGroup<'_>,
    direction: PortDirection,
) -> Vec<Point> {
    let (box_index, port_id, side) = match direction {
        PortDirection::Output => (bundle.from, &bundle.src_port_id, bundle.src_side),
        PortDirection::Input => (bundle.to, &bundle.dst_port_id, bundle.dst_side),
    };
    bundle
        .arrows
        .iter()
        .map(|arrow| {
            let authored = match direction {
                PortDirection::Output => &arrow.from_port,
                PortDirection::Input => &arrow.to_port,
            };
            let pin = match direction {
                PortDirection::Output => input.boxes.out_pin(box_index, authored),
                PortDirection::Input => input.boxes.in_pin(box_index, authored),
            };
            pin.unwrap_or_else(|| {
                let port = find_box_port(
                    input.prepared.sizing.boxes[box_index].element,
                    direction,
                    authored,
                );
                input.prepared.sizing.resolve_port_pos(
                    &input.frames.frames,
                    &input.columns.elk_ports,
                    box_index,
                    port_id,
                    port,
                    side,
                )
            })
        })
        .collect()
}
