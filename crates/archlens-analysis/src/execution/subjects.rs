mod context_candidates;

use std::collections::HashMap;

use archlens_core::model::{ExecutionContext, ExecutionProcedure, ExecutionSnapshot};
use archlens_types::ts_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value as JsonValue};

use super::entities::make_entity;
use crate::extension_normaliser::{
    EntityFileIndex, ExecutionDomain, ExtensionNormaliser, engine_location, model_declaration_ref,
};

pub(super) struct SubjectMaps<'a> {
    context_ids: HashMap<String, (String, EngineLocation)>,
    context_models: HashMap<String, &'a ExecutionContext>,
    procedure_ids: HashMap<String, (String, EngineLocation)>,
    procedure_models: HashMap<String, &'a ExecutionProcedure>,
    procedure_owners: HashMap<String, String>,
}

pub(super) fn context_ids<'a>(
    maps: &'a SubjectMaps<'_>,
) -> &'a HashMap<String, (String, EngineLocation)> {
    &maps.context_ids
}

pub(super) fn context_models<'map, 'snapshot>(
    maps: &'map SubjectMaps<'snapshot>,
) -> &'map HashMap<String, &'snapshot ExecutionContext> {
    &maps.context_models
}

pub(super) fn procedure_ids<'a>(
    maps: &'a SubjectMaps<'_>,
) -> &'a HashMap<String, (String, EngineLocation)> {
    &maps.procedure_ids
}

pub(super) fn procedure_models<'map, 'snapshot>(
    maps: &'map SubjectMaps<'snapshot>,
) -> &'map HashMap<String, &'snapshot ExecutionProcedure> {
    &maps.procedure_models
}

pub(super) fn procedure_owners<'a>(maps: &'a SubjectMaps<'_>) -> &'a HashMap<String, String> {
    &maps.procedure_owners
}

