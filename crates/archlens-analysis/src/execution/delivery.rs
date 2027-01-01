use std::collections::HashMap;

use archlens_core::model::{ExecutionGap, MessageLink, RuntimeEvent};
use archlens_tsrs::TsSession;
use indexmap::IndexSet;

use super::entries;
use super::events::EventState;
use super::index::CompilerIndex;
use super::invocation::Invocation;
use super::keys::exec_key;
use super::messages::{Listener, MessageState, SendRecord};
use super::pass_state::PassState;
use super::round::Round;
use super::values::{ClonePolicy, MAX_CLONE_DEPTH, ValueLinks, ValueState};

const NONTRANSFERABLE_DIRECT_KINDS: &[&str] =
    &["shared-buffer", "function", "worker", "channel", "promise"];

fn emit_delivery_gap(
    state: &mut PassState,
    messages: &mut MessageState,
    round: &mut Round,
    code: &str,
    detail: &str,
    event: &RuntimeEvent,
    send_id: &str,
) {
    let gap = ExecutionGap {
        id: exec_key(&[code, &event.context_id, send_id, detail]),
        code: code.to_string(),
        detail: detail.to_string(),
        location: Some(event.location.clone()),
        context_id: Some(event.context_id.clone()),
        procedure_id: Some(event.procedure_id.clone()),
    };
    messages.add_gap(gap.clone(), round);
    state.record_gap(gap, round.number());
}

fn validate_send(
    state: &mut PassState,
    messages: &mut MessageState,
    values: &ValueState,
    round: &mut Round,
    send: &SendRecord,
    event: &RuntimeEvent,
) {
    if values.contains_kind(
        &send.payload,
        "function",
        &mut std::collections::HashSet::new(),
    ) {
        emit_delivery_gap(
            state,
            messages,
            round,
            "noncloneable-payload",
            "Payload contains a known function value. Structured clone cannot transport it; no remote function identity is propagated.",
            event,
            &send.event_id,
        );
    }
    if values.contains_kind(
        &send.transfers,
        "shared-buffer",
        &mut std::collections::HashSet::new(),
    ) {
        emit_delivery_gap(
            state,
            messages,
            round,
            "invalid-transfer",
            "A SharedArrayBuffer is listed for transfer. Shared memory is not transferable; this source operation is not a successful-delivery claim.",
            event,
            &send.event_id,
        );
    } else if send.transfers.iter().any(|id| {
        values
            .value_kind(id)
            .is_some_and(|kind| NONTRANSFERABLE_DIRECT_KINDS.contains(&kind.as_str()))
    }) {
        emit_delivery_gap(
            state,
            messages,
            round,
            "invalid-transfer",
            "A non-transferable value is listed for transfer; this source operation is not a successful-delivery claim.",
            event,
            &send.event_id,
        );
    }
}

fn validate_port_transfer(
    state: &mut PassState,
    messages: &mut MessageState,
    values: &ValueState,
    round: &mut Round,
    send: &SendRecord,
    event: &RuntimeEvent,
) {
    let detail = "Known MessagePort in payload without a resolved port transfer. No port identity is propagated into the receiving context.";
    let id = exec_key(&[
        "missing-port-transfer",
        &event.context_id,
        &send.event_id,
        detail,
    ]);
    let transferred_port = send
        .transfers
        .iter()
        .any(|value| values.value_kind(value).as_deref() == Some("port"));
    if values.contains_kind(&send.payload, "port", &mut std::collections::HashSet::new())
        && !transferred_port
    {
        emit_delivery_gap(
            state,
            messages,
            round,
            "missing-port-transfer",
            detail,
            event,
            &send.event_id,
        );
    } else {
        messages.remove_gap(&id);
    }
}

