use crate::records::ChangedFile;
use archlens_types::languages::excluded_reason;

/// `lineLimit`.
pub fn line_limit(changed: Option<&ChangedFile>) -> Option<String> {
    let changed = changed?;
    let why = if changed.excluded == Some(true) {
        excluded_reason(&changed.file)
    } else if changed.coarse == Some(true) {
        "change too large for the bounded diff"
    } else if changed.uncaptured == Some(true) {
        "text not captured on one side"
    } else {
        return None;
    };
    Some(format!(
        "changed lines not computable for {} ({why})",
        changed.file
    ))
}
