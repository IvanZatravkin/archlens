use indexmap::IndexMap;

use archlens_core::connectors::model::{FRAME_ACCESS_MODES, FRAME_LOAD_OPS, FRAME_STORE_OPS};

use crate::contract_proof::{is_frame_read_mode, is_frame_write_mode};
use crate::resolution::collect_spec_anchors;
use archlens_report_model::doc::{NodeId, Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{
    AccessDirection, CheckedAccessInfo, CheckedCoalesce, FrameProofLevel, ProofLevel,
    ResolvedAnchor,
};

use super::measurements::{ProofInputs, StepContext, observed_in_trace};
use super::shape::{COALESCING_TOKENS, CallShape, check_anchored_call_shape, snippet_text};
use super::spec::{ACCESS_KEYS, COALESCES_KEYS};
use super::wgsl::WgslVerdict;

pub(super) enum AccessProofCount {
    CallShape,
    IrWgsl,
    Measured,
    Authored,
}

pub(super) trait AccessHost {
    fn fail(&mut self, what: &str, message: &str);
    fn fault(&mut self, what: &str, message: &str);
    fn captions(&mut self, map: &RawMap, keys: &[&str], what: &str);
    fn resolve_all(&mut self, anchors: &[Raw], what: &str) -> Vec<ResolvedAnchor>;
    fn check_wgsl(
        &mut self,
        access: &RawMap,
        mode: &str,
        anchors: &[ResolvedAnchor],
        step_anchors: &[ResolvedAnchor],
    ) -> Option<WgslVerdict>;
    fn count(&mut self, count: AccessProofCount);
}

pub(super) struct CheckedAccess<'a> {
    pub(super) id: NodeId,
    pub(super) map: &'a RawMap,
    pub(super) info: CheckedAccessInfo,
}

pub(super) fn coalesces(
    host: &mut impl AccessHost,
    proof: &ProofInputs<'_, '_>,
    value: &Raw,
    what: &str,
    measured: bool,
) -> Result<Option<CheckedCoalesce>, ReportFileError> {
    let counted = "observed in gpu-frame pass counts";
    let (anchors, level, detail) = match value {
        Raw::Bool(false) => return Ok(None),
        Raw::Bool(true) if measured => (Vec::new(), ProofLevel::Measured, counted.into()),
        Raw::Bool(true) => (
            Vec::new(),
            ProofLevel::Authored,
            "authored coalescing claim (no gpu-frame pass count)".into(),
        ),
        Raw::Map(claim) => {
            for (key, _) in claim.iter() {
                if !COALESCES_KEYS.contains(&key) {
                    host.fail(
                        what,
                        &format!("coalesces key \"{key}\" is not a coalesces field"),
                    );
                }
            }
            let what = format!("{what}.coalesces");
            host.captions(claim, &["caption"], &what);
            let anchors = host.resolve_all(&collect_spec_anchors(claim)?, &what);
            if measured {
                (anchors, ProofLevel::Measured, counted.into())
            } else {
                let text = snippet_text(proof.facts, &anchors);
                match COALESCING_TOKENS
                    .iter()
                    .find(|token| !anchors.is_empty() && text.contains(**token))
                {
                    Some(token) => (
                        anchors,
                        ProofLevel::CallShape,
                        format!("matched wgpu/loop token \"{token}\""),
                    ),
                    None => (
                        anchors,
                        ProofLevel::Authored,
                        "authored coalescing claim".into(),
                    ),
                }
            }
        }
        _ => {
            host.fail(what, "coalesces must be boolean or a mapping");
            return Ok(None);
        }
    };
    Ok(Some(CheckedCoalesce {
        anchors,
        proof: level,
        proof_detail: detail,
    }))
}

/// The well-formed accesses of `step.reads` or `step.writes`, each with its proof recorded.
pub(super) fn accesses<'d>(
    host: &mut impl AccessHost,
    proof: &ProofInputs<'_, '_>,
    step: &StepContext<'_, '_>,
    list: Option<&'d Raw>,
    direction: AccessDirection,
    resources: &IndexMap<&str, &RawMap>,
) -> Result<Vec<CheckedAccess<'d>>, ReportFileError> {
    let mut valid = Vec::new();
    let plural = format!("{}s", direction.as_str());
    let list = match list {
        None => return Ok(valid),
        Some(Raw::List(list)) => list,
        Some(_) => {
            host.fail(step.what, &format!("{plural} must be an array"));
            return Ok(valid);
        }
    };
    for (index, access) in list.items.iter().enumerate() {
        let what = format!("{}.{plural}[{index}]", step.what);
        let Some(access) = access.as_map() else {
            host.fail(&what, "access must be a mapping");
            continue;
        };
        let Some(mode) = access_shape(host, access, &what, direction, resources) else {
            continue;
        };
        host.captions(access, &["caption"], &what);
        let anchors = host.resolve_all(&collect_spec_anchors(access)?, &what);
        let (proof, proof_detail) = access_proof(
            host,
            proof,
            step,
            AccessTarget {
                access,
                mode,
                direction,
                anchors: &anchors,
                what: &what,
            },
        );
        valid.push(CheckedAccess {
            id: access.id,
            map: access,
            info: CheckedAccessInfo {
                proof,
                proof_detail,
                anchors,
                conflicts: None,
            },
        });
    }
    Ok(valid)
}

