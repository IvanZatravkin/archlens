use tree_sitter::Node;

use super::super::super::node::{Source, named_children, preorder};
use super::super::extract_imports::{is_conditional, order_in_scope};
use super::{Binding, BindingKind, ScopeKind, Scopes};

/// The names a target expression writes.
pub(super) fn targets<'tree>(node: Option<Node<'tree>>) -> Vec<Node<'tree>> {
    let mut found = Vec::new();
    if let Some(node) = node {
        preorder(node, |current| {
            if current.kind() == "identifier" {
                found.push(current);
            }
            matches!(
                current.kind(),
                "as_pattern_target"
                    | "pattern_list"
                    | "tuple_pattern"
                    | "list_pattern"
                    | "tuple"
                    | "list"
                    | "parenthesized_expression"
            )
        });
    }
    found
}

fn is_parameter(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "identifier"
            | "typed_parameter"
            | "default_parameter"
            | "typed_default_parameter"
            | "list_splat_pattern"
            | "dictionary_splat_pattern"
    )
}

fn parameter_targets<'tree>(node: Node<'tree>) -> Vec<Node<'tree>> {
    if node.kind() == "identifier" {
        return vec![node];
    }
    targets(
        node.child_by_field_name("name")
            .or_else(|| node.named_child(0)),
    )
}

pub(super) fn parameter_bindings<'tree>(
    parameters: Option<Node<'tree>>,
) -> Vec<(Node<'tree>, Node<'tree>)> {
    let Some(parameters) = parameters else {
        return Vec::new();
    };
    let mut found = Vec::new();
    preorder(parameters, |node| {
        let parameter = is_parameter(node);
        if parameter {
            found.push(node);
        }
        !parameter
    });
    let mut bindings = Vec::new();
    for parameter in found {
        for name in parameter_targets(parameter) {
            bindings.push((name, parameter));
        }
    }
    bindings
}

fn alias_target<'tree>(node: Node<'tree>) -> Option<Node<'tree>> {
    let alias = node.child_by_field_name("alias").or_else(|| {
        named_children(node)
            .into_iter()
            .find(|child| child.kind() == "as_pattern")
    })?;
    if alias.kind() == "identifier" {
        return Some(alias);
    }
    alias
        .child_by_field_name("alias")
        .or_else(|| named_children(alias).pop())
}

pub(super) fn writes<'tree>(
    node: Node<'tree>,
    children: &[Node<'tree>],
) -> Option<Vec<(Node<'tree>, BindingKind, Node<'tree>)>> {
    let field = |name| node.child_by_field_name(name);
    let mut writes = Vec::new();
    match node.kind() {
        "assignment" | "augmented_assignment" => {
            for target in targets(field("left").or_else(|| node.named_child(0))) {
                writes.push((target, BindingKind::Assign, node));
            }
        }
        "named_expression" => {
            for target in targets(field("name").or_else(|| node.named_child(0))) {
                writes.push((target, BindingKind::Assign, node));
            }
        }
        "for_statement" | "for_in_clause" => {
            let left = field("left")
                .or_else(|| field("target"))
                .or_else(|| node.named_child(0));
            for target in targets(left) {
                writes.push((target, BindingKind::Loop, node));
            }
        }
        "with_item" | "except_clause" => {
            for name in targets(alias_target(node)) {
                writes.push((name, BindingKind::Assign, node));
            }
        }
        "delete_statement" => {
            for &child in children {
                for target in targets(Some(child)) {
                    writes.push((target, BindingKind::Del, node));
                }
            }
        }
        _ => return None,
    }
    Some(writes)
}

pub(super) fn declaration_names<'tree>(children: &[Node<'tree>]) -> Vec<Node<'tree>> {
    children
        .iter()
        .copied()
        .filter(|child| child.kind() == "identifier")
        .collect()
}

pub(super) fn decode_binding<'tree>(
    source: &Source,
    scope_node: Node<'tree>,
    node: Node<'tree>,
    kind: BindingKind,
    conditional_node: Node<'tree>,
    order: Option<i64>,
) -> Binding {
    // A definition entity is anchored at the declaration node, not the name.
    let anchor = if matches!(kind, BindingKind::Def | BindingKind::Class) {
        conditional_node
    } else {
        node
    };
    let (line, column, ..) = super::super::extract_imports::site_key(anchor);
    Binding {
        conditional: is_conditional(conditional_node, scope_node),
        kind,
        name: source.text(node),
        order: order.unwrap_or_else(|| order_in_scope(node, scope_node)),
        line,
        column,
    }
}

pub(super) fn write_scope(
    scopes: &Scopes,
    scope: usize,
    name: &str,
    mut parent: impl FnMut(usize) -> Option<usize>,
) -> Option<usize> {
    if scopes[scope].globals.contains(name) {
        Some(0)
    } else if scopes[scope].nonlocals.contains(name) {
        let mut owner = parent(scope);
        while let Some(current) = owner {
            if scopes[current].kind.is_function() {
                break;
            }
            owner = parent(current);
        }
        owner
    } else {
        Some(scope)
    }
}

pub(super) fn named_expression_scope(
    scopes: &Scopes,
    current: usize,
    mut parent: impl FnMut(usize) -> Option<usize>,
) -> usize {
    let mut destination = current;
    while scopes[destination].kind == ScopeKind::Comprehension
        || scopes[destination].kind == ScopeKind::Class
    {
        let Some(parent) = parent(destination) else {
            break;
        };
        destination = parent;
    }
    destination
}
