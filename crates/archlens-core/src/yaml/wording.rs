//! libyaml's syntax errors in the words of yaml 2.9.1, where its problem, its marks and the
//! collections still open decide the reason. Any other keeps libyaml's words.

use super::{ALIAS_REFUSED, Mark, located};

/// A failure as libyaml reports it.
pub(super) struct Fault {
    pub problem: String,
    pub mark: Mark,
    /// Where the construct libyaml was reading starts.
    pub context_mark: Mark,
}

struct Source<'a> {
    text: &'a str,
    lines: Vec<&'a str>,
}

impl Source<'_> {
    fn chars(&self, line: usize) -> Vec<char> {
        let line = self.lines.get(line).copied().unwrap_or_default();
        line.trim_end_matches('\r').chars().collect()
    }

    fn at(&self, mark: Mark) -> Option<char> {
        self.chars(mark.line).get(mark.column).copied()
    }

    /// Characters of the line before the mark.
    fn before(&self, mark: Mark) -> String {
        self.chars(mark.line)
            .into_iter()
            .take(mark.column)
            .collect()
    }

    fn end(&self) -> Mark {
        Mark {
            line: self.lines.len() - 1,
            column: self.lines.last().map_or(0, |line| line.chars().count()),
        }
    }

    /// The nearest earlier line that is neither blank nor a comment. libyaml counts more line breaks
    /// than `lines` splits at, so a mark may lie past the last one.
    fn previous_content(&self, line: usize) -> Option<usize> {
        (0..line.min(self.lines.len()))
            .rev()
            .find(|&i| content(self.lines[i]).is_some())
    }

    fn report(&self, mark: Mark, message: &str, width: usize) -> String {
        located(self.text, mark, message, width)
    }
}

/// The column of a line's first character, unless the line is blank or a comment.
fn content(line: &str) -> Option<usize> {
    let rest = line.trim_start_matches([' ', '\t']).trim_end();
    (!rest.is_empty() && !rest.starts_with('#')).then(|| line.len() - line.trim_start().len())
}

/// The length of the plain scalar that starts at a column.
fn scalar_width(chars: &[char], column: usize) -> usize {
    let rest: String = chars.iter().skip(column).collect();
    let end = [": ", " #"].iter().filter_map(|s| rest.find(s)).min();
    rest[..end.unwrap_or(rest.len())].trim_end().chars().count()
}

fn word(chars: &[char], column: usize) -> String {
    let rest = chars.iter().skip(column);
    rest.take_while(|c| !c.is_whitespace()).collect()
}

/// The column where the value of the line's first `key: ` starts.
fn value_column(chars: &[char]) -> Option<usize> {
    let colon = (0..chars.len()).find(|&i| chars[i] == ':' && chars.get(i + 1) == Some(&' '))?;
    (colon + 1..chars.len()).find(|&i| chars[i] != ' ')
}

/// yaml wants white space before a `#` that follows a token; libyaml does not. `end` is where a
/// scalar or a collection ends.
pub(super) fn touching_comment(text: &str, end: Mark) -> Option<String> {
    let line = text.split('\n').nth(end.line)?.trim_end_matches('\r');
    let chars: Vec<char> = line.chars().collect();
    let column = end.column + usize::from(matches!(chars.get(end.column), Some(',' | ':')));
    let before = chars.get(column.checked_sub(1)?)?;
    (chars.get(column) == Some(&'#') && matches!(before, '"' | '\'' | ']' | '}' | ',' | ':')).then(
        || {
            let mark = Mark { column, ..end };
            located(
                text,
                mark,
                "Comments must be separated from other tokens by white space characters",
                chars.len() - column,
            )
        },
    )
}

/// yaml refuses a comment that starts the line right after a value in `{…}`; libyaml reads it.
/// `end` is where the value ends.
pub(super) fn comment_after_value(text: &str, end: Mark) -> Option<String> {
    let mut lines = text.split('\n').skip(end.line);
    let rest: String = lines.next()?.chars().skip(end.column).collect();
    let rest = rest.trim_start();
    let comment = lines.next()?.trim_end_matches('\r');
    ((rest.is_empty() || rest.starts_with('#')) && comment.starts_with('#')).then(|| {
        let mark = Mark {
            line: end.line + 1,
            column: 0,
        };
        let message = "Comments must be separated from other tokens by white space characters";
        located(text, mark, message, comment.chars().count())
    })
}

/// `open` holds where each collection still open starts, outermost first.
pub(super) fn syntax_error(text: &str, fault: &Fault, open: &[Mark]) -> String {
    let source = Source {
        text,
        lines: text.split('\n').collect(),
    };
    tabs(&source, fault)
        .or_else(|| quote(&source, fault))
        .or_else(|| flow(&source, fault, open))
        .or_else(|| token(&source, fault))
        .or_else(|| block(&source, fault, open))
        .unwrap_or_else(|| source.report(fault.mark, &fault.problem, 1))
}

