use std::collections::HashMap;

use archlens_core::js::number_to_string as num;

use crate::elk::ElkLayout;
use archlens_report_model::records::NOT_ANALYSED;

use super::gaps::GapPlan;
use super::geometry::{TextClass, TextLine};
use super::gutters::GutterPlan;
use super::ports::{LANE_PAD, NODE_GAP, PAD, has_explicit_ports};
use super::sizing::{PreparedLayout, empty_text};
use super::wrap::{TextBlock, stack};

pub(super) struct ColumnPlan {
    pub(super) elk_ports: HashMap<String, f64>,
    pub(super) lane_w: Vec<f64>,
    pub(super) lane_x: Vec<f64>,
    pub(super) box_x: Vec<f64>,
    pub(super) lane_headers: Vec<(Vec<TextLine>, f64)>,
    pub(super) header_h: f64,
    pub(super) width: f64,
}

fn elk_children(prepared: &PreparedLayout<'_>, gutters: &GutterPlan) -> Vec<serde_json::Value> {
    let children = prepared
        .sizing
        .boxes
        .iter()
        .enumerate()
        .map(|(index, placed)| {
            serde_json::json!({
                "id": placed.element.id,
                "width": placed.box_w,
                "height": gutters.height_of(prepared, index),
                "layoutOptions": {
                    "elk.partitioning.partition": placed.lane.to_string(),
                    "elk.portConstraints": if has_explicit_ports(placed.element) { "FIXED_POS" } else { "FIXED_SIDE" },
                },
                "ports": prepared.sizing.elk_ports(index),
            })
        });
    children
        .chain(prepared.empty_lanes.iter().map(|&lane| {
            serde_json::json!({
                "id": format!("empty:{lane}"),
                "width": prepared.lane_box_w[lane],
                "height": (empty_text(prepared, lane).len() as f64 * super::sizing::caption_line() + 2.0 * PAD).max(60.0),
                "layoutOptions": { "elk.partitioning.partition": lane.to_string() },
            })
        }))
        .collect()
}

fn elk_edges(prepared: &PreparedLayout<'_>) -> Vec<serde_json::Value> {
    prepared
        .sizing
        .cross
        .iter()
        .map(|link| {
            serde_json::json!({
                "id": link.arrow.id,
                "sources": [prepared.sizing.cross_src_port(*link)],
                "targets": [prepared.sizing.cross_dst_port(*link)],
            })
        })
        .chain(prepared.sizing.cross_bundles.iter().map(|bundle| {
            serde_json::json!({
                "id": format!("bundle:{}", bundle.summary.id),
                "sources": [bundle.src_port_id],
                "targets": [bundle.dst_port_id],
            })
        }))
        .collect()
}

fn elk_graph(
    prepared: &PreparedLayout<'_>,
    gaps: &GapPlan,
    children: Vec<serde_json::Value>,
    edges: Vec<serde_json::Value>,
) -> serde_json::Value {
    serde_json::json!({
        "id": prepared.picture.id,
        "layoutOptions": {
            "elk.algorithm": "layered",
            "elk.direction": "RIGHT",
            "elk.edgeRouting": "ORTHOGONAL",
            "elk.randomSeed": "42",
            "elk.separateConnectedComponents": "false",
            "elk.partitioning.activate": "true",
            "elk.layered.crossingMinimization.forceNodeModelOrder": "true",
            "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
            "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
            "elk.spacing.nodeNode": NODE_GAP.to_string(),
            "elk.spacing.edgeNode": "16",
            "elk.spacing.edgeEdge": "14",
            "elk.layered.spacing.nodeNodeBetweenLayers": num(gaps.max_gap_box),
            "elk.padding": format!("[top=0,left={LANE_PAD},bottom=0,right={LANE_PAD}]"),
        },
        "children": children,
        "edges": edges,
    })
}

fn read_elk_ports(result: &serde_json::Value) -> HashMap<String, f64> {
    result["children"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|child| {
            child["ports"].as_array().into_iter().flatten().map(|port| {
                (
                    port["id"]
                        .as_str()
                        .expect("validated ELK port id")
                        .to_string(),
                    port["y"].as_f64().expect("ELK port y"),
                )
            })
        })
        .collect()
}

fn lane_positions(
    prepared: &PreparedLayout<'_>,
    gutters: &GutterPlan,
    gaps: &GapPlan,
) -> (Vec<f64>, Vec<f64>, Vec<f64>, f64) {
    let lane_count = prepared.active_lanes.len();
    let last_lane = lane_count.saturating_sub(1);
    let lane_w: Vec<f64> = (0..lane_count)
        .map(|lane| gutters.side_pad_l[lane] + prepared.lane_box_w[lane] + gutters.side_pad_r[lane])
        .collect();
    let mut lane_x = Vec::new();
    let mut total_w = 0.0;
    for lane in 0..lane_count {
        lane_x.push(total_w);
        total_w += lane_w[lane]
            + if lane < last_lane {
                gaps.gap_border_w[lane]
            } else {
                0.0
            };
    }
    let box_x: Vec<f64> = (0..lane_count)
        .map(|lane| lane_x[lane] + gutters.side_pad_l[lane])
        .collect();
    (lane_w, lane_x, box_x, total_w.max(1.0))
}

fn lane_headers(prepared: &PreparedLayout<'_>, lane_w: &[f64]) -> (Vec<(Vec<TextLine>, f64)>, f64) {
    let headers: Vec<(Vec<TextLine>, f64)> = prepared
        .active_lanes
        .iter()
        .enumerate()
        .map(|(index, lane)| {
            let width = lane_w[index] - 2.0 * PAD;
            let mut blocks: Vec<TextBlock> = vec![(TextClass::Lane, lane.label.clone(), width)];
            if let Some(caption) = lane
                .caption
                .as_deref()
                .filter(|caption| !caption.is_empty())
            {
                blocks.push((TextClass::Caption, caption.to_string(), width));
            }
            if lane
                .context
                .as_deref()
                .filter(|context| !context.is_empty())
                .is_none()
            {
                blocks.push((TextClass::Note, NOT_ANALYSED.to_string(), width));
            }
            stack(&blocks, 0.0, 0.0)
        })
        .collect();
    let header_h = headers
        .iter()
        .fold(f64::NEG_INFINITY, |max, header| max.max(header.1))
        + 2.0 * PAD;
    (headers, header_h)
}

pub(super) fn plan_columns(
    prepared: &PreparedLayout<'_>,
    gutters: &GutterPlan,
    gaps: &GapPlan,
    elk: &mut ElkLayout,
) -> Result<ColumnPlan, archlens_report_model::doc::ReportFileError> {
    let children = elk_children(prepared, gutters);
    let edges = elk_edges(prepared);
    let graph = elk_graph(prepared, gaps, children, edges);
    let result = elk.layout(&prepared.picture.id, &graph)?;
    let elk_ports = read_elk_ports(&result);
    let (lane_w, lane_x, box_x, width) = lane_positions(prepared, gutters, gaps);
    let (lane_headers, header_h) = lane_headers(prepared, &lane_w);
    Ok(ColumnPlan {
        elk_ports,
        lane_w,
        lane_x,
        box_x,
        lane_headers,
        header_h,
        width,
    })
}
