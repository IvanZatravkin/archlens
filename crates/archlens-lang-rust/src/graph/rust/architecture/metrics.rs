use std::collections::HashSet;

use serde_json::{Map, Value};
use tree_sitter::Node;

use super::attributes::{attribute_content, doc_info};
use super::facts::set;
use super::syntax::{Src, children, is_comment, is_test_attribute, named_children};

// ---- module metrics

fn end_row(node: Node<'_>) -> usize {
    let (start, end) = (node.start_position(), node.end_position());
    if end.column == 0 && end.row > start.row {
        end.row - 1
    } else {
        end.row
    }
}

fn is_test_item(src: Src<'_>, attributes: &[Node<'_>]) -> bool {
    attributes
        .iter()
        .any(|&a| is_test_attribute(attribute_content(src, a)))
}

fn is_test_container(src: Src<'_>, node: Node<'_>) -> bool {
    named_children(node).into_iter().any(|child| {
        child.kind() == "inner_attribute_item" && is_test_attribute(attribute_content(src, child))
    })
}

fn first_use_after_item(src: Src<'_>, container: Node<'_>) -> Option<usize> {
    if is_test_container(src, container) {
        return None;
    }
    let mut seen_item = false;
    let mut first: Option<usize> = None;
    let mut pending: Vec<Node<'_>> = Vec::new();
    for child in named_children(container) {
        if child.kind() == "attribute_item" {
            pending.push(child);
            continue;
        }
        if is_comment(child) || child.kind() == "inner_attribute_item" {
            continue;
        }
        if is_test_item(src, &std::mem::take(&mut pending)) {
            continue;
        }
        let line = match child.kind() {
            "mod_item" => child.child_by_field_name("body").and_then(|body| {
                seen_item = true;
                first_use_after_item(src, body)
            }),
            "function_item" | "struct_item" | "enum_item" | "union_item" | "trait_item"
            | "impl_item" | "type_item" | "const_item" | "static_item" | "macro_definition"
            | "macro_invocation" | "foreign_mod_item" => {
                seen_item = true;
                None
            }
            "use_declaration" if seen_item => Some(child.start_position().row + 1),
            _ => None,
        };
        first = first.into_iter().chain(line).min();
    }
    first
}

#[derive(Default)]
struct Rows {
    tokens: HashSet<usize>,
    comments: HashSet<usize>,
    tests: HashSet<usize>,
}

fn count_rows(src: Src<'_>, node: Node<'_>, in_test: bool, lines: usize, rows: &mut Rows) {
    let span = node.start_position().row..=end_row(node);
    if is_comment(node) {
        if !in_test {
            rows.comments.extend(span);
        }
        return;
    }
    let is_file = node.kind() == "source_file";
    if node.child_count() == 0 {
        if !in_test && !is_file {
            rows.tokens.extend(span);
        }
        return;
    }
    let container = in_test || is_test_container(src, node);
    if is_file && container && lines > 0 {
        rows.tests.extend(0..lines);
    }
    let mut test_children = HashSet::new();
    let mut pending: Vec<Node<'_>> = Vec::new();
    for child in named_children(node) {
        if child.kind() == "attribute_item" {
            pending.push(child);
        } else if !is_comment(child) {
            if container || is_test_item(src, &pending) {
                test_children.extend(pending.iter().map(Node::id));
                test_children.insert(child.id());
            }
            pending.clear();
        }
    }
    for child in children(node) {
        let is_test = container || test_children.contains(&child.id());
        if is_test {
            rows.tests
                .extend(child.start_position().row..=end_row(child));
        }
        count_rows(src, child, is_test, lines, rows);
    }
}

pub(super) fn module_metrics(src: Src<'_>, root: Node<'_>) -> Map<String, Value> {
    let mut attrs = doc_info(src, &named_children(root), true).attrs();
    let lines = src.text.matches('\n').count()
        + usize::from(!src.text.is_empty() && !src.text.ends_with('\n'));
    let mut rows = Rows::default();
    count_rows(src, root, false, lines, &mut rows);
    let code = (0..lines).filter(|row| rows.tokens.contains(row)).count();
    let production = (0..lines)
        .filter(|row| {
            rows.tokens.contains(row) || (!rows.tests.contains(row) && !rows.comments.contains(row))
        })
        .count();
    let first = first_use_after_item(src, root);
    set(&mut attrs, "lineCount", lines);
    set(&mut attrs, "prodLineCount", production);
    set(&mut attrs, "prodCodeLineCount", code);
    set(&mut attrs, "hasUseAfterItem", first.is_some());
    if let Some(line) = first {
        set(&mut attrs, "firstUseAfterItemLine", line);
    }
    attrs
}
