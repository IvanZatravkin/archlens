use std::collections::HashSet;

use archlens_core::connectors::checks::revisions_agree;
use archlens_core::connectors::model::{ConnectorResult, GpuFrameFacts, GpuFramePassFact};
use archlens_core::model::as_measured_list;
use archlens_engine::graph::limits::listed_files;
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use serde_json::{Value, json};

use super::checks::{anchor_attrs, anchor_path, anchor_verified, location};
use super::{ACCESS, PASS};
use crate::{Capture, Source, gap};

pub(crate) const SOURCE: Source = Source {
    families: &[PASS, ACCESS],
    collect,
};

fn capture_id(index: usize, source_path: Option<&str>) -> String {
    match source_path {
        Some(path) => format!("capture-{index}:{path}"),
        None => format!("capture-{index}"),
    }
}

fn input_path(result: &ConnectorResult<GpuFrameFacts>) -> Option<&str> {
    result
        .checks
        .inputs
        .iter()
        .find(|input| input.kind == "gpu-frame")
        .and_then(|input| input.path.as_deref())
}

fn capture_is_current(result: &ConnectorResult<GpuFrameFacts>, capture: &Capture<'_>) -> bool {
    let Some(facts) = result.facts.as_ref() else {
        return false;
    };
    let expected = result.checks.revision.expected_revision.as_deref();
    result.checks.presence == "present"
        && result.checks.schema == "accepted"
        && result.checks.inputs.iter().any(|input| {
            input.kind == "gpu-frame"
                && input.presence == "present"
                && input.schema.as_deref() == Some("accepted")
        })
        && capture.matches_revision(result)
        && expected.is_some_and(|expected| {
            facts
                .revision
                .as_deref()
                .is_some_and(|revision| revisions_agree(revision, expected))
        })
}

fn capture_attrs(
    capture_id: &str,
    facts: &GpuFrameFacts,
    pass_index: usize,
    pass: &GpuFramePassFact,
    verified: bool,
) -> Value {
    let measured = &facts.measured;
    let mut attrs = json!({
        "captureId": capture_id,
        "passId": &pass.id,
        "passIndex": pass_index,
        "passKind": &pass.kind,
        "backend": &facts.backend,
        "scope": &facts.scope,
        "passCountsMeasured": measured.pass_counts,
        "timestampsMeasured": measured.timestamps,
        "resourceAccessesMeasured": measured.resource_accesses,
    });
    if let Some(path) = facts.source_path.as_deref() {
        attrs["captureSourcePath"] = json!(path);
    }
    if let Some(revision) = facts.revision.as_deref() {
        attrs["captureRevision"] = json!(revision);
    }
    anchor_attrs(&mut attrs, &pass.anchor, verified);
    attrs
}

fn record_count_gaps(
    output: &mut ProviderOutput,
    capture_id: &str,
    pass: &GpuFramePassFact,
    path: Option<&str>,
    attrs: &mut Value,
    measured: bool,
) {
    let counts = [
        ("recordedOpsCount", pass.recorded_ops),
        ("encodedPassesCount", pass.encoded_passes),
    ];
    if measured {
        for (name, value) in counts {
            if let Some(value) = value {
                attrs[name] = json!(value);
            } else {
                gap(
                    output,
                    &[PASS],
                    path,
                    None,
                    format!(
                        "GPU pass {capture_id}/{} has no {name} despite measured.passCounts being true.",
                        pass.id
                    ),
                );
            }
        }
    } else if counts.iter().any(|(_, value)| value.is_some()) {
        for (name, value) in counts {
            if value.is_some() {
                gap(
                    output,
                    &[PASS],
                    path,
                    None,
                    format!(
                        "GPU pass {capture_id}/{} supplied {name} while measured.passCounts is false.",
                        pass.id
                    ),
                );
            }
        }
    } else {
        gap(
            output,
            &[PASS],
            path,
            None,
            format!(
                "GPU pass {capture_id}/{} has no measured pass counts because measured.passCounts is false.",
                pass.id
            ),
        );
    }
}

fn record_timestamp(
    output: &mut ProviderOutput,
    capture_id: &str,
    pass: &GpuFramePassFact,
    known_path: Option<&str>,
    attrs: &mut Value,
    measured: bool,
) {
    if measured {
        if let Some(duration_us) = pass.duration_us {
            attrs["durationUs"] = json!(duration_us);
        } else {
            gap(
                output,
                &[PASS],
                known_path,
                None,
                format!(
                    "GPU pass {capture_id}/{} has no durationUs despite measured.timestamps being true.",
                    pass.id
                ),
            );
        }
    } else if pass.duration_us.is_some() {
        gap(
            output,
            &[PASS],
            known_path,
            None,
            format!(
                "GPU pass {capture_id}/{} supplied durationUs while measured.timestamps is false.",
                pass.id
            ),
        );
    } else {
        gap(
            output,
            &[PASS],
            known_path,
            None,
            format!(
                "GPU pass {capture_id}/{} has no measured durationUs because measured.timestamps is false.",
                pass.id
            ),
        );
    }
}

