use std::collections::{HashMap, HashSet};

use crate::elk::ElkLayout;
use archlens_report_model::contract_proof::{select_arrow_bundles, worst_proof};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::records::{
    ElementKind, PortBundleSummary, PortDirection, ProofLevel, ReportElement, ReportLane,
    ReportPicture, ReportTypeModel,
};

use super::boxes::build_boxes;
use super::columns::plan_columns;
use super::frames::plan_frames;
use super::gaps::plan_gaps;
use super::gutters::plan_gutters;
use super::place::place_picture;
use super::ports::{BOX_W, TypeDefs, box_min_width, box_text, check_layout_values};
use super::routes::plan_routes;
use super::sizing::{BundleGroup, Link, Placed, PreparedLayout, Sizing};
use super::stack::plan_stack;
use super::wrap::stack;

/// Lays out one picture: lanes are columns, boxes keep authored row order, and cross-lane wires
/// run through the gaps between columns.
pub(crate) fn layout_picture(
    lanes: &[ReportLane],
    type_models: &[ReportTypeModel],
    picture: &ReportPicture,
    elk: &mut ElkLayout,
) -> Result<super::geometry::PictureGeometry, ReportFileError> {
    let prepared = prepare_layout(lanes, type_models, picture)?;
    let gutters = plan_gutters(&prepared);
    let gaps = plan_gaps(&prepared, &gutters);
    let columns = plan_columns(&prepared, &gutters, &gaps, elk)?;
    let stacks = plan_stack(&prepared);
    let frames = plan_frames(&prepared, &gutters, &gaps, &columns, &stacks);
    let boxes = build_boxes(&prepared, &frames);
    let routes = plan_routes(&prepared, &gutters, &columns, &frames, &boxes);
    Ok(place_picture(
        &prepared, &columns, &stacks, &frames, &boxes, routes,
    ))
}

fn prepare_layout<'a>(
    lanes: &'a [ReportLane],
    type_models: &'a [ReportTypeModel],
    picture: &'a ReportPicture,
) -> Result<PreparedLayout<'a>, ReportFileError> {
    let raw_boxes: Vec<&ReportElement> = picture
        .elements
        .iter()
        .filter(|element| element.kind == ElementKind::Box)
        .collect();
    let active_lanes = active_lanes(lanes, picture, &raw_boxes);
    let lane_count = active_lanes.len();
    let lane_index: HashMap<&str, usize> = active_lanes
        .iter()
        .enumerate()
        .map(|(index, lane)| (lane.id.as_str(), index))
        .collect();
    let types: TypeDefs<'_> = type_models
        .iter()
        .map(|model| (model.id.as_str(), model))
        .collect();
    let target_port_box_w = if lane_count <= 2 { 360.0 } else { 308.0 };
    check_layout_values(picture, &types, target_port_box_w)?;

    let lane_box_w = lane_box_widths(
        lane_count,
        &raw_boxes,
        &lane_index,
        &types,
        target_port_box_w,
    );
    let boxes = size_boxes(&raw_boxes, &lane_index, &lane_box_w)?;
    let index: HashMap<&str, usize> = boxes
        .iter()
        .enumerate()
        .map(|(index, placed)| (placed.element.id.as_str(), index))
        .collect();
    let all_arrows: Vec<&ReportElement> = picture
        .elements
        .iter()
        .filter(|element| element.kind == ElementKind::Arrow)
        .collect();
    let arrow_by_id: HashMap<&str, &ReportElement> = all_arrows
        .iter()
        .map(|&arrow| (arrow.id.as_str(), arrow))
        .collect();
    let summaries = bundle_summaries(picture, &all_arrows, &raw_boxes, &arrow_by_id);
    let (cross_bundles, call_bundles, bundled) =
        group_bundles(summaries, &index, &boxes, &arrow_by_id);
    let (cross, calls) = partition_links(&all_arrows, &bundled, &index, &boxes);
    let empty_lanes = (0..lane_count)
        .filter(|&lane| !boxes.iter().any(|placed| placed.lane == lane))
        .collect();

    Ok(PreparedLayout {
        picture,
        active_lanes,
        lane_box_w,
        sizing: Sizing {
            boxes,
            types,
            target_port_box_w,
            cross,
            cross_bundles,
        },
        calls,
        call_bundles,
        empty_lanes,
        index,
    })
}

