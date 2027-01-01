//! Revision labels shared by measured report sections.

use archlens_core::{connectors::model::RevisionCheck, js};
use archlens_report_model::records::InputRevisionStatus;

pub(crate) fn revision_detail_of(revision: Option<&RevisionCheck>, missing_label: &str) -> String {
    let Some(rev) = revision else {
        return missing_label.to_string();
    };
    let short = |r: &Option<String>| r.as_deref().map(|r| js::utf16_slice(r, 0, Some(9)));
    let expected = || short(&rev.expected_revision).unwrap_or_else(|| "unknown".into());
    match rev.status.as_str() {
        "matched" => short(&rev.actual_revision).unwrap_or_else(|| "matched".into()),
        "mismatch" => format!(
            "{} does not match capture {} {}",
            rev.actual_revision.as_deref().unwrap_or("unknown"),
            rev.expected_side.as_deref().unwrap_or("head"),
            expected()
        ),
        "unchecked" => format!(
            "{} (capture revision unavailable)",
            rev.actual_revision.as_deref().unwrap_or("input")
        ),
        _ => format!("no revision recorded (expected {})", expected()),
    }
}

pub(crate) fn revision_status_of(check: &RevisionCheck) -> InputRevisionStatus {
    InputRevisionStatus::from_name(&check.status).unwrap_or(InputRevisionStatus::Unchecked)
}
