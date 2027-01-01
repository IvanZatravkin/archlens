use archlens_core::js;

use crate::contract_proof::{WgslSlotInfo, parse_wgsl_slot, wgsl_texture_scalar};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{
    js_string, js_string_or_empty, not_a_function, optional_list, required_list, strict_eq, unique,
    unreadable,
};
use archlens_report_model::records::FrameCheckState;
use archlens_report_model::records::{
    ArrowFlowCheck, ArrowProofLevel, FrameProofLevel, PortModel, ResolvedAnchor,
};

use super::{BoundHostSlot, FlowDecision, GpuFlowInput, fault, slot_text, unchecked};

/// Scalar class a frame format stores; other formats are not classed, so they cannot conflict.
fn format_class(format: &str) -> Option<&'static str> {
    if ["Float", "Unorm", "Snorm"]
        .iter()
        .any(|family| format.contains(family))
    {
        Some("f32")
    } else if format.contains("Uint") {
        Some("u32")
    } else if format.contains("Sint") {
        Some("i32")
    } else {
        None
    }
}

/// Two anchors overlap when they name the same file and share a line.
fn overlaps(a: &ResolvedAnchor, b: &ResolvedAnchor) -> bool {
    a.file == b.file && a.line <= b.end_line && b.line <= a.end_line
}

/// The distinct values, printed as `join(', ') || 'none'`.
fn resource_list(resources: &[Option<&Raw>]) -> String {
    let joined = resources
        .iter()
        .map(|&resource| js_string_or_empty(resource))
        .collect::<Vec<_>>()
        .join(", ");
    if joined.is_empty() {
        "none".into()
    } else {
        joined
    }
}

fn slot_of(access: &RawMap) -> WgslSlotInfo {
    match access.get("slot") {
        None | Some(Raw::Null) => WgslSlotInfo::default(),
        slot => parse_wgsl_slot(&js_string(slot)),
    }
}

/// The step maps with an anchor overlapping one of `targets`.
fn steps_touching<'a>(
    steps: &'a [Raw],
    state: &FrameCheckState,
    targets: &[ResolvedAnchor],
) -> Vec<&'a Raw> {
    steps
        .iter()
        .filter(|step| {
            step.as_map()
                .and_then(|step| state.step_anchors.get(&step.id))
                .is_some_and(|anchors| {
                    anchors
                        .iter()
                        .any(|a| targets.iter().any(|t| overlaps(a, t)))
                })
        })
        .collect()
}

fn usable(state: &FrameCheckState, access: &RawMap) -> bool {
    state
        .accesses
        .get(&access.id)
        .is_none_or(|info| info.proof != FrameProofLevel::Fault)
}

/// The resource of each usable write of `steps`. A write that is not a mapping has none.
fn writes_of<'a>(
    steps: &[&'a Raw],
    state: &FrameCheckState,
) -> Result<Vec<Option<&'a Raw>>, ReportFileError> {
    let mut resources = Vec::new();
    for step in steps.iter().filter_map(|step| step.as_map()) {
        let writes = optional_list(step.get("writes"), "(step.writes ?? [])", "filter")?;
        for write in writes {
            match write {
                Raw::Null => return Err(unreadable(Some(write), "resource")),
                Raw::Map(write) if usable(state, write) => resources.push(write.get("resource")),
                Raw::Map(_) => {}
                _ => resources.push(None),
            }
        }
    }
    Ok(resources)
}

/// The step and the resource of one read, as authored.
type Read<'a> = (Option<&'a Raw>, Option<&'a Raw>);

/// The step id and resource of each usable read of `slot` that `accept` keeps.
fn reads_of<'a>(
    steps: impl IntoIterator<Item = &'a Raw>,
    state: &FrameCheckState,
    slot: WgslSlotInfo,
    accept: impl Fn(&RawMap) -> bool,
) -> Result<Vec<Read<'a>>, ReportFileError> {
    let mut reads = Vec::new();
    for step in steps {
        let step = match step {
            Raw::Map(step) => step,
            Raw::Null => return Err(unreadable(Some(step), "reads")),
            _ => continue,
        };
        for read in optional_list(step.get("reads"), "(step.reads ?? [])", "filter")? {
            let read = match read {
                Raw::Map(read) => read,
                Raw::Null => return Err(unreadable(Some(read), "slot")),
                // Without a slot it matches no consumer.
                _ => continue,
            };
            let found = slot_of(read);
            if usable(state, read)
                && found.group == slot.group
                && found.binding == slot.binding
                && accept(read)
            {
                reads.push((step.get("id"), read.get("resource")));
            }
        }
    }
    Ok(reads)
}

pub(super) struct ResolvedFrameResource<'a> {
    spec: &'a RawMap,
    out_resource: Option<&'a Raw>,
    resource: Option<Raw>,
    shown: String,
}