fn tabs(source: &Source, fault: &Fault) -> Option<String> {
    let mark = fault.mark;
    let chars = source.chars(mark.line);
    if !fault.problem.contains("tab") && chars.get(mark.column) != Some(&'\t') {
        return None;
    }
    let blank = |c: &char| matches!(c, ' ' | '\t');
    // A tab in the indentation is reported where it is; one after an indicator where the run of
    // white space holding it starts.
    let indent = chars.iter().take_while(|c| blank(c));
    let column = indent.clone().position(|c| *c == '\t').unwrap_or_else(|| {
        let before = chars.iter().take(mark.column).rev();
        mark.column - before.take_while(|c| blank(c)).count()
    });
    let width = chars.iter().skip(column).take_while(|c| blank(c)).count();
    let mark = Mark { column, ..mark };
    Some(source.report(mark, "Tabs are not allowed as indentation", width))
}

fn quote(source: &Source, fault: &Fault) -> Option<String> {
    let opening = source.at(fault.context_mark);
    let quote = opening.filter(|c| matches!(c, '"' | '\''))?;
    (fault.problem == "found unexpected end of stream").then(|| {
        let message = format!("Missing closing {quote}quote");
        source.report(source.end(), &message, 1)
    })
}

/// Unclosed, wrongly closed and over-closed flow collections.
fn flow(source: &Source, fault: &Fault, open: &[Mark]) -> Option<String> {
    let mark = fault.mark;
    let found = source.at(mark);
    let closer = found.filter(|c| matches!(c, ']' | '}'));
    let innermost = open.iter().rposition(|&m| {
        let bracket = source.at(m);
        matches!(bracket, Some('[' | '{'))
    });
    let Some(innermost) = innermost else {
        let closer = closer?;
        let kind = if closer == ']' { "seq" } else { "map" };
        let first = source.lines[..mark.line.min(source.lines.len())]
            .iter()
            .all(|line| content(line).is_none())
            && source.before(mark).trim().is_empty();
        let place = if first { "document" } else { "stream" };
        let message = format!("Unexpected flow-{kind}-end token in YAML {place}: \"{closer}\"");
        return Some(source.report(mark, &message, 1));
    };
    let start = open[innermost];
    let (kind, expected) = match source.at(start) {
        Some('[') => ("sequence", ']'),
        _ => ("map", '}'),
    };
    if found == Some('{')
        && source.before(mark).trim_end().ends_with('}')
        && fault.problem == "did not find expected ',' or ']'"
    {
        return Some(source.report(mark, "Unexpected flow-map-start at node end", 1));
    }
    if found == Some(',') && fault.problem == "did not find expected node content" {
        let message = format!("Unexpected , in flow {kind}");
        return Some(source.report(mark, &message, 1));
    }
    let parent = open[..innermost]
        .iter()
        .rfind(|&&m| !matches!(source.at(m), Some('[' | '{')));
    let unclosed = match parent {
        Some(_) => format!(
            "Flow {kind} in block collection must be sufficiently indented and end with a {expected}"
        ),
        None => format!("Flow {kind} must end with a {expected}"),
    };
    if closer.is_some_and(|c| c != expected) {
        return Some(source.report(mark, &unclosed, 1));
    }
    // A line indented no further than the enclosing block collection ends the flow collection.
    let outdented = parent.and_then(|parent| {
        (start.line + 1..source.lines.len()).find_map(|line| {
            let column = content(source.lines[line]).filter(|&c| c <= parent.column)?;
            Some(Mark { line, column })
        })
    });
    let at = outdented.unwrap_or_else(|| source.end());
    ((mark.line, mark.column) >= (at.line, at.column)).then(|| source.report(at, &unclosed, 1))
}

