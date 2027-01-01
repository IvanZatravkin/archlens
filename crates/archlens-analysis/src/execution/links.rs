use std::collections::HashMap;

use archlens_core::model::{ExecutionSnapshot, MessageLink, RuntimeEvent};
use archlens_types::ts_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value as JsonValue};

use super::entities::make_entity;
use super::runtime::{self, RuntimeMaps};
use super::subjects::{self, SubjectMaps};
use crate::extension_normaliser::{
    EntityFileIndex, ExecutionDomain, ExtensionNormaliser, engine_location,
};

struct FallbackEndpoint {
    entity: EngineEntity,
    owner_id: Option<String>,
    context_id: Option<String>,
    location: EngineLocation,
}

struct MissingMessage {
    detail: String,
    subjects: Vec<String>,
    paths: Vec<String>,
}

struct MessageEnv<'a, 'b, 'snapshot> {
    subjects: &'a SubjectMaps<'snapshot>,
    runtime_maps: &'a RuntimeMaps<'snapshot>,
    index: &'a EntityFileIndex<'b, ExecutionDomain>,
}

struct LocatedMessage {
    location: EngineLocation,
    fallback_endpoint: Option<FallbackEndpoint>,
    entity: EngineEntity,
    owner_id: Option<String>,
    links: MessageLinks,
}

struct MessageLinks {
    send_id: Option<String>,
    receive_id: Option<String>,
    source_context_id: Option<String>,
    target_context_id: Option<String>,
    send_endpoint_id: Option<String>,
    peer_endpoint: Option<(String, Option<String>)>,
}

pub(super) fn emit_messages(
    snapshot: &ExecutionSnapshot,
    subjects: &SubjectMaps<'_>,
    runtime_maps: &RuntimeMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    let mut endpoint_ids = runtime::endpoint_ids(runtime_maps).clone();
    for message in &snapshot.messages {
        let event_models = runtime::event_models(runtime_maps);
        let send_event = event_models.get(&message.send_id).copied();
        let receive_event = event_models.get(&message.receive_id).copied();
        let location = send_event
            .or(receive_event)
            .map(|event| engine_location(&event.location));
        let Some(location) = location else {
            emit_missing_message(build_missing_message(message, subjects), normaliser);
            continue;
        };
        let located = build_located_message(
            message,
            (send_event, receive_event),
            location,
            &MessageEnv {
                subjects,
                runtime_maps,
                index,
            },
            &mut endpoint_ids,
        );
        emit_located_message(located, normaliser);
    }
}

fn build_missing_message(message: &MessageLink, subjects: &SubjectMaps<'_>) -> MissingMessage {
    let context_ids = subjects::context_ids(subjects);
    let context_models = subjects::context_models(subjects);
    let subjects = [
        context_ids
            .get(&message.source_context)
            .map(|(id, _)| id.clone()),
        context_ids
            .get(&message.target_context)
            .map(|(id, _)| id.clone()),
    ]
    .into_iter()
    .flatten()
    .collect();
    let paths = [
        context_models
            .get(&message.source_context)
            .map(|context| context.entry_file.clone()),
        context_models
            .get(&message.target_context)
            .map(|context| context.entry_file.clone()),
    ]
    .into_iter()
    .flatten()
    .collect();
    MissingMessage {
        detail: format!(
            "Execution message {} has no captured send or receive event location.",
            message.channel_id
        ),
        subjects,
        paths,
    }
}

fn build_located_message(
    message: &MessageLink,
    events: (Option<&RuntimeEvent>, Option<&RuntimeEvent>),
    location: EngineLocation,
    env: &MessageEnv<'_, '_, '_>,
    endpoint_ids: &mut HashMap<String, String>,
) -> LocatedMessage {
    let (send_event, receive_event) = events;
    let MessageEnv {
        subjects,
        runtime_maps,
        index,
    } = *env;
    let send_endpoint_key = send_event
        .and_then(|event| event.endpoint.as_deref().or(event.channel_id.as_deref()))
        .unwrap_or(&message.channel_id);
    let fallback_endpoint = if endpoint_ids.contains_key(send_endpoint_key) {
        None
    } else {
        let fallback = build_fallback_endpoint(
            message,
            send_event,
            send_endpoint_key,
            &location,
            subjects,
            index,
        );
        endpoint_ids.insert(send_endpoint_key.to_string(), fallback.entity.id.clone());
        Some(fallback)
    };
    let procedure_ids = subjects::procedure_ids(subjects);
    let owner_id = send_event
        .and_then(|event| {
            procedure_ids
                .get(&event.procedure_id)
                .map(|(id, _)| id.clone())
        })
        .or_else(|| {
            receive_event.and_then(|event| {
                procedure_ids
                    .get(&event.procedure_id)
                    .map(|(id, _)| id.clone())
            })
        })
        .or_else(|| {
            index
                .module_for_file(&location.file)
                .map(|entity| entity.id.clone())
        });
    let entity = build_message_entity(message, &location);
    let context_ids = subjects::context_ids(subjects);
    let event_ids = runtime::event_ids(runtime_maps);
    let receive_endpoint_key =
        receive_event.and_then(|event| event.endpoint.as_deref().or(event.channel_id.as_deref()));
    let peer_endpoint = receive_endpoint_key
        .filter(|key| *key != send_endpoint_key)
        .map(|key| (key.to_string(), endpoint_ids.get(key).cloned()));
    LocatedMessage {
        location,
        fallback_endpoint,
        entity,
        owner_id,
        links: MessageLinks {
            send_id: event_ids.get(&message.send_id).cloned(),
            receive_id: event_ids.get(&message.receive_id).cloned(),
            source_context_id: context_ids
                .get(&message.source_context)
                .map(|(id, _)| id.clone()),
            target_context_id: context_ids
                .get(&message.target_context)
                .map(|(id, _)| id.clone()),
            send_endpoint_id: endpoint_ids.get(send_endpoint_key).cloned(),
            peer_endpoint,
        },
    }
}

