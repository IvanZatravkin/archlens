use tree_sitter::Node;

use super::syntax::{Src, field_text, named_children, named_parts};

// ---- names

const EXPRESSION_CONTAINERS: &[&str] = &[
    "array_expression",
    "assignment_expression",
    "async_block",
    "await_expression",
    "binary_expression",
    "block",
    "break_expression",
    "call_expression",
    "const_block",
    "continue_expression",
    "field_expression",
    "if_expression",
    "index_expression",
    "loop_expression",
    "match_expression",
    "method_call_expression",
    "parenthesized_expression",
    "range_expression",
    "reference_expression",
    "return_expression",
    "try_expression",
    "tuple_expression",
    "unary_expression",
    "unsafe_block",
    "while_expression",
    "yield_expression",
    "compound_assignment_expr",
    "let_chain",
];

pub(super) fn same_node(left: Node<'_>, right: Node<'_>) -> bool {
    left.start_position() == right.start_position() && left.end_position() == right.end_position()
}

/// Whether a macro invocation stands where an expression does.
pub(in crate::graph::rust) fn expression_macro(
    node: Node<'_>,
    parent: Option<Node<'_>>,
    grandparent: Option<Node<'_>>,
) -> bool {
    let Some(parent) = parent else {
        return false;
    };
    let is_field = |field| {
        parent
            .child_by_field_name(field)
            .is_some_and(|value| same_node(value, node))
    };
    match parent.kind() {
        "expression_statement" => {
            matches!(
                grandparent.map_or("", |g| g.kind()),
                "async_block" | "block" | "const_block" | "unsafe_block"
            ) && same_node(
                named_children(parent).first().copied().unwrap_or(node),
                node,
            )
        }
        "arguments" | "base_field_initializer" => true,
        "closure_expression" => is_field("body"),
        "array_type" => is_field("length"),
        "const_item"
        | "enum_variant"
        | "field_initializer"
        | "for_expression"
        | "let_condition"
        | "let_declaration"
        | "match_arm"
        | "static_item"
        | "type_cast_expression" => is_field("value"),
        "match_pattern" => is_field("condition"),
        kind => EXPRESSION_CONTAINERS.contains(&kind),
    }
}

pub(in crate::graph::rust) fn callee_name(src: Src<'_>, node: Node<'_>) -> String {
    let unknown = || "<expr>".to_string();
    let first = |node| named_parts(node).first().copied();
    match node.kind() {
        "generic_function"
        | "generic_type"
        | "generic_type_with_turbofish"
        | "parenthesized_expression" => match first(node) {
            Some(inner) => callee_name(src, inner),
            None => unknown(),
        },
        "field_expression" => {
            let parts = named_parts(node);
            match parts.as_slice() {
                [base, .., member] => match receiver_name(src, *base) {
                    Some(receiver) => format!("{receiver}.{}", src.text(*member)),
                    None => src.text(*member).to_string(),
                },
                _ => unknown(),
            }
        }
        "scoped_identifier" | "scoped_type_identifier" => {
            let name = node
                .child_by_field_name("name")
                .or_else(|| named_parts(node).last().copied());
            let Some(name) = name else {
                return unknown();
            };
            let name = callee_name(src, name);
            let Some(path) = node.child_by_field_name("path") else {
                let rooted = node.child(0).is_some_and(|child| child.kind() == "::");
                return format!("{}{name}", if rooted { "::" } else { "" });
            };
            if path.kind() == "bracketed_type" {
                let alias = first(path).and_then(|part| part.child_by_field_name("alias"));
                return match alias {
                    Some(alias) => format!("{}::{name}", callee_name(src, alias)),
                    None => format!("::{name}"),
                };
            }
            format!("{}::{name}", callee_name(src, path))
        }
        "bracketed_type" => String::new(),
        "identifier" | "type_identifier" | "primitive_type" | "crate" | "self" | "super" => {
            src.text(node).to_string()
        }
        _ => unknown(),
    }
}

pub(in crate::graph::rust) fn receiver_name(src: Src<'_>, node: Node<'_>) -> Option<String> {
    match node.kind() {
        "generic_function" | "generic_type" => named_parts(node)
            .first()
            .and_then(|first| receiver_name(src, *first)),
        "identifier" | "self" => Some(src.text(node).to_string()),
        "scoped_identifier" | "scoped_type_identifier" => {
            field_text(src, node, "name").map(str::to_string)
        }
        "field_expression" => {
            let parts = named_parts(node);
            let base = *parts.first()?;
            let receiver = receiver_name(src, base);
            match parts.get(1..).and_then(<[_]>::last) {
                None => receiver,
                Some(member) => Some(match receiver {
                    Some(receiver) => format!("{receiver}.{}", src.text(*member)),
                    None => src.text(*member).to_string(),
                }),
            }
        }
        _ => None,
    }
}
