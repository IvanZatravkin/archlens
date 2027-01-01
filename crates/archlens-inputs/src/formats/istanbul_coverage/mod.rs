//! Parses an Istanbul coverage JSON file into captured coverage facts.

use archlens_core::connectors::checks::{
    CaptureContext, FailedConnectorParams, make_failed_connector_result,
};
use archlens_core::connectors::istanbul_coverage::{METADATA_KEYS, check_parsed_coverage};
use archlens_core::connectors::model::{ConnectorResult, CoverageInput};
use archlens_core::js::{json_parse, object_entries};
use serde_json::Value;

use crate::formats::Entries;
use crate::formats::load::parse_single_file;
use crate::input::Input;

pub mod api {
    pub use super::{IstanbulCoverageRawInput, parse_istanbul_coverage};
}

pub(super) type Facts = CoverageInput;
pub(super) const KINDS: &[&str] = &["istanbul-coverage", "coverage"];
pub(super) const ENTRIES: Entries = Entries::Singleton;

pub(super) fn parse(input: Input<'_>) -> Result<ConnectorResult<Facts>, String> {
    let data = input.data;
    Ok(parse_istanbul_coverage(
        IstanbulCoverageRawInput {
            raw: data.raw,
            source_path: data.source_path,
            coverage_root: None,
            revision: data.revision,
        },
        input.context,
    ))
}

const ISTANBUL_ENTRY_KEYS: [&str; 7] =
    ["s", "f", "b", "statementMap", "fnMap", "branchMap", "path"];
const IMPACT: &str = "Coverage view omits hit counts and states coverage missing.";

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct IstanbulCoverageRawInput {
    pub raw: Vec<u8>,
    pub source_path: Option<String>,
    pub coverage_root: Option<String>,
    pub revision: Option<String>,
}

fn is_istanbul_entry(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|obj| ISTANBUL_ENTRY_KEYS.iter().any(|&key| obj.contains_key(key)))
}

// @topic external-input-connectors
pub fn parse_istanbul_coverage(
    input: IstanbulCoverageRawInput,
    context: Option<&CaptureContext>,
) -> ConnectorResult<CoverageInput> {
    let failed = |schema: &str, detail: String, bytes: u64| {
        make_failed_connector_result(FailedConnectorParams {
            connector_id: "istanbul-coverage".to_string(),
            kind: "istanbul-coverage".to_string(),
            path: input.source_path.clone(),
            suite: None,
            presence: "present".to_string(),
            schema: schema.to_string(),
            reason: schema.to_string(),
            impact: IMPACT.to_string(),
            detail: Some(detail),
            bytes: Some(bytes),
            expected_revision: context.and_then(|c| c.head_revision.clone()),
            actual_revision: input.revision.clone(),
            expected_side: context.and_then(|c| c.revision_side.clone()),
        })
    };
    let (bytes, parsed) = match parse_single_file(
        &input.raw,
        context,
        |bytes, cap| format!("File size {bytes} bytes exceeds {cap} byte cap."),
        |text| {
            let parsed = json_parse(text)?;
            let Value::Object(parsed) = parsed else {
                return Err(
                    "Istanbul coverage JSON must be an object keyed by file path.".to_string(),
                );
            };
            let invalid = object_entries(&parsed).into_iter().find(|(key, value)| {
                let metadata = METADATA_KEYS.contains(&key.as_str()) && value.is_string();
                !metadata && !is_istanbul_entry(value)
            });
            if let Some((key, _)) = invalid {
                return Err(format!("Invalid Istanbul entry at key {key}."));
            }
            Ok(parsed)
        },
        failed,
    ) {
        Ok(parsed) => parsed,
        Err(failed) => return failed,
    };

    let coverage = CoverageInput {
        entries: parsed.into_iter().collect(),
        coverage_root: input.coverage_root.filter(|v| !v.is_empty()),
        revision: input.revision.filter(|v| !v.is_empty()),
        source_path: input.source_path.filter(|v| !v.is_empty()),
    };
    let mut result = check_parsed_coverage(coverage, context);
    result.checks.inputs[0].bytes = Some(bytes);
    result
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist/connectors/istanbul-coverage.js` gives for the same inputs.
    use super::*;
    use archlens_core::connectors::istanbul_coverage::{
        extract_coverage_revision, resolve_coverage_entries,
    };

    fn capture(paths: &[&str], lines: u64) -> CaptureContext {
        CaptureContext {
            captured_line_counts: Some(paths.iter().map(|p| (p.to_string(), lines)).collect()),
            ..CaptureContext::default()
        }
    }

    fn parse(raw: &str, context: &CaptureContext) -> ConnectorResult<CoverageInput> {
        let input = IstanbulCoverageRawInput {
            raw: raw.as_bytes().to_vec(),
            source_path: Some("out/cov-ABCDEF12.json.gz".to_string()),
            ..IstanbulCoverageRawInput::default()
        };
        parse_istanbul_coverage(input, Some(context))
    }

    #[test]
    fn an_inferred_root_maps_paths_and_checks_the_spans_the_model_leaves_out() {
        let raw = r#"{"/w/src/a.ts":{"s":{},"statementMap":{"0":{"start":{"line":9}}}},
                      "/w/src/b.ts":{"s":{}},"revision":"1234567"}"#;
        let result = parse(raw, &capture(&["src/a.ts", "src/b.ts"], 5));
        assert_eq!(
            result.status_lines[1],
            "Content check: 1 of 2 mapped files match captured paths and line bounds (1 out of bounds, 0 missing from capture)."
        );
        assert_eq!(
            extract_coverage_revision(result.facts.as_ref()),
            Some("1234567".to_string())
        );
    }

    #[test]
    fn a_tagged_file_name_supplies_the_revision() {
        let result = parse("{}", &CaptureContext::default());
        assert_eq!(
            result.checks.revision.actual_revision.as_deref(),
            Some("abcdef12")
        );
    }

    #[test]
    fn a_count_that_is_no_number_still_counts_as_a_function_or_arm() {
        let result = parse(
            r#"{"src/a.ts":{"s":{},"f":{"0":null,"1":2.5},"b":{"0":[null,0,true]}}}"#,
            &CaptureContext::default(),
        );
        let entries = resolve_coverage_entries(result.facts.as_ref().unwrap(), None);
        let entry = &entries["src/a.ts"];
        assert_eq!(
            entry.f.as_ref().unwrap().values().collect::<Vec<_>>(),
            [&None, &Some(2.5)]
        );
        assert_eq!(entry.b.as_ref().unwrap()["0"], [None, Some(0.0), Some(1.0)]);
    }
}
