//! arch-engine `rust/syntax`: positions, items and attribute predicates over one parsed file.

use std::sync::LazyLock;

use regex::Regex;
use tree_sitter::Node;

use crate::rust::syntax::{attr_path, unwrap_attribute, without_comments};
use archlens_types::ts_types::EngineLocation;

/// One captured file. Columns count UTF-16 code units, as web-tree-sitter's do.
#[derive(Clone, Copy)]
pub(super) struct Src<'a> {
    pub file: &'a str,
    pub text: &'a str,
}

/// 1-based, end excluded.
#[derive(Clone, Copy, Debug)]
pub(super) struct Span {
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

impl Span {
    pub fn location(self, file: &str) -> EngineLocation {
        EngineLocation {
            file: file.to_string(),
            line: self.line,
            column: self.column,
            end_line: Some(self.end_line),
            end_column: Some(self.end_column),
        }
    }
}

impl<'a> Src<'a> {
    pub fn text(&self, node: Node<'_>) -> &'a str {
        &self.text[node.byte_range()]
    }

    fn column_at(&self, byte: usize, byte_column: usize) -> u32 {
        utf16_len(&self.text[byte - byte_column..byte]) + 1
    }

    /// `positionOf`: line and column of the node's start.
    pub fn position(&self, node: Node<'_>) -> (u32, u32) {
        let start = node.start_position();
        (
            start.row as u32 + 1,
            self.column_at(node.start_byte(), start.column),
        )
    }

    /// The node's end, starting where `start` does.
    pub fn span_from(&self, start: Node<'_>, node: Node<'_>) -> Span {
        let (line, column) = self.position(start);
        let end = node.end_position();
        Span {
            line,
            column,
            end_line: end.row as u32 + 1,
            end_column: self.column_at(node.end_byte(), end.column),
        }
    }

    pub fn span(&self, node: Node<'_>) -> Span {
        self.span_from(node, node)
    }
}

pub(super) fn utf16_len(text: &str) -> u32 {
    text.chars().map(|ch| ch.len_utf16() as u32).sum()
}

pub(super) fn named_children(node: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

pub(super) fn children(node: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = node.walk();
    node.children(&mut cursor).collect()
}

pub(super) fn is_comment(node: Node<'_>) -> bool {
    matches!(node.kind(), "line_comment" | "block_comment")
}

pub(super) fn named_parts(node: Node<'_>) -> Vec<Node<'_>> {
    let mut parts = named_children(node);
    parts.retain(|child| !is_comment(*child));
    parts
}

pub(super) fn has_named_child(node: Node<'_>, kind: &str) -> bool {
    named_children(node)
        .iter()
        .any(|child| child.kind() == kind)
}

/// Comma-separated arguments at bracket depth 0, respecting string and char literals.
pub(super) fn split_top_level(value: &str) -> Vec<&str> {
    let bytes = value.as_bytes();
    let closes_raw = |at: usize, hashes: usize| {
        bytes[at + 1..]
            .get(..hashes)
            .is_some_and(|tail| tail.iter().all(|&byte| byte == b'#'))
    };
    let mut parts = Vec::new();
    let (mut depth, mut quote, mut raw_hashes, mut start) = (0i64, 0u8, None, 0usize);
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if let Some(hashes) = raw_hashes {
            if byte == b'"' && closes_raw(index, hashes) {
                index += hashes;
                raw_hashes = None;
            }
        } else if quote != 0 {
            if byte == b'\\' {
                index += 1;
            } else if byte == quote {
                quote = 0;
            }
        } else {
            match byte {
                b'"' => quote = b'"',
                b'\'' => {
                    let mut ahead = value[index + 1..].chars();
                    match (ahead.next(), ahead.next()) {
                        (Some('\\'), _) => quote = b'\'',
                        (Some(ch), Some('\'')) if ch != '\'' => index += ch.len_utf8() + 1,
                        _ => {}
                    }
                }
                b'r' => {
                    let mut cursor = index + 1;
                    while bytes.get(cursor) == Some(&b'#') {
                        cursor += 1;
                    }
                    if bytes.get(cursor) == Some(&b'"') {
                        raw_hashes = Some(cursor - index - 1);
                        index = cursor;
                    }
                }
                b'(' | b'[' | b'{' => depth += 1,
                b')' | b']' | b'}' => depth -= 1,
                b',' if depth == 0 => {
                    parts.push(value[start..index].trim());
                    start = index + 1;
                }
                _ => {}
            }
        }
        index += 1;
    }
    let rest = value.get(start..).unwrap_or_default().trim();
    if !rest.is_empty() {
        parts.push(rest);
    }
    parts
}

/// The text between an attribute's outermost parentheses.
pub(super) fn attribute_arguments(content: &str) -> Option<&str> {
    let open = content.find('(')?;
    let close = content.rfind(')')?;
    content.get(open + 1..close)
}

fn has_positive_test_predicate(term: &str) -> bool {
    static GROUP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)^(?:all|any)\s*\((.*)\)$").expect("static regex"));
    let term = term.trim();
    term == "test"
        || GROUP.captures(term).is_some_and(|group| {
            split_top_level(group.get(1).map_or("", |m| m.as_str()))
                .into_iter()
                .any(has_positive_test_predicate)
        })
}

/// `cfg(test)` and `cfg(all/any(.., test, ..))`, never `#[test]` or `cfg(not(test))`.
pub(super) fn is_positive_cfg_test(attribute: &str) -> bool {
    if attr_path(attribute) != "cfg" {
        return false;
    }
    let clean = without_comments(unwrap_attribute(attribute));
    attribute_arguments(&clean).is_some_and(|args| {
        split_top_level(args)
            .into_iter()
            .any(has_positive_test_predicate)
    })
}

pub(super) fn is_test_attribute(attribute: &str) -> bool {
    if is_positive_cfg_test(attribute) {
        return true;
    }
    let path = attr_path(attribute);
    path == "test" || path.ends_with("::test")
}

pub(super) fn has_inner_cfg_test(src: Src<'_>, node: Node<'_>) -> bool {
    named_children(node).into_iter().any(|child| {
        child.kind() == "inner_attribute_item" && is_positive_cfg_test(src.text(child))
    })
}

/// An item with the outer attributes written above it.
pub(super) struct Item<'t, 'a> {
    pub node: Node<'t>,
    pub attributes: Vec<&'a str>,
    /// A test attribute on the item, or an inner one on its container.
    pub test: bool,
}

impl Item<'_, '_> {
    pub fn cfg_test(&self) -> bool {
        self.attributes
            .iter()
            .any(|text| is_positive_cfg_test(text))
    }
}

/// `itemsOf`: the children of `parent` that are not comments or attributes.
pub(super) fn items_of<'t, 'a>(src: Src<'a>, parent: Node<'t>) -> Vec<Item<'t, 'a>> {
    let mut items = Vec::new();
    let mut inherited = false;
    let mut attributes: Vec<&str> = Vec::new();
    for node in named_children(parent) {
        match node.kind() {
            "inner_attribute_item" => inherited |= is_test_attribute(src.text(node)),
            "attribute_item" => attributes.push(src.text(node)),
            "line_comment" | "block_comment" => {}
            _ => {
                let attributes = std::mem::take(&mut attributes);
                let test = inherited || attributes.iter().any(|text| is_test_attribute(text));
                items.push(Item {
                    node,
                    attributes,
                    test,
                });
            }
        }
    }
    items
}

pub(super) fn field_text<'a>(src: Src<'a>, node: Node<'_>, field: &str) -> Option<&'a str> {
    node.child_by_field_name(field).map(|child| src.text(child))
}
