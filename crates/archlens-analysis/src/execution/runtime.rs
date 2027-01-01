use std::collections::{HashMap, HashSet};

use archlens_core::model::{ExecutionSnapshot, RuntimeEvent};
use archlens_types::ts_types::EngineEntity;
use serde_json::{Map, Value as JsonValue};

use super::entities::make_entity;
use super::subjects::{self, SubjectMaps};
use crate::extension_normaliser::{
    EntityFileIndex, ExecutionDomain, ExtensionNormaliser, engine_location,
};

pub(super) struct RuntimeMaps<'snapshot> {
    event_ids: HashMap<String, String>,
    event_models: HashMap<String, &'snapshot RuntimeEvent>,
    endpoint_ids: HashMap<String, String>,
}

pub(super) fn event_ids<'maps>(maps: &'maps RuntimeMaps<'_>) -> &'maps HashMap<String, String> {
    &maps.event_ids
}

pub(super) fn event_models<'maps, 'snapshot>(
    maps: &'maps RuntimeMaps<'snapshot>,
) -> &'maps HashMap<String, &'snapshot RuntimeEvent> {
    &maps.event_models
}

pub(super) fn endpoint_ids<'maps>(maps: &'maps RuntimeMaps<'_>) -> &'maps HashMap<String, String> {
    &maps.endpoint_ids
}

struct EndpointFact {
    key: String,
    entity: EngineEntity,
    owner_id: Option<String>,
}

struct RuntimeEventFact<'snapshot> {
    event: &'snapshot RuntimeEvent,
    entity: EngineEntity,
    endpoint: Option<EndpointFact>,
    endpoint_key: Option<String>,
    owner_id: Option<String>,
    context_id: Option<String>,
    procedure_id: Option<String>,
    target_context_id: Option<String>,
    callback_id: Option<String>,
    location: archlens_types::ts_types::EngineLocation,
}

pub(super) fn build_runtime_maps<'snapshot>(
    snapshot: &'snapshot ExecutionSnapshot,
    subjects: &SubjectMaps<'snapshot>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) -> RuntimeMaps<'snapshot> {
    let event_models = snapshot
        .events
        .iter()
        .map(|event| (event.id.clone(), event))
        .collect();
    let facts = build_event_facts(snapshot, subjects, index);
    let mut event_ids = HashMap::new();
    let mut endpoint_ids = HashMap::new();
    emit_event_facts(facts, &mut event_ids, &mut endpoint_ids, normaliser);
    RuntimeMaps {
        event_ids,
        event_models,
        endpoint_ids,
    }
}

fn build_event_facts<'snapshot>(
    snapshot: &'snapshot ExecutionSnapshot,
    subjects: &SubjectMaps<'snapshot>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
) -> Vec<RuntimeEventFact<'snapshot>> {
    let mut seen_endpoint_keys = HashSet::new();
    snapshot
        .events
        .iter()
        .map(|event| build_event_fact(event, subjects, index, &mut seen_endpoint_keys))
        .collect()
}

fn build_event_fact<'snapshot>(
    event: &'snapshot RuntimeEvent,
    subjects: &SubjectMaps<'snapshot>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    seen_endpoint_keys: &mut HashSet<String>,
) -> RuntimeEventFact<'snapshot> {
    let location = engine_location(&event.location);
    let endpoint_key = event.endpoint.as_deref().or(event.channel_id.as_deref());
    let endpoint = endpoint_key.and_then(|key| {
        if seen_endpoint_keys.insert(key.to_string()) {
            Some(build_event_endpoint(event, key, &location, subjects, index))
        } else {
            None
        }
    });
    let entity = build_event_entity(event, &location);
    let procedure_ids = subjects::procedure_ids(subjects);
    let owner_id = procedure_ids
        .get(&event.procedure_id)
        .map(|(id, _)| id.clone())
        .or_else(|| {
            index
                .module_for_file(&event.location.file)
                .map(|entity| entity.id.clone())
        });
    RuntimeEventFact {
        event,
        entity,
        endpoint,
        endpoint_key: endpoint_key.map(str::to_string),
        owner_id,
        context_id: subjects::context_ids(subjects)
            .get(&event.context_id)
            .map(|(id, _)| id.clone()),
        procedure_id: procedure_ids
            .get(&event.procedure_id)
            .map(|(id, _)| id.clone()),
        target_context_id: event.target_context_id.as_ref().and_then(|id| {
            subjects::context_ids(subjects)
                .get(id)
                .map(|(entity_id, _)| entity_id.clone())
        }),
        callback_id: event.callback_id.as_ref().and_then(|id| {
            procedure_ids
                .get(id)
                .map(|(entity_id, _)| entity_id.clone())
        }),
        location,
    }
}

