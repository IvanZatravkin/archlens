use archlens_engine::graph::Engine;
use archlens_types::graph::{
    Located, WgslEntryAccessMode, WgslFileFact, WgslIrBinding, WgslIrEntryPoint, WgslPosition,
    WgslStorageAccess,
};

use crate::contract_proof::{
    NagaModeCompatibility, ShaderStage, naga_mode_compatibility, parse_wgsl_slot,
};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::{js_string, js_string_or_empty};
use archlens_report_model::records::ResolvedAnchor;

/// A captured shader whose Naga contracts have no limit.
struct WgslFile<'a> {
    path: &'a str,
    bindings: &'a [Located<WgslIrBinding>],
    entry_points: &'a [Located<WgslIrEntryPoint>],
}

fn clean_wgsl_file<'a>(engine: &'a Engine, path: &str) -> Option<WgslFile<'a>> {
    let fact: &WgslFileFact = engine
        .wgsl_facts()
        .iter()
        .flat_map(|bundle| &bundle.files)
        .rfind(|file| file.file_path == path)?;
    let (bindings, structs, entry_points, limited) = match &fact.ir_only {
        Some(ir) => (
            &ir.bindings,
            &ir.structs,
            &ir.entry_points,
            ir.error.as_deref().is_some_and(|error| !error.is_empty()),
        ),
        None => (
            &fact.bindings,
            &fact.structs,
            &fact.entry_points,
            fact.ir_error.is_some()
                || fact.error.is_some()
                || fact.unavailable.is_some()
                || fact.gap.is_some(),
        ),
    };
    let has_contracts = bindings.is_some() || structs.is_some() || entry_points.is_some();
    (has_contracts && !limited).then(|| WgslFile {
        path: &fact.file_path,
        bindings: bindings.as_deref().unwrap_or_default(),
        entry_points: entry_points.as_deref().unwrap_or_default(),
    })
}

fn overlaps(
    start: Option<WgslPosition>,
    end: Option<WgslPosition>,
    anchor: &ResolvedAnchor,
) -> bool {
    start.is_some_and(|start| {
        start.line <= anchor.end_line && end.unwrap_or(start).line >= anchor.line
    })
}

pub(super) enum WgslVerdict {
    Verified(String),
    Fault(String),
    Unsupported(String),
}

/// The access the entry points in question make of `@group @binding`.
fn entry_access(
    file: &WgslFile<'_>,
    stage: Option<ShaderStage>,
    step_anchors: &[ResolvedAnchor],
    group: u32,
    binding: u32,
) -> Option<WgslEntryAccessMode> {
    let all_stage: Vec<&Located<WgslIrEntryPoint>> = file
        .entry_points
        .iter()
        .filter(|entry| match stage {
            Some(stage) => entry.fact.stage == stage.to_wgsl_stage(),
            None => step_anchors
                .iter()
                .any(|anchor| anchor.file == file.path && overlaps(entry.start, entry.end, anchor)),
        })
        .collect();
    let mut search: Vec<_> = all_stage
        .iter()
        .copied()
        .filter(|entry| entry.start.is_some())
        .collect();
    if search.is_empty() {
        search = all_stage;
    }
    if search.is_empty() {
        search = file.entry_points.iter().collect();
    }
    search.iter().find_map(|entry| {
        entry
            .fact
            .accesses
            .iter()
            .find(|access| access.group == group && access.binding == binding)
            .map(|access| access.access)
    })
}

fn access_name(
    storage: Option<WgslStorageAccess>,
    entry: Option<WgslEntryAccessMode>,
) -> &'static str {
    storage
        .map(WgslStorageAccess::as_str)
        .or_else(|| entry.map(WgslEntryAccessMode::as_str))
        .unwrap_or("read")
}

fn judge_binding(
    binding: &WgslIrBinding,
    entry: Option<WgslEntryAccessMode>,
    mode: &str,
) -> WgslVerdict {
    let class = binding.resource_class.as_str();
    let at = format!("@group({}) @binding({})", binding.group, binding.binding);
    match naga_mode_compatibility(
        binding.resource_class,
        binding.storage_access,
        entry,
        mode.to_string(),
    ) {
        NagaModeCompatibility::Contradiction => WgslVerdict::Fault(format!(
            "frame access mode \"{mode}\" contradicts Naga {class} ({}) at {at}",
            access_name(binding.storage_access, entry)
        )),
        NagaModeCompatibility::Unsupported => WgslVerdict::Unsupported(format!(
            "frame access mode \"{mode}\" is unsupported by Naga {class} at {at}"
        )),
        NagaModeCompatibility::Compatible => {
            WgslVerdict::Verified(format!("verified WGSL {at} via Naga IR"))
        }
    }
}

