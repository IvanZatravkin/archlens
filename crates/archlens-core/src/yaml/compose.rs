use super::events::{Event, Parser};
use super::locations::{Mark, located, position};
use super::wording;
use super::{Document, MAX_DEPTH, Node, Value};
use crate::js;
use indexmap::IndexMap;

/// A resolved key, compared as yaml compares two scalar keys (`===`).
#[derive(PartialEq)]
enum Key {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
}

impl Key {
    fn of(value: &Value) -> Self {
        match value {
            Value::Bool(value) => Key::Bool(*value),
            Value::Num(value) => Key::Num(*value),
            Value::Str(value) => Key::Str(value.clone()),
            _ => Key::Null,
        }
    }

    fn property_name(&self) -> String {
        match self {
            Key::Null => String::new(),
            Key::Bool(value) => value.to_string(),
            Key::Num(value) => js::number_to_string(*value),
            Key::Str(value) => value.clone(),
        }
    }
}

enum Open {
    List(Vec<Node>),
    Map {
        entries: IndexMap<String, Node>,
        seen: Vec<Key>,
        pending: Option<String>,
    },
}

/// Fills `document`; an `Err` is an error nothing can be read past.
pub(super) fn compose(text: &str, document: &mut Document) -> Result<(), String> {
    let mut parser = Parser::new(text)?;
    // each open collection with where it starts and whether it is written `[…]` or `{…}`
    let mut open: Vec<(Open, Mark, bool)> = Vec::new();
    // the quoted scalars of the outermost flow collection that is open
    let mut quoted_in_flow: Vec<super::indent::Span> = Vec::new();
    let mut documents = 0;
    loop {
        let (event, mark, end) = parser.next().map_err(|fault| {
            let open: Vec<Mark> = open.iter().map(|(_, start, _)| *start).collect();
            wording::syntax_error(text, &fault, &open)
        })?;
        if matches!(event, Event::Scalar { .. } | Event::CollectionEnd)
            && let Some(error) = wording::touching_comment(text, end)
        {
            document.errors.push(error);
        }
        let node = match event {
            Event::StreamEnd => return Ok(()),
            Event::DocumentStart => {
                document_start(text, mark, &mut documents)?;
                continue;
            }
            Event::Other => continue,
            Event::RefusedTag(name) => {
                let message = format!("The tag !!{name} is not supported");
                return Err(located(text, mark, &message, 1));
            }
            start @ (Event::SequenceStart { .. } | Event::MappingStart { .. }) => {
                start_collection(start, mark, text, &mut open)?;
                continue;
            }
            Event::CollectionEnd => {
                let Some(node) = end_collection(text, end, &mut open, &mut quoted_in_flow)? else {
                    continue;
                };
                node
            }
            Event::Alias => {
                document.aliased = true;
                Node {
                    value: Value::Null,
                    position: position(text, mark),
                }
            }
            scalar @ Event::Scalar { .. } => {
                let Some(node) = scalar_node(
                    scalar,
                    text,
                    mark,
                    end,
                    document,
                    &mut open,
                    &mut quoted_in_flow,
                )?
                else {
                    continue;
                };
                node
            }
        };
        attach_node(text, mark, end, node, document, &mut open);
    }
}

fn document_start(text: &str, mark: Mark, documents: &mut usize) -> Result<(), String> {
    *documents += 1;
    if *documents <= 1 {
        return Ok(());
    }
    // yaml underlines the whole `---` when nothing follows it.
    let empty = text
        .split('\n')
        .skip(mark.line)
        .enumerate()
        .map(|(i, line)| match i {
            0 => line.strip_prefix("---").unwrap_or(line),
            _ => line,
        })
        .all(|line| {
            let line = line.trim_start();
            line.is_empty() || line.starts_with('#')
        });
    Err(located(
        text,
        mark,
        "Source contains multiple documents; please use YAML.parseAllDocuments()",
        if empty { 3 } else { 1 },
    ))
}

fn start_collection(
    start: Event,
    mark: Mark,
    text: &str,
    open: &mut Vec<(Open, Mark, bool)>,
) -> Result<(), String> {
    if matches!(open.last(), Some((Open::Map { pending: None, .. }, ..))) {
        return Err(located(
            text,
            mark,
            "Collection mapping keys are not supported",
            1,
        ));
    }
    if open.len() == MAX_DEPTH {
        return Err(located(
            text,
            mark,
            &format!("YAML nesting exceeds {MAX_DEPTH} levels"),
            1,
        ));
    }
    let (collection, flow) = match start {
        Event::SequenceStart { flow } => (Open::List(Vec::new()), flow),
        start => (
            Open::Map {
                entries: IndexMap::new(),
                seen: Vec::new(),
                pending: None,
            },
            matches!(start, Event::MappingStart { flow: true }),
        ),
    };
    open.push((collection, mark, flow));
    Ok(())
}