fn build_fallback_endpoint(
    message: &MessageLink,
    send_event: Option<&RuntimeEvent>,
    key: &str,
    location: &EngineLocation,
    subjects: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
) -> FallbackEndpoint {
    let mut attrs = Map::new();
    attrs.insert(
        "channelId".to_string(),
        JsonValue::String(message.channel_id.clone()),
    );
    attrs.insert(
        "contextId".to_string(),
        JsonValue::String(message.source_context.clone()),
    );
    let entity = make_entity(
        "endpoint",
        key,
        Some(message.channel_id.clone()),
        location.clone(),
        "compiler",
        attrs,
        None,
    );
    let owner_id = send_event
        .and_then(|event| {
            subjects::procedure_ids(subjects)
                .get(&event.procedure_id)
                .map(|(id, _)| id.clone())
        })
        .or_else(|| {
            index
                .module_for_file(&location.file)
                .map(|module| module.id.clone())
        });
    FallbackEndpoint {
        entity,
        owner_id,
        context_id: subjects::context_ids(subjects)
            .get(&message.source_context)
            .map(|(id, _)| id.clone()),
        location: location.clone(),
    }
}

fn build_message_entity(message: &MessageLink, location: &EngineLocation) -> EngineEntity {
    let mut attrs = Map::new();
    attrs.insert(
        "sendId".to_string(),
        JsonValue::String(message.send_id.clone()),
    );
    attrs.insert(
        "receiveId".to_string(),
        JsonValue::String(message.receive_id.clone()),
    );
    attrs.insert(
        "sourceContext".to_string(),
        JsonValue::String(message.source_context.clone()),
    );
    attrs.insert(
        "targetContext".to_string(),
        JsonValue::String(message.target_context.clone()),
    );
    attrs.insert(
        "channelId".to_string(),
        JsonValue::String(message.channel_id.clone()),
    );
    attrs.insert(
        "movement".to_string(),
        JsonValue::String(message.movement.clone()),
    );
    attrs.insert(
        "evidence".to_string(),
        JsonValue::String(message.evidence.clone()),
    );
    make_entity(
        "message",
        &message.id,
        Some(format!("{}:{}", message.channel_id, message.movement)),
        location.clone(),
        "compiler",
        attrs,
        None,
    )
}

fn emit_missing_message(
    missing: MissingMessage,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    normaliser.add_limit(
        missing.detail,
        &[
            "extension:archlens.execution.message".to_string(),
            "relation:extension-link".to_string(),
        ],
        None,
        &missing.subjects,
        &missing.paths,
    );
}

fn emit_located_message(
    message: LocatedMessage,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    let LocatedMessage {
        location,
        fallback_endpoint,
        entity,
        owner_id,
        links,
    } = message;
    if let Some(fallback) = fallback_endpoint {
        let endpoint_id = normaliser.register_entity(fallback.entity).id;
        if let Some(owner_id) = fallback.owner_id {
            normaliser.contains(&owner_id, &endpoint_id, &fallback.location, "compiler");
        }
        super::relations::link(
            normaliser,
            &endpoint_id,
            "archlens.execution.endpoint",
            fallback.context_id.as_deref(),
            "execution-context",
            &fallback.location,
            "compiler",
        );
    }
    let entity_id = normaliser.register_entity(entity).id;
    if let Some(owner_id) = owner_id {
        normaliser.contains(&owner_id, &entity_id, &location, "compiler");
    } else {
        normaliser.add_limit(
            "Execution message link has no canonical owner.".to_string(),
            &[
                "extension:archlens.execution.message".to_string(),
                "relation:extension-link".to_string(),
            ],
            Some(&location),
            std::slice::from_ref(&entity_id),
            std::slice::from_ref(&location.file),
        );
    }
    emit_message_links(&links, &location, &entity_id, normaliser);
}

fn emit_message_links(
    links: &MessageLinks,
    location: &EngineLocation,
    entity_id: &str,
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    super::relations::link(
        normaliser,
        entity_id,
        "archlens.execution.message",
        links.send_id.as_deref(),
        "execution-send",
        location,
        "compiler",
    );
    super::relations::link(
        normaliser,
        entity_id,
        "archlens.execution.message",
        links.receive_id.as_deref(),
        "execution-receiver",
        location,
        "compiler",
    );
    super::relations::link(
        normaliser,
        entity_id,
        "archlens.execution.message",
        links.source_context_id.as_deref(),
        "execution-context",
        location,
        "compiler",
    );
    super::relations::link(
        normaliser,
        entity_id,
        "archlens.execution.message",
        links.target_context_id.as_deref(),
        "execution-target-context",
        location,
        "compiler",
    );
    super::relations::link(
        normaliser,
        entity_id,
        "archlens.execution.message",
        links.send_endpoint_id.as_deref(),
        "execution-channel",
        location,
        "compiler",
    );
    if let Some((_, endpoint_id)) = &links.peer_endpoint {
        super::relations::link(
            normaliser,
            entity_id,
            "archlens.execution.message",
            endpoint_id.as_deref(),
            "execution-peer-channel",
            location,
            "compiler",
        );
    }
}