fn known_keys(host: &mut impl AccessHost, map: &RawMap, known: &[&str], what: &str, noun: &str) {
    for (key, _) in map.iter() {
        if !known.contains(&key) {
            host.fail(what, &format!("key \"{key}\" is not a {noun} field"));
        }
    }
}

/// The mode of an access whose resource and direction are sound.
fn access_shape<'d>(
    host: &mut impl AccessHost,
    access: &'d RawMap,
    what: &str,
    direction: AccessDirection,
    resources: &IndexMap<&str, &RawMap>,
) -> Option<&'d str> {
    known_keys(host, access, &ACCESS_KEYS, what, "frame access");
    let resource = access.get("resource");
    if !resource
        .and_then(Raw::as_str)
        .is_some_and(|id| resources.contains_key(id))
    {
        let message = format!(
            "resource \"{}\" is not declared in frame.resources",
            js_string(resource)
        );
        host.fail(what, &message);
        return None;
    }
    let Some(mode) = access
        .get("mode")
        .and_then(Raw::as_str)
        .filter(|mode| FRAME_ACCESS_MODES.contains(mode))
    else {
        let message = format!("mode must be one of {}", FRAME_ACCESS_MODES.join(", "));
        host.fail(what, &message);
        return None;
    };
    if direction == AccessDirection::Read && !is_frame_read_mode(mode.to_string()) {
        host.fail(
            what,
            &format!("read access cannot use write mode \"{mode}\""),
        );
        return None;
    }
    if direction == AccessDirection::Write && !is_frame_write_mode(mode.to_string()) {
        host.fail(
            what,
            &format!("write access cannot use read mode \"{mode}\""),
        );
        return None;
    }
    if let Some(load_op) = access.get("loadOp") {
        match load_op.as_str().filter(|op| FRAME_LOAD_OPS.contains(op)) {
            None => {
                let message = format!("loadOp must be one of {}", FRAME_LOAD_OPS.join(", "));
                host.fail(what, &message);
            }
            Some("load") if mode == "clear-write" => {
                host.fail(what, "clear-write contradicts loadOp \"load\"");
            }
            Some("clear") if mode == "load-write" => {
                host.fail(what, "load-write contradicts loadOp \"clear\"");
            }
            Some(_) => {}
        }
    }
    if access.get("storeOp").is_some_and(|value| {
        !value
            .as_str()
            .is_some_and(|op| FRAME_STORE_OPS.contains(&op))
    }) {
        let message = format!("storeOp must be one of {}", FRAME_STORE_OPS.join(", "));
        host.fail(what, &message);
    }
    Some(mode)
}

struct AccessTarget<'a> {
    access: &'a RawMap,
    mode: &'a str,
    direction: AccessDirection,
    anchors: &'a [ResolvedAnchor],
    what: &'a str,
}

/// The shaders first, then a measured trace, then the anchored lines.
fn access_proof(
    host: &mut impl AccessHost,
    inputs: &ProofInputs<'_, '_>,
    step: &StepContext<'_, '_>,
    target: AccessTarget<'_>,
) -> (FrameProofLevel, String) {
    let AccessTarget {
        access,
        mode,
        direction,
        anchors,
        what,
    } = target;
    let shader = host.check_wgsl(access, mode, anchors, step.anchors);
    match shader {
        Some(WgslVerdict::Fault(detail)) => {
            host.fault(what, &detail);
            (ProofLevel::Fault, detail)
        }
        Some(WgslVerdict::Unsupported(detail)) => {
            host.count(AccessProofCount::Authored);
            (ProofLevel::Authored, detail)
        }
        _ if observed_in_trace(step.measured, access, mode) => {
            host.count(AccessProofCount::Measured);
            (
                ProofLevel::Measured,
                "observed in gpu-frame resourceAccesses".into(),
            )
        }
        Some(WgslVerdict::Verified(detail)) => {
            host.count(AccessProofCount::IrWgsl);
            (ProofLevel::IrWgsl, detail)
        }
        None if anchors.is_empty() => {
            host.count(AccessProofCount::Authored);
            (
                ProofLevel::Authored,
                "authored in report YAML (no call-site anchor)".into(),
            )
        }
        None => {
            let text = snippet_text(inputs.facts, anchors);
            match check_anchored_call_shape(access, mode, direction, &text, inputs.rules) {
                CallShape::Contradiction(detail) => {
                    host.fault(what, detail);
                    (ProofLevel::Fault, detail.into())
                }
                CallShape::Matched(found) => {
                    host.count(AccessProofCount::CallShape);
                    (
                        ProofLevel::CallShape,
                        format!("matched {found} (aliasing not resolved)"),
                    )
                }
                CallShape::Unmatched => {
                    host.count(AccessProofCount::Authored);
                    (
                        ProofLevel::Authored,
                        "anchored line exists; no call-shape pattern matched".into(),
                    )
                }
            }
        }
    }
}
