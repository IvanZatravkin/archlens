use std::collections::{HashMap, HashSet};
use std::marker::PhantomData;

use archlens_core::js::encode_uri_component;
use archlens_core::model::Location;
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation, EngineRelation};
use serde_json::{Map, Value as JsonValue};

pub(crate) const PROVIDER: &str = "typescript";

pub(crate) trait Domain {
    const NAME: &str;
    const FILE_OWNER: bool;
    const NAMELESS_MEMBER_PREFIX: bool;
}

pub(crate) struct ExecutionDomain;

impl Domain for ExecutionDomain {
    const NAME: &str = "execution";
    const FILE_OWNER: bool = true;
    const NAMELESS_MEMBER_PREFIX: bool = false;
}

pub(crate) struct DecisionDomain;

impl Domain for DecisionDomain {
    const NAME: &str = "decision";
    const FILE_OWNER: bool = false;
    const NAMELESS_MEMBER_PREFIX: bool = true;
}

const MEMBER_KINDS: &[&str] = &["method", "constructor", "property"];

fn member_subkind_matches(model_kind: &str, entity_subkind: Option<&str>) -> bool {
    match (model_kind, entity_subkind) {
        (_, Some("member")) => true,
        (kind, Some(subkind)) if kind == subkind => true,
        ("property", Some("getter" | "setter" | "type-member" | "signature")) => true,
        ("method" | "constructor", Some("signature" | "type-member")) => true,
        _ => false,
    }
}

pub(crate) struct EntityFileIndex<'a, D: Domain> {
    module_by_file: HashMap<&'a str, &'a EngineEntity>,
    entities_by_file: HashMap<&'a str, Vec<&'a EngineEntity>>,
    parent_of: HashMap<&'a str, &'a EngineEntity>,
    domain: PhantomData<D>,
}

impl<'a, D: Domain> EntityFileIndex<'a, D> {
    pub(crate) fn new(
        base_entities: &'a [EngineEntity],
        base_relations: &'a [EngineRelation],
    ) -> Self {
        let mut by_id = HashMap::new();
        let mut module_by_file = HashMap::new();
        let mut entities_by_file: HashMap<&'a str, Vec<&'a EngineEntity>> = HashMap::new();
        for item in base_entities {
            by_id.insert(item.id.as_str(), item);
            if item.kind == "module" {
                module_by_file
                    .entry(item.location.file.as_str())
                    .or_insert(item);
            }
            entities_by_file
                .entry(item.location.file.as_str())
                .or_default()
                .push(item);
        }
        let mut parent_of = HashMap::new();
        for relation in base_relations {
            if relation.kind != "contains" {
                continue;
            }
            if let Some(to) = relation.to.as_deref()
                && !parent_of.contains_key(to)
                && let Some(&parent) = by_id.get(relation.from.as_str())
            {
                parent_of.insert(to, parent);
            }
        }
        Self {
            module_by_file,
            entities_by_file,
            parent_of,
            domain: PhantomData,
        }
    }

