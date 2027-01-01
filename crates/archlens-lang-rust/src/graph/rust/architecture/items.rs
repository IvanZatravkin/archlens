use std::collections::HashMap;

use archlens_types::is_js_space;
use tree_sitter::Node;

use super::attributes::{Doc, attribute_content, doc_info, is_doc_node};
use super::signatures::collapse_space;
use super::syntax::{Src, children, is_positive_cfg_test, named_children};

pub(super) struct ItemInfo<'t> {
    cfg_test: bool,
    doc: Doc,
    outer: Vec<Node<'t>>,
}

pub(super) struct Children<'t> {
    inner: Vec<Node<'t>>,
    items: HashMap<usize, ItemInfo<'t>>,
}

impl<'t> Children<'t> {
    pub(super) fn inner(&self) -> &[Node<'t>] {
        &self.inner
    }
    pub(super) fn item(&self, id: usize) -> Option<&ItemInfo<'t>> {
        self.items.get(&id)
    }
}

impl<'t> ItemInfo<'t> {
    pub(super) fn cfg_test(&self) -> bool {
        self.cfg_test
    }
    pub(super) fn doc(&self) -> Doc {
        self.doc
    }
    pub(super) fn outer(&self) -> &[Node<'t>] {
        &self.outer
    }
}

pub(super) fn item_info<'t>(src: Src<'_>, parent: Node<'t>) -> Children<'t> {
    let mut children = Children {
        inner: Vec::new(),
        items: HashMap::new(),
    };
    let mut inherited = false;
    let mut pending: Vec<Node<'t>> = Vec::new();
    let mut docs = Vec::new();
    let positive = |a: &Node<'_>| is_positive_cfg_test(attribute_content(src, *a));
    for node in named_children(parent) {
        match node.kind() {
            "inner_attribute_item" => {
                children.inner.push(node);
                inherited |= positive(&node);
            }
            "attribute_item" => pending.push(node),
            "line_comment" | "block_comment" => {
                if is_doc_node(node, "outer_doc_comment_marker") {
                    docs.push(node);
                }
            }
            _ => {
                let cfg_test = inherited || pending.iter().any(positive);
                let outer = std::mem::take(&mut pending);
                let mut written = outer.clone();
                written.append(&mut docs);
                children.items.insert(
                    node.id(),
                    ItemInfo {
                        cfg_test,
                        doc: doc_info(src, &written, false),
                        outer,
                    },
                );
            }
        }
    }
    children
}

pub(super) fn impl_header(src: Src<'_>, node: Node<'_>) -> Option<String> {
    let text = src.text(node);
    let head = text.find('{').map_or(text, |brace| &text[..brace]);
    let head = head.trim_start_matches(is_js_space);
    let head = collapse_space(head.strip_prefix("impl").unwrap_or(head));
    (!head.is_empty()).then_some(head)
}

fn has_unsafe_token(node: Node<'_>) -> bool {
    children(node)
        .into_iter()
        .any(|child| child.kind() == "unsafe" || has_unsafe_token(child))
}

pub(super) fn is_unsafe(node: Node<'_>) -> bool {
    if matches!(node.kind(), "unsafe_block" | "impl_item" | "trait_item") {
        return children(node).iter().any(|child| child.kind() == "unsafe");
    }
    named_children(node)
        .into_iter()
        .find(|child| {
            matches!(
                child.kind(),
                "function_modifiers" | "impl_modifiers" | "trait_modifiers"
            )
        })
        .is_some_and(has_unsafe_token)
}
