//! @feature checked-change-reports

pub mod event_reader;

// @topic yaml-parsing
/// yaml's `prettyErrors` form: the 1-based line and UTF-16 column, then the offending line with
/// `width` carets. Shared with the reader of report and configuration files in `archlens-core`.
pub fn pretty_error(text: &str, line: usize, column: usize, message: &str, width: usize) -> String {
    let mut out = format!("{message} at line {line}, column {column}");
    let index = line - 1;
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    // a surrogate pair cut in half becomes U+FFFD, as `String.prototype.slice` leaves it unreadable
    let slice = |s: &str, start: usize, end: usize| {
        let units: Vec<u16> = s.encode_utf16().collect();
        String::from_utf16_lossy(&units[start.min(units.len())..end.min(units.len())])
    };
    let length = |s: &str| s.encode_utf16().count();
    let mut caret = column - 1;
    let mut shown = lines
        .get(index)
        .copied()
        .unwrap_or_default()
        .trim_end_matches(['\n', '\r'])
        .to_owned();
    let len = length(&shown);
    if caret >= 60 && len > 80 {
        let start = (caret - 39).min(len - 79);
        shown = format!("…{}", slice(&shown, start, len));
        caret -= start - 1;
    }
    if length(&shown) > 80 {
        shown = format!("{}…", slice(&shown, 0, 79));
    }
    if index > 0 && slice(&shown, 0, caret).chars().all(|c| c == ' ') {
        let mut previous = lines.get(index - 1).copied().unwrap_or_default().to_owned();
        if length(&previous) > 80 {
            previous = format!("{}…\n", slice(&previous, 0, 79));
        }
        shown.insert_str(0, &previous);
    }
    if shown.chars().any(|c| c != ' ') {
        let carets = "^".repeat(width.min(80usize.saturating_sub(caret)).max(1));
        out.push_str(&format!(":\n\n{shown}\n{}{carets}\n", " ".repeat(caret)));
    }
    out
}
