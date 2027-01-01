use super::Position;
use archlens_yaml::pretty_error;

/// A position as libyaml reports it: 0-based line, 0-based column in characters.
#[derive(Clone, Copy)]
pub(super) struct Mark {
    pub(super) line: usize,
    pub(super) column: usize,
}

pub(super) fn position(text: &str, mark: Mark) -> Position {
    let line = text.split('\n').nth(mark.line).unwrap_or_default();
    let mut chars = line.chars();
    let mut column = 1;
    for _ in 0..mark.column {
        column += chars.next().map_or(1, char::len_utf16);
    }
    Position {
        line: mark.line + 1,
        column,
    }
}

/// yaml's `prettyErrors` form of an error at `mark`, `width` carets wide.
pub(super) fn located(text: &str, mark: Mark, message: &str, width: usize) -> String {
    let at = position(text, mark);
    pretty_error(text, at.line, at.column, message, width)
}
