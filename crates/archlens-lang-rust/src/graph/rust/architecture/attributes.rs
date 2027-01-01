use serde_json::{Map, Value, json};
use tree_sitter::Node;

use crate::rust::syntax::{attr_path, without_comments};
use archlens_types::is_js_space;

use super::facts::{FactsBuilder, map, set};
use super::scope::Owner;
use super::syntax::{
    Span, Src, attribute_arguments, has_named_child, is_comment, named_children, split_top_level,
    utf16_len,
};

pub(super) fn attribute_node(node: Node<'_>) -> Option<Node<'_>> {
    let parts = named_children(node);
    parts
        .iter()
        .find(|child| child.kind() == "attribute")
        .or_else(|| parts.first())
        .copied()
}

pub(super) fn attribute_content<'a>(src: Src<'a>, node: Node<'_>) -> &'a str {
    attribute_node(node).map_or("", |attribute| src.text(attribute))
}

pub(super) fn rust_string(input: &str) -> Option<String> {
    if let Some(raw) = input.strip_prefix('r') {
        let body = raw.trim_start_matches('#');
        let hashes = &raw[..raw.len() - body.len()];
        let body = body
            .strip_prefix('"')
            .and_then(|body| body.strip_suffix(hashes))
            .and_then(|body| body.strip_suffix('"'));
        if let Some(body) = body {
            return Some(body.to_string());
        }
    }
    let body = input.strip_prefix('"')?.strip_suffix('"')?;
    let mut chars = body.chars().peekable();
    let mut out = String::new();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next()? {
            '\n' => while chars.next_if(|c| is_js_space(*c)).is_some() {},
            '0' => out.push('\0'),
            '\\' => out.push('\\'),
            '"' => out.push('"'),
            '\'' => out.push('\''),
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            't' => out.push('\t'),
            'x' => {
                let hex: String = [chars.next()?, chars.next()?].into_iter().collect();
                if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
                    return None;
                }
                let point = u8::from_str_radix(&hex, 16).ok().filter(u8::is_ascii)?;
                out.push(char::from(point));
            }
            'u' if chars.next_if_eq(&'{').is_some() => {
                let mut hex = String::new();
                loop {
                    match chars.next()? {
                        '}' => break,
                        c if c == '_' || is_js_space(c) => {}
                        c if c.is_ascii_hexdigit() => hex.push(c),
                        _ => return None,
                    }
                }
                out.push(char::from_u32(u32::from_str_radix(&hex, 16).ok()?)?);
            }
            _ => return None,
        }
    }
    Some(out)
}

pub(super) fn is_doc_node(node: Node<'_>, marker: &str) -> bool {
    is_comment(node) && has_named_child(node, marker)
}

#[derive(Clone, Copy, Default)]
pub(super) struct Doc {
    has: bool,
    hidden: bool,
}

impl Doc {
    pub(super) fn merge(self, other: Doc) -> Doc {
        Doc {
            has: self.has || other.has,
            hidden: self.hidden || other.hidden,
        }
    }

    pub(super) fn attrs(self) -> Map<String, Value> {
        let mut attrs = map(json!({ "hasDoc": self.has }));
        if self.hidden {
            set(&mut attrs, "docHidden", true);
        }
        attrs
    }
}

fn attribute_doc(src: Src<'_>, node: Node<'_>) -> Doc {
    let mut doc = Doc::default();
    let Some(attribute) = attribute_node(node) else {
        return doc;
    };
    if attr_path(src.text(attribute)) != "doc" {
        return doc;
    }
    if attribute.child_by_field_name("value").is_some() {
        doc.has = true;
        return doc;
    }
    let tree = named_children(attribute)
        .into_iter()
        .find(|child| child.kind() == "token_tree");
    if let Some(tree) = tree {
        let clean = without_comments(src.text(tree));
        doc.hidden = attribute_arguments(&clean)
            .is_some_and(|args| split_top_level(args).contains(&"hidden"));
    }
    doc
}

/// Doc comments and `#[doc]` attributes, outer (`///`) or inner (`//!`).
pub(super) fn doc_info(src: Src<'_>, nodes: &[Node<'_>], inner: bool) -> Doc {
    let (marker, attribute) = if inner {
        ("inner_doc_comment_marker", "inner_attribute_item")
    } else {
        ("outer_doc_comment_marker", "attribute_item")
    };
    nodes.iter().fold(Doc::default(), |doc, &node| {
        if is_doc_node(node, marker) {
            doc.merge(Doc {
                has: true,
                hidden: false,
            })
        } else if node.kind() == attribute {
            doc.merge(attribute_doc(src, node))
        } else {
            doc
        }
    })
}

