use crate::contract_svg::{BundleBracketGeometry, BundleTextLine};
use crate::picture_route::{
    LabelLine, LabelPlacement, PlaceLabelClearInput, RouteSegment, parse_bracket_segments,
    place_label_clear, points_to_segments,
};
use archlens_report_model::records::{ArrowKind, PortDirection};

use super::boxes::BoxPlan;
use super::columns::ColumnPlan;
use super::frames::FramePlan;
use super::geometry::{PictureGeometry, Rect, TextLine};
use super::labels::{
    bundle_blocks, font_size_of, hit_rect, into_wire, label_blocks, lines_from_blocks, placement,
    show_badge, wire_proof_pill,
};
use super::routes::RoutePlan;
use super::sizing::{BundleGroup, Link, PreparedLayout};
use super::stack::{StackPlan, call_label_w};

struct PlaceState {
    placed_rects: Vec<Rect>,
    wires: Vec<super::geometry::WireGeometry>,
    bundles: Vec<BundleBracketGeometry>,
    height: f64,
}

struct CollisionInputs<'a> {
    canvas_w: f64,
    wire_segments: &'a [RouteSegment],
    bundle_segments: &'a [RouteSegment],
    lane_borders: &'a [RouteSegment],
}

struct LabelPlacementGeometry {
    anchor_x: f64,
    preferred_bottom: f64,
    opposite_bottom: Option<f64>,
    preferred_dir: Option<f64>,
    min_x: Option<f64>,
    max_x: Option<f64>,
    within_rect: Option<Rect>,
}

struct LabelPlacementInput<'a, L: LabelLine> {
    collision: &'a CollisionInputs<'a>,
    geometry: LabelPlacementGeometry,
    own_segments: &'a [RouteSegment],
    own_bundle: Option<bool>,
    build_at: &'a dyn Fn(f64, f64) -> LabelPlacement<L>,
}

fn end_panels(prepared: &PreparedLayout<'_>, link: Link<'_>) -> (Option<String>, Option<String>) {
    let panel = |box_index: usize, direction: PortDirection, port: &Option<String>| {
        super::ports::find_box_port(prepared.sizing.boxes[box_index].element, direction, port)
            .map(|port| port.panel_id.clone())
            .filter(|id| !id.is_empty())
    };
    (
        panel(link.from, PortDirection::Output, &link.arrow.from_port),
        panel(link.to, PortDirection::Input, &link.arrow.to_port),
    )
}

fn into_bundle(
    prepared: &PreparedLayout<'_>,
    bundle: &BundleGroup<'_>,
    bracket_paths: Vec<String>,
    points: Vec<super::geometry::Point>,
    lines: Vec<TextLine>,
) -> BundleBracketGeometry {
    BundleBracketGeometry {
        summary: bundle.summary.clone(),
        picture_id: prepared.picture.id.clone(),
        arrow_kind: bundle.arrows[0].arrow_kind.unwrap_or(ArrowKind::Call),
        bracket_paths,
        points,
        lines: lines
            .into_iter()
            .map(|line| BundleTextLine {
                text: line.text,
                cls: line.cls.as_str().to_string(),
                x: line.x,
                y: line.y,
                w: line.w,
                proof_for: line.proof_for,
            })
            .collect(),
    }
}

impl PlaceState {
    fn place_label<L: LabelLine>(
        &mut self,
        input: LabelPlacementInput<'_, L>,
    ) -> LabelPlacement<L> {
        let LabelPlacementInput {
            collision,
            geometry,
            own_segments,
            own_bundle,
            build_at,
        } = input;
        let LabelPlacementGeometry {
            anchor_x,
            preferred_bottom,
            opposite_bottom,
            preferred_dir,
            min_x,
            max_x,
            within_rect,
        } = geometry;
        place_label_clear(PlaceLabelClearInput {
            anchor_x,
            preferred_bottom,
            opposite_bottom,
            preferred_dir,
            min_x,
            max_x,
            within_rect,
            canvas_w: collision.canvas_w,
            canvas_h: self.height,
            placed_rects: &mut self.placed_rects,
            wire_segments: collision.wire_segments,
            bundle_segments: Some(collision.bundle_segments),
            wire_clearance: None,
            bundle_clearance: None,
            own_bundle,
            lane_borders: Some(collision.lane_borders),
            own_segments: Some(own_segments),
            max_route_dist: None,
            font_size_of: &font_size_of,
            build_at,
        })
    }

