use std::collections::BTreeSet;

use crate::resolution::collect_spec_anchors;
use archlens_core::connectors::model::FRAME_STEP_KINDS;
use indexmap::IndexMap;

use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_string, strict_eq};
use archlens_report_model::records::{AccessDirection, ProofLevel};

use super::super::measurements::{
    GpuPasses, ProofInputs, StepContext, coalescing_measured, input_path, side_name,
};
use super::super::spec::{STEP_KEYS, nonblank, pass_key};
use super::super::{access, versions};
use super::Checker;

/// A measured pass `loadOp` against each write's.
fn measured_load_ops(
    checker: &mut Checker<'_, '_>,
    step: &StepContext<'_, '_>,
    writes: &[&RawMap],
) {
    for (result, pass) in step.measured {
        let Some(measured) = pass.load_op.as_deref().filter(|op| !op.is_empty()) else {
            continue;
        };
        for write in writes {
            // A clear-write or load-write implies its loadOp when the YAML omits one.
            let implied = match write.get("loadOp") {
                None | Some(Raw::Null) => match write.get("mode").and_then(Raw::as_str) {
                    Some("clear-write") => Some(Raw::Str("clear".into())),
                    Some("load-write") => Some(Raw::Str("load".into())),
                    _ => None,
                },
                Some(value) => Some(value.clone()),
            };
            let Some(implied) = implied
                .filter(|op| op.truthy() && !strict_eq(Some(op), Some(&Raw::Str(measured.into()))))
            else {
                continue;
            };
            let message = format!(
                "write loadOp \"{}\" contradicts gpu-frame loadOp \"{measured}\" ({})",
                js_string(Some(&implied)),
                input_path(result).unwrap_or(&pass.id)
            );
            checker.fault(step.what, &message);
            if let Some(access) = checker.state.accesses.get_mut(&write.id) {
                let conflicts = access.conflicts.get_or_insert_default();
                conflicts.push(message);
                access.proof_detail = conflicts.join("; ");
                access.proof = ProofLevel::Fault;
            }
        }
    }
}

pub(super) fn check_steps<'d>(
    checker: &mut Checker<'_, '_>,
    steps: &'d [Raw],
    resources: &IndexMap<&'d str, &'d RawMap>,
    passes: &GpuPasses<'_>,
    proof: &ProofInputs<'_, '_>,
) -> Result<(), ReportFileError> {
    let mut produced = versions::seeded_versions(resources);
    let mut ids = BTreeSet::new();
    for (index, step) in steps.iter().enumerate() {
        let map = step.as_map();
        let id = map.and_then(|map| nonblank(map, "id"));
        let what = format!(
            "frame.steps[{}]",
            id.map_or_else(|| index.to_string(), str::to_string)
        );
        let Some(map) = map else {
            checker.fail(&what, "step must be a mapping");
            continue;
        };
        checker.known_keys(map, &STEP_KEYS, &what, "frame step");
        let Some(id) = id else {
            checker.fail(&what, "step id must be a nonempty string");
            continue;
        };
        if !ids.insert(id) {
            checker.fail(&what, &format!("duplicate step id \"{id}\""));
            continue;
        }
        if !map
            .get("kind")
            .and_then(Raw::as_str)
            .is_some_and(|kind| FRAME_STEP_KINDS.contains(&kind))
        {
            let message = format!("kind must be one of {}", FRAME_STEP_KINDS.join(", "));
            checker.fail(&what, &message);
        }
        checker.captions(map, &["title", "caption", "guard"], &what);

        let mut anchors = Vec::new();
        let authored = collect_spec_anchors(map)?;
        if authored.is_empty() {
            checker.fail(&what, "unanchored: frame step requires anchor or anchors");
        } else {
            anchors = checker.resolve_all(&authored, &what);
            checker.state.step_anchors.insert(map.id, anchors.clone());
            let side = checker.state.side;
            if !anchors.is_empty() && !anchors.iter().any(|anchor| anchor.side == side) {
                let message = format!("no anchor at frame side ({})", side_name(side));
                checker.fail(&what, &message);
            }
        }

        let context = StepContext {
            what: &what,
            anchors: &anchors,
            measured: pass_key(map)
                .and_then(|key| passes.get(key))
                .map(Vec::as_slice)
                .unwrap_or_default(),
        };
        let proof_inputs = proof;
        if let Some(value) = map.get("coalesces") {
            let measured = context
                .measured
                .iter()
                .any(|(_, pass)| coalescing_measured(pass));
            if let Some(checked) = access::coalesces(checker, proof_inputs, value, &what, measured)?
            {
                checker.state.coalesce_anchors.insert(map.id, checked);
            }
        }

        let reads = access::accesses(
            checker,
            proof_inputs,
            &context,
            map.get("reads"),
            AccessDirection::Read,
            resources,
        )?;
        let writes = access::accesses(
            checker,
            proof_inputs,
            &context,
            map.get("writes"),
            AccessDirection::Write,
            resources,
        )?;
        for checked in reads.iter().chain(&writes) {
            checker
                .state
                .accesses
                .insert(checked.id, checked.info.clone());
        }
        let read_maps: Vec<&RawMap> = reads.iter().map(|checked| checked.map).collect();
        let write_maps: Vec<&RawMap> = writes.iter().map(|checked| checked.map).collect();
        measured_load_ops(checker, &context, &write_maps);
        versions::consistency(
            &what,
            id,
            &read_maps,
            &write_maps,
            &mut produced,
            |what, hazard| {
                checker.fault(what, &hazard.message);
                checker.state.hazards.push(hazard);
            },
        );
    }
    Ok(())
}
