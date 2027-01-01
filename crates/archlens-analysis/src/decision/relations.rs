use archlens_core::model::Location;
use archlens_types::ts_types::EngineRelation;
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::extension_normaliser::{
    DecisionDomain, EntityFileIndex, EntityRef, ExtensionNormaliser, PROVIDER, engine_location,
    model_declaration_ref,
};

pub(super) struct LinkSpec<'a> {
    pub(super) from: &'a EntityRef,
    pub(super) to: Option<&'a EntityRef>,
    pub(super) role: &'a str,
    pub(super) location: &'a Location,
    pub(super) certainty: &'a str,
    pub(super) extra_attrs: Option<JsonMap<String, JsonValue>>,
    pub(super) missing_target_id: Option<&'a str>,
}

pub(super) fn link(
    normaliser: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    spec: LinkSpec<'_>,
) {
    let Some(target) = spec.to else {
        let target_decl = spec
            .missing_target_id
            .and_then(|id| index.declaration_for(id, None));
        let target_ref = spec.missing_target_id.and_then(model_declaration_ref);
        let mut subjects = vec![spec.from.id.clone()];
        if let Some(declaration) = target_decl {
            subjects.push(declaration.id.clone());
        }
        let mut paths = vec![spec.location.file.clone()];
        if let Some(declaration) = target_decl {
            paths.push(declaration.location.file.clone());
        } else if let Some((file, _, _)) = target_ref {
            paths.push(file.to_string());
        }
        normaliser.add_limit(
            format!(
                "Decision {} target is not registered for this captured snapshot.",
                spec.role
            ),
            &[
                format!("extension:{}", spec.from.subkind),
                "relation:extension-link".to_string(),
            ],
            Some(&engine_location(spec.location)),
            &subjects,
            &paths,
        );
        return;
    };
    let mut attrs = JsonMap::new();
    attrs.insert("role".to_string(), JsonValue::String(spec.role.to_string()));
    if let Some(extra) = spec.extra_attrs {
        for (key, value) in extra {
            attrs.insert(key, value);
        }
    }
    normaliser.push_relation(EngineRelation {
        to_text: None,
        external: None,
        site: None,
        kind: "extension-link".to_string(),
        from: spec.from.id.clone(),
        to: Some(target.id.clone()),
        provider: PROVIDER.to_string(),
        location: engine_location(spec.location),
        certainty: spec.certainty.to_string(),
        resolved: true,
        attrs: Some(JsonValue::Object(attrs)),
    });
}
