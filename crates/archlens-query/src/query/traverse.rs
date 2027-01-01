use std::{borrow::Cow, collections::HashSet};

use archlens_engine::snapshot::js_locale_cmp;
use archlens_types::ts_types::{EngineEntity, EngineRelation};
use indexmap::IndexMap;
use serde_json::Value;

use super::schema::{Argument, Kind, RELATION_KINDS, attr, is_blank, names_only_types};
use super::store::{Item, Store};
use super::surface::Outcome;

pub(super) const TARGETS: &[&str] = &[
    "calls",
    "constructs",
    "jsx",
    "references",
    "type-references",
];
pub(super) const IMPORTS: &[&str] = &["imports", "re-exports"];
pub(super) const TARGET_FAMILIES: [&str; 5] = [
    "relation:calls",
    "relation:constructs",
    "relation:jsx",
    "relation:references",
    "relation:type-references",
];

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Edge {
    pub(super) kind: Option<String>,
    pub(super) role: Option<String>,
}

impl Edge {
    pub(super) fn parse(arg: Argument<'_>) -> Result<Self, super::schema::QueryError> {
        arg.check(|v| {
            Kind::Shape(&[("kind", Kind::OneOf(RELATION_KINDS)), ("role", Kind::Text)]).accepts(v)
        })?;
        let kind = arg.text("kind");
        let role = arg.text("role");
        if let Some(role) = role.as_deref()
            && (kind.as_deref() != Some("extension-link") || is_blank(role))
        {
            return Err(arg.error("role requires a nonempty extension-link role."));
        }
        Ok(Self { kind, role })
    }

    pub(super) fn families(&self, extra: &[&str]) -> Vec<String> {
        match self.kind.as_deref() {
            None => TARGET_FAMILIES
                .iter()
                .chain(extra)
                .map(|family| family.to_string())
                .collect(),
            Some(kind) if IMPORTS.contains(&kind) => vec!["imports".into()],
            Some(kind) => vec![format!("relation:{kind}")],
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct ImportFilter {
    pub(super) external: Option<bool>,
    pub(super) type_only: Option<bool>,
}

impl ImportFilter {
    pub(super) fn parse(arg: Argument<'_>) -> Result<Self, super::schema::QueryError> {
        arg.check(|v| {
            Kind::Shape(&[("external", Kind::Flag), ("typeOnly", Kind::Flag)]).accepts(v)
        })?;
        Ok(Self {
            external: arg.flag("external"),
            type_only: arg.flag("typeOnly"),
        })
    }
}

pub(super) fn scoped(family: &str, kind: Option<&str>) -> Vec<String> {
    vec![kind.map_or_else(|| family.into(), |kind| format!("{family}:{kind}"))]
}

pub(super) fn external_package(entity: &EngineEntity) -> bool {
    entity.kind == "package" && attr(&entity.attrs, "external") == Some(&Value::Bool(true))
}

/// Keep exactly the relations with a selected endpoint, including repeated paths to one item.
pub(super) fn walk<'a>(
    relations: impl Iterator<Item = &'a EngineRelation>,
    endpoint: impl Fn(&EngineRelation) -> Option<&'a EngineEntity>,
) -> Outcome<'a> {
    let (items, walked) = relations
        .filter_map(|relation| endpoint(relation).map(|item| (Cow::Borrowed(item), relation)))
        .unzip();
    Outcome::selection(ordered(items), walked)
}

pub(super) fn is_import_site(entity: &EngineEntity) -> bool {
    entity.kind == "site" && matches!(entity.subkind.as_deref(), Some("import" | "use"))
}

pub(super) fn is_external(relation: &EngineRelation) -> bool {
    relation.external == Some(true)
}

pub(super) fn import_matches(
    relation: &EngineRelation,
    type_only: Option<bool>,
    external: Option<bool>,
) -> bool {
    type_only.is_none_or(|wanted| {
        names_only_types(relation) == wanted
            || (!wanted && attr(&relation.attrs, "runtime") == Some(&Value::Bool(true)))
    }) && is_external(relation) == (external == Some(true))
}

/// Unique by id, ordered by place.
pub(super) fn ordered(entities: Vec<Item<'_>>) -> Vec<Item<'_>> {
    let mut unique: IndexMap<String, Item<'_>> = IndexMap::new();
    for entity in entities {
        unique.insert(entity.id.clone(), entity);
    }
    let mut entities: Vec<Item<'_>> = unique.into_values().collect();
    entities.sort_by(|a, b| {
        js_locale_cmp(&a.location.file, &b.location.file)
            .then(a.location.line.cmp(&b.location.line))
            .then(a.location.column.cmp(&b.location.column))
            .then_with(|| js_locale_cmp(&a.id, &b.id))
    });
    entities
}

pub(super) fn borrowed<'a>(entities: impl IntoIterator<Item = &'a EngineEntity>) -> Vec<Item<'a>> {
    entities.into_iter().map(Cow::Borrowed).collect()
}

