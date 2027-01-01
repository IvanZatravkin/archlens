use tree_sitter::Node;

use super::super::syntax::{Src, children, field_text, named_children};

pub(super) struct Leaf<'t> {
    pub(super) alias: Option<String>,
    pub(super) is_wildcard: bool,
    pub(super) segments: Vec<String>,
    pub(super) span_node: Node<'t>,
}

pub(super) fn expand_use_tree<'t>(
    src: Src<'_>,
    node: Node<'t>,
    prefix: &[String],
) -> Vec<Leaf<'t>> {
    let extend = |base: &[String], name: &str| {
        let mut segments = base.to_vec();
        segments.push(name.to_string());
        segments
    };
    let leaf = |segments, span_node, is_wildcard| Leaf {
        alias: None,
        is_wildcard,
        segments,
        span_node,
    };
    match node.kind() {
        "identifier" | "crate" | "self" | "super" => {
            vec![leaf(extend(prefix, src.text(node)), node, false)]
        }
        "scoped_identifier" => {
            let Some(name) = node.child_by_field_name("name") else {
                return Vec::new();
            };
            match node.child_by_field_name("path") {
                None => {
                    let rooted = extend(prefix, "::");
                    vec![leaf(extend(&rooted, src.text(name)), name, false)]
                }
                Some(path) => expand_use_tree(src, path, prefix)
                    .into_iter()
                    .map(|base| leaf(extend(&base.segments, src.text(name)), name, false))
                    .collect(),
            }
        }
        "use_as_clause" => {
            let alias = field_text(src, node, "alias").filter(|alias| !alias.is_empty());
            let Some(path) = node.child_by_field_name("path") else {
                return Vec::new();
            };
            let mut leaves = expand_use_tree(src, path, prefix);
            if let Some(alias) = alias {
                for leaf in &mut leaves {
                    leaf.alias = Some(alias.to_string());
                }
            }
            leaves
        }
        "use_wildcard" => {
            let star = children(node)
                .into_iter()
                .rev()
                .find(|child| src.text(*child) == "*")
                .unwrap_or(node);
            match named_children(node).first() {
                None => vec![leaf(extend(prefix, "*"), star, true)],
                Some(child) => expand_use_tree(src, *child, prefix)
                    .into_iter()
                    .map(|base| leaf(extend(&base.segments, "*"), star, true))
                    .collect(),
            }
        }
        "scoped_use_list" => {
            let Some(list) = node.child_by_field_name("list") else {
                return Vec::new();
            };
            let bases = match node.child_by_field_name("path") {
                None => vec![prefix.to_vec()],
                Some(path) => expand_use_tree(src, path, prefix)
                    .into_iter()
                    .map(|base| base.segments)
                    .collect(),
            };
            bases
                .iter()
                .flat_map(|base| expand_use_tree(src, list, base))
                .collect()
        }
        "use_list" => named_children(node)
            .into_iter()
            .flat_map(|child| expand_use_tree(src, child, prefix))
            .collect(),
        _ => Vec::new(),
    }
}

pub(super) fn format_use_path(segments: &[String]) -> String {
    match segments.split_first() {
        Some((first, rest)) if first == "::" => format!("::{}", rest.join("::")),
        _ => segments.join("::"),
    }
}
