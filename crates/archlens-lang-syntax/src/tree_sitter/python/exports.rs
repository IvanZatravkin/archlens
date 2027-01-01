//! arch-engine `tree-sitter/python/exports`: a module's exports read from syntax alone.

use std::collections::HashSet;

use tree_sitter::Node;

use super::super::node::{Source, named_children, preorder};

/// A quoted string with no escapes or line breaks.
fn simple_string(node: Node<'_>, source: &Source) -> Option<String> {
    if node.kind() != "string" {
        return None;
    }
    let text = source.text(node);
    let quote = text.chars().next().filter(|c| *c == '\'' || *c == '"')?;
    let inner = text.strip_prefix(quote)?.strip_suffix(quote)?;
    (!inner.contains([quote, '\\', '\r', '\n'])).then(|| inner.to_string())
}

/// The names in `__all__` when one literal module-level assignment is its only write.
fn static_all(root: Node<'_>, source: &Source) -> Option<HashSet<String>> {
    let is_all = |node: Node<'_>| node.kind() == "identifier" && source.text(node) == "__all__";
    let mut writes = Vec::new();
    for statement in named_children(root) {
        preorder(statement, |node| {
            match node.kind() {
                "function_definition" | "class_definition" | "decorated_definition" => {
                    return false;
                }
                "assignment" | "augmented_assignment" => {
                    if node.child_by_field_name("left").is_some_and(is_all) {
                        writes.push(node);
                    }
                }
                "call" => {
                    let receiver = node
                        .child_by_field_name("function")
                        .filter(|function| function.kind() == "attribute")
                        .and_then(|function| function.child_by_field_name("object"));
                    if receiver.is_some_and(is_all) {
                        writes.push(node);
                    }
                }
                _ => {}
            }
            true
        });
    }
    let &[write] = writes.as_slice() else {
        return None;
    };
    let statement = write.parent()?;
    if write.kind() != "assignment"
        || statement.kind() != "expression_statement"
        || statement.parent()?.kind() != "module"
        || !write.child_by_field_name("left").is_some_and(is_all)
    {
        return None;
    }
    let value = write.child_by_field_name("right")?;
    if value.kind() != "list" && value.kind() != "tuple" {
        return None;
    }
    named_children(value)
        .into_iter()
        .filter(|item| item.kind() != "comment")
        .map(|item| simple_string(item, source))
        .collect()
}

pub(in super::super) fn python_exports(
    root: Node<'_>,
    source: &Source,
) -> Box<dyn Fn(&str) -> bool> {
    let all = static_all(root, source);
    Box::new(move |name| {
        !name.starts_with('_') && all.as_ref().is_none_or(|all| all.contains(name))
    })
}