struct ProcedureOwnerResolution {
    procedure_id: String,
    procedure_entity_id: String,
    location: EngineLocation,
    containment: Option<(String, &'static str)>,
    saved_owner: Option<String>,
    missing_detail: Option<&'static str>,
}

pub(super) fn build_subject_maps<'a>(
    snapshot: &'a ExecutionSnapshot,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) -> SubjectMaps<'a> {
    let context_models = snapshot
        .contexts
        .iter()
        .map(|context| (context.id.clone(), context))
        .collect();
    let context_candidates = context_candidates::build_context_candidates(snapshot, index);
    let context_ids = context_candidates::emit_contexts(context_candidates, index, normaliser);
    emit_parent_contexts(snapshot, &context_ids, normaliser);

    let procedure_models = snapshot
        .procedures
        .iter()
        .map(|procedure| (procedure.id.clone(), procedure))
        .collect();
    let procedure_entities = build_procedure_entities(snapshot);
    let procedure_ids = emit_procedure_entities(snapshot, procedure_entities, normaliser);
    let resolutions = resolve_procedure_owners(snapshot, index, &procedure_ids);
    let procedure_owners = emit_procedure_owners(resolutions, normaliser);

    SubjectMaps {
        context_ids,
        context_models,
        procedure_ids,
        procedure_models,
        procedure_owners,
    }
}

fn emit_parent_contexts(
    snapshot: &ExecutionSnapshot,
    context_ids: &HashMap<String, (String, EngineLocation)>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    for context in &snapshot.contexts {
        if let Some(parent_id) = &context.parent_id
            && let Some((child_entity_id, child_location)) = context_ids.get(&context.id)
        {
            let parent_entity_id = context_ids.get(parent_id).map(|(id, _)| id.as_str());
            super::relations::link(
                normaliser,
                child_entity_id,
                "archlens.execution.context",
                parent_entity_id,
                "execution-parent-context",
                child_location,
                "syntax",
            );
        }
    }
}

fn build_procedure_entities(snapshot: &ExecutionSnapshot) -> Vec<EngineEntity> {
    snapshot
        .procedures
        .iter()
        .map(|procedure| {
            let mut attrs = Map::new();
            attrs.insert(
                "procedureKind".to_string(),
                JsonValue::String(procedure.kind.clone()),
            );
            attrs.insert(
                "file".to_string(),
                JsonValue::String(procedure.file.clone()),
            );
            if let Some(symbol_id) = &procedure.symbol_id {
                attrs.insert("symbolId".to_string(), JsonValue::String(symbol_id.clone()));
            }
            let certainty = if procedure.symbol_id.is_some() {
                "compiler"
            } else {
                "syntax"
            };
            make_entity(
                "procedure",
                &procedure.id,
                Some(procedure.name.clone()),
                engine_location(&procedure.location),
                certainty,
                attrs,
                None,
            )
        })
        .collect()
}

fn emit_procedure_entities(
    snapshot: &ExecutionSnapshot,
    entities: Vec<EngineEntity>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) -> HashMap<String, (String, EngineLocation)> {
    snapshot
        .procedures
        .iter()
        .zip(entities)
        .map(|(procedure, entity)| {
            let location = entity.location.clone();
            let entity_id = normaliser.register_entity(entity).id;
            (procedure.id.clone(), (entity_id, location))
        })
        .collect()
}

fn resolve_procedure_owners(
    snapshot: &ExecutionSnapshot,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    procedure_ids: &HashMap<String, (String, EngineLocation)>,
) -> Vec<ProcedureOwnerResolution> {
    snapshot
        .procedures
        .iter()
        .map(|procedure| {
            let (procedure_entity_id, location) = procedure_ids.get(&procedure.id).unwrap();
            resolve_procedure_owner(
                procedure,
                index,
                procedure_ids,
                procedure_entity_id,
                location,
            )
        })
        .collect()
}

fn resolve_procedure_owner(
    procedure: &ExecutionProcedure,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    procedure_ids: &HashMap<String, (String, EngineLocation)>,
    procedure_entity_id: &str,
    location: &EngineLocation,
) -> ProcedureOwnerResolution {
    let module = index.module_for_file(&procedure.file);
    if procedure.kind == "module" {
        return match module {
            Some(module) => ProcedureOwnerResolution::owned(
                procedure,
                procedure_entity_id,
                location,
                &module.id,
                "syntax",
            ),
            None => ProcedureOwnerResolution::missing(
                procedure,
                procedure_entity_id,
                location,
                "Execution module procedure has no canonical module owner.",
            ),
        };
    }
    if let Some(symbol_id) = &procedure.symbol_id {
        if let Some(declaration) = index.declaration_for(symbol_id, Some(&procedure.location)) {
            return ProcedureOwnerResolution::owned(
                procedure,
                procedure_entity_id,
                location,
                &declaration.id,
                "compiler",
            );
        }
        let nested_local = model_declaration_ref(symbol_id)
            .is_some_and(|(_, kind, name)| kind == "variable" && name.contains('.'));
        if nested_local && let Some(module) = module {
            return ProcedureOwnerResolution::owned(
                procedure,
                procedure_entity_id,
                location,
                &module.id,
                "syntax",
            );
        }
        return ProcedureOwnerResolution {
            procedure_id: procedure.id.clone(),
            procedure_entity_id: procedure_entity_id.to_string(),
            location: location.clone(),
            containment: module.map(|module| (module.id.clone(), "syntax")),
            saved_owner: None,
            missing_detail: Some("Execution procedure has no matching canonical declaration."),
        };
    }
    let owner_id = if procedure.kind == "initializer" {
        procedure
            .id
            .rfind("::initializer")
            .filter(|&index| index > 0)
            .map(|index| &procedure.id[..index])
            .and_then(|class_id| index.declaration_for(class_id, Some(&procedure.location)))
            .or(module)
            .map(|entity| entity.id.clone())
    } else if procedure.kind == "callback" {
        procedure
            .id
            .rfind("::callback")
            .filter(|&index| index > 0)
            .map(|index| &procedure.id[..index])
            .and_then(|parent_id| procedure_ids.get(parent_id).map(|(id, _)| id.clone()))
            .or_else(|| module.map(|entity| entity.id.clone()))
    } else {
        module.map(|entity| entity.id.clone())
    };
    match owner_id {
        Some(owner_id) => ProcedureOwnerResolution::owned(
            procedure,
            procedure_entity_id,
            location,
            &owner_id,
            "syntax",
        ),
        None => ProcedureOwnerResolution::missing(
            procedure,
            procedure_entity_id,
            location,
            "Execution procedure has no canonical owner.",
        ),
    }
}

fn emit_procedure_owners(
    resolutions: Vec<ProcedureOwnerResolution>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) -> HashMap<String, String> {
    let mut owners = HashMap::new();
    for resolution in resolutions {
        if let Some((owner_id, certainty)) = &resolution.containment {
            normaliser.contains(
                owner_id,
                &resolution.procedure_entity_id,
                &resolution.location,
                certainty,
            );
        }
        if let Some(detail) = resolution.missing_detail {
            normaliser.add_limit(
                detail.to_string(),
                &[
                    "extension:archlens.execution.procedure".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&resolution.location),
                std::slice::from_ref(&resolution.procedure_entity_id),
                std::slice::from_ref(&resolution.location.file),
            );
        }
        if let Some(owner_id) = resolution.saved_owner {
            owners.insert(resolution.procedure_id, owner_id);
        }
    }
    owners
}

impl ProcedureOwnerResolution {
    fn owned(
        procedure: &ExecutionProcedure,
        procedure_entity_id: &str,
        location: &EngineLocation,
        owner_id: &str,
        certainty: &'static str,
    ) -> Self {
        Self {
            procedure_id: procedure.id.clone(),
            procedure_entity_id: procedure_entity_id.to_string(),
            location: location.clone(),
            containment: Some((owner_id.to_string(), certainty)),
            saved_owner: Some(owner_id.to_string()),
            missing_detail: None,
        }
    }

    fn missing(
        procedure: &ExecutionProcedure,
        procedure_entity_id: &str,
        location: &EngineLocation,
        detail: &'static str,
    ) -> Self {
        Self {
            procedure_id: procedure.id.clone(),
            procedure_entity_id: procedure_entity_id.to_string(),
            location: location.clone(),
            containment: None,
            saved_owner: None,
            missing_detail: Some(detail),
        }
    }
}
