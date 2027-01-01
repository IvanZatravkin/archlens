//! Mirrors `src/connectors/validate.ts`: shape checks on connector results.

use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::formats::model::{
    ConnectorChecks, ConnectorResult, ContentCheck, InputCheckEntry, MissingInputReport,
    RevisionCheck,
};
use archlens_core::js::{js_trim, number_to_string, to_lower_case};
use archlens_core::validate::{
    as_object, assert_allowed_keys, assert_non_empty_string, assert_non_negative_int,
    assert_one_of, assert_optional_string, assert_optional_string_array, assert_string_array,
};

mod manifests;
pub use manifests::{validate_inputs_manifest, validate_runtime_manifest};

const REVISION_STATUSES: [&str; 4] = ["matched", "mismatch", "unchecked", "missing"];
const CONTENT_STATUSES: [&str; 3] = ["matched", "mismatch", "not-available"];
const CONTENT_KINDS: [&str; 3] = ["embedded-source", "path-and-line-bounds", "not-available"];
const PRESENCE_STATUSES: [&str; 3] = ["present", "missing", "unreadable"];
const SCHEMA_STATUSES: [&str; 3] = ["accepted", "too-large", "unknown-format"];
const MISSING_REASONS: [&str; 4] = ["missing", "unreadable", "too-large", "unknown-format"];

fn owned(value: Option<&str>) -> Option<String> {
    value.map(str::to_string)
}

fn optional_string(
    obj: &Map<String, Value>,
    key: &str,
    at: &str,
) -> Result<Option<String>, String> {
    assert_optional_string(obj.get(key), &format!("{at}.{key}")).map(owned)
}

fn string(obj: &Map<String, Value>, key: &str, at: &str) -> Result<String, String> {
    assert_non_empty_string(obj.get(key), &format!("{at}.{key}")).map(str::to_string)
}

fn one_of(
    obj: &Map<String, Value>,
    key: &str,
    allowed: &[&str],
    at: &str,
) -> Result<String, String> {
    assert_one_of(obj.get(key), allowed, &format!("{at}.{key}")).map(str::to_string)
}

fn count(obj: &Map<String, Value>, key: &str, at: &str) -> Result<u64, String> {
    assert_non_negative_int(obj.get(key), &format!("{at}.{key}")).map(|n| n as u64)
}

fn array<'a>(obj: &'a Map<String, Value>, key: &str, at: &str) -> Result<&'a [Value], String> {
    obj.get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| format!("{at}.{key} must be an array"))
}

fn each<T>(
    items: &[Value],
    at: &str,
    validate: impl Fn(&Value, &str) -> Result<T, String>,
) -> Result<Vec<T>, String> {
    items
        .iter()
        .enumerate()
        .map(|(i, item)| validate(item, &format!("{at}[{i}]")))
        .collect()
}

/// Unlike `checks::revisions_agree`, a blank revision agrees with anything.
fn revisions_agree(a: &str, b: &str) -> bool {
    let la = to_lower_case(js_trim(a));
    let lb = to_lower_case(js_trim(b));
    la.starts_with(&lb) || lb.starts_with(&la)
}

