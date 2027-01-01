use std::sync::Arc;

use serde_json::{Map, Value};

use super::syntax::Span;

pub(in crate::graph::rust) const ALL_FAMILIES: [&str; 8] = [
    "site:call",
    "site:unsafe",
    "site:lint-attribute",
    "site:ignored-test",
    "site:type-reference",
    "site:initializer",
    "member",
    "rust:architecture",
];

/// A declaration or member, with its attributes apart from the flags the whole module adds.
pub(in crate::graph::rust) struct Item {
    pub name: String,
    pub qualified_name: String,
    pub identity: String,
    pub parent_identity: Option<String>,
    pub parent_qualified_name: Option<String>,
    pub span: Span,
    pub subkind: &'static str,
    pub in_cfg_test: bool,
    pub attrs: Map<String, Value>,
}

pub(in crate::graph::rust) struct Declaration {
    pub item: Item,
    pub exported: bool,
    /// Where the declaration sits inside the file's inline modules.
    pub module_path: String,
    pub module_path_known: bool,
}

pub(in crate::graph::rust) struct Site {
    pub kind: &'static str,
    pub span: Span,
    pub text: Option<String>,
    pub in_cfg_test: bool,
    pub attrs: Map<String, Value>,
    pub owner_identity: Option<Arc<str>>,
    /// The initializer site this one is a part of.
    pub parent_site: Option<String>,
}

#[derive(Default)]
pub(in crate::graph::rust) struct Facts {
    pub module_attrs: Map<String, Value>,
    pub declarations: Vec<Declaration>,
    pub members: Vec<Item>,
    pub sites: Vec<Site>,
    /// `(detail, families)`.
    pub limits: Vec<(String, Vec<&'static str>)>,
}

impl Facts {
    pub fn initializer_key(span: Span) -> String {
        let Span {
            line,
            column,
            end_line,
            end_column,
        } = span;
        format!("{line}:{column}:{end_line}:{end_column}")
    }
}

#[derive(Default)]
pub(super) struct FactsBuilder {
    module_attrs: Map<String, Value>,
    declarations: Vec<Declaration>,
    members: Vec<Item>,
    sites: Vec<Site>,
    limits: Vec<(String, Vec<&'static str>)>,
}

impl FactsBuilder {
    pub(super) fn limit(&mut self, detail: String, families: &[&'static str]) {
        self.limits.push((detail, families.to_vec()));
    }

    pub(super) fn set_module_attrs(&mut self, attrs: Map<String, Value>) {
        self.module_attrs = attrs;
    }

    pub(super) fn push_declaration(&mut self, declaration: Declaration) {
        self.declarations.push(declaration);
    }

    pub(super) fn push_member(&mut self, member: Item) {
        self.members.push(member);
    }

    pub(super) fn member_count(&self) -> usize {
        self.members.len()
    }

    pub(super) fn insert_member(&mut self, at: usize, member: Item) {
        self.members.insert(at, member);
    }

    pub(super) fn push_site(&mut self, site: Site) {
        self.sites.push(site);
    }

    pub(super) fn finish(self) -> Facts {
        Facts {
            module_attrs: self.module_attrs,
            declarations: self.declarations,
            members: self.members,
            sites: self.sites,
            limits: self.limits,
        }
    }
}

pub(super) fn map(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

pub(super) fn set(attrs: &mut Map<String, Value>, key: &str, value: impl Into<Value>) {
    attrs.insert(key.to_string(), value.into());
}

pub(super) fn identity(qualified: &str, span: Span) -> String {
    format!("{qualified}@{}:{}", span.line, span.column)
}
