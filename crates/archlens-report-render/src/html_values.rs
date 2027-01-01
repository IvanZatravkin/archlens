//! Shared HTML formatting for report pages and their sections.

use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::Raw;
use archlens_report_model::js_raw::{js_string_or_empty, truthy};
use archlens_report_model::records::InputRevisionStatus;

pub(crate) const CAUTION_MARK: &str = r#"<span class="caution">! </span>"#;

/// An authored value as text where TypeScript tests it for truth.
pub(crate) fn set_text(value: &Option<Raw>) -> Option<String> {
    value
        .as_ref()
        .filter(|v| v.truthy())
        .map(|v| js_string_or_empty(Some(v)))
}

pub(crate) fn or_empty(value: Option<String>) -> String {
    value.unwrap_or_default()
}

pub(crate) fn caution_unless_matched(status: InputRevisionStatus) -> &'static str {
    if status == InputRevisionStatus::Matched {
        ""
    } else {
        CAUTION_MARK
    }
}

/// ` (detail)` after a status, both already safe to write.
pub(crate) fn parenthesised(detail: &Option<String>) -> String {
    or_empty(truthy(detail).map(|text| format!(" ({})", esc(text))))
}
