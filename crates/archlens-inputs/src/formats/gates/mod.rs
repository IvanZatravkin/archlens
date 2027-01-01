//! Port of `src/connectors/gates.ts`.

use indexmap::IndexSet;
use serde_json::Value;

use crate::formats::checks::{
    CaptureContext, FailedConnectorParams, RevisionComparisonInput, build_connector_result,
    compare_revisions, make_failed_connector_result, not_available_content_check,
};
use crate::formats::load::parse_single_file;
use crate::formats::model::{
    ConnectorChecks, ConnectorResult, GateEntryFact, GatesFacts, InputCheckEntry,
};
use archlens_core::js::json_parse;
use archlens_core::validate::{
    as_object, assert_allowed_keys, assert_boolean, assert_non_empty_string, assert_optional_string,
};

use crate::formats::Entries;
use crate::input::Input;

pub mod api {
    pub use super::{GatesRawInput, parse_gates, validate_gates_document};
}

pub(super) type Facts = GatesFacts;
pub(super) const KINDS: &[&str] = &["gates"];
pub(super) const ENTRIES: Entries = Entries::Suites;

pub(super) fn parse(input: Input<'_>) -> Result<ConnectorResult<Facts>, String> {
    let data = input.data;
    Ok(parse_gates(
        GatesRawInput {
            raw: data.raw,
            source_path: data.source_path,
            suite: data.suite,
            revision: data.revision,
        },
        input.context,
    ))
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct GatesRawInput {
    pub raw: Vec<u8>,
    pub source_path: Option<String>,
    pub suite: Option<String>,
    pub revision: Option<String>,
}

// @topic schema-validation
/// The error is the message TypeScript throws.
pub fn validate_gates_document(
    parsed: &Value,
    source_path: Option<&str>,
    manifest_revision: Option<&str>,
) -> Result<GatesFacts, String> {
    let root = as_object(Some(parsed), "gatesDocument")?;
    assert_allowed_keys(
        root,
        &["schemaVersion", "revision", "command", "createdAt", "gates"],
        "gatesDocument",
    )?;
    if root.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
        return Err("gatesDocument.schemaVersion must be 1".to_string());
    }
    let doc_revision = assert_optional_string(root.get("revision"), "gatesDocument.revision")?;
    let command = assert_optional_string(root.get("command"), "gatesDocument.command")?;
    assert_optional_string(root.get("createdAt"), "gatesDocument.createdAt")?;
    let Some(raw_gates) = root.get("gates").and_then(Value::as_array) else {
        return Err("gatesDocument.gates must be an array".to_string());
    };

    let mut seen_ids = IndexSet::new();
    let mut gates = Vec::new();
    for (i, raw_gate) in raw_gates.iter().enumerate() {
        let where_ = format!("gates[{i}]");
        let g = as_object(Some(raw_gate), &where_)?;
        assert_allowed_keys(g, &["id", "label", "passed", "detail", "source"], &where_)?;
        let id = assert_non_empty_string(g.get("id"), &format!("{where_}.id"))?;
        if !seen_ids.insert(id) {
            return Err(format!("Duplicate gate id: {id}"));
        }
        let text = |key: &str| {
            assert_optional_string(g.get(key), &format!("{where_}.{key}"))
                .map(|v| v.map(str::to_string))
        };
        let label = text("label")?;
        let passed = assert_boolean(g.get("passed"), &format!("{where_}.passed"))?;
        gates.push(GateEntryFact {
            id: id.to_string(),
            label,
            passed,
            detail: text("detail")?,
            source: text("source")?,
        });
    }

    let passed_gates = gates.iter().filter(|g| g.passed).count() as u64;
    let total_gates = gates.len() as u64;
    Ok(GatesFacts {
        schema_version: 1,
        source_path: source_path
            .filter(|path| !path.is_empty())
            .map(str::to_string),
        // The document's revision wins, so manifest metadata cannot relabel stale evidence.
        revision: doc_revision
            .or(manifest_revision)
            .filter(|revision| !revision.is_empty())
            .map(str::to_string),
        command: command.map(str::to_string),
        total_gates,
        passed_gates,
        failed_gates: total_gates - passed_gates,
        gates,
        revision_last: false,
    })
}

