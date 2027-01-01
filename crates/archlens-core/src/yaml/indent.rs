//! The indentation yaml demands inside quoted text and `[…]`/`{…}`, which libyaml does not: a
//! later line must be indented past the block collection around it.

use super::{Mark, located};

/// A quoted scalar or an outermost flow collection, from where it starts to just past its end.
pub(super) struct Span {
    pub start: Mark,
    pub end: Mark,
}

/// The error for the first line of `span` indented less than `need` columns. `quoted` are the
/// quoted scalars inside a flow collection, or the one scalar `span` is; `flow` is the collection's
/// closing bracket.
pub(super) fn check(
    text: &str,
    span: &Span,
    quoted: &[Span],
    flow: Option<char>,
    need: usize,
) -> Option<String> {
    if span.start.line == span.end.line {
        return None;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    for number in span.start.line + 1..=span.end.line {
        let line = lines.get(number)?.trim_end_matches('\r');
        let indent = line.len() - line.trim_start_matches(' ').len();
        if indent >= need {
            continue;
        }
        let inside = quoted
            .iter()
            .find(|q| q.start.line < number && number <= q.end.line);
        if let Some(quoted) = inside {
            // only a line of spaces alone is free; a `#` is text here
            if line.len() == indent {
                continue;
            }
            let quote = lines[quoted.start.line].chars().nth(quoted.start.column)?;
            let before = Mark {
                line: number - 1,
                column: lines[number - 1].trim_end_matches('\r').chars().count(),
            };
            let message = format!("Missing closing {quote}quote");
            return Some(located(text, before, &message, 1));
        }
        let content = line.trim_start_matches([' ', '\t']);
        let Some(closing) = flow else { continue };
        // the closing bracket of the outermost collection may stand at its parent's column
        let column = line.len() - content.len();
        let closes = number == span.end.line
            && indent + 1 == need
            && content.starts_with(closing)
            && span.end.column == column + 1;
        if content.is_empty() || content.starts_with('#') || closes {
            continue;
        }
        let kind = if closing == '}' { "map" } else { "sequence" };
        let message = format!(
            "Flow {kind} in block collection must be sufficiently indented and end with a {closing}"
        );
        let at = Mark {
            line: number,
            column,
        };
        return Some(located(text, at, &message, 1));
    }
    None
}
