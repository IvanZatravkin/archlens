use std::collections::HashMap;

use archlens_core::model::{ExecutionContext, ExecutionSnapshot};
use archlens_types::ts_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value as JsonValue};

use super::super::entities::make_entity;
use crate::extension_normaliser::{
    EntityFileIndex, ExecutionDomain, ExtensionNormaliser, engine_location,
};

pub(super) struct ContextCandidate<'snapshot, 'entity> {
    context: &'snapshot ExecutionContext,
    location: Option<EngineLocation>,
    module_owner: Option<&'entity EngineEntity>,
    entity: Option<EngineEntity>,
}

pub(super) fn build_context_candidates<'snapshot, 'entity>(
    snapshot: &'snapshot ExecutionSnapshot,
    index: &EntityFileIndex<'entity, ExecutionDomain>,
) -> Vec<ContextCandidate<'snapshot, 'entity>> {
    snapshot
        .contexts
        .iter()
        .map(|context| {
            let module_owner = index.module_for_file(&context.entry_file);
            let location = match (&context.location, module_owner) {
                (Some(location), _) => Some(engine_location(location)),
                (None, Some(module)) => Some(module.location.clone()),
                (None, None) => None,
            };
            let entity = location.as_ref().map(|location| {
                let mut attrs = Map::new();
                attrs.insert(
                    "runtimeKind".to_string(),
                    JsonValue::String(context.kind.clone()),
                );
                attrs.insert(
                    "entryFile".to_string(),
                    JsonValue::String(context.entry_file.clone()),
                );
                attrs.insert(
                    "entrySource".to_string(),
                    JsonValue::String(context.entry_source.clone()),
                );
                attrs.insert("mode".to_string(), JsonValue::String(context.mode.clone()));
                attrs.insert("family".to_string(), JsonValue::Bool(context.family));
                if let Some(parent_id) = &context.parent_id {
                    attrs.insert("parentId".to_string(), JsonValue::String(parent_id.clone()));
                }
                let certainty = if context.entry_source == "worker-construction" {
                    "compiler"
                } else {
                    "syntax"
                };
                make_entity(
                    "context",
                    &context.id,
                    Some(context.label.clone()),
                    location.clone(),
                    certainty,
                    attrs,
                    None,
                )
            });
            ContextCandidate {
                context,
                location,
                module_owner,
                entity,
            }
        })
        .collect()
}

pub(super) fn emit_contexts<'snapshot, 'entity>(
    candidates: Vec<ContextCandidate<'snapshot, 'entity>>,
    index: &EntityFileIndex<'entity, ExecutionDomain>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) -> HashMap<String, (String, EngineLocation)> {
    let mut ids = HashMap::new();
    for candidate in candidates {
        let Some(location) = candidate.location else {
            normaliser.add_limit(
                format!(
                    "Execution context {} has no captured location.",
                    candidate.context.label
                ),
                &[
                    "extension".to_string(),
                    "extension:archlens.execution.context".to_string(),
                    "relation:extension-link".to_string(),
                ],
                None,
                &[],
                std::slice::from_ref(&candidate.context.entry_file),
            );
            continue;
        };
        let entity_id = normaliser.register_entity(candidate.entity.unwrap()).id;
        ids.insert(
            candidate.context.id.clone(),
            (entity_id.clone(), location.clone()),
        );
        let owner = index
            .module_for_file(&location.file)
            .or(candidate.module_owner);
        if let Some(owner) = owner {
            normaliser.contains(&owner.id, &entity_id, &location, "syntax");
        } else {
            normaliser.add_limit(
                format!(
                    "Execution context {} has no canonical module owner.",
                    candidate.context.label
                ),
                &[
                    "extension:archlens.execution.context".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&location),
                &[entity_id],
                std::slice::from_ref(&location.file),
            );
        }
    }
    ids
}