fn end_collection(
    text: &str,
    end: Mark,
    open: &mut Vec<(Open, Mark, bool)>,
    quoted_in_flow: &mut Vec<super::indent::Span>,
) -> Result<Option<Node>, String> {
    let Some((collection, start, flow)) = open.pop() else {
        return Ok(None);
    };
    if flow && !open.iter().any(|(_, _, flow)| *flow) {
        let closing = match &collection {
            Open::List(_) => ']',
            Open::Map { .. } => '}',
        };
        let span = super::indent::Span { start, end };
        let need = needed_indent(text, open);
        if let Some(error) = super::indent::check(text, &span, quoted_in_flow, Some(closing), need)
        {
            return Err(error);
        }
        quoted_in_flow.clear();
    }
    if open.is_empty() && !flow && after_a_mark_yaml_refuses(text, start, &collection) {
        let message =
            "A block list or an indented mapping cannot start on the line of the byte order mark";
        return Err(located(text, start, message, 1));
    }
    let value = match collection {
        Open::List(items) => Value::List(items),
        Open::Map { mut entries, .. } => {
            order_array_indexes(&mut entries);
            Value::Map(entries)
        }
    };
    Ok(Some(Node {
        value,
        position: position(text, start),
    }))
}

fn scalar_node(
    event: Event,
    text: &str,
    mark: Mark,
    end: Mark,
    document: &mut Document,
    open: &mut [(Open, Mark, bool)],
    quoted_in_flow: &mut Vec<super::indent::Span>,
) -> Result<Option<Node>, String> {
    let Event::Scalar {
        value,
        tag,
        plain,
        quoted,
    } = event
    else {
        unreachable!()
    };
    if quoted {
        let span = super::indent::Span { start: mark, end };
        if open.iter().any(|(_, _, flow)| *flow) {
            quoted_in_flow.push(span);
        } else if let Some(error) = super::indent::check(
            text,
            &span,
            std::slice::from_ref(&span),
            None,
            needed_indent(text, open),
        ) {
            return Err(error);
        }
    }
    let value = super::scalars::resolve(value, tag.as_deref(), plain);
    if let Some((
        Open::Map {
            seen,
            pending: pending @ None,
            ..
        },
        ..,
    )) = open.last_mut()
    {
        let key = Key::of(&value);
        if seen.contains(&key) {
            document
                .errors
                .push(located(text, mark, "Map keys must be unique", 1));
        }
        *pending = Some(key.property_name());
        seen.push(key);
        return Ok(None);
    }
    Ok(Some(Node {
        value,
        position: position(text, mark),
    }))
}

fn attach_node(
    text: &str,
    mark: Mark,
    end: Mark,
    node: Node,
    document: &mut Document,
    open: &mut [(Open, Mark, bool)],
) {
    // an empty plain value has no end of its own to look past
    if matches!(
        open.last(),
        Some((
            Open::Map {
                pending: Some(_),
                ..
            },
            _,
            true
        ))
    ) && (mark.line, mark.column) != (end.line, end.column)
        && let Some(error) = wording::comment_after_value(text, end)
    {
        document.errors.push(error);
    }
    match open.last_mut() {
        Some((Open::List(items), ..)) => items.push(node),
        Some((
            Open::Map {
                entries, pending, ..
            },
            ..,
        )) => match pending.take() {
            // A repeated property name keeps its first position and takes the later value.
            Some(key) => {
                entries.insert(key, node);
            }
            // An alias in key position.
            None => *pending = Some(String::new()),
        },
        None => document.contents = Some(node),
    }
}

/// yaml counts a byte order mark into the first line: it refuses a list that starts on that line,
/// and an indented mapping of more than one entry.
fn after_a_mark_yaml_refuses(text: &str, start: Mark, collection: &Open) -> bool {
    start.line == 0
        && text.starts_with('\u{feff}')
        && match collection {
            Open::List(_) => true,
            Open::Map { entries, .. } => start.column > 1 && entries.len() > 1,
        }
}

/// How far a later line of quoted or flow text must be indented: past the block collection around
/// it, or not at all at the top of a document.
fn needed_indent(text: &str, open: &[(Open, Mark, bool)]) -> usize {
    let block = open.iter().rev().find(|(_, _, flow)| !flow);
    block.map_or(0, |(_, start, _)| {
        // the column counts the byte order mark, the line's indentation does not
        let bom = usize::from(start.line == 0 && text.starts_with('\u{feff}'));
        start.column - bom + 1
    })
}

fn order_array_indexes(entries: &mut IndexMap<String, Node>) {
    let index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|index| *index != u32::MAX && index.to_string() == key)
    };
    if entries.keys().any(|key| index(key).is_some()) {
        // Stable: the other keys compare equal and keep their insertion order.
        entries.sort_by_cached_key(|key, _| index(key).map_or((true, 0), |i| (false, i)));
    }
}