    fn place_calls(
        &mut self,
        prepared: &PreparedLayout<'_>,
        stacks: &StackPlan,
        collision: &CollisionInputs<'_>,
        plans: &mut [super::routes::CallPlan],
    ) {
        for ((&link, plan), &stacked) in prepared.calls.iter().zip(plans).zip(&stacks.call_stack) {
            let own = points_to_segments(&plan.points);
            let width_limit = call_label_w(prepared, link.from);
            let placed = self.place_label(LabelPlacementInput {
                collision,
                geometry: LabelPlacementGeometry {
                    anchor_x: plan.from.x + if plan.between { 4.0 } else { 8.0 },
                    preferred_bottom: stacks.preferred(plan.down, plan.from, plan.k, stacked),
                    opposite_bottom: None,
                    preferred_dir: Some(if plan.down { 1.0 } else { -1.0 }),
                    min_x: Some(plan.lane.x),
                    max_x: Some(plan.lane.x + plan.lane.w),
                    within_rect: Some(plan.lane),
                },
                own_segments: &own,
                own_bundle: None,
                build_at: &|x, bottom| {
                    let blocks = label_blocks(link, width_limit, &prepared.sizing);
                    let lines = lines_from_blocks(&blocks, x, bottom, false);
                    let pill = wire_proof_pill(link.arrow, x, &lines, bottom, false);
                    placement(lines, pill)
                },
            });
            let ends = [plan.points[0], plan.points[plan.points.len() - 1]];
            let points = std::mem::take(&mut plan.points);
            self.wires.push(into_wire(
                link.arrow,
                points,
                ends,
                placed,
                show_badge(link, &prepared.sizing),
                end_panels(prepared, link),
            ));
        }
    }

    fn place_call_bundles(
        &mut self,
        prepared: &PreparedLayout<'_>,
        stacks: &StackPlan,
        collision: &CollisionInputs<'_>,
        plans: &mut [super::routes::CallBundlePlan],
    ) {
        for ((bundle, plan), &stacked) in prepared
            .call_bundles
            .iter()
            .zip(plans)
            .zip(&stacks.bundle_stack)
        {
            let blocks = bundle_blocks(
                bundle,
                call_label_w(prepared, bundle.from),
                &prepared.sizing,
            );
            let mut own = points_to_segments(&plan.points);
            own.extend(parse_bracket_segments(&plan.bracket_paths));
            let placed = self.place_label(LabelPlacementInput {
                collision,
                geometry: LabelPlacementGeometry {
                    anchor_x: plan.from.x + 8.0,
                    preferred_bottom: stacks.preferred(plan.down, plan.from, plan.k, stacked),
                    opposite_bottom: None,
                    preferred_dir: Some(if plan.down { 1.0 } else { -1.0 }),
                    min_x: Some(plan.lane.x),
                    max_x: Some(plan.lane.x + plan.lane.w),
                    within_rect: Some(plan.lane),
                },
                own_segments: &own,
                own_bundle: Some(true),
                build_at: &|x, bottom| {
                    placement(lines_from_blocks(&blocks, x, bottom, false), None)
                },
            });
            self.bundles.push(into_bundle(
                prepared,
                bundle,
                std::mem::take(&mut plan.bracket_paths),
                std::mem::take(&mut plan.points),
                placed.lines,
            ));
        }
    }

    fn place_cross_wires(
        &mut self,
        prepared: &PreparedLayout<'_>,
        collision: &CollisionInputs<'_>,
        plans: &mut [super::routes::CrossPlan],
    ) {
        for (&link, plan) in prepared.sizing.cross.iter().zip(plans) {
            let (gap_left, gap_right, gap_mid) = plan.gap;
            let preferred_bottom = plan.seg_y - 9.0;
            let blocks = label_blocks(link, super::ports::LABEL_W, &prepared.sizing);
            let build_at = |x: f64, bottom: f64| {
                let lines = lines_from_blocks(&blocks, x, bottom, true);
                let pill = wire_proof_pill(link.arrow, x, &lines, bottom, true);
                placement(lines, pill)
            };
            let sample = build_at(gap_mid, preferred_bottom);
            let sample_top = sample
                .lines
                .iter()
                .map(|line| hit_rect(line).y)
                .chain(sample.proof_pill.as_ref().map(|pill| pill.rect.y))
                .reduce(f64::min);
            let own = points_to_segments(&plan.points);
            let placed = self.place_label(LabelPlacementInput {
                collision,
                geometry: LabelPlacementGeometry {
                    anchor_x: gap_mid,
                    preferred_bottom,
                    opposite_bottom: sample_top
                        .map(|top| plan.seg_y + 7.0 + (preferred_bottom - top)),
                    preferred_dir: None,
                    min_x: Some(gap_left),
                    max_x: Some(gap_right),
                    within_rect: None,
                },
                own_segments: &own,
                own_bundle: None,
                build_at: &build_at,
            });
            self.wires.push(into_wire(
                link.arrow,
                std::mem::take(&mut plan.points),
                plan.pins,
                placed,
                show_badge(link, &prepared.sizing),
                end_panels(prepared, link),
            ));
        }
    }

