use tree_sitter::Node;

use super::{node_text, pos_of};

pub(super) fn is_pub_vis(node: Node<'_>) -> bool {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .any(|c| c.kind() == "visibility_modifier")
}

pub(super) struct UseLeaf {
    pub(super) segments: Vec<String>,
    pub(super) alias: Option<String>,
    pub(super) is_wildcard: bool,
    pub(super) line: u32,
}

pub(super) fn expand_use_tree(node: Node<'_>, source: &str, prefix: &[String]) -> Vec<UseLeaf> {
    match node.kind() {
        "identifier" | "crate" | "self" | "super" => {
            let mut segs = Vec::with_capacity(prefix.len() + 1);
            segs.extend_from_slice(prefix);
            segs.push(node_text(node, source).to_string());
            vec![UseLeaf {
                segments: segs,
                alias: None,
                is_wildcard: false,
                line: pos_of(node).0,
            }]
        }
        "scoped_identifier" => {
            let Some(name_node) = node.child_by_field_name("name") else {
                return Vec::new();
            };
            let name = node_text(name_node, source);
            let line = pos_of(name_node).0;
            let Some(path_node) = node.child_by_field_name("path") else {
                let mut segs = Vec::with_capacity(prefix.len() + 2);
                segs.extend_from_slice(prefix);
                segs.push("::".to_string());
                segs.push(name.to_string());
                return vec![UseLeaf {
                    segments: segs,
                    alias: None,
                    is_wildcard: false,
                    line,
                }];
            };
            expand_use_tree(path_node, source, prefix)
                .into_iter()
                .map(|mut base| {
                    base.segments.push(name.to_string());
                    base.is_wildcard = false;
                    base.line = line;
                    base
                })
                .collect()
        }
        "use_as_clause" => {
            let Some(path_node) = node.child_by_field_name("path") else {
                return Vec::new();
            };
            let alias = node
                .child_by_field_name("alias")
                .map(|n| node_text(n, source).to_string());
            expand_use_tree(path_node, source, prefix)
                .into_iter()
                .map(|mut leaf| {
                    if let Some(ref a) = alias
                        && !a.is_empty()
                    {
                        leaf.alias = Some(a.clone());
                    }
                    leaf
                })
                .collect()
        }
        "use_wildcard" => {
            let mut cursor = node.walk();
            let star_node = node
                .children(&mut cursor)
                .filter(|c| node_text(*c, source) == "*")
                .last()
                .unwrap_or(node);
            let star_line = pos_of(star_node).0;
            match node.named_child(0) {
                None => {
                    let mut segs = Vec::with_capacity(prefix.len() + 1);
                    segs.extend_from_slice(prefix);
                    segs.push("*".to_string());
                    vec![UseLeaf {
                        segments: segs,
                        alias: None,
                        is_wildcard: true,
                        line: star_line,
                    }]
                }
                Some(child) => expand_use_tree(child, source, prefix)
                    .into_iter()
                    .map(|mut base| {
                        base.segments.push("*".to_string());
                        base.is_wildcard = true;
                        base.line = star_line;
                        base
                    })
                    .collect(),
            }
        }
        "scoped_use_list" => {
            let Some(list_node) = node.child_by_field_name("list") else {
                return Vec::new();
            };
            let bases = match node.child_by_field_name("path") {
                None => vec![prefix.to_vec()],
                Some(path_node) => expand_use_tree(path_node, source, prefix)
                    .into_iter()
                    .map(|b| b.segments)
                    .collect(),
            };
            let mut out = Vec::new();
            for base in bases {
                out.extend(expand_use_tree(list_node, source, &base));
            }
            out
        }
        "use_list" => {
            let mut out = Vec::new();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                out.extend(expand_use_tree(child, source, prefix));
            }
            out
        }
        _ => Vec::new(),
    }
}

pub(super) fn format_use_path(segments: &[String]) -> String {
    if segments.first().map(|s| s.as_str()) == Some("::") {
        format!("::{}", segments[1..].join("::"))
    } else {
        segments.join("::")
    }
}