fn validate_revision_check(value: Option<&Value>, at: &str) -> Result<RevisionCheck, String> {
    let obj = as_object(value, at)?;
    let keys = [
        "status",
        "expectedRevision",
        "actualRevision",
        "expectedSide",
        "detail",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    let status = one_of(obj, "status", &REVISION_STATUSES, at)?;
    let expected_revision = optional_string(obj, "expectedRevision", at)?;
    let actual_revision = optional_string(obj, "actualRevision", at)?;
    let expected_side = obj
        .get("expectedSide")
        .map(|_| one_of(obj, "expectedSide", &["head", "base"], at))
        .transpose()?;
    let detail = optional_string(obj, "detail", at)?;

    if status == "missing" && actual_revision.is_some() {
        return Err(format!(
            "{at}.actualRevision must be omitted when status is 'missing'"
        ));
    }
    if let (Some(expected), Some(actual)) = (&expected_revision, &actual_revision) {
        if status == "matched" && !revisions_agree(expected, actual) {
            return Err(format!(
                "{at}: status 'matched' contradicts {actual} != {expected}"
            ));
        }
        if status == "mismatch" && revisions_agree(expected, actual) {
            return Err(format!(
                "{at}: status 'mismatch' contradicts matching revisions {actual}"
            ));
        }
    }
    Ok(RevisionCheck {
        status,
        expected_revision,
        actual_revision,
        expected_side,
        detail,
    })
}

fn validate_content_check(value: Option<&Value>, at: &str) -> Result<ContentCheck, String> {
    let obj = as_object(value, at)?;
    let keys = [
        "status",
        "kind",
        "matchedFiles",
        "mappedFiles",
        "mismatchedFiles",
        "missingFromCapture",
        "detail",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    let status = one_of(obj, "status", &CONTENT_STATUSES, at)?;
    let kind = one_of(obj, "kind", &CONTENT_KINDS, at)?;
    let matched_files = count(obj, "matchedFiles", at)?;
    let mapped_files = count(obj, "mappedFiles", at)?;
    let list = |key: &str| assert_optional_string_array(obj.get(key), &format!("{at}.{key}"));
    let mismatched_files = list("mismatchedFiles")?;
    let missing_from_capture = list("missingFromCapture")?;
    let detail = optional_string(obj, "detail", at)?;

    if matched_files > mapped_files {
        return Err(format!(
            "{at}.matchedFiles ({}) cannot exceed mappedFiles ({})",
            number_to_string(matched_files as f64),
            number_to_string(mapped_files as f64)
        ));
    }
    let not_available = status == "not-available";
    if not_available && (kind != "not-available" || mapped_files != 0) {
        return Err(format!(
            "{at}: 'not-available' requires kind 'not-available' and mappedFiles === 0"
        ));
    }
    if !not_available && kind == "not-available" {
        return Err(format!(
            "{at}: kind 'not-available' requires status 'not-available'"
        ));
    }
    if status == "matched" && matched_files != mapped_files {
        return Err(format!(
            "{at}: status 'matched' requires matchedFiles === mappedFiles"
        ));
    }
    if status == "mismatch" && mapped_files > 0 && matched_files == mapped_files {
        return Err(format!(
            "{at}: status 'mismatch' contradicts matchedFiles === mappedFiles"
        ));
    }
    Ok(ContentCheck {
        status,
        kind,
        matched_files,
        mapped_files,
        mismatched_files,
        missing_from_capture,
        detail,
    })
}

fn validate_input_check_entry(value: &Value, at: &str) -> Result<InputCheckEntry, String> {
    let obj = as_object(Some(value), at)?;
    let keys = [
        "kind", "path", "suite", "presence", "schema", "bytes", "detail",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    let kind = string(obj, "kind", at)?;
    let path = optional_string(obj, "path", at)?;
    let suite = obj
        .get("suite")
        .map(|suite| manifests::assert_suite_field(suite, &kind, at))
        .transpose()?;
    let presence = one_of(obj, "presence", &PRESENCE_STATUSES, at)?;
    let schema = obj
        .get("schema")
        .map(|_| one_of(obj, "schema", &SCHEMA_STATUSES, at))
        .transpose()?;
    let bytes = obj
        .get("bytes")
        .map(|_| count(obj, "bytes", at))
        .transpose()?;
    let detail = optional_string(obj, "detail", at)?;
    Ok(InputCheckEntry {
        kind,
        path,
        suite,
        presence,
        schema,
        bytes,
        detail,
    })
}

fn validate_missing_input(value: &Value, at: &str) -> Result<MissingInputReport, String> {
    let obj = as_object(Some(value), at)?;
    assert_allowed_keys(obj, &["kind", "path", "reason", "impact"], at)?;
    Ok(MissingInputReport {
        kind: string(obj, "kind", at)?,
        path: optional_string(obj, "path", at)?,
        reason: one_of(obj, "reason", &MISSING_REASONS, at)?,
        impact: string(obj, "impact", at)?,
    })
}

// @topic schema-validation
/// TypeScript defaults `at` to `checks`.
pub fn validate_connector_checks(
    value: Option<&Value>,
    at: &str,
) -> Result<ConnectorChecks, String> {
    let obj = as_object(value, at)?;
    let keys = [
        "revision",
        "content",
        "presence",
        "schema",
        "inputs",
        "missingInputs",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    Ok(ConnectorChecks {
        revision: validate_revision_check(obj.get("revision"), &format!("{at}.revision"))?,
        content: validate_content_check(obj.get("content"), &format!("{at}.content"))?,
        presence: one_of(obj, "presence", &PRESENCE_STATUSES, at)?,
        schema: one_of(obj, "schema", &SCHEMA_STATUSES, at)?,
        inputs: each(
            array(obj, "inputs", at)?,
            &format!("{at}.inputs"),
            validate_input_check_entry,
        )?,
        missing_inputs: each(
            array(obj, "missingInputs", at)?,
            &format!("{at}.missingInputs"),
            validate_missing_input,
        )?,
    })
}

type FactsValidator<'a, F> = &'a dyn Fn(&Value) -> Result<F, String>;

// @topic schema-validation
pub fn validate_connector_result<F: DeserializeOwned>(
    value: &Value,
    validate_facts: Option<FactsValidator<'_, F>>,
) -> Result<ConnectorResult<F>, String> {
    let at = "connectorResult";
    let obj = as_object(Some(value), at)?;
    let keys = [
        "schemaVersion",
        "connectorId",
        "facts",
        "checks",
        "statusLines",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    assert_schema_version(obj, at)?;
    let connector_id = string(obj, "connectorId", at)?;
    let facts = match obj.get("facts") {
        None => return Err("connectorResult.facts must be present or null".to_string()),
        Some(Value::Null) => None,
        Some(facts) => Some(match validate_facts {
            Some(validate) => validate(facts)?,
            None => {
                serde_json::from_value(facts.clone()).map_err(|e| format!("{at}.facts: {e}"))?
            }
        }),
    };
    Ok(ConnectorResult {
        schema_version: 1,
        connector_id,
        facts,
        checks: validate_connector_checks(obj.get("checks"), "connectorResult.checks")?,
        status_lines: assert_string_array(obj.get("statusLines"), "connectorResult.statusLines")?,
    })
}

fn assert_schema_version(obj: &Map<String, Value>, at: &str) -> Result<(), String> {
    if obj.get("schemaVersion").and_then(Value::as_f64) == Some(1.0) {
        Ok(())
    } else {
        Err(format!("{at}.schemaVersion must be 1"))
    }
}
