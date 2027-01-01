use serde_json::{Map, Value, json};
use tree_sitter::Node;

use super::expressions::callee_name;
use super::facts::{Facts, FactsBuilder, set};
use super::scope::{Frame, Owner};
use super::signatures::normalize_fragment;
use super::syntax::{Src, field_text, named_children, named_parts};

pub(super) struct Init<'t> {
    kind: &'static str,
    ty: Option<String>,
    value_path: Option<String>,
    container: Option<Node<'t>>,
}

impl<'t> Init<'t> {
    pub(super) fn container(&self) -> Option<Node<'t>> {
        self.container
    }

    pub(super) fn write(&self, attrs: &mut Map<String, Value>) {
        set(attrs, "initializerKind", self.kind);
        if let Some(ty) = &self.ty {
            set(attrs, "initializerType", ty.as_str());
        }
        if let Some(path) = &self.value_path {
            set(attrs, "valuePath", path.as_str());
        }
    }
}

pub(super) fn classify<'t>(src: Src<'_>, mut node: Node<'t>) -> Init<'t> {
    while node.kind() == "reference_expression" {
        match node.child_by_field_name("value") {
            Some(inner) => node = inner,
            None => break,
        }
    }
    let of = |kind| Init {
        kind,
        ty: None,
        value_path: None,
        container: None,
    };
    let holding = |kind| Init {
        container: Some(node),
        ..of(kind)
    };
    match node.kind() {
        "struct_expression" => Init {
            ty: node
                .child_by_field_name("name")
                .map(|name| callee_name(src, name)),
            ..holding("struct")
        },
        "array_expression" => holding("array"),
        "tuple_expression" => holding("tuple"),
        "call_expression" | "method_call_expression" => of("call"),
        "macro_invocation" => of("macro"),
        "block" | "async_block" | "const_block" | "unsafe_block" => of("block"),
        "integer_literal"
        | "float_literal"
        | "string_literal"
        | "raw_string_literal"
        | "char_literal"
        | "boolean_literal"
        | "byte_string_literal"
        | "raw_byte_string_literal"
        | "c_string_literal"
        | "raw_c_string_literal"
        | "unit_expression" => of("literal"),
        "unary_expression"
            if node.child(0).is_some_and(|sign| sign.kind() == "-")
                && named_children(node).first().is_some_and(|number| {
                    matches!(number.kind(), "integer_literal" | "float_literal")
                }) =>
        {
            of("literal")
        }
        "identifier" | "scoped_identifier" | "self" | "super" | "crate" => Init {
            value_path: Some(callee_name(src, node)),
            ..of("path")
        },
        _ => of("other"),
    }
}

pub(super) struct Initializers<'a, 'f> {
    src: Src<'a>,
    frame: &'f Frame,
    owner: Owner,
    in_cfg_test: bool,
    facts: &'f mut FactsBuilder,
}

impl<'a, 'f> Initializers<'a, 'f> {
    pub(super) fn new(
        src: Src<'a>,
        frame: &'f Frame,
        owner: Owner,
        in_cfg_test: bool,
        facts: &'f mut FactsBuilder,
    ) -> Self {
        Self {
            src,
            frame,
            owner,
            in_cfg_test,
            facts,
        }
    }

    fn emit(
        &mut self,
        at: Node<'_>,
        value: Node<'_>,
        parent: Option<&str>,
        key: &str,
        part: Value,
    ) {
        let info = classify(self.src, value);
        let span = self.src.span(at);
        let mut site = self.owner.site("initializer", span, self.in_cfg_test);
        set(
            &mut site.attrs,
            "enclosingFunction",
            self.frame.function_name().unwrap_or("<module>"),
        );
        if !part.is_null() {
            set(&mut site.attrs, key, part);
        }
        info.write(&mut site.attrs);
        site.text = Some(normalize_fragment(self.src.text(value)));
        site.parent_site = parent.map(str::to_string);
        self.facts.push_site(site);
        if let Some(container) = info.container() {
            self.tree(container, Some(&Facts::initializer_key(span)));
        }
    }

    pub(super) fn tree(&mut self, container: Node<'_>, parent: Option<&str>) {
        let src = self.src;
        match container.kind() {
            "struct_expression" => {
                let body = container.child_by_field_name("body");
                for child in body.into_iter().flat_map(named_parts) {
                    match child.kind() {
                        "field_initializer" => {
                            let field = field_text(src, child, "field");
                            let value = child.child_by_field_name("value");
                            if let (Some(field), Some(value)) = (field, value) {
                                self.emit(child, value, parent, "fieldName", json!(field));
                            }
                        }
                        "shorthand_field_initializer" => {
                            if let Some(&ident) = named_parts(child).first() {
                                let name = json!(src.text(ident));
                                self.emit(child, ident, parent, "fieldName", name);
                            }
                        }
                        "base_field_initializer" => {
                            if let Some(&value) = named_parts(child).first() {
                                self.emit(child, value, parent, "fieldName", json!(".."));
                            }
                        }
                        _ => {}
                    }
                }
            }
            "array_expression" | "tuple_expression" => {
                let length = container
                    .child_by_field_name("length")
                    .filter(|_| container.kind() == "array_expression");
                let elements = named_parts(container);
                if let Some(length) = length {
                    if let Some(&first) = elements.first()
                        && first.start_position() != length.start_position()
                    {
                        self.emit(first, first, parent, "index", json!(0));
                    }
                    return;
                }
                for (index, element) in elements.into_iter().enumerate() {
                    self.emit(element, element, parent, "index", json!(index));
                }
            }
            _ => {}
        }
    }
}