fn build_event_endpoint(
    event: &RuntimeEvent,
    key: &str,
    location: &archlens_types::ts_types::EngineLocation,
    subjects: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
) -> EndpointFact {
    let mut attrs = Map::new();
    attrs.insert(
        "contextId".to_string(),
        JsonValue::String(event.context_id.clone()),
    );
    if let Some(channel_id) = &event.channel_id {
        attrs.insert(
            "channelId".to_string(),
            JsonValue::String(channel_id.clone()),
        );
    }
    let entity = make_entity(
        "endpoint",
        key,
        Some(event.channel_id.clone().unwrap_or_else(|| key.to_string())),
        location.clone(),
        "compiler",
        attrs,
        None,
    );
    let owner_id = subjects::procedure_ids(subjects)
        .get(&event.procedure_id)
        .map(|(id, _)| id.clone())
        .or_else(|| {
            index
                .module_for_file(&event.location.file)
                .map(|module| module.id.clone())
        });
    EndpointFact {
        key: key.to_string(),
        entity,
        owner_id,
    }
}

fn build_event_entity(
    event: &RuntimeEvent,
    location: &archlens_types::ts_types::EngineLocation,
) -> EngineEntity {
    let mut attrs = Map::new();
    attrs.insert(
        "eventKind".to_string(),
        JsonValue::String(event.kind.clone()),
    );
    attrs.insert(
        "contextId".to_string(),
        JsonValue::String(event.context_id.clone()),
    );
    attrs.insert(
        "procedureId".to_string(),
        JsonValue::String(event.procedure_id.clone()),
    );
    if let Some(value) = &event.target_context_id {
        attrs.insert(
            "targetContextId".to_string(),
            JsonValue::String(value.clone()),
        );
    }
    if let Some(value) = &event.endpoint {
        attrs.insert("endpoint".to_string(), JsonValue::String(value.clone()));
    }
    if let Some(value) = &event.channel_id {
        attrs.insert("channelId".to_string(), JsonValue::String(value.clone()));
    }
    if let Some(value) = &event.movement {
        attrs.insert("movement".to_string(), JsonValue::String(value.clone()));
    }
    if let Some(value) = &event.callback_id {
        attrs.insert("callbackId".to_string(), JsonValue::String(value.clone()));
    }
    if let Some(value) = &event.trigger {
        attrs.insert("trigger".to_string(), JsonValue::String(value.clone()));
    }
    make_entity(
        "event",
        &event.id,
        Some(event.kind.clone()),
        location.clone(),
        "compiler",
        attrs,
        Some(event.text.clone()),
    )
}

fn emit_event_facts(
    facts: Vec<RuntimeEventFact<'_>>,
    event_ids: &mut HashMap<String, String>,
    endpoint_ids: &mut HashMap<String, String>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    for mut fact in facts {
        if let Some(endpoint) = fact.endpoint.take() {
            emit_endpoint(endpoint, &fact.location, endpoint_ids, normaliser);
        }
        if let Some(key) = &fact.endpoint_key
            && let Some(ep_eid) = endpoint_ids.get(key)
        {
            super::relations::link(
                normaliser,
                ep_eid,
                "archlens.execution.endpoint",
                fact.context_id.as_deref(),
                "execution-context",
                &fact.location,
                "compiler",
            );
        }
        emit_event(fact, event_ids, endpoint_ids, normaliser);
    }
}

fn emit_endpoint(
    endpoint: EndpointFact,
    location: &archlens_types::ts_types::EngineLocation,
    endpoint_ids: &mut HashMap<String, String>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    let entity_id = normaliser.register_entity(endpoint.entity).id;
    endpoint_ids.insert(endpoint.key, entity_id.clone());
    if let Some(owner_id) = endpoint.owner_id {
        normaliser.contains(&owner_id, &entity_id, location, "compiler");
    }
}

fn emit_event(
    fact: RuntimeEventFact<'_>,
    event_ids: &mut HashMap<String, String>,
    endpoint_ids: &HashMap<String, String>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    let entity_id = normaliser.register_entity(fact.entity).id;
    event_ids.insert(fact.event.id.clone(), entity_id.clone());
    if let Some(owner_id) = fact.owner_id {
        normaliser.contains(&owner_id, &entity_id, &fact.location, "compiler");
    } else {
        normaliser.add_limit(
            "Execution event has no canonical owner.".to_string(),
            &[
                "extension:archlens.execution.event".to_string(),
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
        "archlens.execution.event",
        fact.context_id.as_deref(),
        "execution-context",
        &fact.location,
        "compiler",
    );
    super::relations::link(
        normaliser,
        &entity_id,
        "archlens.execution.event",
        fact.procedure_id.as_deref(),
        "execution-procedure",
        &fact.location,
        "compiler",
    );
    if fact.event.target_context_id.is_some() {
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.event",
            fact.target_context_id.as_deref(),
            "execution-target-context",
            &fact.location,
            "compiler",
        );
    }
    if fact.event.callback_id.is_some() {
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.event",
            fact.callback_id.as_deref(),
            "execution-receiver",
            &fact.location,
            "compiler",
        );
    }
    if let Some(key) = fact.endpoint_key {
        super::relations::link(
            normaliser,
            &entity_id,
            "archlens.execution.event",
            endpoint_ids.get(&key).map(String::as_str),
            "execution-channel",
            &fact.location,
            "compiler",
        );
    }
}
