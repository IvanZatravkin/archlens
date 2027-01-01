use serde_json::{Map, Value};

use archlens_core::connectors::checks::{
    CaptureContext, RevisionComparisonInput, build_connector_status_lines, compare_revisions,
    enforce_revision_match, format_revision_status_line,
};
use archlens_core::connectors::model::{ConnectorResult, InputCheckEntry, RevisionCheck};

// @topic external-input-connectors
/// The per-test maps of `test-file-coverage` entries used by the test-results parser.
#[derive(Clone, Debug, Default)]
pub struct TestMappingPayload {
    pub per_test_files: Option<Map<String, Value>>,
    pub per_test_istanbul: Option<Map<String, Value>>,
    pub per_test_v8: Option<Map<String, Value>>,
}

// @topic external-input-connectors
/// How a declared input was reached while expanding a manifest.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Reference {
    File,
    Explicit,
    Implicit,
}

// @topic external-input-connectors
pub struct ManifestRef<'a> {
    pub base_dir: &'a str,
    pub path: &'a str,
    pub kind: &'a str,
    pub sha256: Option<&'a str>,
    pub reference: Reference,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SafeReadFailure {
    /// A `MissingInputReason`.
    pub reason: &'static str,
    pub detail: String,
    pub bytes: Option<u64>,
}

// @topic external-input-connectors
pub struct ReadRequest<'a> {
    pub path: &'a str,
    pub sha256: Option<&'a str>,
    pub manifest: bool,
}

pub type Reader<'a> = dyn Fn(ReadRequest<'_>) -> Result<Vec<u8>, SafeReadFailure> + 'a;

pub(super) fn presence_from_reason(reason: &str) -> &'static str {
    match reason {
        "missing" => "missing",
        "unreadable" => "unreadable",
        _ => "present",
    }
}

pub(super) fn schema_from_reason(reason: &str) -> &'static str {
    match reason {
        "too-large" => "too-large",
        "unknown-format" => "unknown-format",
        _ => "accepted",
    }
}

pub(super) struct Input<'a, T = Bytes<'a>> {
    pub data: T,
    pub context: Option<&'a CaptureContext>,
}

pub(super) struct Bytes<'a> {
    pub raw: Vec<u8>,
    pub source_path: Option<String>,
    pub suite: Option<String>,
    pub revision: Option<String>,
    pub mappings: &'a TestMappingPayload,
    pub companions: &'a [CompanionCheck],
}

pub(super) struct CompanionCheck {
    pub kind: String,
    pub path: String,
    pub bytes: Option<u64>,
    pub revision: RevisionCheck,
}

pub(super) fn apply_companion_revision_checks<F>(
    result: &mut ConnectorResult<F>,
    companions: &[CompanionCheck],
    append_input_entries: bool,
) {
    let mut revision_changed = false;
    for companion in companions {
        let mismatch = companion.revision.status == "mismatch";
        let detail = mismatch.then(|| {
            format!(
                "companion {} ({}): {}",
                companion.kind,
                companion.path,
                format_revision_status_line(&companion.revision)
            )
        });
        let entry = |bytes, detail| InputCheckEntry {
            kind: companion.kind.clone(),
            path: Some(companion.path.clone()),
            suite: None,
            presence: "present".to_string(),
            schema: Some("accepted".to_string()),
            bytes,
            detail,
        };
        let inputs = &mut result.checks.inputs;
        if append_input_entries {
            inputs.push(entry(companion.bytes, detail));
        } else if let Some(detail) = detail {
            let found = inputs.iter_mut().find(|input| {
                input.kind == companion.kind
                    && input.path.as_deref() == Some(companion.path.as_str())
            });
            match found {
                Some(found) => {
                    found.detail = Some(match found.detail.take() {
                        Some(old) if !old.is_empty() => format!("{old}; {detail}"),
                        _ => detail,
                    });
                }
                None => inputs.push(entry(None, Some(detail))),
            }
        }
        if !mismatch {
            continue;
        }
        revision_changed = true;
        let text = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
        let expected = text(&companion.revision.expected_revision);
        let note = match &expected {
            Some(expected) => format!(
                "companion {} ({}) revision {} does not match capture {} {expected}{}",
                companion.kind,
                companion.path,
                companion
                    .revision
                    .actual_revision
                    .as_deref()
                    .unwrap_or("unknown"),
                companion
                    .revision
                    .expected_side
                    .as_deref()
                    .unwrap_or("head"),
                text(&companion.revision.detail)
                    .map_or_else(String::new, |detail| format!(" ({detail})")),
            ),
            None => format!(
                "companion {} ({}) {}",
                companion.kind,
                companion.path,
                companion
                    .revision
                    .detail
                    .as_deref()
                    .unwrap_or("revision mismatch")
            ),
        };
        let revision = &mut result.checks.revision;
        if revision.status != "mismatch" {
            *revision = RevisionCheck {
                status: "mismatch".to_string(),
                expected_revision: expected,
                actual_revision: text(&companion.revision.actual_revision),
                expected_side: text(&companion.revision.expected_side),
                detail: Some(note),
            };
        } else {
            revision.detail = Some(match text(&revision.detail) {
                Some(old) => format!("{old}; {note}"),
                None => note,
            });
        }
    }
    if revision_changed {
        result.status_lines = build_connector_status_lines(&result.checks);
    }
}

pub(super) fn head_revision(context: Option<&CaptureContext>) -> Option<String> {
    context.and_then(|context| context.head_revision.clone())
}

pub(super) fn revision_side(context: Option<&CaptureContext>) -> Option<String> {
    context.and_then(|context| context.revision_side.clone())
}

pub(super) fn enforce(
    connector_id: &str,
    revision: &RevisionCheck,
    context: Option<&CaptureContext>,
) -> Result<(), String> {
    let allow = context.is_some_and(|context| context.allow_revision_mismatch);
    enforce_revision_match(connector_id, revision, allow)
}

pub(super) fn compare(
    declared: Option<String>,
    embedded: Option<String>,
    context: Option<&CaptureContext>,
) -> RevisionCheck {
    compare_revisions(RevisionComparisonInput {
        expected_revision: head_revision(context),
        declared_revision: declared,
        embedded_revision: embedded,
        expected_side: revision_side(context),
    })
}
