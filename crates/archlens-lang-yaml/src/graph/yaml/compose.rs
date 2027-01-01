use super::events::{Event, Key, Parser, ScalarStyle};
use super::{Kind, MAX_DEPTH, Node, Source, Stream};

/// The offset of a node's content, given that of its anchor or tag.
fn past_properties(source: &Source<'_>, mut at: usize) -> usize {
    let bytes = source.text.as_bytes();
    while matches!(bytes.get(at), Some(b'&' | b'!')) {
        while bytes.get(at).is_some_and(|b| !b.is_ascii_whitespace()) {
            at += 1;
        }
        while let Some(&byte) = bytes.get(at) {
            match byte {
                b'#' => at = source.line_after(at),
                _ if byte.is_ascii_whitespace() => at += 1,
                _ => break,
            }
        }
    }
    at
}

struct Open {
    start: usize,
    flow: bool,
    map: bool,
    items: Vec<Node>,
    keys: Vec<Key>,
}

impl Open {
    /// `end` is where a flow collection closed.
    fn close(self, source: &Source<'_>, end: usize) -> Node {
        let end = match self.items.last() {
            Some(last) if !self.flow => source.line_after(last.end),
            _ => end,
        };
        let kind = if self.map {
            let mut items = self.items.into_iter();
            let mut pairs = Vec::new();
            while let Some(key) = items.next() {
                // A value lost to a syntax error leaves its key without one.
                let Some(value) = items.next() else { break };
                pairs.push((key, value));
            }
            Kind::Map(pairs)
        } else {
            Kind::Seq(self.items)
        };
        Node {
            kind,
            start: self.start,
            end,
        }
    }
}

fn attach(open: &mut [Open], stream: &mut Stream, node: Node) {
    match open.last_mut() {
        Some(parent) => parent.items.push(node),
        None if stream.documents == 1 => stream.first = Some(node),
        None => {}
    }
}

/// Every document's errors and the first document's tree.
pub(super) fn compose(source: &Source<'_>) -> Stream {
    let mut stream = Stream::default();
    let fed = source.text.strip_prefix('\u{feff}').unwrap_or(source.text);
    let Some(mut parser) = Parser::new(fed.to_owned()) else {
        stream
            .errors
            .push("YAML parser failed: could not start".into());
        return stream;
    };
    let mut open: Vec<Open> = Vec::new();
    let mut last_end = 0;
    loop {
        let read = match parser.read_event() {
            Ok(read) => read,
            Err(problem) => {
                let offset = source.offset(problem.at.line, problem.at.column);
                stream.errors.push(source.located(&problem.message, offset));
                break;
            }
        };
        let mut start = source.offset(read.start.line, read.start.column);
        let end = source.offset(read.end.line, read.end.column);
        let event = read.event;
        let node = match event {
            Event::StreamEnd => break,
            Event::DocumentStart => {
                stream.documents += 1;
                continue;
            }
            Event::DocumentEnd | Event::Other => continue,
            Event::SequenceStart { flow, .. } | Event::MappingStart { flow, .. } => {
                if open.len() == MAX_DEPTH {
                    let message = format!("YAML nesting exceeds {MAX_DEPTH} levels");
                    stream.errors.push(source.located(&message, start));
                    break;
                }
                open.push(Open {
                    start: past_properties(source, start),
                    flow,
                    map: matches!(event, Event::MappingStart { .. }),
                    items: Vec::new(),
                    keys: Vec::new(),
                });
                continue;
            }
            Event::CollectionEnd => {
                let Some(collection) = open.pop() else {
                    continue;
                };
                collection.close(source, end)
            }
            Event::Alias => Node {
                kind: Kind::Alias,
                start,
                end,
            },
            Event::Scalar {
                value, tag, style, ..
            } => {
                let plain = style == ScalarStyle::Plain && tag.is_none();
                let block = matches!(style, ScalarStyle::Literal | ScalarStyle::Folded);
                let empty = plain && value.is_empty() && start == end;
                start = past_properties(source, start);
                let end = if block {
                    let content = source.text[..end].trim_end().len().max(start);
                    source.line_after(content)
                } else {
                    end.max(start)
                };
                let mut node = Node {
                    kind: Kind::Scalar { value, plain },
                    start,
                    end,
                };
                if empty && let Some(parent) = open.last() {
                    let value_of_key = parent.map && parent.items.len() % 2 == 1;
                    if value_of_key || !parent.map {
                        let from = parent.items.last().map_or(parent.start, |item| item.end);
                        let indicator = if parent.map { b':' } else { b'-' };
                        node.start = source.after_indicator(from, indicator);
                        node.end = node.start;
                    }
                }
                node
            }
        };
        if let Some(parent) = open.last_mut()
            && parent.map
            && parent.items.len() % 2 == 0
            && let Kind::Scalar { value, plain } = &node.kind
        {
            let key = Key::resolve(value.clone(), *plain);
            if parent.keys.iter().any(|seen| seen.same(&key)) {
                let message = "Map keys must be unique";
                stream.errors.push(source.located(message, node.start));
            }
            parent.keys.push(key);
        }
        // An empty value at the end of the text can be placed before the previous node's end.
        if !node.is_empty_scalar() {
            last_end = node.end.max(last_end);
        }
        attach(&mut open, &mut stream, node);
    }
    while let Some(collection) = open.pop() {
        let node = collection.close(source, last_end);
        attach(&mut open, &mut stream, node);
    }
    stream
}
