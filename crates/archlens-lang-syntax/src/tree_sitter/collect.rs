//! arch-engine `tree-sitter/collect`: the definitions and sites of one file.

mod capture_matches;

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use tree_sitter::{Node, Parser, Query};

use super::TreeSitterLanguage;
use super::node::{Source, location, named_children};
use super::python::{self, Extracted};
use archlens_engine::snapshot::js_locale_cmp;
use archlens_types::ts_types::EngineLocation;

pub(super) struct FileFacts {
    pub(super) file: String,
    pub(super) facts: Vec<Fact>,
    /// Go only.
    pub(super) package_name: Option<String>,
    /// Python only.
    pub(super) python: Option<Extracted>,
    pub(super) error: Option<String>,
}

pub(super) enum Fact {
    Definition(Definition),
    Site(Site),
}

#[derive(Clone)]
pub(super) struct ParentRef {
    pub(super) entity_kind: &'static str,
    pub(super) qualified_name: String,
    pub(super) line: u32,
    pub(super) column: u32,
}

pub(super) struct Definition {
    pub(super) entity_kind: &'static str,
    pub(super) location: EngineLocation,
    pub(super) name: String,
    pub(super) owner_name: Option<String>,
    pub(super) parent: Option<ParentRef>,
    pub(super) qualified_name: String,
    pub(super) subkind: String,
    pub(super) exported: Option<bool>,
}

impl Definition {
    fn parent_ref(&self) -> ParentRef {
        ParentRef {
            entity_kind: self.entity_kind,
            qualified_name: self.qualified_name.clone(),
            line: self.location.line,
            column: self.location.column,
        }
    }
}

pub(super) struct Site {
    pub(super) location: EngineLocation,
    pub(super) name: Option<String>,
    pub(super) parent: Option<ParentRef>,
    pub(super) receiver: Option<String>,
    pub(super) subkind: &'static str,
    pub(super) text: String,
}

struct RawDef<'t> {
    def_node: Node<'t>,
    name_node: Node<'t>,
    name: String,
    owner_name: Option<String>,
    pattern: usize,
    kind: String,
}

struct RawSite<'t> {
    node: Node<'t>,
    name: Option<String>,
    pattern: usize,
    receiver: Option<String>,
    subkind: &'static str,
    text: String,
}

type RawSites<'t> = IndexMap<(&'static str, usize, usize), RawSite<'t>>;

type RawDefs<'t> = IndexMap<(usize, usize), RawDef<'t>>;

