use tree_sitter::Node;

use super::attributes::{Doc, attribute_content, doc_info, is_doc_node};
use super::facts::{FactsBuilder, Item, identity, set};
use super::signatures::{normalize_fragment, visibility_from, visibility_of};
use super::syntax::{Span, Src, field_text, is_positive_cfg_test, named_children};

// ---- items and members

/// A member entry with the attributes, docs and visibility written before it.
struct Entry<'t> {
    node: Node<'t>,
    doc: Doc,
    in_cfg_test: bool,
    visibility: Option<Node<'t>>,
}

fn member_entries<'t>(src: Src<'_>, body: Node<'t>, parent_cfg_test: bool) -> Vec<Entry<'t>> {
    let mut entries = Vec::new();
    let mut attributes = Vec::new();
    let mut docs = Vec::new();
    let mut visibility = None;
    for child in named_children(body) {
        match child.kind() {
            "attribute_item" => attributes.push(child),
            "line_comment" | "block_comment" => {
                if is_doc_node(child, "outer_doc_comment_marker") {
                    docs.push(child);
                }
            }
            "visibility_modifier" if body.kind() == "ordered_field_declaration_list" => {
                visibility = Some(child);
            }
            _ => {
                let in_cfg_test = parent_cfg_test
                    || attributes
                        .iter()
                        .any(|&a| is_positive_cfg_test(attribute_content(src, a)));
                let mut written = std::mem::take(&mut attributes);
                written.append(&mut docs);
                entries.push(Entry {
                    node: child,
                    doc: doc_info(src, &written, false),
                    in_cfg_test,
                    visibility: visibility.take(),
                });
            }
        }
    }
    entries
}

fn member(parent: &Item, name: &str, span: Span, subkind: &'static str, entry: &Entry<'_>) -> Item {
    let qualified = format!("{}.{name}", parent.qualified_name);
    let mut attrs = entry.doc.attrs();
    set(&mut attrs, "memberKind", subkind);
    Item {
        name: name.to_string(),
        identity: identity(&qualified, span),
        qualified_name: qualified,
        parent_identity: Some(parent.identity.clone()),
        parent_qualified_name: Some(parent.qualified_name.clone()),
        span,
        subkind,
        in_cfg_test: entry.in_cfg_test,
        attrs,
    }
}

pub(super) fn struct_fields(src: Src<'_>, body: Node<'_>, parent: &Item, facts: &mut FactsBuilder) {
    let mut tuple_index = 0;
    for entry in member_entries(src, body, parent.in_cfg_test) {
        let child = entry.node;
        if body.kind() == "field_declaration_list" && child.kind() == "field_declaration" {
            let Some(name) = field_text(src, child, "name") else {
                continue;
            };
            let mut field = member(parent, name, src.span(child), "field", &entry);
            set(&mut field.attrs, "visibility", visibility_of(src, child));
            if let Some(ty) = child.child_by_field_name("type") {
                set(
                    &mut field.attrs,
                    "typeText",
                    normalize_fragment(src.text(ty)),
                );
            }
            facts.push_member(field);
        } else if body.kind() == "ordered_field_declaration_list" {
            let name = tuple_index.to_string();
            tuple_index += 1;
            let span = src.span_from(entry.visibility.unwrap_or(child), child);
            let mut field = member(parent, &name, span, "field", &entry);
            set(
                &mut field.attrs,
                "visibility",
                visibility_from(src, entry.visibility),
            );
            set(
                &mut field.attrs,
                "typeText",
                normalize_fragment(src.text(child)),
            );
            facts.push_member(field);
        }
    }
}

pub(super) fn enum_variants(src: Src<'_>, body: Node<'_>, parent: &Item, facts: &mut FactsBuilder) {
    for entry in member_entries(src, body, parent.in_cfg_test) {
        let child = entry.node;
        if child.kind() != "enum_variant" {
            continue;
        }
        let Some(name) = field_text(src, child, "name") else {
            continue;
        };
        let mut variant = member(parent, name, src.span(child), "variant", &entry);
        let fields = child.child_by_field_name("body");
        let shape = match fields {
            None => "unit",
            Some(body) if body.kind() == "ordered_field_declaration_list" => "tuple",
            Some(_) => "struct",
        };
        set(&mut variant.attrs, "variantKind", shape);
        if let Some(value) = child.child_by_field_name("value") {
            set(
                &mut variant.attrs,
                "discriminant",
                normalize_fragment(src.text(value)),
            );
        }
        let at = facts.member_count();
        if let Some(fields) = fields.filter(|body| body.kind() == "field_declaration_list") {
            struct_fields(src, fields, &variant, facts);
        }
        // The variant is listed before its fields.
        facts.insert_member(at, variant);
    }
}