fn lint_name(entry: &str) -> String {
    let clean = without_comments(entry);
    clean
        .trim_matches(is_js_space)
        .split("::")
        .map(|part| part.trim_matches(is_js_space))
        .collect::<Vec<_>>()
        .join("::")
}

fn is_reason(entry: &str) -> bool {
    entry
        .strip_prefix("reason")
        .is_some_and(|rest| rest.trim_start_matches(is_js_space).starts_with('='))
}

/// One site per lint named by `allow`, `deny`, `expect`, `forbid` and `warn` attributes.
pub(super) fn parse_attributes(
    src: Src<'_>,
    attributes: &[Node<'_>],
    owner: &Owner,
    in_cfg_test: bool,
    facts: &mut FactsBuilder,
) {
    const FAMILY: &[&str] = &["site:lint-attribute"];
    let file = src.file;
    for &attribute in attributes {
        let Some(node) = attribute_node(attribute) else {
            continue;
        };
        let content = src.text(node);
        let kind = attr_path(content);
        if !matches!(
            kind.as_str(),
            "allow" | "deny" | "expect" | "forbid" | "warn"
        ) {
            continue;
        }
        let tree = named_children(node)
            .into_iter()
            .find(|child| child.kind() == "token_tree");
        let clean_content = without_comments(content);
        let (Some(args), Some(tree)) = (attribute_arguments(&clean_content), tree) else {
            facts.limit(format!("Could not parse #[{kind}] in {file}."), FAMILY);
            continue;
        };
        let lints = split_top_level(args);
        let names: Vec<String> = lints
            .iter()
            .filter(|entry| !is_reason(entry))
            .map(|entry| lint_name(entry))
            .collect();
        let clean = without_comments(src.text(tree));
        let mut cursor = clean.find('(').map_or(0, |open| open + 1);
        for raw in &lints {
            let Some(offset) = clean.get(cursor..).and_then(|rest| rest.find(raw)) else {
                facts.limit(
                    format!("Could not locate a lint token in #[{kind}] in {file}."),
                    FAMILY,
                );
                continue;
            };
            let offset = cursor + offset;
            cursor = offset + raw.len();
            if is_reason(without_comments(raw).trim_matches(is_js_space)) {
                continue;
            }
            let leading = raw.len() - raw.trim_start_matches(is_js_space).len();
            let start = offset + leading;
            let (line, column) = src.position(tree);
            let place = |end: usize| {
                let prefix = &clean[..end.min(clean.len())];
                let rows = prefix.matches('\n').count() as u32;
                let last = prefix.rsplit('\n').next().unwrap_or_default();
                let base = if rows == 0 { column } else { 1 };
                (line + rows, base + utf16_len(last))
            };
            let ((line, column), (end_line, end_column)) = (place(start), place(start + raw.len()));
            let span = Span {
                line,
                column,
                end_line,
                end_column,
            };
            let reason = lints
                .iter()
                .find(|entry| is_reason(without_comments(entry).trim_matches(is_js_space)))
                .and_then(|segment| {
                    let clean = without_comments(segment);
                    let value = clean
                        .split_once('=')
                        .map_or(clean.as_str(), |(_, value)| value);
                    let reason = rust_string(value.trim_matches(is_js_space));
                    if reason.is_none() {
                        facts.limit(
                            format!("Unsupported reason string in #[{kind}] in {file}."),
                            FAMILY,
                        );
                    }
                    reason
                });
            let outer = src.span(attribute);
            let mut site = owner.site("lint-attribute", span, in_cfg_test);
            site.attrs = map(json!({
                "attributeKind": kind,
                "attributeSpan": {
                    "column": outer.column, "endColumn": outer.end_column,
                    "endLine": outer.end_line, "file": file, "line": outer.line,
                },
                "lintNames": names,
                "lintName": lint_name(raw),
                "inner": attribute.kind() == "inner_attribute_item",
            }));
            if let Some(reason) = reason {
                set(&mut site.attrs, "reason", reason);
            }
            facts.push_site(site);
        }
    }
}
