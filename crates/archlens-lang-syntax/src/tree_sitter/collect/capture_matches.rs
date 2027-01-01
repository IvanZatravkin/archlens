use std::sync::LazyLock;

use regex::Regex;
use tree_sitter::{Node, Query, QueryCursor, StreamingIterator};

use super::super::node::{Source, location};
use super::{Definition, ParentFact, RawDef, RawDefs, RawSite, RawSites};

/// One site per span and kind: the lowest pattern wins.
fn record_site<'t>(sites: &mut RawSites<'t>, site: RawSite<'t>) {
    let key = (site.subkind, site.node.start_byte(), site.node.end_byte());
    if sites
        .get(&key)
        .is_none_or(|existing| site.pattern < existing.pattern)
    {
        sites.insert(key, site);
    }
}

/// A Go `var_spec` counts only at package level.
fn is_local_go_variable(node: Node<'_>) -> bool {
    let mut parent = node.parent();
    while parent.is_some_and(|p| matches!(p.kind(), "var_declaration" | "var_spec_list")) {
        parent = parent.and_then(|p| p.parent());
    }
    parent.is_none_or(|p| p.kind() != "source_file")
}

pub(super) fn select<'tree>(
    query: &Query,
    root: Node<'tree>,
    source: &Source,
    is_go: bool,
    raw_defs: &mut RawDefs<'tree>,
    raw_sites: &mut RawSites<'tree>,
) {
    let names = query.capture_names();
    let mut cursor = QueryCursor::new();
    let text_of = |node: Node<'_>| std::iter::once(source.text(node).into_bytes());
    let mut matches = cursor.matches(query, root, text_of);
    while let Some(found) = matches.next() {
        let pattern = found.pattern_index;
        let capture = |name: &str| {
            found
                .captures
                .iter()
                .find(|capture| names[capture.index as usize] == name)
                .map(|capture| capture.node)
        };
        let definition = found.captures.iter().find_map(|capture| {
            let kind = names[capture.index as usize].strip_prefix("definition.")?;
            Some((kind, capture.node))
        });
        if let (Some((kind, def_node)), Some(name_node)) = (definition, capture("name")) {
            if is_go
                && kind == "variable"
                && def_node.kind() == "var_spec"
                && is_local_go_variable(def_node)
            {
                continue;
            }
            let key = (name_node.start_byte(), name_node.end_byte());
            if raw_defs
                .get(&key)
                .is_none_or(|existing| pattern < existing.pattern)
            {
                raw_defs.insert(
                    key,
                    RawDef {
                        def_node,
                        name_node,
                        name: source.text(name_node),
                        owner_name: capture("owner").map(|owner| source.text(owner)),
                        pattern,
                        kind: kind.to_string(),
                    },
                );
            }
        } else if let Some(import) = capture("import") {
            let from = capture("import.source");
            let node = from.unwrap_or(import);
            record_site(
                raw_sites,
                RawSite {
                    node,
                    name: from.map(|from| source.text(from)),
                    pattern,
                    receiver: None,
                    subkind: "import",
                    text: source.text(node),
                },
            );
        } else if let Some(node) = capture("reference.call") {
            let callee = capture("call.name").map(|callee| source.text(callee));
            let receiver = capture("call.receiver").map(|receiver| source.text(receiver));
            let text = match (&callee, &receiver) {
                (None, _) => source.text(node),
                (Some(callee), None) => callee.clone(),
                (Some(callee), Some(receiver)) => format!("{receiver}.{callee}"),
            };
            record_site(
                raw_sites,
                RawSite {
                    node,
                    name: Some(callee.unwrap_or_default()),
                    pattern,
                    receiver,
                    subkind: "call",
                    text,
                },
            );
        } else if let Some(node) = capture("literal") {
            record_site(
                raw_sites,
                RawSite {
                    node,
                    name: None,
                    pattern,
                    receiver: None,
                    subkind: "literal",
                    text: source.text(node),
                },
            );
        }
    }
}

/// A Go receiver type without its pointer stars and type parameters.
fn clean_owner(text: &str) -> String {
    static TYPE_PARAMETERS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\[[^\n\r\x{2028}\x{2029}]*\]$").expect("type parameter pattern")
    });
    TYPE_PARAMETERS
        .replace(text.trim_start_matches('*'), "")
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        .to_string()
}

fn member_or_declaration(kind: &str) -> &'static str {
    if matches!(kind, "method" | "singleton-method" | "field") {
        "member"
    } else {
        "declaration"
    }
}

type ExportPredicate = Box<dyn Fn(&str) -> bool>;

pub(super) struct Naming<'a> {
    file: &'a str,
    separator: &'static str,
    package_prefix: Option<&'a str>,
    python_export: Option<ExportPredicate>,
}

impl<'a> Naming<'a> {
    pub(super) fn new(
        file: &'a str,
        separator: &'static str,
        package_prefix: Option<&'a str>,
        python_export: Option<ExportPredicate>,
    ) -> Self {
        Self {
            file,
            separator,
            package_prefix,
            python_export,
        }
    }

    pub(super) fn definition(&self, raw: &RawDef<'_>, parent: Option<&ParentFact>) -> Definition {
        let top_level = |name: &str| match self.package_prefix {
            Some(prefix) => format!("{prefix}.{name}"),
            None => name.to_string(),
        };
        let exported = if self.package_prefix.is_some() {
            static UPPERCASE: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"^\p{Lu}").expect("uppercase pattern"));
            Some(
                UPPERCASE.is_match(&raw.name)
                    && parent
                        .is_none_or(|p| super::is_container(&p.subkind) || p.subkind == "field"),
            )
        } else {
            self.python_export
                .as_ref()
                .map(|exports| parent.is_none() && exports(&raw.name))
        };
        let method_kind = || {
            if raw.kind == "function" {
                "method".to_string()
            } else {
                raw.kind.clone()
            }
        };
        let build = |entity_kind, qualified_name, subkind, owner_name, parent| Definition {
            entity_kind,
            location: location(self.file, raw.def_node),
            name: raw.name.clone(),
            owner_name,
            parent,
            qualified_name,
            subkind,
            exported,
        };
        if let Some(owner_name) = &raw.owner_name {
            let owner = clean_owner(owner_name);
            let qualified = format!("{}.{}", top_level(&owner), raw.name);
            return build("member", qualified, method_kind(), Some(owner), None);
        }
        let Some(parent) = parent else {
            return build(
                member_or_declaration(&raw.kind),
                top_level(&raw.name),
                raw.kind.clone(),
                None,
                None,
            );
        };
        let dotted = format!("{}.{}", parent.reference.qualified_name, raw.name);
        let reference = Some(parent.reference.clone());
        if !super::is_container(&parent.subkind) {
            let kind = member_or_declaration(&raw.kind);
            return build(kind, dotted, raw.kind.clone(), None, reference);
        }
        if super::is_container(&raw.kind) || raw.kind == "constant" || raw.kind == "variable" {
            let qualified = format!(
                "{}{}{}",
                parent.reference.qualified_name, self.separator, raw.name
            );
            return build("declaration", qualified, raw.kind.clone(), None, reference);
        }
        build("member", dotted, method_kind(), None, reference)
    }
}
