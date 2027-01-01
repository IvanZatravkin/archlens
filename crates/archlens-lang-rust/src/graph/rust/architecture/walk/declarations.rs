use tree_sitter::Node;

use super::super::attributes::{Doc, doc_info};
use super::super::facts::{Declaration, Item, set};
use super::super::items::impl_header;
use super::super::scope::{Frame, Owner};
use super::super::signatures::{signature, visibility_of};
use super::super::syntax::{Src, field_text, named_children};

pub(super) struct DeclarationDetails {
    pub(super) name: String,
    pub(super) qualified: String,
    pub(super) subkind: &'static str,
    pub(super) visibility: String,
    pub(super) doc: Doc,
    pub(super) in_impl: bool,
}

pub(super) struct ItemCandidate {
    pub(super) kind: &'static str,
    pub(super) scope: Vec<String>,
    pub(super) details: DeclarationDetails,
}

pub(super) struct ModuleCandidate {
    pub(super) scope: Vec<String>,
    pub(super) declared_frame: Frame,
    pub(super) has_body: bool,
    pub(super) declaration: Declaration,
}

pub(super) struct FunctionCandidate {
    pub(super) name: String,
    pub(super) scope: Vec<String>,
    pub(super) written: Option<String>,
    pub(super) declaration: Declaration,
}

pub(super) struct ImplCandidate {
    pub(super) is_impl: bool,
    pub(super) scope: Vec<String>,
    pub(super) declaration: Declaration,
}

pub(super) fn function_candidate(
    src: Src<'_>,
    node: Node<'_>,
    name: Option<&str>,
    frame: &Frame,
    current: &Frame,
    doc: Doc,
) -> Option<FunctionCandidate> {
    let name = name?;
    let scope = current.scoped(name);
    let visibility = visibility_of(src, node);
    let written = signature(src, node);
    let declaration = declaration(
        src,
        node,
        frame.owner(),
        current,
        DeclarationDetails {
            name: name.to_string(),
            qualified: scope.join("."),
            subkind: "function",
            visibility,
            doc,
            in_impl: frame.in_impl(),
        },
    );
    Some(FunctionCandidate {
        name: name.to_string(),
        scope,
        written,
        declaration,
    })
}

pub(super) fn impl_candidate(
    src: Src<'_>,
    node: Node<'_>,
    name: Option<&str>,
    frame: &Frame,
    current: &Frame,
    doc: Doc,
) -> Option<ImplCandidate> {
    let is_impl = node.kind() == "impl_item";
    let name = if is_impl {
        impl_header(src, node).map(|header| format!("impl {header}"))
    } else {
        name.map(str::to_string)
    }?;
    let scope = current.scoped(&name);
    let visibility = if is_impl {
        "private".to_string()
    } else {
        visibility_of(src, node)
    };
    let exported_blocked = is_impl || frame.in_impl();
    let declaration = declaration(
        src,
        node,
        frame.owner(),
        current,
        DeclarationDetails {
            name,
            qualified: scope.join("."),
            subkind: if is_impl {
                "implementation"
            } else {
                "interface"
            },
            visibility,
            doc,
            in_impl: exported_blocked,
        },
    );
    Some(ImplCandidate {
        is_impl,
        scope,
        declaration,
    })
}

pub(super) fn module_candidate(
    src: Src<'_>,
    node: Node<'_>,
    name: Option<&str>,
    frame: &Frame,
    current: &Frame,
    doc: Doc,
) -> Option<ModuleCandidate> {
    let name = name?;
    let mut path = frame.module_path().to_vec();
    path.push(name.to_string());
    let scope = frame.scoped(name);
    let body = node.child_by_field_name("body");
    let doc = match body {
        Some(body) => doc.merge(doc_info(src, &named_children(body), true)),
        None => doc,
    };
    let declared_frame =
        current.with_module_path(path, frame.module_path_unknown() || frame.in_block());
    let visibility = visibility_of(src, node);
    let mut declaration = declaration(
        src,
        node,
        frame.owner(),
        &declared_frame,
        DeclarationDetails {
            name: name.to_string(),
            qualified: scope.join("."),
            subkind: "namespace",
            visibility,
            doc,
            in_impl: frame.in_impl(),
        },
    );
    set(&mut declaration.item.attrs, "inline", body.is_some());
    Some(ModuleCandidate {
        scope,
        declared_frame,
        has_body: body.is_some(),
        declaration,
    })
}

pub(super) fn item_kind(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "const_item" => Some(("const", "variable")),
        "static_item" => Some(("static", "variable")),
        "enum_item" => Some(("enum", "enum")),
        "struct_item" => Some(("struct", "class")),
        "type_item" => Some(("type", "type")),
        "union_item" => Some(("union", "class")),
        _ => None,
    }
}

pub(super) fn item_candidate(
    src: Src<'_>,
    node: Node<'_>,
    frame: &Frame,
    doc: Doc,
    kind: &'static str,
    subkind: &'static str,
) -> Option<ItemCandidate> {
    let name = field_text(src, node, "name")?;
    let scope = frame.scoped(name);
    Some(ItemCandidate {
        kind,
        details: DeclarationDetails {
            name: name.to_string(),
            qualified: scope.join("."),
            subkind,
            visibility: visibility_of(src, node),
            doc,
            in_impl: frame.in_impl(),
        },
        scope,
    })
}

pub(super) fn declaration(
    src: Src<'_>,
    node: Node<'_>,
    parent: &Owner,
    frame: &Frame,
    details: DeclarationDetails,
) -> Declaration {
    let span = src.span(node);
    let mut attrs = details.doc.attrs();
    let exported = !details.in_impl && details.visibility == "pub";
    set(&mut attrs, "visibility", details.visibility);
    Declaration {
        item: Item {
            name: details.name,
            qualified_name: details.qualified.clone(),
            identity: super::super::facts::identity(&details.qualified, span),
            parent_identity: parent.identity().map(str::to_string),
            parent_qualified_name: parent.qualified().map(str::to_string),
            span,
            subkind: details.subkind,
            in_cfg_test: frame.in_cfg_test(),
            attrs,
        },
        exported,
        module_path: frame.module_path().join("::"),
        module_path_known: !frame.module_path_unknown(),
    }
}
