//! Port of `src/connectors/gpu-frame.ts`.

use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use crate::formats::checks::{
    CaptureContext, ContentCheckParams, FailedConnectorParams, RevisionComparisonInput,
    build_connector_result, build_content_check, captured_line_count_for, captured_path_set,
    compare_revisions, make_failed_connector_result, normalize_slash, not_available_content_check,
};
use crate::formats::load::parse_single_file;
use crate::formats::model::{
    ConnectorChecks, ConnectorResult, ContentCheck, GpuFrameFacts, GpuFrameMeasuredFlags,
    GpuFrameScenario, InputCheckEntry,
};
use archlens_core::js::{json_parse, object_entries};
use archlens_core::validate::{
    as_object, assert_allowed_keys, assert_boolean, assert_finite_number, assert_non_empty_string,
    assert_one_of, assert_optional_string,
};

use crate::formats::Entries;
use crate::input::Input;

mod passes;
#[cfg(test)]
mod tests;

use passes::validate_pass;

pub mod api {
    pub use super::{GpuFrameRawInput, parse_gpu_frame, validate_gpu_frame_document};
}

pub(super) type Facts = GpuFrameFacts;
pub(super) const KINDS: &[&str] = &["gpu-frame"];
pub(super) const ENTRIES: Entries = Entries::Repeated;

pub(super) fn parse(input: Input<'_>) -> Result<ConnectorResult<Facts>, String> {
    let data = input.data;
    Ok(parse_gpu_frame(
        GpuFrameRawInput {
            raw: data.raw,
            source_path: data.source_path,
            revision: data.revision,
        },
        input.context,
    ))
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct GpuFrameRawInput {
    pub raw: Vec<u8>,
    pub source_path: Option<String>,
    pub revision: Option<String>,
}

fn validate_scenario(value: Option<&Value>, where_: &str) -> Result<GpuFrameScenario, String> {
    let mut out = GpuFrameScenario::new();
    for (key, raw) in object_entries(as_object(value, where_)?) {
        assert_non_empty_string(Some(&Value::String(key.clone())), &format!("{where_} key"))?;
        let at = format!("{where_}.{key}");
        match raw {
            Value::String(_) => {
                assert_non_empty_string(Some(raw), &at)?;
            }
            Value::Number(_) => {
                assert_finite_number(Some(raw), &at, f64::NEG_INFINITY, f64::INFINITY)?;
            }
            Value::Bool(_) => {}
            _ => return Err(format!("{at} must be a string, finite number or boolean")),
        }
        out.insert(key.clone(), raw.clone());
    }
    Ok(out)
}

fn validate_measured_flags(
    value: Option<&Value>,
    where_: &str,
) -> Result<GpuFrameMeasuredFlags, String> {
    let obj = as_object(value, where_)?;
    assert_allowed_keys(
        obj,
        &["passCounts", "timestamps", "resourceAccesses"],
        where_,
    )?;
    let flag = |key: &str| assert_boolean(obj.get(key), &format!("{where_}.{key}"));
    Ok(GpuFrameMeasuredFlags {
        pass_counts: flag("passCounts")?,
        timestamps: flag("timestamps")?,
        resource_accesses: flag("resourceAccesses")?,
    })
}

// @topic schema-validation
/// The error is the message TypeScript throws.
pub fn validate_gpu_frame_document(
    parsed: &Value,
    source_path: Option<&str>,
    manifest_revision: Option<&str>,
) -> Result<GpuFrameFacts, String> {
    let root = as_object(Some(parsed), "gpuFrameDocument")?;
    assert_allowed_keys(
        root,
        &[
            "schemaVersion",
            "revision",
            "backend",
            "scope",
            "scenario",
            "measured",
            "command",
            "createdAt",
            "passes",
        ],
        "gpuFrameDocument",
    )?;
    if root.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
        return Err("gpuFrameDocument.schemaVersion must be 1".to_string());
    }
    let doc_revision = assert_optional_string(root.get("revision"), "gpuFrameDocument.revision")?;
    let backend = assert_non_empty_string(root.get("backend"), "gpuFrameDocument.backend")?;
    let scope = assert_one_of(
        root.get("scope"),
        &["partial", "full-frame"],
        "gpuFrameDocument.scope",
    )?;
    let scenario = validate_scenario(root.get("scenario"), "gpuFrameDocument.scenario")?;
    let measured = validate_measured_flags(root.get("measured"), "gpuFrameDocument.measured")?;
    let command = assert_optional_string(root.get("command"), "gpuFrameDocument.command")?;
    let created_at = assert_optional_string(root.get("createdAt"), "gpuFrameDocument.createdAt")?;
    let Some(raw_passes) = root.get("passes").and_then(Value::as_array) else {
        return Err("gpuFrameDocument.passes must be an array".to_string());
    };

    let mut seen_ids = IndexSet::new();
    let passes = raw_passes
        .iter()
        .enumerate()
        .map(|(i, raw_pass)| {
            let where_ = format!("gpuFrameDocument.passes[{i}]");
            validate_pass(raw_pass, &where_, &measured, &mut seen_ids)
        })
        .collect::<Result<Vec<_>, _>>()?;

    Ok(GpuFrameFacts {
        schema_version: 1,
        source_path: source_path
            .filter(|path| !path.is_empty())
            .map(str::to_string),
        // The document's revision wins: the manifest's is a fallback, so a disagreement is seen.
        revision: doc_revision
            .or(manifest_revision)
            .filter(|revision| !revision.is_empty())
            .map(str::to_string),
        backend: backend.to_string(),
        scope: scope.to_string(),
        scenario,
        measured,
        command: command.map(str::to_string),
        created_at: created_at.map(str::to_string),
        passes,
    })
}