/// `ofKind`: every entity of the kind, or those the input holds.
pub(super) fn held<'a>(
    store: &Store<'a>,
    input: Option<&[Item<'a>]>,
    kind: &str,
) -> Vec<&'a EngineEntity> {
    let Some(input) = input else {
        return store.of_kind(kind).to_vec();
    };
    let is_go_module = |entity: &EngineEntity| entity.kind == "module" && entity.provider == "go";
    let go_files: HashSet<&str> = input
        .iter()
        .filter(|entity| is_go_module(entity))
        .map(|entity| entity.location.file.as_str())
        .collect();
    let holders = input
        .iter()
        .filter(|entity| !is_go_module(entity))
        .map(|entity| entity.id.as_str());
    let mut found = store.descendants(holders);
    found.retain(|entity| entity.kind == kind);
    if !go_files.is_empty() {
        found.extend(store.of_kind(kind).iter().filter(|entity| {
            entity.provider == "go" && go_files.contains(entity.location.file.as_str())
        }));
    }
    found
}

pub(super) fn modules_of<'a, 'i>(
    store: &Store<'a>,
    input: impl Iterator<Item = &'i EngineEntity>,
) -> Vec<&'a EngineEntity> {
    input.filter_map(|entity| store.module_of(entity)).collect()
}

pub(super) fn import_relations_for_sites<'a, 'i>(
    store: &Store<'a>,
    sites: impl Iterator<Item = &'i EngineEntity>,
) -> Vec<&'a EngineRelation> {
    sites
        .flat_map(|site| store.by_site(&site.id, IMPORTS))
        .collect()
}

/// Python imports start at sites, including those inside functions.
pub(super) fn module_edges<'a>(
    store: &Store<'a>,
    module: &EngineEntity,
    reverse: bool,
) -> Vec<&'a EngineRelation> {
    if reverse {
        return store.incoming(&module.id, IMPORTS);
    }
    if module.provider != "python" {
        return store.outgoing(&module.id, IMPORTS);
    }
    let sites = store.descendants(std::iter::once(module.id.as_str()));
    import_relations_for_sites(
        store,
        sites
            .into_iter()
            .filter(|site| site.kind == "site" && site.subkind.as_deref() == Some("import")),
    )
}

pub(super) fn import_end<'a>(
    store: &Store<'a>,
    edge: &EngineRelation,
    reverse: bool,
) -> Option<&'a EngineEntity> {
    let id = if reverse {
        edge.from.as_str()
    } else {
        edge.to.as_deref()?
    };
    let entity = store.get(id)?;
    if reverse && entity.kind == "site" {
        store.module_of(entity)
    } else {
        Some(entity)
    }
}

pub(super) fn scalar_equals(actual: Option<&Value>, wanted: &Value) -> bool {
    match (actual, wanted) {
        (Some(Value::Number(actual)), Value::Number(wanted)) => actual.as_f64() == wanted.as_f64(),
        (Some(actual), wanted) => !actual.is_object() && !actual.is_array() && actual == wanted,
        (None, _) => false,
    }
}
