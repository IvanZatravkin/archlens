use std::collections::HashSet;

use serde_json::json;
use tree_sitter::Node;

use super::expressions::callee_name;
use super::facts::{FactsBuilder, map, set};
use super::scope::Frame;
use super::signatures::normalize_fragment;
use super::syntax::{Src, field_text, named_children, named_parts};

pub(super) fn type_params(src: Src<'_>, node: Node<'_>, params: &mut HashSet<String>) {
    let mut lists: Vec<Node<'_>> = node
        .child_by_field_name("type_parameters")
        .into_iter()
        .collect();
    lists.extend(
        named_children(node)
            .into_iter()
            .filter(|child| child.kind() == "for_lifetimes"),
    );
    for child in lists.into_iter().flat_map(named_children) {
        if child.kind() != "type_parameter" {
            continue;
        }
        let name = field_text(src, child, "name").or_else(|| {
            named_children(child)
                .into_iter()
                .find(|part| part.kind() == "type_identifier")
                .map(|part| src.text(part))
        });
        params.extend(name.map(str::to_string));
    }
}

pub(super) struct TypeSites<'a, 'f> {
    src: Src<'a>,
    frame: &'f Frame,
    facts: &'f mut FactsBuilder,
}

impl<'a, 'f> TypeSites<'a, 'f> {
    pub(super) fn new(src: Src<'a>, frame: &'f Frame, facts: &'f mut FactsBuilder) -> Self {
        Self { src, frame, facts }
    }

    fn emit(&mut self, node: Node<'_>, text: String, is_parameter: bool, context: &str) {
        let written = normalize_fragment(self.src.text(node));
        let span = self.src.span(node);
        let mut site = self
            .frame
            .owner()
            .site("type-reference", span, self.frame.in_cfg_test());
        site.attrs = map(json!({
            "enclosingFunction": self.frame.function_name().unwrap_or("<module>"),
            "typeContext": context,
            "isTypeParameter": is_parameter,
            "resolved": false,
        }));
        if written != text {
            set(&mut site.attrs, "writtenType", written);
        }
        site.text = Some(text);
        self.facts.push_site(site);
    }

    fn path_segments(&mut self, path: Option<Node<'_>>, context: &str) {
        let Some(path) = path else {
            return;
        };
        match path.kind() {
            "bracketed_type" | "generic_type" | "generic_type_with_turbofish" => {
                self.visit(Some(path), context);
            }
            "scoped_type_identifier" | "scoped_identifier" => {
                self.path_segments(path.child_by_field_name("path"), context);
            }
            _ => {}
        }
    }

    fn field(&mut self, node: Node<'_>, field: &str, context: &str) {
        self.visit(node.child_by_field_name(field), context);
    }

    fn visit(&mut self, node: Option<Node<'_>>, context: &str) {
        let Some(node) = node else {
            return;
        };
        let src = self.src;
        match node.kind() {
            "type_identifier" | "identifier" => {
                let text = src.text(node);
                let is_parameter = node.kind() == "type_identifier"
                    && text != "Self"
                    && self.frame.has_type_param(text);
                self.emit(node, text.to_string(), is_parameter, context);
            }
            "scoped_type_identifier" | "scoped_identifier" => {
                self.emit(node, callee_name(src, node), false, context);
                self.path_segments(node.child_by_field_name("path"), context);
            }
            "generic_type" | "generic_type_with_turbofish" => {
                self.emit(node, callee_name(src, node), false, context);
                if let Some(base) = node.child_by_field_name("type")
                    && matches!(base.kind(), "scoped_type_identifier" | "scoped_identifier")
                {
                    self.path_segments(base.child_by_field_name("path"), context);
                }
                self.field(node, "type_arguments", context);
            }
            "bracketed_type" => {
                for child in named_parts(node) {
                    if child.kind() == "qualified_type" {
                        self.field(child, "type", context);
                        self.field(child, "alias", context);
                    } else {
                        self.visit(Some(child), context);
                    }
                }
            }
            "qualified_type" => {
                self.field(node, "type", context);
                self.field(node, "alias", context);
            }
            "array_type" => self.field(node, "element", context),
            "reference_type" | "pointer_type" | "higher_ranked_trait_bound" | "type_binding" => {
                self.field(node, "type", context);
            }
            "abstract_type" | "dynamic_type" => self.field(node, "trait", context),
            "function_type" => {
                self.field(node, "trait", context);
                if let Some(parameters) = node.child_by_field_name("parameters") {
                    for child in named_parts(parameters) {
                        if child.kind() == "parameter" {
                            self.field(child, "type", context);
                        } else {
                            self.visit(Some(child), context);
                        }
                    }
                }
                self.field(node, "return_type", context);
            }
            "tuple_type"
            | "parenthesized_type"
            | "bounded_type"
            | "trait_bounds"
            | "type_arguments"
            | "removed_trait_bound" => {
                for child in named_parts(node) {
                    self.visit(Some(child), context);
                }
            }
            _ => {}
        }
    }

