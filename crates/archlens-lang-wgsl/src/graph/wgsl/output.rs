use archlens_types::graph::ProviderOutput;
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation, EngineRelation};

#[derive(Default)]
pub(super) struct Output(ProviderOutput);

impl Output {
    pub(super) fn limit(
        &mut self,
        file: &str,
        detail: String,
        families: &[&str],
        kind: &str,
        at: Option<(u32, u32)>,
    ) {
        let (line, column) = at.unwrap_or_default();
        self.push(
            EngineLimit {
                provider: "wgsl".to_owned(),
                kind: kind.to_owned(),
                detail,
                location: Some(location(file, line, column)),
                relation: None,
                target_file: None,
                type_only: None,
                path_kind: None,
                ..EngineLimit::default()
            },
            families.iter().map(|family| (*family).to_owned()).collect(),
        );
    }

    pub(super) fn push(&mut self, limit: EngineLimit, families: Vec<String>) {
        self.0.limit_families.insert(self.0.limits.len(), families);
        self.0.limits.push(limit);
    }

    pub(super) fn entity(&mut self, entity: EngineEntity) {
        self.0.entities.push(entity);
    }

    pub(super) fn relation(&mut self, relation: EngineRelation) {
        self.0.relations.push(relation);
    }

    pub(super) fn contains(&mut self, from: &str, to: &str, at: &EngineLocation) {
        self.relation(EngineRelation {
            kind: "contains".to_owned(),
            from: from.to_owned(),
            to: Some(to.to_owned()),
            to_text: None,
            external: None,
            site: None,
            provider: "wgsl".to_owned(),
            location: at.clone(),
            certainty: "syntax".to_owned(),
            resolved: true,
            attrs: None,
        });
    }

    pub(super) fn finish(self) -> ProviderOutput {
        self.0
    }
}

pub(super) fn location(file: &str, line: u32, column: u32) -> EngineLocation {
    EngineLocation {
        file: file.to_owned(),
        line,
        column,
        end_line: None,
        end_column: None,
    }
}

pub(super) fn entity(id: String, kind: &str, location: EngineLocation) -> EngineEntity {
    EngineEntity {
        id,
        kind: kind.to_owned(),
        subkind: None,
        provider: "wgsl".to_owned(),
        name: None,
        qualified_name: None,
        exported: None,
        location,
        certainty: "syntax".to_owned(),
        text: None,
        attrs: None,
    }
}

pub(super) fn module_id(file: &str) -> String {
    format!("wgsl:module:{file}#module@1:1")
}