fn clone_listener_payload(
    values: &mut ValueState,
    round: &mut Round,
    send: &SendRecord,
    listener: &Listener,
    message_id: &str,
) -> (IndexSet<String>, bool) {
    let mut bounded = false;
    let namespace = message_id.to_string();
    let policy = ClonePolicy {
        namespace: &namespace,
        transferred: &send.transfers,
    };
    let mut incoming = super::values::clone_payload(
        values,
        &send.payload,
        &policy,
        &mut HashMap::new(),
        0,
        &mut bounded,
        round,
    );
    if listener.raw_payload {
        return (incoming, bounded);
    }
    let event_id = exec_key(&["message-event", &send.event_id, &listener.event_id]);
    let ports_id = exec_key(&["event-ports", &send.event_id, &listener.event_id]);
    values.ensure_value(
        event_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        round,
    );
    values.ensure_value(
        ports_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        round,
    );
    values.field(&event_id, "data", &incoming, round);

    let mut port_index = 0usize;
    for transfer in &send.transfers {
        if values.value_kind(transfer).as_deref() != Some("port") {
            continue;
        }
        let cloned = super::values::clone_payload(
            values,
            &ValueState::one(transfer.clone()),
            &policy,
            &mut HashMap::new(),
            0,
            &mut bounded,
            round,
        );
        if !cloned.is_empty() {
            let key = port_index.to_string();
            port_index += 1;
            values.field(&ports_id, &key, &cloned, round);
        }
    }
    values.field(&event_id, "ports", &ValueState::one(ports_id), round);
    incoming = ValueState::one(event_id);
    (incoming, bounded)
}

fn bind_listener(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    listener: &Listener,
    incoming: &IndexSet<String>,
) {
    let Some(procedure_node) = index
        .procedure(&listener.callback)
        .filter(|procedure| procedure.is_fn)
        .map(|procedure| procedure.node)
    else {
        return;
    };
    if let Some(&parameter) = session.ast().node_parameters(procedure_node).first()
        && let Some(name) = session.ast().node_declaration_name(parameter)
    {
        let invocation = Invocation {
            context: listener.context.clone(),
            procedure: listener.callback.clone(),
        };
        entries::bind_pattern(index, values, round, session, name, incoming, &invocation);
    }
}

pub(super) fn deliver_messages(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    values: &mut ValueState,
    events: &EventState,
    messages: &mut MessageState,
    session: &mut TsSession<'_>,
) {
    let sends = messages.sends_snapshot();
    for send in sends {
        let Some(event) = events.get(&send.event_id) else {
            continue;
        };
        validate_send(state, messages, values, round, &send, &event);
        validate_port_transfer(state, messages, values, round, &send, &event);
        let Some((peer, channel)) = messages.endpoint(&send.endpoint) else {
            emit_delivery_gap(
                state,
                messages,
                round,
                "message-endpoint-unresolved",
                "Send endpoint could not be resolved to a captured channel pair. No remote delivery is inferred.",
                &event,
                &send.event_id,
            );
            continue;
        };
        for listener in messages.listeners_for(&peer) {
            let id = exec_key(&[&send.event_id, &listener.event_id]);
            messages.add_message(
                MessageLink {
                    id: id.clone(),
                    send_id: send.event_id.clone(),
                    receive_id: listener.event_id.clone(),
                    source_context: send.context.clone(),
                    target_context: listener.context.clone(),
                    channel_id: channel.clone(),
                    movement: event
                        .movement
                        .clone()
                        .unwrap_or_else(|| "unknown".to_string()),
                    evidence: "endpoint-provenance".to_string(),
                },
                round,
            );
            let (incoming, bounded) = clone_listener_payload(values, round, &send, &listener, &id);
            if bounded {
                let detail = format!(
                    "Structured-clone payload depth exceeded {MAX_CLONE_DEPTH}. Nested values beyond this bound are omitted."
                );
                emit_delivery_gap(
                    state,
                    messages,
                    round,
                    "analysis-limit",
                    &detail,
                    &event,
                    &send.event_id,
                );
            }
            bind_listener(index, values, round, session, &listener, &incoming);
        }
    }
}