    pub(crate) fn module_for_file(&self, file: &str) -> Option<&'a EngineEntity> {
        self.module_by_file.get(file).copied()
    }

    pub(crate) fn declaration_for(
        &self,
        id: &str,
        loc: Option<&Location>,
    ) -> Option<&'a EngineEntity> {
        if D::FILE_OWNER
            && let Some(file) = id.strip_suffix("#file")
        {
            return self.module_for_file(file);
        }
        let (file, kind, qualified_name) = model_declaration_ref(id)?;
        let is_member_ref = MEMBER_KINDS.contains(&kind);
        let (owner_qn, member_name) = match qualified_name.rfind('.') {
            Some(dot) => (Some(&qualified_name[..dot]), &qualified_name[dot + 1..]),
            None => (None, qualified_name),
        };
        let candidates = self.entities_by_file.get(file)?;
        let matches: Vec<&'a EngineEntity> = candidates
            .iter()
            .copied()
            .filter(|candidate| {
                if is_member_ref {
                    if candidate.kind != "member" {
                        return false;
                    }
                    if !member_subkind_matches(kind, candidate.subkind.as_deref()) {
                        return false;
                    }
                    let identity_matches = candidate
                        .qualified_name
                        .as_deref()
                        .or(candidate.name.as_deref())
                        == Some(qualified_name)
                        || (owner_qn.is_some()
                            && candidate.qualified_name.is_none()
                            && candidate.name.as_deref() == Some(member_name));
                    identity_matches && self.matches_member_owner(candidate, file, owner_qn)
                } else {
                    candidate.kind == "declaration"
                        && candidate.subkind.as_deref() == Some(kind)
                        && candidate
                            .qualified_name
                            .as_deref()
                            .or(candidate.name.as_deref())
                            == Some(qualified_name)
                }
            })
            .collect();
        if matches.is_empty() {
            return None;
        }
        if matches.len() == 1 || loc.is_none() {
            return Some(matches[0]);
        }
        let location = loc.unwrap();
        matches
            .iter()
            .copied()
            .find(|candidate| {
                candidate.location.line == location.line
                    && candidate.location.column == location.column
            })
            .or_else(|| Some(matches[0]))
    }

    fn matches_member_owner(
        &self,
        candidate: &EngineEntity,
        file: &str,
        owner_qualified_name: Option<&str>,
    ) -> bool {
        let Some(owner_qn) = owner_qualified_name else {
            return true;
        };
        let Some(&owner) = self.parent_of.get(candidate.id.as_str()) else {
            let expected = format!("{owner_qn}.{}", candidate.name.as_deref().unwrap_or(""));
            let prefix = format!("{owner_qn}.");
            return candidate.qualified_name.as_deref() == Some(expected.as_str())
                || (D::NAMELESS_MEMBER_PREFIX
                    && candidate.name.is_none()
                    && candidate
                        .qualified_name
                        .as_deref()
                        .is_some_and(|name| name.starts_with(prefix.as_str())));
        };
        if owner.location.file != file {
            return false;
        }
        if owner.kind == "module" {
            return owner_qn.starts_with("<class@");
        }
        if owner_qn.starts_with("<class@") && owner.name.as_deref() == Some("default") {
            return true;
        }
        owner.qualified_name.as_deref().or(owner.name.as_deref()) == Some(owner_qn)
    }
}

pub(crate) fn model_declaration_ref(id: &str) -> Option<(&str, &str, &str)> {
    let hash = id.find('#')?;
    let colon = id[hash + 1..].find(':')? + hash + 1;
    Some((&id[..hash], &id[hash + 1..colon], &id[colon + 1..]))
}

pub(crate) fn engine_location(location: &Location) -> EngineLocation {
    EngineLocation {
        file: location.file.clone(),
        line: location.line,
        column: location.column,
        end_line: Some(location.end_line),
        end_column: location.end_column,
    }
}

#[derive(Clone)]
pub(crate) struct EntityRef {
    pub(crate) id: String,
    pub(crate) subkind: String,
}

impl EntityRef {
    pub(crate) fn from_entity(entity: &EngineEntity) -> Self {
        Self {
            id: entity.id.clone(),
            subkind: entity.subkind.clone().unwrap_or_default(),
        }
    }
}

pub(crate) struct NormalisedParts {
    pub(crate) entities: Vec<EngineEntity>,
    pub(crate) relations: Vec<EngineRelation>,
    pub(crate) limits: Vec<EngineLimit>,
    pub(crate) limit_scopes: Vec<Option<String>>,
}

pub(crate) struct ExtensionNormaliser<D: Domain> {
    entities: Vec<EngineEntity>,
    relations: Vec<EngineRelation>,
    limits: Vec<EngineLimit>,
    limit_scopes: Vec<Option<String>>,
    seen_entities: HashSet<String>,
    seen_relations: HashSet<String>,
    domain: PhantomData<D>,
}

impl<D: Domain> ExtensionNormaliser<D> {
    pub(crate) fn new() -> Self {
        Self {
            entities: Vec::new(),
            relations: Vec::new(),
            limits: Vec::new(),
            limit_scopes: Vec::new(),
            seen_entities: HashSet::new(),
            seen_relations: HashSet::new(),
            domain: PhantomData,
        }
    }

