use serde_json::json;
use tree_sitter::Node;

use crate::rust::syntax::{attr_path, unraw_identifier, unwrap_attribute, without_comments};
use archlens_types::graph::ValueFacts;

use super::emit;
use super::syntax::{Src, children, field_text, items_of, named_children};

pub(super) fn collect(src: Src<'_>, root: Node<'_>) -> ValueFacts {
    let mut facts = ValueFacts::default();
    let errors = parse_errors(root);
    for error in &errors {
        located_limit(src, &mut facts, *error, "Rust parse error in module list");
    }
    if root.has_error() && errors.is_empty() {
        located_limit(src, &mut facts, root, "Rust parse error in module list");
    }

    let file_cfg = named_children(root)
        .into_iter()
        .filter(|node| {
            node.kind() == "inner_attribute_item"
                && matches!(attr_path(src.text(*node)).as_str(), "cfg" | "cfg_attr")
        })
        .collect::<Vec<_>>();
    for attribute in &file_cfg {
        located_limit(
            src,
            &mut facts,
            *attribute,
            "file-level cfg may disable every module entry",
        );
    }
    let file_disabled = !file_cfg.is_empty();

    let mut index = 0usize;
    for item in items_of(src, root) {
        let node = item.node;
        if let Some(invocation) = macro_invocation(node) {
            located_limit(
                src,
                &mut facts,
                invocation,
                "top-level macro invocation may declare module entries",
            );
        }
        if node.kind() != "mod_item" || node.child_by_field_name("body").is_some() {
            continue;
        }
        let entry_index = index;
        index += 1;
        if file_disabled || node.has_error() {
            continue;
        }
        let Some(name) = field_text(src, node, "name")
            .map(unraw_identifier)
            .filter(|name| !name.is_empty())
        else {
            located_limit(
                src,
                &mut facts,
                node,
                &format!("module entry {entry_index} has no readable identifier"),
            );
            continue;
        };
        let key = match module_path(&item.attributes) {
            Ok(key) => key,
            Err(reason) => {
                located_limit(
                    src,
                    &mut facts,
                    node,
                    &format!("module entry {entry_index}: {reason}"),
                );
                continue;
            }
        };
        let at = src.span(node).location(src.file);
        let mut attrs = emit::object(json!({"index": entry_index}));
        if let Some(key) = key {
            attrs.insert("key".to_string(), json!(key));
        }
        let id = emit::id_of("list-entry", src.file, name, at.line, at.column);
        let mut row = emit::entity("list-entry", None, id, at, attrs);
        row.name = Some(name.to_string());
        facts.items.push(row);
    }
    facts
}

fn parse_errors(root: Node<'_>) -> Vec<Node<'_>> {
    let mut pending = vec![root];
    let mut errors = Vec::new();
    while let Some(node) = pending.pop() {
        if node.kind() == "ERROR" || node.is_missing() {
            errors.push(node);
            continue;
        }
        if node.has_error() {
            pending.extend(children(node));
        }
    }
    errors.sort_by_key(|node| node.start_byte());
    errors
}

fn macro_invocation(node: Node<'_>) -> Option<Node<'_>> {
    if node.kind() == "macro_invocation" {
        return Some(node);
    }
    if node.kind() == "expression_statement" {
        return named_children(node)
            .into_iter()
            .find(|child| child.kind() == "macro_invocation");
    }
    None
}

fn located_limit(src: Src<'_>, facts: &mut ValueFacts, node: Node<'_>, reason: &str) {
    let at = src.span(node).location(src.file);
    let detail = format!("{}:{}:{}: {reason}", at.file, at.line, at.column);
    facts
        .limits
        .push(emit::limit("list-entry", detail, Some(at)));
}

fn module_path(attributes: &[&str]) -> Result<Option<String>, String> {
    let mut path_attribute = None;
    for attribute in attributes {
        let path = attr_path(attribute);
        match path.as_str() {
            "cfg" => return Err("item cfg may disable this module entry".into()),
            "cfg_attr" => return Err("item cfg_attr may change this module entry".into()),
            "path" if path_attribute.is_none() => path_attribute = Some(*attribute),
            "path" => return Err("multiple path attributes make the module path unclear".into()),
            "allow"
            | "warn"
            | "deny"
            | "forbid"
            | "expect"
            | "doc"
            | "deprecated"
            | "macro_use"
            | "macro_reexport"
            | "no_implicit_prelude" => {}
            _ if path.starts_with("clippy::") || path.starts_with("rustfmt::") => {}
            _ => return Err(format!("outer attribute {path:?} may be a macro")),
        }
    }
    path_attribute
        .map(literal_relative_path)
        .transpose()
        .map_err(|()| "path attribute is not a readable relative string literal".to_string())
}

fn literal_relative_path(attribute: &str) -> Result<String, ()> {
    let clean = without_comments(unwrap_attribute(attribute));
    let (_, value) = clean.split_once('=').ok_or(())?;
    let value = string_literal(value.trim()).ok_or(())?;
    let bytes = value.as_bytes();
    if value.is_empty()
        || value.contains(['\0', '\\'])
        || value.starts_with('/')
        || (bytes.len() > 1 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    {
        return Err(());
    }
    Ok(value.to_string())
}

fn string_literal(literal: &str) -> Option<&str> {
    let (prefix, rest) = literal.split_once('"')?;
    let hashes = if prefix.is_empty() {
        ""
    } else {
        prefix.strip_prefix('r')?
    };
    if !hashes.bytes().all(|byte| byte == b'#') {
        return None;
    }
    let (body, tail) = rest.split_once(&format!("\"{hashes}"))?;
    tail.is_empty().then_some(body)
}
