//! Port of `src/connectors/trace-spans.ts`.

use crate::formats::checks::{
    CaptureContext, FailedConnectorParams, RevisionComparisonInput, build_connector_result,
    compare_revisions, make_failed_connector_result,
};
use crate::formats::load::parse_single_file;
use crate::formats::model::{ConnectorChecks, ConnectorResult, InputCheckEntry, TraceSpansFacts};
use archlens_core::js::json_parse;

use crate::formats::Entries;
use crate::input::Input;

mod checks;
mod events;

#[cfg(test)]
mod tests;

pub use checks::validate_trace_events_document;

pub mod api {
    pub use super::{TraceSpansRawInput, parse_trace_spans, validate_trace_events_document};
}

pub(super) type Facts = TraceSpansFacts;
pub(super) const KINDS: &[&str] = &["trace-events"];
pub(super) const ENTRIES: Entries = Entries::Singleton;

pub(super) fn parse(input: Input<'_>) -> Result<ConnectorResult<Facts>, String> {
    let data = input.data;
    Ok(parse_trace_spans(
        TraceSpansRawInput {
            raw: data.raw,
            source_path: data.source_path,
            revision: data.revision,
        },
        input.context,
    ))
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct TraceSpansRawInput {
    pub raw: Vec<u8>,
    pub source_path: Option<String>,
    pub revision: Option<String>,
}

// @topic external-input-connectors
pub fn parse_trace_spans(
    input: TraceSpansRawInput,
    context: Option<&CaptureContext>,
) -> ConnectorResult<TraceSpansFacts> {
    let expected_revision = context.and_then(|c| c.head_revision.clone());
    let expected_side = context.and_then(|c| c.revision_side.clone());
    let failed = |schema: &str, detail: String, bytes: u64| {
        make_failed_connector_result(FailedConnectorParams {
            connector_id: "trace-spans".to_string(),
            kind: "trace-events".to_string(),
            path: input.source_path.clone(),
            suite: None,
            presence: "present".to_string(),
            schema: schema.to_string(),
            reason: schema.to_string(),
            impact: "Time-axis lanes report spans as not measured.".to_string(),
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
        |bytes, cap| format!("Trace events file ({bytes} bytes) exceeds {cap} byte cap."),
        |text| {
            json_parse(text).and_then(|parsed| {
                validate_trace_events_document(&parsed, input.source_path.as_deref(), None)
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
        content: checks::check_trace_spans_content(&facts, context),
        presence: "present".to_string(),
        schema: "accepted".to_string(),
        inputs: vec![InputCheckEntry {
            kind: "trace-events".to_string(),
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
    build_connector_result("trace-spans", Some(facts), checks)
}