fn record_accesses(
    output: &mut ProviderOutput,
    (capture_index, capture_id): (usize, &str),
    facts: &GpuFrameFacts,
    pass_index: usize,
    pass: &GpuFramePassFact,
    known_path: Option<&str>,
    verified: bool,
) {
    match (facts.measured.resource_accesses, pass.accesses.as_ref()) {
        (true, Some(accesses)) => {
            for (access_index, access) in accesses.iter().enumerate() {
                let mut attrs = capture_attrs(capture_id, facts, pass_index, pass, verified);
                attrs["accessIndex"] = json!(access_index);
                attrs["resource"] = json!(&access.resource);
                attrs["mode"] = json!(&access.mode);
                if let Some(slot) = access.slot.as_deref() {
                    attrs["slot"] = json!(slot);
                }
                if let Some(version) = access.version.as_deref() {
                    attrs["version"] = json!(version);
                }
                output.entities.push(EngineEntity {
                    id: format!(
                        "gpu-frame:capture:{capture_index}:pass:{pass_index}:access:{access_index}"
                    ),
                    kind: "extension".into(),
                    subkind: Some(ACCESS.kind.into()),
                    provider: ACCESS.provider.into(),
                    name: Some(format!("{}: {}", pass.id, access.resource)),
                    qualified_name: Some(format!("{capture_id}/{}:access:{access_index}", pass.id)),
                    exported: None,
                    location: location(&pass.anchor, verified),
                    certainty: "measured".into(),
                    text: None,
                    attrs: Some(attrs),
                });
            }
        }
        (true, None) => gap(
            output,
            &[ACCESS],
            known_path,
            None,
            format!(
                "GPU pass {capture_id}/{} has no recorded accesses despite measured.resourceAccesses being true.",
                pass.id
            ),
        ),
        (false, Some(_)) => gap(
            output,
            &[ACCESS],
            known_path,
            None,
            format!(
                "GPU pass {capture_id}/{} supplied accesses while measured.resourceAccesses is false.",
                pass.id
            ),
        ),
        (false, None) => gap(
            output,
            &[ACCESS],
            known_path,
            None,
            format!(
                "GPU pass {capture_id}/{} has no measured accesses because measured.resourceAccesses is false.",
                pass.id
            ),
        ),
    }
}

fn add_pass(
    output: &mut ProviderOutput,
    (capture_index, capture_id): (usize, &str),
    facts: &GpuFrameFacts,
    pass_index: usize,
    pass: &GpuFramePassFact,
    known_path: Option<&str>,
    verified: bool,
) {
    let mut attrs = capture_attrs(capture_id, facts, pass_index, pass, verified);
    record_count_gaps(
        output,
        capture_id,
        pass,
        known_path,
        &mut attrs,
        facts.measured.pass_counts,
    );

    record_timestamp(
        output,
        capture_id,
        pass,
        known_path,
        &mut attrs,
        facts.measured.timestamps,
    );

    if !verified {
        gap(
            output,
            &[PASS, ACCESS],
            known_path,
            None,
            format!(
                "GPU pass {capture_id}/{} anchor {:?} is not verified against the captured files.",
                pass.id, pass.anchor.file
            ),
        );
    }

    output.entities.push(EngineEntity {
        id: format!("gpu-frame:capture:{capture_index}:pass:{pass_index}"),
        kind: "extension".into(),
        subkind: Some(PASS.kind.into()),
        provider: PASS.provider.into(),
        name: Some(format!("{} {}", pass.kind, pass.id)),
        qualified_name: Some(format!("{capture_id}/{}", pass.id)),
        exported: None,
        location: location(&pass.anchor, verified),
        certainty: "measured".into(),
        text: None,
        attrs: Some(attrs),
    });

    record_accesses(
        output,
        (capture_index, capture_id),
        facts,
        pass_index,
        pass,
        known_path,
        verified,
    );
}
fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let captures = as_measured_list(
        capture
            .inputs
            .measured
            .and_then(|measured| measured.gpu_frame.as_ref())
            .and_then(|sides| sides.head.as_ref()),
    );
    if captures.is_empty() {
        return Ok(None);
    }

    let files = listed_files(capture.head)
        .into_iter()
        .map(str::to_owned)
        .collect::<HashSet<_>>();
    let mut output = ProviderOutput {
        provider: PASS.provider.into(),
        ..ProviderOutput::default()
    };

    for (capture_index, result) in captures.into_iter().enumerate() {
        let source_path = result
            .facts
            .as_ref()
            .and_then(|facts| facts.source_path.as_deref())
            .or_else(|| input_path(result));
        let capture_id = capture_id(capture_index, source_path);
        let Some(facts) = result.facts.as_ref() else {
            gap(
                &mut output,
                &[PASS, ACCESS],
                None,
                None,
                format!(
                    "GPU frame capture {capture_id} has no validated facts. {}",
                    result.status_lines.join(" ")
                ),
            );
            continue;
        };
        if !capture_is_current(result, capture) {
            let pass_ids = facts
                .passes
                .iter()
                .map(|pass| pass.id.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let observed = if pass_ids.is_empty() {
                capture_id.clone()
            } else {
                format!("{capture_id} passes {pass_ids}")
            };
            gap(
                &mut output,
                &[PASS, ACCESS],
                None,
                None,
                format!(
                    "GPU frame {observed} was rejected because its revision or input checks do not match this capture. {}",
                    result.status_lines.join(" ")
                ),
            );
            continue;
        }

        output.collected.insert(PASS.kind.into());
        output.collected.insert(ACCESS.kind.into());
        for (pass_index, pass) in facts.passes.iter().enumerate() {
            let path = anchor_path(&pass.anchor);
            add_pass(
                &mut output,
                (capture_index, &capture_id),
                facts,
                pass_index,
                pass,
                files.contains(&path).then_some(path.as_str()),
                anchor_verified(result, &pass.anchor, capture, &files),
            );
        }
    }

    Ok(Some(output))
}