    pub(crate) fn extension_id(kind: &str, model_id: &str) -> String {
        format!(
            "{PROVIDER}:extension:archlens.{}.{kind}:{}",
            D::NAME,
            encode_uri_component(model_id)
        )
    }

    pub(crate) fn register_entity(&mut self, entity: EngineEntity) -> EntityRef {
        let reference = EntityRef::from_entity(&entity);
        if self.seen_entities.insert(entity.id.clone()) {
            self.entities.push(entity);
        }
        reference
    }

    pub(crate) fn add_limit(
        &mut self,
        detail: String,
        limit_families: &[String],
        location: Option<&EngineLocation>,
        subjects: &[String],
        paths: &[String],
    ) {
        self.limits.push(EngineLimit {
            path_kind: None,
            provider: PROVIDER.to_string(),
            kind: "not-collected".to_string(),
            detail,
            location: location.map(|location| EngineLocation {
                file: location.file.clone(),
                line: location.line,
                column: location.column,
                end_line: None,
                end_column: None,
            }),
            relation: None,
            target_file: None,
            type_only: None,
            ..EngineLimit::default()
        });
        self.limit_scopes
            .push(format_limit_scope(limit_families, paths, subjects));
    }

    pub(crate) fn contains(
        &mut self,
        from_id: &str,
        to_id: &str,
        location: &EngineLocation,
        certainty: &str,
    ) {
        self.push_relation(EngineRelation {
            to_text: None,
            external: None,
            site: None,
            kind: "contains".to_string(),
            from: from_id.to_string(),
            to: Some(to_id.to_string()),
            provider: PROVIDER.to_string(),
            location: location.clone(),
            certainty: certainty.to_string(),
            resolved: true,
            attrs: None,
        });
    }

    pub(crate) fn push_relation(&mut self, relation: EngineRelation) {
        if self.seen_relations.insert(relation_identity(&relation)) {
            self.relations.push(relation);
        }
    }

    pub(crate) fn finish(self) -> NormalisedParts {
        NormalisedParts {
            entities: self.entities,
            relations: self.relations,
            limits: self.limits,
            limit_scopes: self.limit_scopes,
        }
    }
}

fn dedupe_ordered(items: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if seen.insert(item.as_str()) {
            out.push(item.as_str());
        }
    }
    out
}

fn format_limit_scope(
    limit_families: &[String],
    paths: &[String],
    subjects: &[String],
) -> Option<String> {
    let families = dedupe_ordered(limit_families);
    let paths = dedupe_ordered(paths);
    let subjects = dedupe_ordered(subjects);
    let mut object = Map::new();
    object.insert(
        "families".to_string(),
        JsonValue::Array(
            families
                .into_iter()
                .map(|value| JsonValue::String(value.to_string()))
                .collect(),
        ),
    );
    if !paths.is_empty() {
        object.insert(
            "paths".to_string(),
            JsonValue::Array(
                paths
                    .into_iter()
                    .map(|value| JsonValue::String(value.to_string()))
                    .collect(),
            ),
        );
    }
    if !subjects.is_empty() {
        object.insert(
            "subjects".to_string(),
            JsonValue::Array(
                subjects
                    .into_iter()
                    .map(|value| JsonValue::String(value.to_string()))
                    .collect(),
            ),
        );
    }
    serde_json::to_string(&JsonValue::Object(object)).ok()
}

fn relation_identity(relation: &EngineRelation) -> String {
    let role = relation
        .attrs
        .as_ref()
        .and_then(|value| value.get("role"))
        .and_then(|value| value.as_str())
        .map(|role| format!(":{role}"))
        .unwrap_or_default();
    format!(
        "{}:{}>{}@{}:{}:{}{role}",
        relation.kind,
        relation.from,
        relation.to.as_deref().unwrap_or(""),
        relation.location.file,
        relation.location.line,
        relation.location.column
    )
}
