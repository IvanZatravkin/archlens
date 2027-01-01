use indexmap::IndexMap;

use archlens_report_model::doc::Raw;
use archlens_report_model::js_raw::{includes, js_string, strict_eq};
use archlens_report_model::records::{FrameHazard, FrameHazardKind, ProofLevel};

use super::spec::{SEEDED_VERSIONS, version_of};

pub(super) fn seeded_versions<'a>(
    resources: &IndexMap<&'a str, &'a archlens_report_model::doc::RawMap>,
) -> IndexMap<&'a str, Vec<Raw>> {
    resources
        .iter()
        .map(|(&id, resource)| {
            let versions = match resource.get("seeded") {
                Some(Raw::Bool(true)) => SEEDED_VERSIONS
                    .iter()
                    .map(|&version| Raw::Str(version.into()))
                    .collect(),
                Some(Raw::Str(version)) if !archlens_core::js::js_trim(version).is_empty() => {
                    vec![Raw::Str(version.clone())]
                }
                _ => Vec::new(),
            };
            (id, versions)
        })
        .collect()
}

/// Order and versions over the authored YAML only, not a proof about source code.
pub(super) fn consistency(
    what: &str,
    step_id: &str,
    reads: &[&archlens_report_model::doc::RawMap],
    writes: &[&archlens_report_model::doc::RawMap],
    produced: &mut IndexMap<&str, Vec<Raw>>,
    mut emit: impl FnMut(&str, FrameHazard),
) {
    for read in reads {
        let resource = js_string(read.get("resource"));
        let version = version_of(read);
        let shown = js_string(Some(&version));
        let made = produced
            .get(resource.as_str())
            .is_some_and(|versions| includes(versions.iter().map(Some), Some(&version)));
        if !made {
            let message = format!(
                "YAML consistency (not code proof): step \"{step_id}\" reads \"{resource}@{shown}\" before any earlier step produces it"
            );
            emit(
                what,
                FrameHazard {
                    kind: FrameHazardKind::UnproducedVersion,
                    step_id: step_id.into(),
                    resource: resource.clone(),
                    version: version.clone(),
                    proof: ProofLevel::Consistency,
                    message,
                },
            );
        }
        for write in writes {
            let other = version_of(write);
            if strict_eq(read.get("resource"), write.get("resource"))
                && strict_eq(Some(&version), Some(&other))
            {
                let message = format!(
                    "YAML consistency (not code proof): step \"{step_id}\" both reads ({}) and writes ({}) \"{resource}@{}\" in the same pass",
                    js_string(read.get("mode")),
                    js_string(write.get("mode")),
                    js_string(Some(&other)),
                );
                emit(
                    what,
                    FrameHazard {
                        kind: FrameHazardKind::SamePassReadWrite,
                        step_id: step_id.into(),
                        resource: resource.clone(),
                        version: version.clone(),
                        proof: ProofLevel::Consistency,
                        message,
                    },
                );
            }
        }
    }
    for write in writes {
        if let Some(versions) = write
            .get("resource")
            .and_then(Raw::as_str)
            .and_then(|id| produced.get_mut(id))
        {
            versions.push(version_of(write));
        }
    }
}