fn active_lanes<'a>(
    lanes: &'a [ReportLane],
    picture: &ReportPicture,
    raw_boxes: &[&ReportElement],
) -> Vec<&'a ReportLane> {
    let raw_lane_index: HashMap<&str, usize> = lanes
        .iter()
        .enumerate()
        .map(|(index, lane)| (lane.id.as_str(), index))
        .collect();
    let lane_of = |element: &ReportElement, index: &HashMap<&str, usize>| {
        element
            .lane
            .as_deref()
            .and_then(|lane| index.get(lane).copied())
    };
    let picture_empty = picture.empty.as_deref().filter(|empty| !empty.is_empty());
    let mut active: Vec<&ReportLane> = lanes
        .iter()
        .enumerate()
        .filter(|&(index, lane)| {
            raw_boxes
                .iter()
                .any(|element| lane_of(element, &raw_lane_index) == Some(index))
                || picture
                    .lane_empty
                    .as_ref()
                    .and_then(|empty| empty.get(&lane.id))
                    .is_some_and(|text| !text.is_empty())
                || (picture.level != Some(archlens_report_model::records::PictureLevel::Detail)
                    && picture_empty.is_some())
        })
        .map(|(_, lane)| lane)
        .collect();
    if active.is_empty() {
        active = lanes.iter().collect();
    }
    active
}

fn lane_box_widths(
    lane_count: usize,
    raw_boxes: &[&ReportElement],
    lane_index: &HashMap<&str, usize>,
    types: &TypeDefs<'_>,
    target_port_box_w: f64,
) -> Vec<f64> {
    (0..lane_count)
        .map(|lane| {
            raw_boxes
                .iter()
                .filter(|element| {
                    element
                        .lane
                        .as_deref()
                        .and_then(|id| lane_index.get(id).copied())
                        == Some(lane)
                })
                .fold(BOX_W, |width, element| {
                    width.max(box_min_width(element, types, target_port_box_w))
                })
        })
        .collect()
}

