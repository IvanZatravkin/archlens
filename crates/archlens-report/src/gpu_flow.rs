//! Port of `src/report/gpu-flow.ts`.

mod binding;
mod resources;

#[cfg(test)]
mod tests;

use crate::contract_proof::WgslSlotInfo;
use archlens_core::js;
use archlens_report_model::doc::{RawMap, ReportFileError};
use archlens_report_model::records::FrameCheckState;
use archlens_report_model::records::{ArrowFlowCheck, ArrowProofLevel, PortModel, ResolvedAnchor};

// @topic report-claim-checking
pub struct GpuFlowInput<'a> {
    /// The producer's output port, if the arrow names one.
    pub out_port: Option<&'a PortModel>,
    /// Producer port anchors, else the producer box anchors, on the picture side.
    pub out_anchors: &'a [ResolvedAnchor],
    pub in_port: &'a PortModel,
    pub resolved_slot: Option<WgslSlotInfo>,
    pub in_anchors: &'a [ResolvedAnchor],
    /// Arrow anchors on the picture side; the host code that binds the consumer slot.
    pub host_anchors: &'a [ResolvedAnchor],
    /// Masked Rust text of an anchor's lines.
    pub host_text: &'a dyn Fn(&ResolvedAnchor) -> String,
    /// The authored frame map and its checked state, only when the frame is on the picture side.
    pub frame: Option<(&'a RawMap, &'a FrameCheckState)>,
}

enum FlowDecision<T> {
    Match(T),
    Done(ArrowFlowCheck),
}

struct BoundHostSlot {
    slot: WgslSlotInfo,
    slot_binding: f64,
    binding_index: f64,
    site: String,
}

fn unchecked(reason: &str, detail: impl Into<String>) -> ArrowFlowCheck {
    ArrowFlowCheck {
        proof: ArrowProofLevel::NotChecked,
        reason: Some(reason.into()),
        detail: detail.into(),
        resource: None,
        host_site: None,
        reason_after_detail: false,
    }
}

fn fault(detail: String, host_site: &str) -> ArrowFlowCheck {
    ArrowFlowCheck {
        proof: ArrowProofLevel::Fault,
        reason: None,
        detail,
        resource: None,
        host_site: Some(host_site.into()),
        reason_after_detail: false,
    }
}

fn slot_text(group: Option<f64>, binding: f64) -> String {
    let group = group.map_or_else(String::new, |group| {
        format!("@group({}) ", js::number_to_string(group))
    });
    format!("{group}@binding({})", js::number_to_string(binding))
}

// @topic report-claim-checking
/// Flow verdict for a `gpu` arrow: the Rust host must bind the consumer slot, and the frame must link
/// both ends to one resource. Each rule returns at its first match.
pub fn check_gpu_flow(input: GpuFlowInput<'_>) -> Result<ArrowFlowCheck, ReportFileError> {
    let binding = match binding::check_host_binding(&input) {
        FlowDecision::Match(binding) => binding,
        FlowDecision::Done(result) => return Ok(result),
    };
    let resource = match resources::resolve_frame_resource(&input, &binding)? {
        FlowDecision::Match(resource) => resource,
        FlowDecision::Done(result) => return Ok(result),
    };
    resources::check_resource_format(resource, input.in_port, &binding)
}
