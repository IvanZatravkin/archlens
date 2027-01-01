use archlens_core::model::{ExecutionBinding, ExecutionSnapshot, Reachability};
use archlens_types::ts_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value as JsonValue};

use super::entities::make_entity;
use super::subjects::{self, SubjectMaps};
use crate::extension_normaliser::{
    EntityFileIndex, ExecutionDomain, ExtensionNormaliser, engine_location,
};

struct ReachFact {
    entity: EngineEntity,
    location: EngineLocation,
    owner_id: Option<String>,
    context_id: Option<String>,
    procedure_id: Option<String>,
    has_caller: bool,
    caller_id: Option<String>,
}

struct BindingFact {
    entity: EngineEntity,
    location: EngineLocation,
    owner_id: Option<String>,
    context_id: Option<String>,
    target_id: Option<String>,
    caller_id: Option<String>,
}

pub(super) fn emit_reaches(
    snapshot: &ExecutionSnapshot,
    maps: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    let facts = build_reach_facts(snapshot, maps, index);
    emit_reach_facts(facts, normaliser);
}

fn build_reach_facts(
    snapshot: &ExecutionSnapshot,
    maps: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
) -> Vec<ReachFact> {
    snapshot
        .reachable
        .iter()
        .map(|reach| build_reach_fact(reach, maps, index))
        .collect()
}

fn build_reach_fact(
    reach: &Reachability,
    maps: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
) -> ReachFact {
    let location = engine_location(&reach.location);
    let mut attrs = Map::new();
    attrs.insert(
        "contextId".to_string(),
        JsonValue::String(reach.context_id.clone()),
    );
    attrs.insert(
        "procedureId".to_string(),
        JsonValue::String(reach.procedure_id.clone()),
    );
    attrs.insert("via".to_string(), JsonValue::String(reach.via.clone()));
    attrs.insert(
        "trigger".to_string(),
        JsonValue::String(reach.trigger.clone()),
    );
    if let Some(from_procedure) = &reach.from_procedure {
        attrs.insert(
            "fromProcedure".to_string(),
            JsonValue::String(from_procedure.clone()),
        );
    }
    if let Some(policy) = reach.policy {
        attrs.insert("policy".to_string(), JsonValue::Bool(policy));
    }
    let name = if reach.trigger.is_empty() {
        reach.via.clone()
    } else {
        reach.trigger.clone()
    };
    let entity = make_entity(
        "reach",
        &reach.id,
        Some(name),
        location.clone(),
        "compiler",
        attrs,
        None,
    );
    let procedure_ids = subjects::procedure_ids(maps);
    let owner_id = reach
        .from_procedure
        .as_ref()
        .and_then(|id| {
            procedure_ids
                .get(id)
                .map(|(entity_id, _)| entity_id.clone())
        })
        .or_else(|| {
            procedure_ids
                .get(&reach.procedure_id)
                .map(|(entity_id, _)| entity_id.clone())
        })
        .or_else(|| {
            index
                .module_for_file(&reach.location.file)
                .map(|entity| entity.id.clone())
        });
    ReachFact {
        entity,
        location,
        owner_id,
        context_id: subjects::context_ids(maps)
            .get(&reach.context_id)
            .map(|(id, _)| id.clone()),
        procedure_id: procedure_ids
            .get(&reach.procedure_id)
            .map(|(id, _)| id.clone()),
        has_caller: reach.from_procedure.is_some(),
        caller_id: reach.from_procedure.as_ref().and_then(|id| {
            procedure_ids
                .get(id)
                .map(|(entity_id, _)| entity_id.clone())
        }),
    }
}

