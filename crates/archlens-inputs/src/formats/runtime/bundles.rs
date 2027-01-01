use serde_json::Value;

use crate::formats::checks::{
    CaptureContext, DEFAULT_MAX_INPUT_BYTES, FailedConnectorParams, build_connector_result,
    check_revision, make_failed_connector_result,
};
use crate::formats::model::{
    ConnectorChecks, ConnectorResult, InputCheckEntry, MissingInputReport,
};
use crate::formats::validate::validate_runtime_manifest;
use archlens_core::connectors::runtime::{ParsedRuntimeBundle, RuntimeInputFacts};
use archlens_core::util::slash;

use super::contents::check_runtime_content;
use super::mappings::{parse_json_bytes, parse_source_map_text};
use super::{RuntimeBundleRawInput, RuntimeRawInput};

const NO_COUNTS: &str = "Call counts are omitted (coverageMissing=true).";

struct RuntimeInputChecks<'a> {
    entries: Vec<InputCheckEntry>,
    missing: Vec<MissingInputReport>,
    overall_schema: &'a str,
}

fn parse_cpu_profile(raw: &[u8]) -> Result<Value, String> {
    let json = parse_json_bytes(raw)?;
    let Some(object) = json.as_object() else {
        return Err("CPU profile must be a JSON object".to_string());
    };
    let is_array = |key: &str| object.get(key).is_some_and(Value::is_array);
    let (Some(nodes), true) = (
        object.get("nodes").and_then(Value::as_array),
        is_array("samples"),
    ) else {
        return Err("CPU profile missing required nodes or samples arrays".to_string());
    };
    for key in ["startTime", "endTime"] {
        if object.get(key).is_some_and(|v| !v.is_number()) {
            return Err(format!("CPU profile {key} must be a number when present"));
        }
    }
    if object.get("timeDeltas").is_some_and(|v| !v.is_array()) {
        return Err("CPU profile timeDeltas must be an array when present".to_string());
    }
    for (i, node) in nodes.iter().enumerate() {
        let valid = node.get("id").is_some_and(Value::is_number)
            && node
                .get("callFrame")
                .is_some_and(|f| f.is_object() || f.is_array());
        if !valid {
            return Err(format!("Invalid CPU profile node at index {i}"));
        }
    }
    Ok(json)
}

fn parse_v8_coverage(raw: &[u8]) -> Result<Vec<Value>, String> {
    let scripts = match parse_json_bytes(raw)? {
        Value::Array(items) => Some(items),
        Value::Object(mut object) => match object.remove("result") {
            Some(Value::Array(items)) => Some(items),
            _ => None,
        },
        _ => None,
    };
    let scripts = scripts.ok_or("V8 coverage JSON must be an array or { result: [...] }")?;
    for (i, script) in scripts.iter().enumerate() {
        if !script.get("functions").is_some_and(Value::is_array) {
            return Err(format!("Invalid V8 coverage script entry at index {i}"));
        }
    }
    Ok(scripts)
}

fn input_entry(
    kind: &str,
    path: &str,
    presence: &str,
    schema: Option<&str>,
    bytes: Option<u64>,
    detail: Option<String>,
) -> InputCheckEntry {
    InputCheckEntry {
        kind: kind.to_string(),
        path: Some(path.to_string()),
        suite: None,
        presence: presence.to_string(),
        schema: schema.map(str::to_string),
        bytes,
        detail,
    }
}

fn missing_input(kind: &str, path: Option<&str>, reason: &str, impact: &str) -> MissingInputReport {
    MissingInputReport {
        kind: kind.to_string(),
        path: path.map(str::to_string),
        reason: reason.to_string(),
        impact: impact.to_string(),
    }
}

// @topic source-map-runtime
pub fn parse_runtime_inputs(
    input: RuntimeRawInput,
    context: Option<&CaptureContext>,
) -> Result<ConnectorResult<RuntimeInputFacts>, String> {
    let manifest = validate_runtime_manifest(&input.manifest)?;
    parse_runtime_inputs_with_manifest(manifest, input, context)
}

