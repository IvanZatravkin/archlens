use std::collections::HashSet;
use std::rc::Rc;

use std::sync::Arc;

use serde_json::Map;
use tree_sitter::Node;

use super::expressions::same_node;
use super::facts::{Declaration, Site};
use super::syntax::Span;

#[derive(Clone, Default)]
pub(super) struct Owner {
    qualified: Option<Arc<str>>,
    identity: Option<Arc<str>>,
}

impl Owner {
    pub(super) fn from_declaration(declaration: &Declaration) -> Self {
        Self {
            qualified: Some(declaration.item.qualified_name.as_str().into()),
            identity: Some(declaration.item.identity.as_str().into()),
        }
    }

    pub(super) fn qualified(&self) -> Option<&str> {
        self.qualified.as_deref()
    }

    pub(super) fn identity(&self) -> Option<&str> {
        self.identity.as_deref()
    }

    pub(super) fn site(&self, kind: &'static str, span: Span, in_cfg_test: bool) -> Site {
        Site {
            kind,
            span,
            text: None,
            in_cfg_test,
            attrs: Map::new(),
            owner_identity: self.identity.clone(),
            parent_site: None,
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Frame {
    in_cfg_test: bool,
    in_loop: bool,
    in_impl: bool,
    in_block: bool,
    member_context: bool,
    module_path: Rc<Vec<String>>,
    module_path_unknown: bool,
    scope_path: Rc<Vec<String>>,
    owner: Owner,
    function_name: Option<Rc<str>>,
    type_params: Rc<HashSet<String>>,
}

impl Frame {
    pub(super) fn scoped(&self, name: &str) -> Vec<String> {
        let mut path = self.scope_path.to_vec();
        path.push(name.to_string());
        path
    }

    pub(super) fn in_cfg_test(&self) -> bool {
        self.in_cfg_test
    }
    pub(super) fn in_loop(&self) -> bool {
        self.in_loop
    }
    pub(super) fn in_impl(&self) -> bool {
        self.in_impl
    }
    pub(super) fn in_block(&self) -> bool {
        self.in_block
    }
    pub(super) fn member_context(&self) -> bool {
        self.member_context
    }
    pub(super) fn module_path(&self) -> &[String] {
        &self.module_path
    }
    pub(super) fn module_path_unknown(&self) -> bool {
        self.module_path_unknown
    }
    pub(super) fn owner(&self) -> &Owner {
        &self.owner
    }
    pub(super) fn function_name(&self) -> Option<&str> {
        self.function_name.as_deref()
    }
    pub(super) fn has_type_param(&self, name: &str) -> bool {
        self.type_params.contains(name)
    }
    pub(super) fn copy_type_params(&self) -> HashSet<String> {
        (*self.type_params).clone()
    }

    pub(super) fn with_in_cfg_test(&self, value: bool) -> Self {
        let mut next = self.clone();
        next.in_cfg_test = value;
        next
    }

    pub(super) fn with_in_loop(&self, value: bool) -> Self {
        let mut next = self.clone();
        next.in_loop = value;
        next
    }

    pub(super) fn with_in_block(&self, value: bool) -> Self {
        let mut next = self.clone();
        next.in_block = value;
        next
    }

    pub(super) fn with_module_path(&self, path: Vec<String>, unknown: bool) -> Self {
        let mut next = self.clone();
        next.module_path = Rc::new(path);
        next.module_path_unknown = unknown;
        next
    }

    pub(super) fn with_scope_path(&self, path: Vec<String>) -> Self {
        let mut next = self.clone();
        next.scope_path = Rc::new(path);
        next
    }

    pub(super) fn with_owner(&self, owner: Owner) -> Self {
        let mut next = self.clone();
        next.owner = owner;
        next
    }

    pub(super) fn with_function_name(&self, name: &str) -> Self {
        let mut next = self.clone();
        next.function_name = Some(name.into());
        next
    }

    pub(super) fn with_impl(&self, in_impl: bool, member_context: bool) -> Self {
        let mut next = self.clone();
        next.in_impl = in_impl;
        next.member_context = member_context;
        next
    }

    pub(super) fn with_type_params(&self, params: HashSet<String>) -> Self {
        let mut next = self.clone();
        next.type_params = Rc::new(params);
        next
    }
}

pub(super) fn same_field(parent: Node<'_>, field: &str, child: Node<'_>) -> bool {
    parent
        .child_by_field_name(field)
        .is_some_and(|target| same_node(target, child))
}

pub(super) fn child_in_type_subtree(parent: Node<'_>, child: Node<'_>, inside: bool) -> bool {
    if inside {
        return !(parent.kind() == "array_type" && same_field(parent, "length", child))
            && !matches!(child.kind(), "block" | "const_block");
    }
    if matches!(
        child.kind(),
        "type_arguments"
            | "where_clause"
            | "type_parameters"
            | "scoped_type_identifier"
            | "generic_type"
            | "generic_type_with_turbofish"
    ) {
        return true;
    }
    let is = |field| same_field(parent, field, child);
    match parent.kind() {
        "struct_expression" => is("name"),
        "struct_pattern"
        | "tuple_struct_pattern"
        | "parameter"
        | "let_declaration"
        | "type_cast_expression"
        | "type_item"
        | "const_item"
        | "static_item"
        | "const_parameter"
        | "field_declaration" => is("type"),
        "function_item" | "function_signature_item" | "closure_expression" => is("return_type"),
        "impl_item" => is("trait") || is("type"),
        "trait_item" | "associated_type" => is("bounds"),
        "ordered_field_declaration_list" => !matches!(
            child.kind(),
            "attribute_item" | "visibility_modifier" | "line_comment" | "block_comment"
        ),
        _ => false,
    }
}
