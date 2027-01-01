use archlens_types::graph::{
    Located, WgslEntryAccessMode, WgslIrBinding, WgslIrEntryPoint, WgslStorageAccess,
};

use super::super::port::Checked;
use super::super::sides::{TypeSource, WgslFile};
use super::super::types::span_overlaps;
use super::names::shader_stage_name;
use super::{Checker, WgslPort};
use crate::contract_proof::{ShaderStage, parse_wgsl_slot};
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::PortProofLevel;

/// The binding a slot names, with the file it is in.
struct Matched<'s> {
    file: &'s WgslFile,
    binding: &'s Located<WgslIrBinding>,
}

/// The access an entry point of `stage` makes to a binding; one with a source span is preferred.
fn entry_access(
    file: &WgslFile,
    stage: ShaderStage,
    binding: &WgslIrBinding,
) -> Option<WgslEntryAccessMode> {
    let access = |ep: &Located<WgslIrEntryPoint>| {
        if ep.fact.stage != stage.to_wgsl_stage() {
            return None;
        }
        ep.fact
            .accesses
            .iter()
            .find(|a| a.group == binding.group && a.binding == binding.binding)
            .map(|a| a.access)
    };
    file.entry_points
        .iter()
        .filter(|ep| ep.start.is_some())
        .find_map(access)
        .or_else(|| file.entry_points.iter().find_map(access))
}

pub(super) fn check_binding_slot(
    checker: &mut Checker<'_, '_, '_>,
    wgsl: &WgslPort<'_, '_>,
    files: &[&WgslFile],
) -> Result<Checked, ReportFileError> {
    let WgslPort {
        side,
        port,
        slot,
        anchor,
    } = *wgsl;
    let (name, spec) = (port.name, port.spec);
    let all: Vec<Matched<'_>> = files
        .iter()
        .flat_map(|&file| {
            file.bindings
                .iter()
                .map(move |binding| Matched { file, binding })
        })
        .collect();
    let matched = all.iter().find(|found| {
        let b = &found.binding.fact;
        slot.group.is_none_or(|group| f64::from(b.group) == group)
            && slot
                .binding
                .is_none_or(|binding| f64::from(b.binding) == binding)
            && ((slot.group.is_some() && slot.binding.is_some()) || b.name.as_deref() == Some(name))
    });
    let slot_text = match spec.get("slot") {
        None | Some(Raw::Null) => name.to_string(),
        authored => js_string(authored),
    };
    let Some(matched) = matched else {
        let by_name = all
            .iter()
            .find(|found| found.binding.fact.name.as_deref() == Some(name));
        let detail = match by_name {
            Some(found) => format!(
                "WGSL binding \"{name}\" is at @group({}) @binding({}), contradicting {slot_text}",
                found.binding.fact.group, found.binding.fact.binding
            ),
            None => format!("WGSL slot {slot_text} not found in Naga IR bindings"),
        };
        return Ok(checker.port_fault(port, detail));
    };

    let (file, located) = (matched.file, matched.binding);
    let b = &located.fact;
    let at = format!("@group({}) @binding({})", b.group, b.binding);
    checker.record_slot(port, b);
    let name_is_slot = {
        let parsed = parse_wgsl_slot(name);
        parsed.group.is_some() || parsed.binding.is_some()
    };
    let anchor_on_binding = anchor.is_some_and(|anchor| {
        anchor.file == file.file_path
            && span_overlaps(located.start, located.end, anchor.line, anchor.end_line)
    });
    let name_taken = all.iter().any(|other| {
        !std::ptr::eq(other.binding, located) && other.binding.fact.name.as_deref() == Some(name)
    });
    if !name_is_slot
        && let Some(declared) = &b.name
        && declared != name
        && b.struct_name.as_deref() != Some(name)
        && (anchor_on_binding || name_taken)
    {
        let detail =
            format!("WGSL binding at {at} is named \"{declared}\", contradicting \"{name}\"");
        return Ok(checker.port_fault(port, detail));
    }

    let mut access = None;
    if let Some(stage) = slot.stage {
        let exists = file.entry_points.iter().any(|ep| {
            ep.fact.stage == stage.to_wgsl_stage()
                && (checker.is_local_entry(side, file, ep) || ep.fact.name == name)
        });
        if !exists {
            let detail = format!(
                "WGSL stage @{} does not exist in {}",
                shader_stage_name(stage),
                file.file_path
            );
            return Ok(checker.port_fault(port, detail));
        }
        access = entry_access(file, stage, b);
    }

    if let Some(mode) = spec.get("mode").and_then(Raw::as_str) {
        let shown = b
            .storage_access
            .map(WgslStorageAccess::as_str)
            .or_else(|| access.map(WgslEntryAccessMode::as_str))
            .unwrap_or("read");
        let contradiction = format!(
            "port mode \"{mode}\" contradicts Naga {} ({shown}) at {at}",
            b.resource_class.as_str()
        );
        if let Some(checked) = checker.check_mode(port, b, access, mode, &at, contradiction) {
            return Ok(checked);
        }
    }

    let derived = match &b.struct_name {
        Some(named) if !named.is_empty() && *named != b.wgsl_type => {
            format!("{} ({named})", b.wgsl_type)
        }
        _ => b.wgsl_type.clone(),
    };
    checker.port_compared(
        port,
        derived,
        PortProofLevel::IrWgsl,
        format!("verified WGSL {at} via Naga IR"),
        Some(TypeSource::WgslBinding(Box::new(located.clone()))),
    )
}
