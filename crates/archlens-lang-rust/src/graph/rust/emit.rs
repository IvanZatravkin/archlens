use std::collections::{BTreeMap, BTreeSet};

use indexmap::IndexMap;
use serde_json::{Map, Value};

use archlens_types::graph::{LimitScope, ProviderOutput};
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation, EngineRelation};

use super::syntax::Span;

pub(super) const PROVIDER: &str = "rust";

pub(super) fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// The id of a module, declaration, member, package or lint.
pub(super) fn id_of(kind: &str, file: &str, name: &str, line: u32, column: u32) -> String {
    format!("{PROVIDER}:{kind}:{file}#{name}@{line}:{column}")
}

fn site_id(subkind: &str, file: &str, span: Span) -> String {
    let Span {
        line,
        column,
        end_line,
        end_column,
    } = span;
    format!("{PROVIDER}:site.{subkind}:{file}#{line}:{column}:{end_line}:{end_column}")
}

pub(super) fn at_line(file: &str, line: u32, column: u32) -> EngineLocation {
    EngineLocation {
        file: file.to_string(),
        line,
        column,
        end_line: None,
        end_column: None,
    }
}

pub(super) fn entity(
    kind: &str,
    subkind: Option<&str>,
    id: String,
    location: EngineLocation,
    attrs: Map<String, Value>,
) -> EngineEntity {
    EngineEntity {
        id,
        kind: kind.to_string(),
        subkind: subkind.map(str::to_string),
        provider: PROVIDER.to_string(),
        name: None,
        qualified_name: None,
        exported: None,
        location,
        certainty: "syntax".to_string(),
        text: None,
        attrs: (!attrs.is_empty()).then_some(Value::Object(attrs)),
    }
}

pub(super) fn relation(
    kind: &str,
    from: &str,
    to: &str,
    location: EngineLocation,
) -> EngineRelation {
    EngineRelation {
        kind: kind.to_string(),
        from: from.to_string(),
        to: Some(to.to_string()),
        to_text: None,
        external: None,
        site: None,
        provider: PROVIDER.to_string(),
        location,
        certainty: "syntax".to_string(),
        resolved: true,
        attrs: None,
    }
}

pub(super) fn limit(kind: &str, detail: String, location: Option<EngineLocation>) -> EngineLimit {
    EngineLimit {
        provider: PROVIDER.to_string(),
        kind: kind.to_string(),
        detail,
        location,
        relation: None,
        target_file: None,
        type_only: None,
        path_kind: None,
        ..EngineLimit::default()
    }
}

#[derive(Default)]
pub(super) struct Graph {
    entities: Vec<EngineEntity>,
    relations: Vec<EngineRelation>,
    limits: Vec<EngineLimit>,
    limit_families: BTreeMap<usize, Vec<String>>,
    limit_scopes: BTreeMap<usize, LimitScope>,
    /// Module entity per file, as an index into `entities`.
    module_entities: IndexMap<String, usize>,
}

impl Graph {
    pub(super) fn register_module(&mut self, file: &str, module: EngineEntity) {
        self.module_entities
            .insert(file.to_string(), self.entities.len());
        self.entities.push(module);
    }

    pub(super) fn extend_module_attrs(&mut self, file: &str, attrs: Map<String, Value>) {
        let Some(&index) = self.module_entities.get(file) else {
            return;
        };
        if let Some(Value::Object(existing)) = &mut self.entities[index].attrs {
            existing.extend(attrs);
        }
    }

    pub(super) fn assign_module_crate(
        &mut self,
        file: &str,
        crate_name: &str,
        crate_id: &str,
    ) -> Option<(String, EngineLocation)> {
        let &index = self.module_entities.get(file)?;
        if let Some(Value::Object(attrs)) = &mut self.entities[index].attrs {
            attrs.insert("crate".to_string(), crate_name.into());
            attrs.insert("crateId".to_string(), crate_id.into());
        }
        let module = &self.entities[index];
        Some((module.id.clone(), module.location.clone()))
    }

    pub(super) fn module_files(&self) -> Vec<String> {
        self.module_entities.keys().cloned().collect()
    }

    pub(super) fn module_id(&self, file: &str) -> Option<String> {
        self.module_entities
            .get(file)
            .map(|&index| self.entities[index].id.clone())
    }

    pub(super) fn module_is_cfg_test(&self, file: &str) -> bool {
        self.module_entities.get(file).is_some_and(|&index| {
            self.entities[index]
                .attrs
                .as_ref()
                .is_some_and(|attrs| attrs["allReachableViaCfgTest"] == true)
        })
    }

    pub(super) fn push_entity(&mut self, entity: EngineEntity) {
        self.entities.push(entity);
    }

    pub(super) fn push_site(
        &mut self,
        subkind: &str,
        file: &str,
        span: Span,
        text: Option<String>,
        attrs: Map<String, Value>,
    ) -> String {
        let id = site_id(subkind, file, span);
        let location = span.location(file);
        let mut site = entity("site", Some(subkind), id.clone(), location, attrs);
        site.text = text;
        self.entities.push(site);
        id
    }

    pub(super) fn contain(&mut self, owner: &str, child: &str, location: EngineLocation) {
        self.relations
            .push(relation("contains", owner, child, location));
    }

    pub(super) fn push_relation(&mut self, relation: EngineRelation) {
        self.relations.push(relation);
    }

    pub(super) fn extend_relations(&mut self, relations: Vec<EngineRelation>) {
        self.relations.extend(relations);
    }

    pub(super) fn push_limit(&mut self, limit: EngineLimit, families: &[&str]) {
        if !families.is_empty() {
            let families = families.iter().map(|family| family.to_string()).collect();
            self.limit_families.insert(self.limits.len(), families);
        }
        self.limits.push(limit);
    }

    pub(super) fn push_scoped_limit(&mut self, limit: EngineLimit, scope: LimitScope) {
        self.limit_scopes.insert(self.limits.len(), scope);
        self.limits.push(limit);
    }

    pub(super) fn entities(&self) -> &[EngineEntity] {
        &self.entities
    }

    pub(super) fn into_output(
        self,
        collected: BTreeSet<String>,
        universe: Vec<String>,
        excluded: &[&str],
    ) -> ProviderOutput {
        ProviderOutput {
            provider: PROVIDER.to_string(),
            entities: self.entities,
            relations: self.relations,
            limits: self.limits,
            limit_families: self.limit_families,
            limit_scopes: self.limit_scopes,
            uncertain_import_sites: BTreeMap::new(),
            values: BTreeMap::new(),
            collected,
            source_globs: vec!["**/*.rs".to_string()],
            excluded_directories: excluded
                .iter()
                .map(|directory| (*directory).to_string())
                .collect(),
            universe,
            source_tree: None,
            wgsl: None,
        }
    }
}
