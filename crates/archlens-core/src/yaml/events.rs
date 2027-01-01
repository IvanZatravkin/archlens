use super::REFUSED_TAGS;
use super::locations::Mark;
use super::scalars::CORE;
use super::wording;
use std::sync::LazyLock;

use archlens_yaml::event_reader::{
    Event as RawEvent, Parser as EventParser, Position, ScalarStyle,
};
use regex::Regex;

pub(super) enum Event {
    DocumentStart,
    StreamEnd,
    Alias,
    Scalar {
        value: String,
        tag: Option<String>,
        plain: bool,
        quoted: bool,
    },
    SequenceStart {
        flow: bool,
    },
    MappingStart {
        flow: bool,
    },
    /// A node with one of the [`REFUSED_TAGS`]; its mark is where the tag or anchor starts.
    RefusedTag(&'static str),
    CollectionEnd,
    Other,
}

pub(super) struct Parser<'a> {
    raw: EventParser,
    /// The authored text: positions and code frames refer to it.
    text: &'a str,
    stand_ins: Vec<(char, char)>,
}

impl<'a> Parser<'a> {
    pub(super) fn new(text: &'a str) -> Result<Self, String> {
        let (mut fed, stand_ins) = hide_foreign_characters(text);
        if wants_final_break(text) {
            fed.push('\n');
        }
        let raw = EventParser::new(fed).ok_or_else(|| "YAML parser could not start".to_owned())?;
        Ok(Self {
            raw,
            text,
            stand_ins,
        })
    }

    /// The next event with where it starts and ends.
    pub(super) fn next(&mut self) -> Result<(Event, Mark, Mark), wording::Fault> {
        let read = self.raw.read_event().map_err(|problem| wording::Fault {
            problem: problem.message,
            mark: self.mark(problem.at),
            context_mark: self.mark(problem.context),
        })?;
        let mut mark = self.mark(read.start);
        let has_property = match &read.event {
            RawEvent::Scalar { has_content, .. } => *has_content,
            RawEvent::SequenceStart { anchor, tag, .. }
            | RawEvent::MappingStart { anchor, tag, .. } => *anchor || tag.is_some(),
            _ => false,
        };
        let tag = match &read.event {
            RawEvent::Scalar { tag, .. }
            | RawEvent::SequenceStart { tag, .. }
            | RawEvent::MappingStart { tag, .. } => tag.as_deref(),
            _ => None,
        };
        let refused = refused_tag(tag);
        if has_property && refused.is_none() {
            mark = past_properties(self.text, mark);
        }
        let kind = match read.event {
            RawEvent::DocumentStart => Event::DocumentStart,
            RawEvent::StreamEnd => Event::StreamEnd,
            RawEvent::Alias => Event::Alias,
            RawEvent::Scalar {
                value, tag, style, ..
            } => Event::Scalar {
                value: self.restore(&value),
                tag,
                plain: style == ScalarStyle::Plain,
                quoted: matches!(style, ScalarStyle::SingleQuoted | ScalarStyle::DoubleQuoted),
            },
            RawEvent::SequenceStart { flow, .. } => Event::SequenceStart { flow },
            RawEvent::MappingStart { flow, .. } => Event::MappingStart { flow },
            RawEvent::CollectionEnd => Event::CollectionEnd,
            RawEvent::DocumentEnd | RawEvent::Other => Event::Other,
        };
        let kind = refused.map_or(kind, Event::RefusedTag);
        Ok((kind, mark, self.mark(read.end)))
    }

    /// libyaml does not count a byte order mark as a column; yaml does.
    fn mark(&self, mark: Position) -> Mark {
        let line = mark.line;
        let bom = usize::from(line == 0 && self.text.starts_with('\u{feff}'));
        Mark {
            line,
            column: mark.column + bom,
        }
    }

    fn restore(&self, value: &str) -> String {
        if self.stand_ins.is_empty() || self.text.is_empty() {
            return value.to_owned();
        }
        value
            .chars()
            .map(|c| {
                self.stand_ins
                    .iter()
                    .find(|(stand_in, _)| *stand_in == c)
                    .map_or(c, |(_, original)| *original)
            })
            .collect()
    }
}

/// The name of a node's tag where it is one of the [`REFUSED_TAGS`].
///
fn refused_tag(tag: Option<&str>) -> Option<&'static str> {
    let tag = tag?;
    let name = tag.strip_prefix(CORE)?;
    REFUSED_TAGS
        .iter()
        .copied()
        .find(|refused| *refused == name)
}

/// Replaces the characters that are content to yaml with characters the text does not use: a lone
/// `\r`, U+0085, U+2028 and U+2029, which libyaml takes as line breaks, and the other control
/// characters, which it refuses.
fn hide_foreign_characters(text: &str) -> (String, Vec<(char, char)>) {
    let mut unused = ('\u{e000}'..='\u{f8ff}').filter(|c| !text.contains(*c));
    let mut stand_ins: Vec<(char, char)> = Vec::new();
    let mut chars = text.chars().peekable();
    let mut fed = String::with_capacity(text.len());
    while let Some(c) = chars.next() {
        let foreign = match c {
            '\t' | '\n' => false,
            '\r' => chars.peek() != Some(&'\n'),
            '\u{2028}' | '\u{2029}' | '\u{fffe}' | '\u{ffff}' => true,
            _ => c.is_control(),
        };
        if !foreign {
            fed.push(c);
            continue;
        }
        let known = stand_ins.iter().find(|(_, original)| *original == c);
        let stand_in = match known {
            Some((stand_in, _)) => *stand_in,
            None => match unused.next() {
                Some(stand_in) => {
                    stand_ins.push((stand_in, c));
                    stand_in
                }
                None => c,
            },
        };
        fed.push(stand_in);
    }
    (fed, stand_ins)
}

/// yaml ends a block scalar with a newline even where the file has none; libyaml needs it in the
/// input. A last line of white space alone gets one only when indented into the block, or a kept
/// block would gain an empty line.
fn wants_final_break(text: &str) -> bool {
    static BLOCK_HEADER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(^|[ :-])[|>][-+1-9]*( +#.*)?\r?$").expect("static regex"));
    if text.is_empty() || text.ends_with('\n') {
        return false;
    }
    let mut lines: Vec<&str> = text.split('\n').collect();
    let last = lines.pop().unwrap_or_default();
    if !last.trim().is_empty() {
        return true;
    }
    let Some(header) = lines.iter().rposition(|line| BLOCK_HEADER.is_match(line)) else {
        return false;
    };
    let indent = |line: &str| line.len() - line.trim_start_matches(' ').len();
    let first = lines[header + 1..].iter().find(|l| !l.trim().is_empty());
    last.len() > indent(first.unwrap_or(&lines[header]))
}

/// The position of a node's content, given that of its anchor or tag.
fn past_properties(text: &str, mark: Mark) -> Mark {
    let mut at = mark;
    let line_start: usize = text
        .split_inclusive('\n')
        .take(mark.line)
        .map(str::len)
        .sum();
    let mut chars = text[line_start..].chars().skip(mark.column).peekable();
    while matches!(chars.peek(), Some('&' | '!')) {
        while chars.next_if(|c| !c.is_whitespace()).is_some() {
            at.column += 1;
        }
        let mut comment = false;
        while let Some(c) = chars.next_if(|c| comment || c.is_whitespace() || *c == '#') {
            comment = c != '\n' && (comment || c == '#');
            if c == '\n' {
                at.line += 1;
                at.column = 0;
            } else {
                at.column += 1;
            }
        }
    }
    at
}