fn size_boxes<'a>(
    raw_boxes: &[&'a ReportElement],
    lane_index: &HashMap<&str, usize>,
    lane_box_w: &[f64],
) -> Result<Vec<Placed<'a>>, ReportFileError> {
    let mut boxes: Vec<Placed<'a>> = raw_boxes
        .iter()
        .map(|&element| {
            // A lane id the report reads as absent (`0`, `""`) passes the check and leaves its boxes
            // without a lane; TypeScript's layout throws there too.
            let Some(lane) = element
                .lane
                .as_deref()
                .and_then(|id| lane_index.get(id).copied())
            else {
                let message = format!("box {} is in no lane of the report", element.id);
                return Err(ReportFileError(message));
            };
            let box_w = lane_box_w[lane];
            let header_offset = if element.marker.is_some()
                && element.zoom.as_deref().is_some_and(|zoom| !zoom.is_empty())
            {
                2.0
            } else {
                0.0
            };
            Ok(Placed {
                element,
                lane,
                box_w,
                header_offset,
                text_height: stack(&box_text(element, box_w), 0.0, 0.0).1 + header_offset,
            })
        })
        .collect::<Result<_, _>>()?;
    // Boxes are sorted by (lane, row), so list position is vertical order even when rows are
    // omitted or equal.
    boxes.sort_by(|a, b| {
        a.lane.cmp(&b.lane).then_with(|| {
            let row = |placed: &Placed<'_>| placed.element.row.unwrap_or(0.0);
            row(a)
                .partial_cmp(&row(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
    });
    Ok(boxes)
}

fn bundle_summaries(
    picture: &ReportPicture,
    all_arrows: &[&ReportElement],
    raw_boxes: &[&ReportElement],
    arrow_by_id: &HashMap<&str, &ReportElement>,
) -> Vec<PortBundleSummary> {
    if !picture.bundles.is_empty() {
        return picture.bundles.clone();
    }
    // Resolve decides a report's bundles; a hand-built picture gets the same rule from the shared
    // selector.
    let arrows: Vec<ReportElement> = all_arrows.iter().map(|&arrow| arrow.clone()).collect();
    let boxes: Vec<ReportElement> = raw_boxes.iter().map(|&element| element.clone()).collect();
    select_arrow_bundles(picture.level, picture.bundle, &arrows, &boxes)
        .into_iter()
        .map(|selection| {
            let proofs: Vec<ProofLevel> = selection
                .arrow_ids
                .iter()
                .map(|id| {
                    arrow_by_id[id.as_str()]
                        .arrow_proof
                        .as_ref()
                        .map_or(ProofLevel::Authored, |proof| proof.proof)
                })
                .collect();
            PortBundleSummary {
                panel_id: format!("{}-bundle-{}", picture.id, selection.key),
                proof: worst_proof(&proofs),
                id: selection.key,
                from: selection.from,
                to: selection.to,
                arrow_ids: selection.arrow_ids,
                port_names: selection.port_names,
                label: selection.label,
            }
        })
        .collect()
}

fn group_bundles<'a>(
    summaries: Vec<PortBundleSummary>,
    index: &HashMap<&str, usize>,
    boxes: &[Placed<'a>],
    arrow_by_id: &HashMap<&str, &'a ReportElement>,
) -> (Vec<BundleGroup<'a>>, Vec<BundleGroup<'a>>, HashSet<&'a str>) {
    let mut bundled: HashSet<&'a str> = HashSet::new();
    let mut cross_bundles = Vec::new();
    let mut call_bundles = Vec::new();
    for summary in summaries {
        let arrows: Vec<&ReportElement> = summary
            .arrow_ids
            .iter()
            .map(|id| arrow_by_id[id.as_str()])
            .collect();
        let from = index[summary.from.as_deref().unwrap_or_default()];
        let to = index[summary.to.as_deref().unwrap_or_default()];
        let (from_box, to_box) = (&boxes[from], &boxes[to]);
        let right = to_box.lane > from_box.lane;
        let has_out = arrows.iter().any(|arrow| {
            super::ports::find_box_port(from_box.element, PortDirection::Output, &arrow.from_port)
                .is_some()
        });
        let has_in = arrows.iter().any(|arrow| {
            super::ports::find_box_port(to_box.element, PortDirection::Input, &arrow.to_port)
                .is_some()
        });
        let mid = arrows[arrows.len() / 2];
        let src_port_id = match super::ports::find_box_port(
            from_box.element,
            PortDirection::Output,
            &mid.from_port,
        ) {
            Some(port) => format!("port:{}:out:{}", from_box.element.id, port.id),
            None => format!("bundle:{}:s", summary.id),
        };
        let dst_port_id =
            match super::ports::find_box_port(to_box.element, PortDirection::Input, &mid.to_port) {
                Some(port) => format!("port:{}:in:{}", to_box.element.id, port.id),
                None => format!("bundle:{}:t", summary.id),
            };
        bundled.extend(arrows.iter().map(|arrow| arrow.id.as_str()));
        let group = BundleGroup {
            summary,
            arrows,
            from,
            to,
            src_side: if has_out || right {
                crate::picture_route::PortFace::East
            } else {
                crate::picture_route::PortFace::West
            },
            dst_side: if has_in || right {
                crate::picture_route::PortFace::West
            } else {
                crate::picture_route::PortFace::East
            },
            src_port_id,
            dst_port_id,
        };
        if from_box.lane != to_box.lane {
            cross_bundles.push(group);
        } else {
            call_bundles.push(group);
        }
    }
    (cross_bundles, call_bundles, bundled)
}

fn partition_links<'a>(
    all_arrows: &[&'a ReportElement],
    bundled: &HashSet<&str>,
    index: &HashMap<&str, usize>,
    boxes: &[Placed<'a>],
) -> (Vec<Link<'a>>, Vec<Link<'a>>) {
    // A backward arrow draws no wire: its `↺` chip on the consumer's input port is its whole
    // rendering.
    all_arrows
        .iter()
        .filter(|arrow| arrow.backward != Some(true) && !bundled.contains(arrow.id.as_str()))
        .map(|&arrow| Link {
            arrow,
            from: index[arrow.from.as_deref().expect("an arrow names its boxes")],
            to: index[arrow.to.as_deref().expect("an arrow names its boxes")],
        })
        .partition(|link| boxes[link.from].lane != boxes[link.to].lane)
}
