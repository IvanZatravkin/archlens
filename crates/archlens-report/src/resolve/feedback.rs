use indexmap::IndexMap;

use crate::check::{CheckState, CheckedPictureInfo};
use crate::contract_proof::normalize_port_id;
use crate::resolution::{non_null, truthy};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{
    js_string, js_string_or_empty, not_a_function, optional_list, same_value_zero, unreadable,
};
use archlens_report_model::model::{FlowSide, PortFeedback, ProofLevel};

pub(super) struct Picture<'a> {
    id: String,
    side: FlowSide,
    info: Option<&'a CheckedPictureInfo>,
    boxes: Vec<&'a RawMap>,
    arrows: Vec<&'a RawMap>,
    feedback: IndexMap<String, Vec<PortFeedback>>,
}

impl<'a> Picture<'a> {
    pub(super) fn new(
        id: String,
        side: FlowSide,
        info: Option<&'a CheckedPictureInfo>,
        boxes: Vec<&'a RawMap>,
        arrows: Vec<&'a RawMap>,
        state: &CheckState,
        lanes: &[&RawMap],
    ) -> Self {
        let feedback = backward_feedback(state, lanes, info, &boxes, &arrows);
        Self {
            id,
            side,
            info,
            boxes,
            arrows,
            feedback,
        }
    }

    pub(super) fn id(&self) -> &str {
        &self.id
    }

    pub(super) fn side(&self) -> FlowSide {
        self.side
    }

    pub(super) fn info(&self) -> Option<&'a CheckedPictureInfo> {
        self.info
    }

    pub(super) fn boxes(&self) -> &[&'a RawMap] {
        &self.boxes
    }

    pub(super) fn arrows(&self) -> &[&'a RawMap] {
        &self.arrows
    }

    pub(super) fn feedback(&self, element: &str, port: &str) -> Option<&[PortFeedback]> {
        self.feedback
            .get(&format!("{element}\0{port}"))
            .map(Vec::as_slice)
    }

    pub(super) fn is_backward(
        &self,
        state: &CheckState,
        lanes: &[&RawMap],
        arrow: &RawMap,
    ) -> Option<bool> {
        is_backward(state, lanes, &self.boxes, arrow)
    }
}

/// `value.first ?? value.second`, printed.
pub(super) fn text_or(map: &RawMap, first: &str, second: &str) -> String {
    js_string(non_null(map, first).or_else(|| map.get(second)))
}

/// `new Map(items.map((item) => [item.id, item])).get(id)`.
pub(super) fn by_id<'a>(items: &[&'a RawMap], id: Option<&Raw>) -> Option<&'a RawMap> {
    items
        .iter()
        .rev()
        .find(|item| same_value_zero(item.get("id"), id))
        .copied()
}

pub(super) fn port_id(port: &Raw) -> Result<String, ReportFileError> {
    match port {
        Raw::Map(map) => normalize_port_id(map),
        Raw::Null => Err(unreadable(Some(port), "id")),
        _ => Err(not_a_function(None, "port.name", "trim")),
    }
}

/// The authored ports of one direction of a box, with their normalised ids.
pub(super) fn port_specs<'a>(
    element: &'a RawMap,
    key: &str,
) -> Result<Vec<(String, &'a RawMap)>, ReportFileError> {
    let mut specs = Vec::new();
    for port in optional_list(element.get(key), &format!("(el.{key} ?? [])"), "map")? {
        let id = port_id(port)?;
        specs.extend(port.as_map().map(|map| (id, map)));
    }
    Ok(specs)
}

fn lane<'a>(lanes: &[&'a RawMap], id: Option<&Raw>) -> Option<(usize, &'a RawMap)> {
    lanes
        .iter()
        .enumerate()
        .rev()
        .find(|(_, lane)| same_value_zero(lane.get("id"), id))
        .map(|(index, lane)| (index, *lane))
}

/// A gpu wire runs backwards when its consumer sits earlier in the lane order, or in its
/// producer's lane above it, so it cannot be drawn in call order and becomes a ↺ tag on its
/// consumer port instead.
fn runs_backward(lanes: &[&RawMap], from: Option<&RawMap>, to: &RawMap) -> bool {
    let Some(from) = from else { return false };
    let (Some(a), Some(b)) = (truthy(from, "lane"), truthy(to, "lane")) else {
        return false;
    };
    let (Some((a, _)), Some((b, _))) = (lane(lanes, Some(a)), lane(lanes, Some(b))) else {
        return false;
    };
    if a != b {
        return b < a;
    }
    let row = |element: &RawMap| element.get("row").and_then(Raw::as_num);
    matches!((row(from), row(to)), (Some(from), Some(to)) if to < from)
}

fn is_backward(
    state: &CheckState,
    lanes: &[&RawMap],
    boxes: &[&RawMap],
    arrow: &RawMap,
) -> Option<bool> {
    let target = by_id(boxes, arrow.get("to"))?;
    let to_port = arrow.get("toPort").and_then(Raw::as_str);
    let ports = state.box_ports.get(&target.id)?;
    if !ports.inputs.iter().any(|p| Some(p.id.as_str()) == to_port) {
        return None;
    }
    if let Some(backward) = arrow.get("backward") {
        return backward.as_bool();
    }
    let from = by_id(boxes, arrow.get("from"));
    let gpu = arrow.get("kind").and_then(Raw::as_str) == Some("gpu");
    (gpu && runs_backward(lanes, from, target)).then_some(true)
}

fn backward_feedback(
    state: &CheckState,
    lanes: &[&RawMap],
    info: Option<&CheckedPictureInfo>,
    boxes: &[&RawMap],
    arrows: &[&RawMap],
) -> IndexMap<String, Vec<PortFeedback>> {
    let mut feedback: IndexMap<String, Vec<PortFeedback>> = IndexMap::new();
    for arrow in arrows {
        let (Some(to), Some(to_port)) = (arrow.get("to"), arrow.get("toPort")) else {
            continue;
        };
        if is_backward(state, lanes, boxes, arrow) != Some(true) {
            continue;
        }
        let source = by_id(boxes, arrow.get("from"));
        let source_title = match source {
            Some(source) => text_or(source, "title", "id"),
            None => js_string_or_empty(arrow.get("from")),
        };
        let authored = arrow.get("label").map(|label| match label {
            Raw::List(list) => list
                .items
                .iter()
                .map(|item| js_string_or_empty(Some(item)))
                .collect::<Vec<_>>()
                .join(" "),
            label => js_string_or_empty(Some(label)),
        });
        let label = match authored.filter(|a| !a.is_empty()) {
            Some(authored) => format!("↺ {source_title}, {authored}"),
            None => format!("↺ {source_title}"),
        };
        let proof = info
            .and_then(|info| info.arrow_proofs.get(&arrow.id))
            .map_or(ProofLevel::Authored, |p| p.proof);
        let key = format!("{}\0{}", js_string(Some(to)), js_string(Some(to_port)));
        feedback.entry(key).or_default().push(PortFeedback {
            arrow_id: js_string(arrow.get("id")),
            label,
            proof,
        });
    }
    feedback
}
