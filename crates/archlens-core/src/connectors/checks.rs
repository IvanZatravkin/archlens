//! Mirrors `src/connectors/checks.ts`: the revision, content and presence checks every connector
//! reports, and the status lines written from them.

pub use archlens_engine::sha256_hex;
use indexmap::{IndexMap, IndexSet};

use crate::connectors::model::{
    ConnectorChecks, ConnectorResult, ContentCheck, InputCheckEntry, MissingInputReport,
};
use crate::js::{js_cmp, object_entries};
use crate::util::slash;

mod revision;

pub use revision::{
    RevisionComparisonInput, check_revision, compare_revisions, enforce_revision_match,
    format_revision_status_line, revisions_agree,
};

/// Cap per inert input file, so oversized captures are refused before reading.
pub const DEFAULT_MAX_INPUT_BYTES: u64 = 64 * 1024 * 1024;

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct CaptureContext {
    pub head_revision: Option<String>,
    /// Which capture revision `head_revision` stands for: `head` (the default) or `base`.
    pub revision_side: Option<String>,
    /// Captured UTF-8 file contents by normalized repository-relative path.
    pub captured_files: Option<IndexMap<String, String>>,
    /// Captured file SHA-256 hex digests by path.
    pub captured_hashes: Option<IndexMap<String, String>>,
    pub captured_line_counts: Option<IndexMap<String, u64>>,
    /// Captured paths when full contents are unavailable.
    pub captured_paths: Option<Vec<String>>,
    pub allow_revision_mismatch: bool,
    pub max_file_bytes: Option<u64>,
}

// @topic path-safety-normalization
pub fn normalize_slash(value: &str) -> String {
    slash(value)
}