pub(super) fn parse_runtime_inputs_with_manifest(
    manifest: crate::formats::model::RuntimeManifest,
    input: RuntimeRawInput,
    context: Option<&CaptureContext>,
) -> Result<ConnectorResult<RuntimeInputFacts>, String> {
    let cap = context
        .and_then(|c| c.max_file_bytes)
        .unwrap_or(DEFAULT_MAX_INPUT_BYTES);
    let coverage_revision = input.coverage_revision.or_else(|| {
        manifest
            .coverage_path
            .as_deref()
            .filter(|path| !path.is_empty())
            .map(|_| {
                check_revision(
                    context.and_then(|c| c.head_revision.as_deref()),
                    manifest.revision.as_deref(),
                    context.and_then(|c| c.revision_side.as_deref()),
                )
            })
    });
    let (cpu_profile, entries) = if manifest.cpu_profile_path.is_empty() {
        (serde_json::json!({"nodes": [], "samples": []}), Vec::new())
    } else {
        let cpu_bytes = input
            .cpu_profile_bytes
            .unwrap_or(input.cpu_profile_raw.len() as u64);

        let cpu_failure = |schema: &str, detail: String| {
            make_failed_connector_result(FailedConnectorParams {
                connector_id: "runtime".to_string(),
                kind: "cpuprofile".to_string(),
                path: Some(manifest.cpu_profile_path.clone()),
                suite: None,
                presence: "present".to_string(),
                schema: schema.to_string(),
                reason: schema.to_string(),
                impact: "Runtime view has no CPU profile data.".to_string(),
                detail: Some(detail),
                bytes: Some(cpu_bytes),
                expected_revision: context.and_then(|c| c.head_revision.clone()),
                actual_revision: manifest.revision.clone(),
                expected_side: None,
            })
        };
        if cpu_bytes > cap {
            return Ok(cpu_failure(
                "too-large",
                format!("CPU profile ({cpu_bytes} bytes) exceeds {cap} byte cap."),
            ));
        }
        let cpu_profile = match parse_cpu_profile(&input.cpu_profile_raw) {
            Ok(profile) => profile,
            Err(detail) => return Ok(cpu_failure("unknown-format", detail)),
        };
        let entry = input_entry(
            "cpuprofile",
            &manifest.cpu_profile_path,
            "present",
            Some("accepted"),
            Some(cpu_bytes),
            None,
        );
        (cpu_profile, vec![entry])
    };

    let mut checks = RuntimeInputChecks {
        entries,
        missing: Vec::new(),
        overall_schema: "accepted",
    };
    let v8_coverage = parse_coverage(
        manifest.coverage_path.as_deref(),
        input.coverage_missing_reason.as_deref(),
        input.coverage_raw.as_deref(),
        input.coverage_bytes,
        cap,
        &mut checks,
    );
    let bundles = parse_bundles(input.bundles, cap, &mut checks);

    let (content, source_path_map) =
        check_runtime_content(&bundles, manifest.source_root.as_deref(), context);
    let checks = ConnectorChecks {
        revision: check_revision(
            context.and_then(|c| c.head_revision.as_deref()),
            manifest.revision.as_deref(),
            context.and_then(|c| c.revision_side.as_deref()),
        ),
        content,
        presence: "present".to_string(),
        schema: checks.overall_schema.to_string(),
        inputs: checks.entries,
        missing_inputs: checks.missing,
    };
    let facts = RuntimeInputFacts {
        schema_version: 1,
        manifest,
        cpu_profile,
        v8_coverage,
        coverage_revision,
        bundles,
        source_path_map,
    };
    Ok(build_connector_result("runtime", Some(facts), checks))
}

fn parse_coverage<'a>(
    coverage_path: Option<&'a str>,
    missing_reason: Option<&'a str>,
    raw: Option<&'a [u8]>,
    bytes: Option<u64>,
    cap: u64,
    checks: &mut RuntimeInputChecks<'a>,
) -> Option<Vec<Value>> {
    let mut v8_coverage = None;
    match coverage_path.filter(|path| !path.is_empty()) {
        Some(path) => {
            let kind = "v8-coverage";
            if let Some(reason) = missing_reason {
                let presence = if reason == "unreadable" {
                    "unreadable"
                } else {
                    "missing"
                };
                let schema = matches!(reason, "too-large" | "unknown-format").then_some(reason);
                checks.overall_schema = schema.unwrap_or(checks.overall_schema);
                checks
                    .entries
                    .push(input_entry(kind, path, presence, schema, bytes, None));
                checks
                    .missing
                    .push(missing_input(kind, Some(path), reason, NO_COUNTS));
            } else if let Some(raw) = raw {
                let bytes = bytes.unwrap_or(raw.len() as u64);
                let parsed = if bytes > cap {
                    Err(("too-large", None))
                } else {
                    parse_v8_coverage(raw).map_err(|detail| ("unknown-format", Some(detail)))
                };
                let (schema, detail) = match parsed {
                    Ok(scripts) => {
                        v8_coverage = Some(scripts);
                        ("accepted", None)
                    }
                    Err((schema, detail)) => {
                        checks.overall_schema = schema;
                        checks
                            .missing
                            .push(missing_input(kind, Some(path), schema, NO_COUNTS));
                        (schema, detail)
                    }
                };
                checks.entries.push(input_entry(
                    kind,
                    path,
                    "present",
                    Some(schema),
                    Some(bytes),
                    detail,
                ));
            }
        }
        None => checks
            .missing
            .push(missing_input("v8-coverage", None, "missing", NO_COUNTS)),
    }
    v8_coverage
}