fn check_gpu_frame_content(
    facts: &GpuFrameFacts,
    context: Option<&CaptureContext>,
) -> ContentCheck {
    let known = captured_path_set(context);
    if known.is_empty() || facts.passes.is_empty() {
        return not_available_content_check(None);
    }

    let mut max_lines: IndexMap<String, u64> = IndexMap::new();
    for pass in &facts.passes {
        let path = normalize_slash(&pass.anchor.file);
        let path = path.strip_prefix("./").unwrap_or(&path).to_string();
        let need = u64::from(pass.anchor.end_line.unwrap_or(pass.anchor.line));
        let max = max_lines.entry(path).or_insert(0);
        *max = (*max).max(need);
    }

    let mut matched_files = 0;
    let mut mismatched_files = Vec::new();
    let mut missing_from_capture = Vec::new();
    for (path, &max_line) in &max_lines {
        if !known.contains(path) {
            missing_from_capture.push(path.clone());
        } else if captured_line_count_for(path, context).is_some_and(|count| max_line > count) {
            mismatched_files.push(path.clone());
        } else {
            matched_files += 1;
        }
    }
    build_content_check(ContentCheckParams {
        kind: "path-and-line-bounds".to_string(),
        matched_files,
        mapped_files: max_lines.len() as u64,
        mismatched_files: Some(mismatched_files),
        missing_from_capture: Some(missing_from_capture),
        detail: None,
    })
}

// @topic external-input-connectors
pub fn parse_gpu_frame(
    input: GpuFrameRawInput,
    context: Option<&CaptureContext>,
) -> ConnectorResult<GpuFrameFacts> {
    let expected_revision = context.and_then(|c| c.head_revision.clone());
    let expected_side = context.and_then(|c| c.revision_side.clone());
    let failed = |schema: &str, detail: String, bytes: u64| {
        make_failed_connector_result(FailedConnectorParams {
            connector_id: "gpu-frame".to_string(),
            kind: "gpu-frame".to_string(),
            path: input.source_path.clone(),
            suite: None,
            presence: "present".to_string(),
            schema: schema.to_string(),
            reason: schema.to_string(),
            impact: "Frame block reports GPU pass counts as unmeasured.".to_string(),
            detail: Some(detail),
            bytes: Some(bytes),
            expected_revision: expected_revision.clone(),
            actual_revision: input.revision.clone(),
            expected_side: expected_side.clone(),
        })
    };
    let (bytes, mut facts) = match parse_single_file(
        &input.raw,
        context,
        |bytes, cap| format!("GPU frame file ({bytes} bytes) exceeds {cap} byte cap."),
        |text| {
            json_parse(text).and_then(|parsed| {
                validate_gpu_frame_document(&parsed, input.source_path.as_deref(), None)
            })
        },
        failed,
    ) {
        Ok(parsed) => parsed,
        Err(failed) => return failed,
    };

    let embedded_revision = facts.revision.clone();
    if facts.revision.is_none() {
        facts.revision = input
            .revision
            .as_deref()
            .filter(|revision| !revision.is_empty())
            .map(str::to_string);
    }
    let checks = ConnectorChecks {
        revision: compare_revisions(RevisionComparisonInput {
            expected_revision,
            declared_revision: input.revision.clone(),
            embedded_revision,
            expected_side,
        }),
        content: check_gpu_frame_content(&facts, context),
        presence: "present".to_string(),
        schema: "accepted".to_string(),
        inputs: vec![InputCheckEntry {
            kind: "gpu-frame".to_string(),
            path: input
                .source_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .map(str::to_string),
            suite: None,
            presence: "present".to_string(),
            schema: Some("accepted".to_string()),
            bytes: Some(bytes),
            detail: None,
        }],
        missing_inputs: Vec::new(),
    };
    build_connector_result("gpu-frame", Some(facts), checks)
}