    fn place_cross_bundles(
        &mut self,
        prepared: &PreparedLayout<'_>,
        collision: &CollisionInputs<'_>,
        plans: &mut [super::routes::CrossPlan],
    ) {
        for (bundle, plan) in prepared.sizing.cross_bundles.iter().zip(plans) {
            let (gap_left, gap_right, gap_mid) = plan.gap;
            let blocks = bundle_blocks(bundle, super::ports::LABEL_W, &prepared.sizing);
            let preferred_bottom = plan.seg_y - 10.0;
            let build_at =
                |x: f64, bottom: f64| placement(lines_from_blocks(&blocks, x, bottom, true), None);
            let rects: Vec<Rect> = build_at(gap_mid, preferred_bottom)
                .lines
                .iter()
                .map(hit_rect)
                .collect();
            let sample_top = rects
                .iter()
                .fold(f64::INFINITY, |min, rect| min.min(rect.y));
            let opposite_bottom = plan.seg_y + 8.0 + (preferred_bottom - sample_top);
            // A tall member-label block may need more canvas below the trunk than the lanes and wires
            // alone.
            if sample_top < 0.0 {
                let bottom = rects
                    .iter()
                    .fold(f64::NEG_INFINITY, |max, rect| max.max(rect.y + rect.h));
                self.height = self
                    .height
                    .max((bottom + opposite_bottom - preferred_bottom + super::ports::PAD).ceil());
            }
            let mut own = points_to_segments(&plan.points);
            own.extend(parse_bracket_segments(&plan.bracket_paths));
            let placed = self.place_label(LabelPlacementInput {
                collision,
                geometry: LabelPlacementGeometry {
                    anchor_x: gap_mid,
                    preferred_bottom,
                    opposite_bottom: Some(opposite_bottom),
                    preferred_dir: None,
                    min_x: Some(gap_left),
                    max_x: Some(gap_right),
                    within_rect: None,
                },
                own_segments: &own,
                own_bundle: Some(true),
                build_at: &build_at,
            });
            self.bundles.push(into_bundle(
                prepared,
                bundle,
                std::mem::take(&mut plan.bracket_paths),
                std::mem::take(&mut plan.points),
                placed.lines,
            ));
        }
    }
}

pub(super) fn place_picture(
    prepared: &PreparedLayout<'_>,
    columns: &ColumnPlan,
    stacks: &StackPlan,
    frames: &FramePlan,
    boxes: &BoxPlan,
    route: RoutePlan,
) -> PictureGeometry {
    let RoutePlan {
        mut call_plans,
        mut call_bundle_plans,
        mut cross_plans,
        mut cross_bundle_plans,
        wire_segments,
        bundle_segments,
        height,
    } = route;
    let collision = CollisionInputs {
        canvas_w: columns.width,
        wire_segments: &wire_segments,
        bundle_segments: &bundle_segments,
        lane_borders: &boxes.lane_borders,
    };
    let mut state = PlaceState {
        placed_rects: boxes.placed_rects.clone(),
        wires: Vec::new(),
        bundles: Vec::new(),
        height,
    };
    state.place_calls(prepared, stacks, &collision, &mut call_plans);
    state.place_call_bundles(prepared, stacks, &collision, &mut call_bundle_plans);
    state.place_cross_wires(prepared, &collision, &mut cross_plans);
    state.place_cross_bundles(prepared, &collision, &mut cross_bundle_plans);
    PictureGeometry {
        picture: prepared.picture.clone(),
        width: columns.width,
        height: state.height,
        lanes: frames.lanes.clone(),
        boxes: boxes.box_geometry.clone(),
        wires: state.wires,
        bundles: (!state.bundles.is_empty()).then_some(state.bundles),
        empty: boxes.empty.clone(),
    }
}