/// Errors decided by the characters at the mark.
fn token(source: &Source, fault: &Fault) -> Option<String> {
    let mark = fault.mark;
    let chars = source.chars(mark.line);
    let found = source.at(mark);
    match fault.problem.as_str() {
        "found character that cannot start any token" => {
            let found = found.filter(|c| matches!(c, '@' | '`' | '%'))?;
            let reason = if found == '%' {
                "directive indicator"
            } else {
                "reserved"
            };
            let message = format!("Plain value cannot start with {reason} character {found}");
            Some(source.report(mark, &message, 1))
        }
        "found unknown escape character" | "did not find expected hexadecimal number" => {
            let upto = chars.len().min(mark.column + 1);
            let column = chars[..upto].iter().rposition(|c| *c == '\\')?;
            let length = match chars.get(column + 1) {
                Some('x') => 4,
                Some('u') => 6,
                Some('U') => 10,
                _ => 2,
            };
            let sequence: String = chars.iter().skip(column).take(length).collect();
            let message = format!("Invalid escape sequence {sequence}");
            Some(source.report(Mark { column, ..mark }, &message, 1))
        }
        "did not find expected comment or line break" => {
            let header = (1..=mark.column.min(chars.len().saturating_sub(1)))
                .find(|&i| matches!(chars[i], '|' | '>') && chars[i - 1] == ' ')?;
            let message = format!(
                "Block scalar header includes extra characters: {}",
                word(&chars, header)
            );
            Some(source.report(mark, &message, 1))
        }
        "found undefined tag handle" => {
            let tag = word(&chars, mark.column);
            let message = format!("Could not resolve tag: {tag}");
            Some(source.report(mark, &message, tag.chars().count()))
        }
        "did not find expected alphabetic or numeric character" => {
            let column = mark.column.checked_sub(1)?;
            let at = Mark { column, ..mark };
            match source.at(at)? {
                '&' => Some(source.report(at, "Anchor cannot be an empty string", 1)),
                '*' if found.is_none_or(char::is_whitespace) => {
                    Some(source.report(at, "Alias cannot be an empty string", 1))
                }
                // yaml reads an alias here, and every alias is refused.
                '*' => Some(ALIAS_REFUSED.into()),
                _ => None,
            }
        }
        _ => None,
    }
}

/// Errors decided by how block collections are laid out.
fn block(source: &Source, fault: &Fault, open: &[Mark]) -> Option<String> {
    let mark = fault.mark;
    let chars = source.chars(mark.line);
    let before = source.before(mark);
    match fault.problem.as_str() {
        "block sequence entries are not allowed in this context" => {
            Some(source.report(mark, "Unexpected block-seq-ind on same line with key", 1))
        }
        "mapping values are not allowed in this context" => {
            // The mapping nests in the value of the key before it, on this line or the last.
            let (line, column) = match value_column(&chars).filter(|&c| c < mark.column) {
                Some(column) => (mark.line, column),
                None => {
                    let line = source.previous_content(mark.line)?;
                    (line, value_column(&source.chars(line))?)
                }
            };
            Some(source.report(
                Mark { line, column },
                "Nested mappings are not allowed in compact mappings",
                1,
            ))
        }
        "could not find expected ':'" => {
            let key = fault.context_mark;
            let followed = (source.lines.iter())
                .skip(key.line + 1)
                .any(|line| content(line).is_some());
            let after_list = source.previous_content(key.line).is_some_and(|line| {
                let previous = source.chars(line);
                previous.get(key.column) == Some(&'-')
            });
            Some(if followed && !after_list {
                source.report(key, "Implicit keys need to be on a single line", 1)
            } else {
                let width = scalar_width(&source.chars(key.line), key.column);
                source.report(
                    key,
                    "Implicit map keys need to be followed by map values",
                    width,
                )
            })
        }
        // A list that is the value of a mapping ends at a key indented past that mapping.
        "did not find expected '-' indicator"
            if before.trim().is_empty()
                && open.len() > 1
                && open[open.len() - 2].column < mark.column =>
        {
            Some(source.report(
                Mark { column: 0, ..mark },
                "All mapping items must start at the same column",
                1,
            ))
        }
        "did not find expected '-' indicator" => Some(source.report(
            mark,
            "Unexpected scalar at node end",
            scalar_width(&chars, mark.column),
        )),
        "did not find expected key" if before.trim_end().ends_with(['"', '\'']) => {
            Some(source.report(
                mark,
                "Unexpected scalar at node end",
                scalar_width(&chars, mark.column),
            ))
        }
        "did not find expected key" if before.trim().is_empty() && source.at(mark) == Some('-') => {
            let message = if mark.column == 0 {
                "Implicit keys need to be on a single line"
            } else {
                "A block sequence may not be used as an implicit map key"
            };
            Some(source.report(Mark { column: 0, ..mark }, message, 1))
        }
        "did not find expected key" if before.trim().is_empty() => Some(source.report(
            Mark { column: 0, ..mark },
            "All mapping items must start at the same column",
            1,
        )),
        "did not find expected <document start>" => {
            let previous = source.previous_content(mark.line)?;
            (source.lines[previous].trim_end() == "...").then(|| {
                source.report(
                    mark,
                    "Source contains multiple documents; please use YAML.parseAllDocuments()",
                    1,
                )
            })
        }
        _ => None,
    }
}
