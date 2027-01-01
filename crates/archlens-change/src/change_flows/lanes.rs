use std::cell::OnceCell;

use indexmap::IndexMap;

use crate::execution_queries::RuntimeDelta;
use archlens_core::model::{
    AuthoredAnchor, AuthoredFlowLaneSpec, FlowBoxMark, FlowLaneModel, FlowSide, ReviewViewsData,
};

use super::anchors::{Nodes, present, resolve_anchor};
use super::arrows::resolve_arrow;
use super::boxes::resolve_box;

pub(super) fn project_lane<'d>(
    data: &'d ReviewViewsData,
    nodes_by_id: &Nodes,
    side: FlowSide,
    spec: &AuthoredFlowLaneSpec,
    deltas: &OnceCell<Vec<RuntimeDelta<'d>>>,
) -> FlowLaneModel {
    let boxes: Vec<FlowBoxMark> = spec
        .boxes
        .iter()
        .map(|b| resolve_box(data, nodes_by_id, side, b))
        .collect();
    let boxes_by_id: IndexMap<&str, &FlowBoxMark> =
        boxes.iter().map(|b| (b.id.as_str(), b)).collect();
    let anchors = |inputs: &Option<Vec<AuthoredAnchor>>| {
        inputs
            .iter()
            .flatten()
            .map(|a| resolve_anchor(data, nodes_by_id, side, a))
            .collect()
    };
    let arrows = spec
        .arrows
        .iter()
        .map(|a| resolve_arrow(data, nodes_by_id, side, a, &boxes_by_id, deltas))
        .collect();
    FlowLaneModel {
        side,
        label: present(spec.label.as_deref()),
        narrative: present(spec.narrative.as_deref()),
        narrative_origin: "authored".to_owned(),
        witness_links: anchors(&spec.witness_links),
        anchors: anchors(&spec.anchors),
        boxes,
        arrows,
    }
}