fn emit_reach_facts(facts: Vec<ReachFact>, normaliser: &mut ExtensionNormaliser<ExecutionDomain>) {
    for fact in facts {
        let entity_id = normaliser.register_entity(fact.entity).id;
        if let Some(owner_id) = fact.owner_id {
            normaliser.contains(&owner_id, &entity_id, &fact.location, "compiler");
        } else {
            normaliser.add_limit(
                "Execution reachability fact has no canonical owner.".to_string(),
                &[
                    "extension:archlens.execution.reach".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&fact.location),
                std::slice::from_ref(&entity_id),
                std::slice::from_ref(&fact.location.file),
            );
        }
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.reach",
            fact.context_id.as_deref(),
            "execution-context",
            &fact.location,
            "compiler",
        );
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.reach",
            fact.procedure_id.as_deref(),
            "execution-procedure",
            &fact.location,
            "compiler",
        );
        if fact.has_caller {
            super::relations::link(
                normaliser,
                &entity_id,
                "archlens.execution.reach",
                fact.caller_id.as_deref(),
                "execution-caller",
                &fact.location,
                "compiler",
            );
        }
    }
}

pub(super) fn emit_bindings(
    snapshot: &ExecutionSnapshot,
    maps: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    let facts = build_binding_facts(snapshot, maps, index);
    emit_binding_facts(facts, normaliser);
}

fn build_binding_facts(
    snapshot: &ExecutionSnapshot,
    maps: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
) -> Vec<BindingFact> {
    snapshot
        .bindings
        .iter()
        .map(|binding| build_binding_fact(binding, maps, index))
        .collect()
}

fn build_binding_fact(
    binding: &ExecutionBinding,
    maps: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
) -> BindingFact {
    let location = engine_location(&binding.location);
    let mut attrs = Map::new();
    attrs.insert(
        "contextId".to_string(),
        JsonValue::String(binding.context_id.clone()),
    );
    attrs.insert(
        "targetId".to_string(),
        JsonValue::String(binding.target_id.clone()),
    );
    attrs.insert(
        "callerId".to_string(),
        JsonValue::String(binding.caller_id.clone()),
    );
    attrs.insert(
        "parameter".to_string(),
        JsonValue::String(binding.parameter.clone()),
    );
    attrs.insert(
        "argument".to_string(),
        JsonValue::String(binding.argument.clone()),
    );
    if !binding.value_kinds.is_empty() {
        attrs.insert(
            "valueKinds".to_string(),
            JsonValue::String(binding.value_kinds.join(",")),
        );
    }
    let entity = make_entity(
        "binding",
        &binding.id,
        Some(format!("{}={}", binding.parameter, binding.argument)),
        location.clone(),
        "compiler",
        attrs,
        None,
    );
    let procedure_ids = subjects::procedure_ids(maps);
    let owner_id = procedure_ids
        .get(&binding.caller_id)
        .map(|(id, _)| id.clone())
        .or_else(|| {
            index
                .module_for_file(&binding.location.file)
                .map(|entity| entity.id.clone())
        });
    BindingFact {
        entity,
        location,
        owner_id,
        context_id: subjects::context_ids(maps)
            .get(&binding.context_id)
            .map(|(id, _)| id.clone()),
        target_id: procedure_ids
            .get(&binding.target_id)
            .map(|(id, _)| id.clone()),
        caller_id: procedure_ids
            .get(&binding.caller_id)
            .map(|(id, _)| id.clone()),
    }
}

fn emit_binding_facts(
    facts: Vec<BindingFact>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    for fact in facts {
        let entity_id = normaliser.register_entity(fact.entity).id;
        if let Some(owner_id) = fact.owner_id {
            normaliser.contains(&owner_id, &entity_id, &fact.location, "compiler");
        } else {
            normaliser.add_limit(
                "Execution binding has no canonical owner.".to_string(),
                &[
                    "extension:archlens.execution.binding".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&fact.location),
                std::slice::from_ref(&entity_id),
                std::slice::from_ref(&fact.location.file),
            );
        }
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.binding",
            fact.context_id.as_deref(),
            "execution-context",
            &fact.location,
            "compiler",
        );
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.binding",
            fact.target_id.as_deref(),
            "execution-procedure",
            &fact.location,
            "compiler",
        );
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.binding",
            fact.caller_id.as_deref(),
            "execution-caller",
            &fact.location,
            "compiler",
        );
    }
}
