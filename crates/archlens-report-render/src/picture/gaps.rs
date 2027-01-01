use std::collections::HashMap;

use crate::picture_route::PortFace;
use archlens_report_model::records::proof_display;

use super::geometry::TextClass;
use super::gutters::GutterPlan;
use super::labels::{bundle_blocks, label_blocks, visible_proof};
use super::ports::LABEL_W;
use super::sizing::PreparedLayout;
use super::wrap::advance;

pub(super) struct GapPlan {
    pub(super) gap_border_w: Vec<f64>,
    pub(super) max_gap_box: f64,
}

pub(super) fn label_gap_for(
    prepared: &PreparedLayout<'_>,
    from: usize,
    to: usize,
    src_side: PortFace,
) -> usize {
    let lane_count = prepared.active_lanes.len();
    let (from, to) = (
        prepared.sizing.boxes[from].lane,
        prepared.sizing.boxes[to].lane,
    );
    let next = match src_side {
        PortFace::East => Some(from + 1),
        PortFace::West => from.checked_sub(1),
    };
    match next.filter(|&next| next < lane_count) {
        Some(next) => from.min(next),
        None => from.min(to),
    }
}

fn gap_wire_counts(prepared: &PreparedLayout<'_>) -> HashMap<usize, usize> {
    let mut gap_wires: HashMap<usize, usize> = HashMap::new();
    let ends = prepared
        .sizing
        .cross
        .iter()
        .map(|link| (link.from, link.to))
        .chain(
            prepared
                .sizing
                .cross_bundles
                .iter()
                .map(|bundle| (bundle.from, bundle.to)),
        );
    for (from, to) in ends {
        let (from_lane, to_lane) = (
            prepared.sizing.boxes[from].lane,
            prepared.sizing.boxes[to].lane,
        );
        for gap in from_lane.min(to_lane)..from_lane.max(to_lane) {
            *gap_wires.entry(gap).or_default() += 1;
        }
    }
    gap_wires
}

fn gap_label_widths(prepared: &PreparedLayout<'_>) -> HashMap<usize, f64> {
    let mut gap_label_w: HashMap<usize, f64> = HashMap::new();
    let mut bump = |gap: usize, width: f64| {
        let widest = gap_label_w.entry(gap).or_insert(0.0);
        *widest = widest.max(width);
    };
    for &link in &prepared.sizing.cross {
        let (src, _) = prepared.sizing.cross_sides(link);
        let gap = label_gap_for(prepared, link.from, link.to, src);
        for block in label_blocks(link, LABEL_W, &prepared.sizing) {
            bump(gap, advance(block.cls, &block.text));
        }
        if let Some(proof) = visible_proof(link.arrow) {
            let tag = proof_display(proof).short_tag;
            bump(gap, advance(TextClass::Badge, tag) + 10.0);
        }
    }
    for bundle in &prepared.sizing.cross_bundles {
        let gap = label_gap_for(prepared, bundle.from, bundle.to, bundle.src_side);
        for block in bundle_blocks(bundle, LABEL_W, &prepared.sizing) {
            bump(gap, advance(block.cls, &block.text));
        }
    }
    gap_label_w
}

fn gap_border_widths(
    prepared: &PreparedLayout<'_>,
    gutters: &GutterPlan,
    gap_wires: &HashMap<usize, usize>,
    gap_label_w: &HashMap<usize, f64>,
) -> Vec<f64> {
    let last_lane = prepared.active_lanes.len().saturating_sub(1);
    (0..last_lane)
        .map(|gap| {
            let wires = gap_wires.get(&gap).copied().unwrap_or(0);
            let for_wires = if wires > 0 {
                gutters.drop_off_r[gap]
                    + gutters.drop_off_l[gap + 1]
                    + (wires - 1) as f64 * crate::picture_route::PARALLEL_WIRE_GAP
            } else {
                0.0
            };
            let label_need = gap_label_w.get(&gap).copied().unwrap_or(0.0);
            68f64
                .max(for_wires - gutters.side_pad_r[gap] - gutters.side_pad_l[gap + 1])
                .max(if label_need > 0.0 {
                    label_need + 16.0
                } else {
                    0.0
                })
        })
        .collect()
}

pub(super) fn plan_gaps(prepared: &PreparedLayout<'_>, gutters: &GutterPlan) -> GapPlan {
    let gap_wires = gap_wire_counts(prepared);
    let gap_label_w = gap_label_widths(prepared);
    let gap_border_w = gap_border_widths(prepared, gutters, &gap_wires, &gap_label_w);
    let max_gap_box = gap_border_w
        .iter()
        .enumerate()
        .map(|(gap, width)| width + gutters.side_pad_r[gap] + gutters.side_pad_l[gap + 1])
        .fold(96.0, f64::max);
    GapPlan {
        gap_border_w,
        max_gap_box,
    }
}