// @topic external-input-connectors
pub fn not_available_content_check(detail: Option<&str>) -> ContentCheck {
    ContentCheck {
        status: "not-available".to_string(),
        kind: "not-available".to_string(),
        matched_files: 0,
        mapped_files: 0,
        mismatched_files: None,
        missing_from_capture: None,
        detail: detail.filter(|d| !d.is_empty()).map(str::to_string),
    }
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct ContentCheckParams {
    /// `embedded-source` or `path-and-line-bounds`.
    pub kind: String,
    pub matched_files: u64,
    pub mapped_files: u64,
    pub mismatched_files: Option<Vec<String>>,
    pub missing_from_capture: Option<Vec<String>>,
    pub detail: Option<String>,
}

fn sorted_unique(files: Option<Vec<String>>) -> Option<Vec<String>> {
    let mut files = files.filter(|f| !f.is_empty())?;
    files.sort_by(|a, b| js_cmp(a, b));
    files.dedup();
    Some(files)
}

// @topic external-input-connectors
pub fn build_content_check(params: ContentCheckParams) -> ContentCheck {
    let status = if params.matched_files == params.mapped_files {
        "matched"
    } else {
        "mismatch"
    };
    ContentCheck {
        status: status.to_string(),
        kind: params.kind,
        matched_files: params.matched_files,
        mapped_files: params.mapped_files,
        mismatched_files: sorted_unique(params.mismatched_files),
        missing_from_capture: sorted_unique(params.missing_from_capture),
        detail: params.detail.filter(|d| !d.is_empty()),
    }
}

// @topic external-input-connectors
pub fn format_content_status_line(content: &ContentCheck) -> String {
    if content.status == "not-available" {
        return "Content check: not available.".to_string();
    }
    let embedded = content.kind == "embedded-source";
    let what = if embedded {
        "captured blobs"
    } else {
        "captured paths and line bounds"
    };
    let line = format!(
        "Content check: {} of {} mapped files match {what}",
        content.matched_files, content.mapped_files
    );
    if content.status == "matched" {
        return format!("{line}.");
    }
    let mismatched = content.mismatched_files.as_ref().map_or(0, Vec::len);
    let missing = content.missing_from_capture.as_ref().map_or(0, Vec::len);
    let fault = if embedded {
        "mismatched"
    } else {
        "out of bounds"
    };
    format!("{line} ({mismatched} {fault}, {missing} missing from capture).")
}

// @topic external-input-connectors
pub fn format_missing_input_status_line(missing: &MissingInputReport) -> String {
    let target = missing.path.as_deref().unwrap_or(&missing.kind);
    let impact = missing.impact.trim_end_matches('.');
    if missing.reason == "missing" {
        return format!("Missing input: {target} ({impact}).");
    }
    format!("Missing input: {target} ({}; {impact}).", missing.reason)
}

// @topic external-input-connectors
pub fn build_connector_status_lines(checks: &ConnectorChecks) -> Vec<String> {
    [
        format_revision_status_line(&checks.revision),
        format_content_status_line(&checks.content),
    ]
    .into_iter()
    .chain(
        checks
            .missing_inputs
            .iter()
            .map(format_missing_input_status_line),
    )
    .collect()
}

// @topic external-input-connectors
pub fn build_connector_result<F>(
    connector_id: &str,
    facts: Option<F>,
    checks: ConnectorChecks,
) -> ConnectorResult<F> {
    ConnectorResult {
        schema_version: 1,
        connector_id: connector_id.to_string(),
        facts,
        status_lines: build_connector_status_lines(&checks),
        checks,
    }
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct FailedConnectorParams {
    pub connector_id: String,
    pub kind: String,
    pub path: Option<String>,
    pub suite: Option<String>,
    pub presence: String,
    pub schema: String,
    pub reason: String,
    pub impact: String,
    pub detail: Option<String>,
    pub bytes: Option<u64>,
    pub expected_revision: Option<String>,
    pub actual_revision: Option<String>,
    pub expected_side: Option<String>,
}

// @topic external-input-connectors
pub fn make_failed_connector_result<F>(params: FailedConnectorParams) -> ConnectorResult<F> {
    let path = params.path.filter(|p| !p.is_empty());
    let input = InputCheckEntry {
        kind: params.kind.clone(),
        path: path.clone(),
        suite: params.suite.filter(|s| !s.is_empty()),
        presence: params.presence.clone(),
        schema: (params.presence == "present").then(|| params.schema.clone()),
        bytes: params.bytes,
        detail: params.detail.filter(|d| !d.is_empty()),
    };
    let missing = MissingInputReport {
        kind: params.kind,
        path,
        reason: params.reason,
        impact: params.impact,
    };
    let checks = ConnectorChecks {
        revision: check_revision(
            params.expected_revision.as_deref(),
            params.actual_revision.as_deref(),
            params.expected_side.as_deref(),
        ),
        content: not_available_content_check(None),
        presence: params.presence,
        schema: params.schema,
        inputs: vec![input],
        missing_inputs: vec![missing],
    };
    build_connector_result(&params.connector_id, None, checks)
}

// @topic external-input-connectors
pub fn captured_path_set(context: Option<&CaptureContext>) -> IndexSet<String> {
    let mut set = IndexSet::new();
    let Some(context) = context else {
        return set;
    };
    set.extend(context.captured_paths.iter().flatten().map(|p| slash(p)));
    fn keys<V>(map: &Option<IndexMap<String, V>>) -> impl Iterator<Item = String> {
        map.iter()
            .flat_map(object_entries)
            .map(|(path, _)| slash(path))
    }
    set.extend(keys(&context.captured_files));
    set.extend(keys(&context.captured_hashes));
    set.extend(keys(&context.captured_line_counts));
    set
}

// @topic external-input-connectors
pub fn captured_line_count_for(path: &str, context: Option<&CaptureContext>) -> Option<u64> {
    let norm = slash(path);
    let context = context?;
    let explicit = context
        .captured_line_counts
        .as_ref()
        .and_then(|counts| counts.get(&norm));
    if let Some(&count) = explicit {
        return Some(count);
    }
    let text = context.captured_files.as_ref()?.get(&norm)?;
    Some(text.split('\n').count() as u64)
}

pub fn byte_size_of_raw(raw: &[u8]) -> u64 {
    raw.len() as u64
}

// @topic external-input-connectors
/// Fails when a required connector result is missing, unreadable, unaccepted or has no facts.
pub fn assert_loaded_connectors_accepted<F>(
    results: &[ConnectorResult<F>],
    soft_failure_connector_ids: &[&str],
) -> Result<(), String> {
    assert_accepted(results, |id| soft_failure_connector_ids.contains(&id))
}

// @topic external-input-connectors
pub fn assert_registered_connectors_accepted<F>(
    results: &[ConnectorResult<F>],
) -> Result<(), String> {
    assert_accepted(results, crate::format_list::is_soft)
}

fn assert_accepted<F>(
    results: &[ConnectorResult<F>],
    is_soft: impl Fn(&str) -> bool,
) -> Result<(), String> {
    let summary: Vec<String> = results
        .iter()
        .filter(|r| {
            let optional = is_soft(&r.connector_id)
                && (r.checks.presence == "missing" || r.checks.schema == "too-large");
            !optional
                && (r.facts.is_none()
                    || r.checks.presence != "present"
                    || r.checks.schema != "accepted")
        })
        .map(|r| {
            let detail = r
                .checks
                .inputs
                .iter()
                .find_map(|i| i.detail.as_deref().filter(|detail| !detail.is_empty()));
            let lines = r.status_lines.join(" ");
            match detail {
                Some(detail) if !lines.contains(detail) => format!("{lines} ({detail})"),
                _ => lines,
            }
        })
        .collect();
    if summary.is_empty() {
        Ok(())
    } else {
        Err(summary.join("\n"))
    }
}

#[cfg(test)]
mod tests;