/// Every access of one entry point against the authored mode.
fn judge_entry(file: &WgslFile<'_>, entry: &WgslIrEntryPoint, mode: &str) -> Option<WgslVerdict> {
    if entry.accesses.is_empty() {
        return None;
    }
    let (mut compatible, mut contradict, mut unsupported) = (false, true, false);
    for access in &entry.accesses {
        let Some(binding) = file.bindings.iter().find(|binding| {
            binding.fact.group == access.group && binding.fact.binding == access.binding
        }) else {
            contradict = false;
            continue;
        };
        let verdict = naga_mode_compatibility(
            binding.fact.resource_class,
            binding.fact.storage_access,
            Some(access.access),
            mode.to_string(),
        );
        compatible |= verdict == NagaModeCompatibility::Compatible;
        contradict &= verdict == NagaModeCompatibility::Contradiction;
        unsupported |= verdict == NagaModeCompatibility::Unsupported;
    }
    let name = &entry.name;
    if compatible {
        Some(WgslVerdict::Verified(format!(
            "verified WGSL entry \"{name}\" access ({mode}) via Naga IR"
        )))
    } else if contradict {
        let what = if mode == "storage-write" {
            "read-only WGSL bindings"
        } else {
            "WGSL bindings"
        };
        Some(WgslVerdict::Fault(format!(
            "frame access mode \"{mode}\" contradicts {what} in entry \"{name}\""
        )))
    } else if unsupported {
        Some(WgslVerdict::Unsupported(format!(
            "frame access mode \"{mode}\" is unsupported by WGSL bindings in entry \"{name}\""
        )))
    } else {
        None
    }
}

fn wgsl_paths(anchors: &[ResolvedAnchor]) -> Vec<&str> {
    let mut paths: Vec<&str> = Vec::new();
    for anchor in anchors {
        if anchor.file.ends_with(".wgsl") && !paths.contains(&anchor.file.as_str()) {
            paths.push(&anchor.file);
        }
    }
    paths
}

/// `None` when the shaders cannot decide the access.
pub(super) fn check_access_wgsl<'e>(
    access: &RawMap,
    mode: &str,
    anchors: &[ResolvedAnchor],
    step_anchors: &[ResolvedAnchor],
    engine: impl FnOnce() -> Option<&'e Engine>,
) -> Option<WgslVerdict> {
    let own = wgsl_paths(anchors);
    let step = wgsl_paths(step_anchors);
    let slot = parse_wgsl_slot(&js_string_or_empty(access.get("slot")));
    let has_slot = slot.group.is_some() || slot.binding.is_some();
    if own.is_empty() && !(has_slot && !step.is_empty()) {
        return None;
    }
    let engine = engine()?;
    let paths = if own.is_empty() { step } else { own };
    let files = paths
        .iter()
        .map(|path| clean_wgsl_file(engine, path))
        .collect::<Option<Vec<_>>>()?;

    if has_slot {
        let matches: Vec<(&WgslFile<'_>, &Located<WgslIrBinding>)> = files
            .iter()
            .flat_map(|file| file.bindings.iter().map(move |binding| (file, binding)))
            .filter(|(_, binding)| {
                slot.group
                    .is_none_or(|group| f64::from(binding.fact.group) == group)
                    && slot
                        .binding
                        .is_none_or(|index| f64::from(binding.fact.binding) == index)
            })
            .collect();
        let resource = access.get("resource").and_then(Raw::as_str);
        let Some(&(file, binding)) = matches
            .iter()
            .find(|(_, binding)| binding.fact.name.as_deref() == resource)
            .or_else(|| {
                matches.iter().find(|(file, binding)| {
                    anchors.iter().any(|anchor| {
                        anchor.file == file.path && overlaps(binding.start, binding.end, anchor)
                    })
                })
            })
            .or_else(|| matches.first())
        else {
            return Some(WgslVerdict::Fault(format!(
                "WGSL slot {} not found in Naga IR bindings ({})",
                js_string(access.get("slot")),
                paths.join(", ")
            )));
        };
        let fact = &binding.fact;
        let entry = entry_access(file, slot.stage, step_anchors, fact.group, fact.binding);
        return Some(judge_binding(fact, entry, mode));
    }

    // No explicit @group/@binding slot: the binding or entry point the `.wgsl` anchors overlap.
    for anchor in anchors {
        let Some(file) = files.iter().find(|file| file.path == anchor.file) else {
            continue;
        };
        if let Some(binding) = file
            .bindings
            .iter()
            .find(|binding| overlaps(binding.start, binding.end, anchor))
        {
            let fact = &binding.fact;
            let entry = entry_access(file, slot.stage, step_anchors, fact.group, fact.binding);
            return Some(judge_binding(fact, entry, mode));
        }
        let entry = file
            .entry_points
            .iter()
            .find(|entry| overlaps(entry.start, entry.end, anchor));
        if let Some(verdict) = entry.and_then(|entry| judge_entry(file, &entry.fact, mode)) {
            return Some(verdict);
        }
    }
    None
}