    fn bounds_and_where(&mut self, node: Node<'_>) {
        if let Some(parameters) = node.child_by_field_name("type_parameters") {
            for child in named_parts(parameters) {
                match child.kind() {
                    "type_parameter" => {
                        self.field(child, "bounds", "bound");
                        self.field(child, "default_type", "bound");
                    }
                    "const_parameter" => self.field(child, "type", "bound"),
                    _ => {}
                }
            }
        }
        let clause = named_children(node)
            .into_iter()
            .find(|child| child.kind() == "where_clause");
        for predicate in clause.into_iter().flat_map(named_parts) {
            if predicate.kind() == "where_predicate" {
                self.field(predicate, "left", "bound");
                self.field(predicate, "bounds", "bound");
            }
        }
    }

    /// The type paths a node outside any type subtree introduces.
    pub(super) fn host(&mut self, node: Node<'_>) {
        match node.kind() {
            "function_item" | "function_signature_item" => {
                self.bounds_and_where(node);
                self.field(node, "return_type", "signature");
            }
            "closure_expression" => self.field(node, "return_type", "signature"),
            "parameter" => self.field(node, "type", "signature"),
            "field_declaration" => self.field(node, "type", "field"),
            "ordered_field_declaration_list" => {
                for child in named_parts(node) {
                    if !matches!(child.kind(), "attribute_item" | "visibility_modifier") {
                        self.visit(Some(child), "field");
                    }
                }
            }
            "struct_item" | "union_item" | "enum_item" => self.bounds_and_where(node),
            "type_item" => {
                self.bounds_and_where(node);
                self.field(node, "type", "alias");
            }
            "const_item" => self.field(node, "type", "const"),
            "static_item" => self.field(node, "type", "static"),
            "let_declaration" => self.field(node, "type", "local"),
            "type_cast_expression" => self.field(node, "type", "cast"),
            "impl_item" => {
                self.bounds_and_where(node);
                self.field(node, "trait", "impl");
                self.field(node, "type", "impl");
            }
            "trait_item" => {
                self.bounds_and_where(node);
                self.field(node, "bounds", "trait");
            }
            "associated_type" => {
                self.bounds_and_where(node);
                self.field(node, "bounds", "bound");
            }
            "generic_function" => self.field(node, "type_arguments", "turbofish"),
            "scoped_identifier" => {
                if let Some(path) = node.child_by_field_name("path")
                    && matches!(path.kind(), "generic_type" | "generic_type_with_turbofish")
                {
                    self.visit(Some(path), "turbofish");
                }
            }
            "struct_expression" => self.field(node, "name", "struct-expr"),
            "struct_pattern" | "tuple_struct_pattern" => self.field(node, "type", "pattern"),
            _ => {}
        }
    }
}