// @topic external-input-connectors
pub fn parse_gates(
    input: GatesRawInput,
    context: Option<&CaptureContext>,
) -> ConnectorResult<GatesFacts> {
    let expected_revision = context.and_then(|c| c.head_revision.clone());
    let expected_side = context.and_then(|c| c.revision_side.clone());
    let failed = |schema: &str, detail: String, bytes: u64| {
        make_failed_connector_result(FailedConnectorParams {
            connector_id: "gates".to_string(),
            kind: "gates".to_string(),
            path: input.source_path.clone(),
            suite: input.suite.clone(),
            presence: "present".to_string(),
            schema: schema.to_string(),
            reason: schema.to_string(),
            impact: "Outcome check reports gates as not measured.".to_string(),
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
        |bytes, cap| format!("Gates file ({bytes} bytes) exceeds {cap} byte cap."),
        |text| {
            json_parse(text).and_then(|parsed| {
                validate_gates_document(&parsed, input.source_path.as_deref(), None)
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
        facts.revision_last = true;
    }
    let checks = ConnectorChecks {
        revision: compare_revisions(RevisionComparisonInput {
            expected_revision,
            declared_revision: input.revision.clone(),
            embedded_revision,
            expected_side,
        }),
        content: not_available_content_check(None),
        presence: "present".to_string(),
        schema: "accepted".to_string(),
        inputs: vec![InputCheckEntry {
            kind: "gates".to_string(),
            path: input
                .source_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .map(str::to_string),
            suite: input
                .suite
                .as_deref()
                .filter(|suite| !suite.is_empty())
                .map(str::to_string),
            presence: "present".to_string(),
            schema: Some("accepted".to_string()),
            bytes: Some(bytes),
            detail: None,
        }],
        missing_inputs: Vec::new(),
    };
    build_connector_result("gates", Some(facts), checks)
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist/connectors` gives for the same inputs.
    use serde_json::json;

    use super::*;
    use crate::formats::sample_capture_context;

    #[test]
    fn a_manifest_revision_is_compared_and_recorded() {
        let input = GatesRawInput {
            raw: json!({
                "schemaVersion": 1,
                "command": "make",
                "gates": [
                    { "id": "lint", "passed": true, "label": "Lint" },
                    { "id": "t", "passed": false, "detail": "2 failed", "source": "ci" }
                ]
            })
            .to_string()
            .into_bytes(),
            source_path: Some("g.json".to_string()),
            suite: Some("ci".to_string()),
            revision: Some("ffff".to_string()),
        };
        let result = parse_gates(input, Some(&sample_capture_context()));
        // The manifest's revision comes after the other facts, also once read back and rewritten.
        let written = serde_json::to_string(&result.facts).unwrap();
        assert!(written.ends_with(r#"],"revision":"ffff"}"#), "{written}");
        let read: GatesFacts = serde_json::from_str(&written).unwrap();
        assert_eq!(serde_json::to_string(&read).unwrap(), written);
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            json!({
                "schemaVersion": 1,
                "connectorId": "gates",
                "facts": {
                    "schemaVersion": 1,
                    "sourcePath": "g.json",
                    "command": "make",
                    "totalGates": 2,
                    "passedGates": 1,
                    "failedGates": 1,
                    "gates": [
                        { "id": "lint", "label": "Lint", "passed": true },
                        { "id": "t", "passed": false, "detail": "2 failed", "source": "ci" }
                    ],
                    "revision": "ffff"
                },
                "checks": {
                    "revision": {
                        "status": "mismatch",
                        "expectedRevision": "abc123",
                        "actualRevision": "ffff"
                    },
                    "content": {
                        "status": "not-available",
                        "kind": "not-available",
                        "matchedFiles": 0,
                        "mappedFiles": 0
                    },
                    "presence": "present",
                    "schema": "accepted",
                    "inputs": [
                        {
                            "kind": "gates",
                            "path": "g.json",
                            "suite": "ci",
                            "presence": "present",
                            "schema": "accepted",
                            "bytes": 149
                        }
                    ],
                    "missingInputs": []
                },
                "statusLines": [
                    "Revision: mismatch (ffff does not match capture head abc123).",
                    "Content check: not available."
                ]
            })
        );
    }

    #[test]
    fn a_malformed_file_is_refused_with_the_typescript_message() {
        for (raw, message) in [
            (
                "{",
                "Expected property name or '}' in JSON at position 1 (line 1 column 2)",
            ),
            ("[]", "gatesDocument must be a JSON object"),
            (
                r#"{"schemaVersion":2}"#,
                "gatesDocument.schemaVersion must be 1",
            ),
            (
                r#"{"schemaVersion":1,"extra":1}"#,
                "Unknown gatesDocument key: extra",
            ),
            (
                r#"{"schemaVersion":1,"revision":""}"#,
                "gatesDocument.revision must be a nonempty string",
            ),
            (
                r#"{"schemaVersion":1}"#,
                "gatesDocument.gates must be an array",
            ),
            (
                r#"{"schemaVersion":1,"gates":[1]}"#,
                "gates[0] must be a JSON object",
            ),
            (
                r#"{"schemaVersion":1,"gates":[{"id":" ","passed":true}]}"#,
                "gates[0].id must be a nonempty string",
            ),
            (
                r#"{"schemaVersion":1,"gates":[{"id":"a","passed":1}]}"#,
                "gates[0].passed must be a boolean",
            ),
            (
                r#"{"schemaVersion":1,"gates":[{"id":"a","passed":true},{"id":"a","passed":true}]}"#,
                "Duplicate gate id: a",
            ),
        ] {
            let input = GatesRawInput {
                raw: raw.as_bytes().to_vec(),
                ..Default::default()
            };
            let result = parse_gates(input, None);
            assert_eq!(result.checks.schema, "unknown-format", "{raw}");
            assert!(result.facts.is_none(), "{raw}");
            assert_eq!(result.checks.inputs[0].detail.as_deref(), Some(message));
        }
    }

    #[test]
    fn a_file_over_the_cap_is_not_read() {
        let capped = CaptureContext {
            max_file_bytes: Some(1),
            ..CaptureContext::default()
        };
        let input = GatesRawInput {
            raw: b"{}".to_vec(),
            ..Default::default()
        };
        let result = parse_gates(input, Some(&capped));
        assert_eq!(result.checks.schema, "too-large");
        assert_eq!(
            result.checks.inputs[0].detail.as_deref(),
            Some("Gates file (2 bytes) exceeds 1 byte cap.")
        );
    }
}
