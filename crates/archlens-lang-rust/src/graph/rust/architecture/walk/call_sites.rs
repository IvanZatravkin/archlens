use serde_json::json;
use tree_sitter::Node;

use super::super::attributes::Doc;
use super::super::expressions::{callee_name, expression_macro, receiver_name};
use super::super::facts::{Site, map};
use super::super::scope::{Frame, Owner};
use super::super::syntax::{Src, is_comment, named_children, named_parts};

/// Where a node sits: what the walk knows from above it.
#[derive(Clone, Copy, Default)]
pub(super) struct Place<'t, 'o> {
    pub(super) outer: &'o [Node<'t>],
    pub(super) doc: Doc,
    pub(super) parent: Option<Node<'t>>,
    pub(super) grandparent: Option<Node<'t>>,
    /// The attribute above an expression statement.
    pub(super) site_anchor: Option<Node<'t>>,
    pub(super) in_type: bool,
}

pub(super) fn decode(
    src: Src<'_>,
    node: Node<'_>,
    place: Place<'_, '_>,
    current: &Frame,
    at: &Owner,
) -> Option<Site> {
    let kind = node.kind();
    let is_macro =
        kind == "macro_invocation" && expression_macro(node, place.parent, place.grandparent);
    if !(kind == "call_expression" || kind == "method_call_expression" || is_macro) {
        return None;
    }
    let written = (kind == "call_expression")
        .then(|| node.child_by_field_name("function"))
        .flatten();
    let generic = match written {
        Some(written) if written.kind() == "generic_function" => {
            named_children(written).first().copied()
        }
        other => other,
    };
    let method = kind == "method_call_expression"
        || (generic.is_some_and(|callee| callee.kind() == "field_expression")
            && written.is_some_and(|w| w.kind() != "parenthesized_expression"));
    let field: Vec<Node<'_>> = generic
        .filter(|_| method)
        .map(named_parts)
        .unwrap_or_default();
    let (call_kind, text, start) = if is_macro {
        let path = named_children(node)
            .into_iter()
            .find(|child| !is_comment(*child) && child.kind() != "token_tree");
        let name = path.map_or_else(|| "<expr>".to_string(), |path| callee_name(src, path));
        ("macro", format!("{name}!"), node)
    } else {
        let start = place
            .site_anchor
            .or_else(|| place.outer.first().copied())
            .unwrap_or(node);
        if method {
            let operand = field
                .last()
                .copied()
                .or_else(|| node.child_by_field_name("method"));
            let receiver = node
                .child_by_field_name("receiver")
                .or_else(|| field.first().copied())
                .and_then(|receiver| receiver_name(src, receiver))
                .unwrap_or_default();
            let name = operand.map_or("<method>", |operand| src.text(operand));
            ("method", format!("{receiver}.{name}"), start)
        } else {
            let text = written.map_or_else(|| "<expr>".to_string(), |w| callee_name(src, w));
            ("function", text, start)
        }
    };
    let mut site = at.site("call", src.span_from(start, node), current.in_cfg_test());
    site.attrs = map(json!({
        "callKind": call_kind,
        "inLoop": current.in_loop(),
        "enclosingFunction": current.function_name().unwrap_or("<module>"),
    }));
    site.text = Some(text);
    Some(site)
}
