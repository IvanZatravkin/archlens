use std::collections::HashSet;

use serde_json::Map;
use tree_sitter::Node;

mod call_sites;
mod declarations;

use super::attributes::{Doc, attribute_content, attribute_node, parse_attributes, rust_string};
use super::expressions::same_node;
use super::facts::{ALL_FAMILIES, Facts, FactsBuilder, Item, set};
use super::initializers::{Initializers, classify};
use super::items::{Children, ItemInfo, is_unsafe, item_info};
use super::members::{enum_variants, struct_fields};
use super::metrics::module_metrics;
use super::scope::{Frame, Owner, child_in_type_subtree, same_field};
use super::signatures::normalize_fragment;
use super::syntax::{Src, field_text, is_positive_cfg_test, named_children};
use super::types::{TypeSites, type_params};
use crate::rust::syntax::attr_path;

use self::call_sites::Place;

struct Walk<'a> {
    src: Src<'a>,
    facts: FactsBuilder,
}

impl Walk<'_> {
    fn enter_mod(
        &mut self,
        node: Node<'_>,
        name: Option<&str>,
        frame: &Frame,
        current: &mut Frame,
        doc: Doc,
    ) -> Owner {
        let Some(declarations::ModuleCandidate {
            scope,
            declared_frame,
            has_body,
            declaration,
        }) = declarations::module_candidate(self.src, node, name, frame, current, doc)
        else {
            return frame.owner().clone();
        };
        if !has_body {
            self.facts.push_declaration(declaration);
            return frame.owner().clone();
        }
        let owner = Owner::from_declaration(&declaration);
        self.facts.push_declaration(declaration);
        *current = declared_frame.with_scope_path(scope);
        owner
    }

    /// Records the node's declaration and returns the frame its own contents see.
    fn enter(&mut self, node: Node<'_>, frame: &Frame, current: &mut Frame, doc: Doc) -> Owner {
        let src = self.src;
        let name = field_text(src, node, "name");
        match node.kind() {
            "mod_item" => self.enter_mod(node, name, frame, current, doc),
            "function_item" | "function_signature_item" => {
                let Some(declarations::FunctionCandidate {
                    name,
                    scope,
                    written,
                    mut declaration,
                }) = declarations::function_candidate(src, node, name, frame, current, doc)
                else {
                    return frame.owner().clone();
                };
                if let Some(written) = written {
                    set(&mut declaration.item.attrs, "signature", written);
                }
                let owner = Owner::from_declaration(&declaration);
                self.facts.push_declaration(declaration);
                *current = current
                    .with_function_name(&name)
                    .with_in_loop(false)
                    .with_owner(owner.clone())
                    .with_scope_path(scope);
                owner
            }
            "impl_item" | "trait_item" => {
                let Some(declarations::ImplCandidate {
                    is_impl,
                    scope,
                    declaration,
                }) = declarations::impl_candidate(src, node, name, frame, current, doc)
                else {
                    return frame.owner().clone();
                };
                let owner = Owner::from_declaration(&declaration);
                self.facts.push_declaration(declaration);
                *current = current
                    .with_impl(is_impl, true)
                    .with_owner(owner.clone())
                    .with_scope_path(scope);
                owner
            }
            _ => match self.item_declaration(node, current, doc) {
                Some((owner, scope)) => {
                    *current = current.with_owner(owner.clone()).with_scope_path(scope);
                    owner
                }
                None => frame.owner().clone(),
            },
        }
    }

    /// Const, static, enum, struct, union and type items with their members and initializers.
    fn item_declaration(
        &mut self,
        node: Node<'_>,
        frame: &Frame,
        doc: Doc,
    ) -> Option<(Owner, Vec<String>)> {
        let src = self.src;
        let (kind, subkind) = declarations::item_kind(node.kind())?;
        let constant = matches!(kind, "const" | "static");
        if constant && node.has_error() {
            self.facts.limit(
                format!(
                    "Recovered Rust {kind} in {} may omit initializer facts.",
                    src.file
                ),
                &["declaration", "site:initializer", "rust:architecture"],
            );
        }
        let candidate = declarations::item_candidate(src, node, frame, doc, kind, subkind)?;
        let declarations::ItemCandidate {
            kind,
            scope,
            details,
        } = candidate;
        let value = node.child_by_field_name("value").filter(|_| constant);
        let init = value.map(|value| classify(src, value));
        let mut declaration = declarations::declaration(src, node, frame.owner(), frame, details);
        let subkind = declaration.item.subkind;
        if constant {
            let attrs = &mut declaration.item.attrs;
            set(attrs, "itemKind", kind);
            set(attrs, "hasInitializer", value.is_some());
            if let Some(init) = &init {
                init.write(attrs);
            }
            if let Some(ty) = node.child_by_field_name("type") {
                set(attrs, "typeText", normalize_fragment(src.text(ty)));
            }
        }
        let owner = Owner::from_declaration(&declaration);
        let in_cfg_test = declaration.item.in_cfg_test;
        let item = Item {
            name: String::new(),
            qualified_name: declaration.item.qualified_name.clone(),
            identity: declaration.item.identity.clone(),
            parent_identity: None,
            parent_qualified_name: None,
            span: declaration.item.span,
            subkind,
            in_cfg_test,
            attrs: Map::new(),
        };
        self.facts.push_declaration(declaration);
        if let Some(container) = init.and_then(|init| init.container()) {
            Initializers::new(src, frame, owner.clone(), in_cfg_test, &mut self.facts)
                .tree(container, None);
        }
        if let Some(body) = node.child_by_field_name("body") {
            match kind {
                "struct" | "union" => struct_fields(src, body, &item, &mut self.facts),
                "enum" => enum_variants(src, body, &item, &mut self.facts),
                _ => {}
            }
        }
        Some((owner, scope))
    }

    fn ignored_test(&mut self, node: Node<'_>, outer: &[Node<'_>], in_cfg_test: bool, at: &Owner) {
        let src = self.src;
        let path = |a: &Node<'_>| attr_path(attribute_content(src, *a));
        let Some(&ignored) = outer.iter().find(|a| path(a) == "ignore") else {
            return;
        };
        let is_test = |a: &Node<'_>| {
            let path = path(a);
            path == "test" || path.ends_with("::test")
        };
        if !(in_cfg_test || outer.iter().any(is_test)) {
            return;
        }
        let Some(name) = field_text(src, node, "name") else {
            return;
        };
        let value = attribute_node(ignored)
            .and_then(|a| field_text(src, a, "value"))
            .and_then(rust_string);
        let mut site = at.site("ignored-test", src.span(ignored), in_cfg_test);
        set(&mut site.attrs, "functionName", name);
        match &value {
            Some(value) => set(&mut site.attrs, "reason", value.as_str()),
            None if attribute_content(src, ignored).contains('=') => self.facts.limit(
                format!("Unsupported ignored-test reason in {}.", src.file),
                &["site:ignored-test"],
            ),
            None => {}
        }
        self.facts.push_site(site);
    }

    fn visit(&mut self, node: Node<'_>, frame: &Frame, place: Place<'_, '_>, is_root: bool) {
        if matches!(
            node.kind(),
            "attribute_item"
                | "inner_attribute_item"
                | "line_comment"
                | "block_comment"
                | "token_tree"
        ) {
            return;
        }
        let src = self.src;
        let info = item_info(src, node);
        let positive = |a: &Node<'_>| is_positive_cfg_test(attribute_content(src, *a));
        let inner_cfg_test = info.inner().iter().any(positive);
        parse_attributes(
            src,
            info.inner(),
            frame.owner(),
            frame.in_cfg_test() || inner_cfg_test,
            &mut self.facts,
        );
        let item_test = place.outer.iter().any(positive);
        let mut current =
            frame.with_in_cfg_test(frame.in_cfg_test() || item_test || inner_cfg_test);
        let resets = node.kind() == "mod_item"
            || (node.kind() == "function_item" && frame.function_name().is_some());
        let declares_params = matches!(
            node.kind(),
            "function_item"
                | "function_signature_item"
                | "struct_item"
                | "enum_item"
                | "union_item"
                | "type_item"
                | "impl_item"
                | "trait_item"
        );
        if resets || declares_params {
            let mut params = if resets {
                HashSet::new()
            } else {
                frame.copy_type_params()
            };
            if declares_params {
                type_params(src, node, &mut params);
            }
            current = current.with_type_params(params);
        }
        let at = self.enter(node, frame, &mut current, place.doc);
        let in_cfg_test = current.in_cfg_test();
        parse_attributes(src, place.outer, &at, in_cfg_test, &mut self.facts);
        if !place.in_type {
            TypeSites::new(src, &current, &mut self.facts).host(node);
        }
        if node.kind() == "function_item"
            && !frame.member_context()
            && frame.function_name().is_none()
        {
            self.ignored_test(node, place.outer, in_cfg_test, &at);
        }
        if is_unsafe(node) {
            let start = place
                .site_anchor
                .or_else(|| place.outer.first().copied())
                .unwrap_or(node);
            let span = src.span_from(start, node);
            let mut site = at.site("unsafe", span, in_cfg_test);
            let unsafe_kind = match node.kind() {
                "unsafe_block" => "block",
                "impl_item" => "impl",
                "trait_item" => "trait",
                _ => "fn",
            };
            set(&mut site.attrs, "unsafeKind", unsafe_kind);
            self.facts.push_site(site);
        }
        if let Some(site) = call_sites::decode(src, node, place, &current, &at) {
            self.facts.push_site(site);
        }
        if node.has_error() && !is_root {
            self.facts.limit(
                format!(
                    "Recovered Rust subtree in {} may omit {} facts.",
                    src.file,
                    node.kind()
                ),
                &ALL_FAMILIES,
            );
        }
        self.visit_children(node, &current, place, &at, &info);
    }

    fn visit_children(
        &mut self,
        node: Node<'_>,
        current: &Frame,
        place: Place<'_, '_>,
        at: &Owner,
        info: &Children<'_>,
    ) {
        let first = named_children(node).first().copied();
        for child in named_children(node) {
            if matches!(
                child.kind(),
                "attribute_item"
                    | "inner_attribute_item"
                    | "line_comment"
                    | "block_comment"
                    | "token_tree"
            ) {
                continue;
            }
            let in_loop = match node.kind() {
                "function_item" => false,
                "while_expression" | "loop_expression" => true,
                "for_expression" => same_field(node, "body", child) || current.in_loop(),
                _ => current.in_loop(),
            };
            let item = info.item(child.id());
            let inner = current
                .with_in_cfg_test(current.in_cfg_test() || item.is_some_and(ItemInfo::cfg_test))
                .with_in_loop(in_loop)
                .with_in_block(current.in_block() || node.kind() == "block");
            let inner = if node.kind() == "mod_item" {
                inner.with_impl(false, false).with_owner(at.clone())
            } else {
                inner
            };
            let anchored =
                node.kind() == "expression_statement" && same_node(child, first.unwrap_or(child));
            self.visit(
                child,
                &inner,
                Place {
                    outer: item.map_or(&[], ItemInfo::outer),
                    doc: item.map_or_else(Doc::default, ItemInfo::doc),
                    parent: Some(node),
                    grandparent: place.parent,
                    site_anchor: place.outer.first().copied().filter(|_| anchored),
                    in_type: child_in_type_subtree(node, child, place.in_type),
                },
                false,
            );
        }
    }
}

/// `collectRustArchitectureFacts` for one file.
pub(in crate::graph::rust) fn facts(src: Src<'_>, root: Node<'_>) -> Facts {
    let mut walk = Walk {
        src,
        facts: FactsBuilder::default(),
    };
    if root.has_error() {
        walk.facts.limit(
            format!(
                "Rust syntax recovery in {} may hide architectural facts.",
                src.file
            ),
            &ALL_FAMILIES,
        );
    }
    walk.facts.set_module_attrs(module_metrics(src, root));
    walk.visit(root, &Frame::default(), Place::default(), true);
    walk.facts.finish()
}