fn parse_bundles<'a>(
    bundles: Vec<RuntimeBundleRawInput>,
    cap: u64,
    checks: &mut RuntimeInputChecks<'a>,
) -> Vec<ParsedRuntimeBundle> {
    let mut parsed = Vec::new();
    for bundle in bundles {
        parsed.push(parse_bundle(bundle, cap, checks));
    }
    parsed
}

fn parse_bundle<'a>(
    raw: RuntimeBundleRawInput,
    cap: u64,
    checks: &mut RuntimeInputChecks<'a>,
) -> ParsedRuntimeBundle {
    let slashed = slash(&raw.bundle_path);
    let file_name = slashed.rsplit('/').next().unwrap_or_default().to_string();
    let bundle_text = raw.bundle_raw.as_deref().and_then(|bytes| {
        let size = raw.bundle_bytes.unwrap_or(bytes.len() as u64);
        (size <= cap).then(|| String::from_utf8_lossy(bytes).into_owned())
    });
    let has_map_path = raw
        .source_map_path
        .as_deref()
        .is_some_and(|path| !path.is_empty());
    let unmapped = format!("Frames in {} count as unmapped.", raw.bundle_path);
    // Preserve an empty source-map path as a supplied value.
    let expected_map_path = raw
        .source_map_path
        .clone()
        .unwrap_or_else(|| format!("{}.map", raw.bundle_path));
    let mut bundle = ParsedRuntimeBundle {
        bundle_path: raw.bundle_path,
        source_map_path: raw.source_map_path.filter(|_| has_map_path),
        file_name,
        bundle_text,
        source_map: None,
    };
    let missing_reason = raw
        .source_map_missing_reason
        .as_deref()
        .filter(|reason| !reason.is_empty());
    let raw_map = raw
        .source_map_raw
        .filter(|_| has_map_path && missing_reason.is_none());
    let Some(raw_map) = raw_map else {
        let reason = raw
            .source_map_missing_reason
            .as_deref()
            .unwrap_or("missing");
        let presence = match reason {
            "unreadable" => "unreadable",
            "too-large" | "unknown-format" => "present",
            _ => "missing",
        };
        checks.entries.push(input_entry(
            "source-map",
            &expected_map_path,
            presence,
            (presence == "present").then_some(reason),
            raw.source_map_bytes,
            Some(format!(
                "Bundle {} has no usable source map; frames treated as external.",
                bundle.bundle_path
            )),
        ));
        checks.missing.push(missing_input(
            "source-map",
            Some(&expected_map_path),
            reason,
            &unmapped,
        ));
        return bundle;
    };

    let map_path = bundle.source_map_path.clone().unwrap_or_default();
    let map_bytes = raw.source_map_bytes.unwrap_or(raw_map.len() as u64);
    let parsed = if map_bytes > cap {
        Err(("too-large", None))
    } else {
        parse_source_map_text(&raw_map).map_err(|detail| ("unknown-format", Some(detail)))
    };
    let (schema, detail) = match parsed {
        Ok(map) => {
            bundle.source_map = Some(map);
            ("accepted", None)
        }
        Err((schema, detail)) => {
            checks.overall_schema = schema;
            checks.missing.push(missing_input(
                "source-map",
                Some(&map_path),
                schema,
                &unmapped,
            ));
            (schema, detail)
        }
    };
    checks.entries.push(input_entry(
        "source-map",
        &map_path,
        "present",
        Some(schema),
        Some(map_bytes),
        detail,
    ));
    bundle
}