pub(super) fn resolve_frame_resource<'a>(
    input: &GpuFlowInput<'a>,
    binding: &BoundHostSlot,
) -> Result<FlowDecision<ResolvedFrameResource<'a>>, ReportFileError> {
    let Some(out_port) = input.out_port else {
        let site = &binding.site;
        return Ok(FlowDecision::Done(ArrowFlowCheck {
            host_site: Some(site.clone()),
            ..unchecked(
                "no-frame-identity",
                format!("consumer slot bound at {site}; producer output port not named"),
            )
        }));
    };

    let Some((spec, state)) = input.frame else {
        return Ok(FlowDecision::Done(unchecked(
            "no-frame-identity",
            format!(
                "consumer slot bound at {}; producer resource not linked",
                binding.site
            ),
        )));
    };
    let steps = required_list(spec, "spec", "steps", "filter")?;

    let touched = steps_touching(steps, state, input.out_anchors);
    let out_resources = unique(writes_of(&touched, state)?);
    let [out_resource] = out_resources[..] else {
        return Ok(FlowDecision::Done(unchecked(
            "flow-unresolved",
            format!(
                "producer {} does not resolve to one frame resource ({})",
                out_port.name,
                resource_list(&out_resources)
            ),
        )));
    };

    let touched = steps_touching(steps, state, input.host_anchors);
    let mut reads = reads_of(touched, state, binding.slot, |_| true)?;
    if reads.is_empty() {
        reads = reads_of(steps, state, binding.slot, |read| {
            state.accesses.get(&read.id).is_some_and(|info| {
                info.anchors
                    .iter()
                    .any(|a| input.in_anchors.iter().any(|i| i.file == a.file))
            })
        })?;
    }
    let in_resources = unique(reads.iter().map(|&(_, resource)| resource));
    if in_resources.len() != 1 {
        return Ok(FlowDecision::Done(unchecked(
            "flow-unresolved",
            format!(
                "consumer slot {} does not resolve to one frame resource ({})",
                slot_text(binding.slot.group, binding.slot_binding),
                resource_list(&in_resources)
            ),
        )));
    }
    let (read_step, read_resource) = reads[0];

    let resource = out_resource.cloned();
    let shown = js_string(out_resource);
    if !strict_eq(out_resource, read_resource) {
        return Ok(FlowDecision::Done(fault(
            format!(
                "producer writes {shown}, consumer slot reads {} (step {})",
                js_string(read_resource),
                js_string(read_step)
            ),
            &binding.site,
        )));
    }

    Ok(FlowDecision::Match(ResolvedFrameResource {
        spec,
        out_resource,
        resource,
        shown,
    }))
}

pub(super) fn check_resource_format(
    resolved: ResolvedFrameResource<'_>,
    in_port: &PortModel,
    binding: &BoundHostSlot,
) -> Result<ArrowFlowCheck, ReportFileError> {
    let ResolvedFrameResource {
        spec,
        out_resource,
        resource,
        shown,
    } = resolved;
    let in_name = &in_port.name;

    let mut format = None;
    for item in required_list(spec, "spec", "resources", "find")? {
        let id = match item {
            Raw::Null => return Err(unreadable(Some(item), "id")),
            item => item.as_map().and_then(|item| item.get("id")),
        };
        if strict_eq(id, out_resource) {
            format = item.as_map().and_then(|item| item.get("format"));
            break;
        }
    }
    let format = format.filter(|format| **format != Raw::Null);
    let producer = format
        .filter(|format| format.truthy())
        .and_then(|format| format_class(&js_string(Some(format))));
    let consumer_type = [
        &in_port.derived_type,
        &in_port.display_type,
        &in_port.authored_type,
    ]
    .into_iter()
    .flatten()
    .find(|value| **value != Raw::Null);
    let consumer_type = match consumer_type {
        None => "",
        Some(Raw::Str(text)) => text,
        value => return Err(not_a_function(value, "typeText", "trim")),
    };
    if let (Some(producer), Some(consumer)) = (producer, wgsl_texture_scalar(consumer_type))
        && producer != consumer
    {
        let format = js_string(format);
        return Ok(ArrowFlowCheck {
            resource,
            ..fault(
                format!(
                    "frame resource {shown} ({format}) is {producer}; consumer {in_name} reads texture_*<{consumer}>"
                ),
                &binding.site,
            )
        });
    }

    let format = format.map_or_else(|| "format not authored".into(), |f| js_string(Some(f)));
    Ok(ArrowFlowCheck {
        proof: ArrowProofLevel::SyntacticRust,
        reason: None,
        detail: format!(
            "syntactic (Rust): host binding at {} binds @binding({}); frame resource {shown} ({format})",
            binding.site,
            js::number_to_string(binding.binding_index)
        ),
        resource,
        host_site: Some(binding.site.clone()),
        reason_after_detail: false,
    })
}
