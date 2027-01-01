//! Mirrors the loading half of `src/connectors/git-history.ts`: an exported history file and its
//! checks. Building a history from a repository is not here.

use serde::Deserialize;
use serde_json::Value;

use crate::formats::checks::{
    CaptureContext, FailedConnectorParams, RevisionComparisonInput, build_connector_result,
    compare_revisions, make_failed_connector_result, not_available_content_check,
};
use crate::formats::load::parse_single_file;
use crate::formats::model::{ConnectorChecks, ConnectorResult, InputCheckEntry};
use crate::input::Input;
use archlens_core::js::json_parse;
use archlens_core::workspace::model::HistoryData;

use crate::formats::Entries;

pub mod api {
    pub use super::{GitHistoryRawInput, check_history_data, parse_git_history};
    pub use crate::formats::accepted_history_warnings;
}

pub(super) type Facts = HistoryData;
pub(super) const KINDS: &[&str] = &["git-history"];
pub(super) const ENTRIES: Entries = Entries::Repeated;

pub(super) fn parse(input: Input<'_>) -> Result<ConnectorResult<Facts>, String> {
    let data = input.data;
    Ok(parse_git_history(
        GitHistoryRawInput {
            raw: data.raw,
            source_path: data.source_path,
            revision: data.revision,
        },
        input.context,
    ))
}

// @topic git-history-parsing
#[derive(Clone, Debug, Default)]
pub struct GitHistoryRawInput {
    pub raw: Vec<u8>,
    pub source_path: Option<String>,
    pub revision: Option<String>,
}

// @topic git-history-parsing
pub fn check_history_data(
    history: HistoryData,
    context: Option<&CaptureContext>,
    source_path: Option<&str>,
    bytes: Option<u64>,
    declared_revision: Option<&str>,
) -> ConnectorResult<HistoryData> {
    let checks = ConnectorChecks {
        revision: compare_revisions(RevisionComparisonInput {
            expected_revision: context.and_then(|c| c.head_revision.clone()),
            declared_revision: declared_revision.map(str::to_string),
            embedded_revision: history.head.clone(),
            expected_side: context.and_then(|c| c.revision_side.clone()),
        }),
        content: not_available_content_check(None),
        presence: "present".to_string(),
        schema: "accepted".to_string(),
        inputs: vec![InputCheckEntry {
            kind: "git-history".to_string(),
            path: source_path.filter(|p| !p.is_empty()).map(str::to_string),
            suite: None,
            presence: "present".to_string(),
            schema: Some("accepted".to_string()),
            bytes,
            detail: None,
        }],
        missing_inputs: Vec::new(),
    };
    build_connector_result("git-history", Some(history), checks)
}

/// The history a parsed file holds, or why it is not one.
fn history_data(parsed: &Value) -> Result<HistoryData, String> {
    let version = parsed.get("schemaVersion").and_then(Value::as_f64);
    if version != Some(1.0) || !parsed.get("events").is_some_and(Value::is_array) {
        return Err("Git history JSON must have schemaVersion 1 and an events array.".to_string());
    }
    HistoryData::deserialize(parsed).map_err(|error| error.to_string())
}

// @topic git-history-parsing
pub fn parse_git_history(
    input: GitHistoryRawInput,
    context: Option<&CaptureContext>,
) -> ConnectorResult<HistoryData> {
    let failed = |schema: &str, detail: String, bytes: u64| {
        make_failed_connector_result(FailedConnectorParams {
            connector_id: "git-history".to_string(),
            kind: "git-history".to_string(),
            path: input.source_path.clone(),
            suite: None,
            presence: "present".to_string(),
            schema: schema.to_string(),
            reason: schema.to_string(),
            impact: "History and co-change views omit commit activity.".to_string(),
            detail: Some(detail),
            bytes: Some(bytes),
            expected_revision: context.and_then(|c| c.head_revision.clone()),
            actual_revision: input.revision.clone(),
            expected_side: context.and_then(|c| c.revision_side.clone()),
        })
    };
    let (bytes, history) = match parse_single_file(
        &input.raw,
        context,
        |bytes, cap| format!("History file ({bytes} bytes) exceeds {cap} byte cap."),
        |text| json_parse(text).and_then(|json| history_data(&json)),
        failed,
    ) {
        Ok(parsed) => parsed,
        Err(failed) => return failed,
    };
    check_history_data(
        history,
        context,
        input.source_path.as_deref(),
        Some(bytes),
        input.revision.as_deref(),
    )
}

/// One stderr line per accepted `git-history` entry of a loaded manifest.
pub(super) fn accepted_history_warnings(results: &[ConnectorResult]) -> Vec<String> {
    results
        .iter()
        .filter(|r| {
            r.connector_id == "git-history"
                && r.facts.is_some()
                && r.checks.presence == "present"
                && r.checks.schema == "accepted"
        })
        .flat_map(|r| {
            r.checks
                .inputs
                .iter()
                .filter(|input| input.kind == "git-history")
                .filter_map(|input| input.path.as_deref().filter(|p| !p.is_empty()))
                .map(|path| {
                    format!(
                        "Ignoring git-history input {path} (revision {}); imported history does not supply review chronology. Use archlens-review --history.",
                        r.checks.revision.status
                    )
                })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fields_a_history_leaves_out_stay_left_out() {
        let result = parse_git_history(
            GitHistoryRawInput {
                raw: br#"{"schemaVersion":1,"events":[{"files":[{"path":"a","status":"added"}]}]}"#
                    .to_vec(),
                ..GitHistoryRawInput::default()
            },
            None,
        );
        assert_eq!(result.checks.schema, "accepted");
        assert_eq!(
            serde_json::to_string(&result.facts).unwrap(),
            r#"{"schemaVersion":1,"events":[{"files":[{"path":"a","status":"added"}]}]}"#
        );
    }
}