type NodeKey = (usize, usize, &'static str);

fn node_key(node: Node<'_>) -> NodeKey {
    (node.start_byte(), node.end_byte(), node.kind())
}

fn is_container(subkind: &str) -> bool {
    matches!(subkind, "class" | "module" | "interface" | "type")
}

struct ParentFact {
    reference: ParentRef,
    subkind: String,
}

impl From<&Definition> for ParentFact {
    fn from(definition: &Definition) -> Self {
        Self {
            reference: definition.parent_ref(),
            subkind: definition.subkind.clone(),
        }
    }
}

pub(super) fn collect_file(
    language: TreeSitterLanguage,
    parser: &mut Parser,
    query: &Query,
    file: &str,
    text: &str,
) -> FileFacts {
    let row = crate::languages::grammar_table(language);
    let source = Source::new(text);
    let Some(tree) = source.parse(parser) else {
        return FileFacts {
            file: file.to_string(),
            facts: Vec::new(),
            package_name: None,
            python: None,
            error: Some(format!(
                "{} tree-sitter parser returned no syntax tree",
                language.entry().display_name
            )),
        };
    };
    let root = tree.root_node();
    let is_go = language == TreeSitterLanguage::Go;
    let is_python = language == TreeSitterLanguage::Python;
    let package_name = is_go
        .then(|| {
            named_children(root)
                .into_iter()
                .find(|child| child.kind() == "package_clause")
        })
        .flatten()
        .and_then(|clause| {
            clause
                .child_by_field_name("name")
                .or_else(|| clause.named_child(0))
        })
        .map(|name| source.text(name));
    let directory = file.rsplit_once('/').map_or("", |(directory, _)| directory);
    let naming = capture_matches::Naming::new(
        file,
        row.container_separator,
        if !is_go {
            None
        } else if directory.is_empty() {
            package_name.as_deref()
        } else {
            Some(directory)
        },
        is_python.then(|| python::exports::python_exports(root, &source)),
    );

    let mut raw_defs = RawDefs::new();
    let mut raw_sites = RawSites::new();
    capture_matches::select(query, root, &source, is_go, &mut raw_defs, &mut raw_sites);

    let facts = emit_facts(raw_defs, raw_sites, &naming, file);

    FileFacts {
        file: file.to_string(),
        facts,
        package_name,
        python: is_python.then(|| python::extract(root, &source)),
        error: root.has_error().then(|| {
            format!(
                "{} tree-sitter parser recovered from syntax errors",
                language.entry().display_name
            )
        }),
    }
}

fn emit_facts(
    raw_defs: RawDefs<'_>,
    raw_sites: RawSites<'_>,
    naming: &capture_matches::Naming<'_>,
    file: &str,
) -> Vec<Fact> {
    let is_assigned_field =
        |raw: &RawDef<'_>| raw.kind == "field" && raw.def_node.kind() == "assignment";
    let definition_nodes: HashSet<NodeKey> = raw_defs
        .values()
        .filter(|raw| !is_assigned_field(raw))
        .map(|raw| node_key(raw.def_node))
        .collect();
    let mut ordered: Vec<&RawDef<'_>> = raw_defs.values().collect();
    ordered.sort_by(|a, b| {
        (a.def_node.start_byte().cmp(&b.def_node.start_byte()))
            .then_with(|| b.def_node.end_byte().cmp(&a.def_node.end_byte()))
            .then_with(|| a.name_node.start_byte().cmp(&b.name_node.start_byte()))
            .then_with(|| js_locale_cmp(&a.name, &b.name))
    });

    // The first definition resolved for a node speaks for everything enclosed by it.
    let mut resolved: HashMap<NodeKey, ParentFact> = HashMap::new();
    let mut facts = Vec::new();
    for raw in ordered {
        let mut cursor = raw.def_node.parent();
        let mut parent = None;
        while let Some(node) = cursor {
            let key = node_key(node);
            if definition_nodes.contains(&key)
                && let Some(found) = resolved.get(&key)
            {
                parent = Some(found);
                break;
            }
            cursor = node.parent();
        }
        let valid_field_parent = parent.is_some_and(|p| {
            is_container(&p.subkind)
                || (raw.def_node.kind() != "assignment" && p.subkind == "field")
        });
        if raw.kind == "field" && raw.owner_name.is_none() && !valid_field_parent {
            continue;
        }
        let definition = naming.definition(raw, parent);
        resolved
            .entry(node_key(raw.def_node))
            .or_insert_with(|| ParentFact::from(&definition));
        facts.push(Fact::Definition(definition));
    }

    let mut sites: Vec<Site> = raw_sites
        .into_values()
        .map(|raw| {
            let mut cursor = raw.node.parent();
            let mut parent = None;
            while let Some(node) = cursor {
                if let Some(found) = resolved.get(&node_key(node)) {
                    parent = Some(found.reference.clone());
                    break;
                }
                cursor = node.parent();
            }
            Site {
                location: location(file, raw.node),
                name: raw.name,
                parent,
                receiver: raw.receiver,
                subkind: raw.subkind,
                text: raw.text,
            }
        })
        .collect();
    sites.sort_by(|a, b| {
        let place = |site: &Site| {
            let at = &site.location;
            (at.line, at.column, at.end_line, at.end_column)
        };
        place(a)
            .cmp(&place(b))
            .then_with(|| js_locale_cmp(a.subkind, b.subkind))
            .then_with(|| js_locale_cmp(&a.text, &b.text))
    });
    facts.extend(sites.into_iter().map(Fact::Site));

    facts
}
