use archlens_tsrs::TsSession;
use archlens_types::NodeId;
use indexmap::IndexSet;

use super::effects::Effects;
use super::entries;
use super::event_kind::EventKind;
use super::events::EventState;
use super::index::CompilerIndex;
use super::invocation::Invocation;
use super::keys::exec_key;
use super::messages::{Listener, MessageState};
use super::pass_state::PassState;
use super::round::Round;
use super::syntax::normalize_ws_truncated;
use super::values::{ValueLinks, ValueState};

pub(super) fn pair(
    messages: &mut MessageState,
    values: &mut ValueState,
    round: &mut Round,
    id: &str,
) -> (String, String) {
    let (first, second) = messages.pair(id, round);
    let first_value = values.ensure_value(
        first.clone(),
        "port",
        None,
        ValueLinks {
            endpoint: Some(first),
            ..ValueLinks::default()
        },
        round,
    );
    let second_value = values.ensure_value(
        second.clone(),
        "port",
        None,
        ValueLinks {
            endpoint: Some(second),
            ..ValueLinks::default()
        },
        round,
    );
    (first_value, second_value)
}

pub(super) fn local_worker_port(
    state: &mut PassState,
    messages: &mut MessageState,
    values: &mut ValueState,
    round: &mut Round,
    invocation: &Invocation,
) -> IndexSet<String> {
    if state
        .context(&invocation.context)
        .is_some_and(|context| context.parent_id.is_some())
    {
        let channel = format!("worker-channel:{}", invocation.context);
        let (_, child) = pair(messages, values, round, &channel);
        ValueState::one(child)
    } else {
        IndexSet::new()
    }
}

pub(super) fn register_listener(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    invocation: &Invocation,
    node: NodeId,
    ports: &IndexSet<String>,
    callbacks: &IndexSet<String>,
    raw_payload: bool,
) {
    let endpoints: Vec<(String, Option<String>)> = ports
        .iter()
        .filter_map(|port| {
            let endpoint = effects.values.value_endpoint(port)?;
            let channel = effects
                .messages
                .endpoint(&endpoint)
                .map(|(_, channel)| channel);
            Some((endpoint, channel))
        })
        .collect();
    let procedures: Vec<String> = callbacks
        .iter()
        .filter_map(|callback| effects.values.value_procedure(callback))
        .collect();
    let empty = IndexSet::new();
    for (endpoint, channel) in endpoints {
        for callback in &procedures {
            let owner_start = effects
                .index
                .procedure(&invocation.procedure)
                .map(|procedure| session.node_span(procedure.node).start)
                .unwrap_or(0);
            let event = effects.events.insert(
                session,
                invocation,
                owner_start,
                node,
                EventKind::Receive(endpoint.clone(), channel.clone(), callback.clone()),
                effects.round,
            );
            effects.messages.listen(
                Listener {
                    event_id: event.id,
                    context: invocation.context.clone(),
                    callback: callback.clone(),
                    endpoint: endpoint.clone(),
                    raw_payload,
                },
                effects.round,
            );
            entries::invoke(
                effects.controller,
                effects.round,
                effects.index,
                effects.values,
                effects.bindings,
                session,
                entries::InvokeRequest {
                    target: callback,
                    args: &[],
                    invocation,
                    node,
                    via: "callback",
                    this_arg: &empty,
                    trigger: "message handler",
                    policy: false,
                },
            );
        }
    }
}

pub(super) fn register_connect(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    invocation: &Invocation,
    node: NodeId,
    callbacks: &IndexSet<String>,
) {
    if effects
        .controller
        .context(&invocation.context)
        .is_none_or(|context| context.kind != "shared-worker")
    {
        return;
    }
    let child_ports = local_worker_port(
        effects.controller,
        effects.messages,
        effects.values,
        effects.round,
        invocation,
    );
    if child_ports.is_empty() {
        return;
    }
    let connect_id = exec_key(&["connect-event", &invocation.context]);
    let ports_id = exec_key(&["connect-ports", &invocation.context]);
    effects.values.ensure_value(
        connect_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        effects.round,
    );
    effects.values.ensure_value(
        ports_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        effects.round,
    );
    effects
        .values
        .field(&ports_id, "0", &child_ports, effects.round);
    effects.values.field(
        &connect_id,
        "ports",
        &ValueState::one(ports_id),
        effects.round,
    );
    let connect_arg = ValueState::one(connect_id);
    let procedures: Vec<String> = callbacks
        .iter()
        .filter_map(|callback| effects.values.value_procedure(callback))
        .collect();
    let empty = IndexSet::new();
    for callback in procedures {
        entries::invoke(
            effects.controller,
            effects.round,
            effects.index,
            effects.values,
            effects.bindings,
            session,
            entries::InvokeRequest {
                target: &callback,
                args: std::slice::from_ref(&connect_arg),
                invocation,
                node,
                via: "callback",
                this_arg: &empty,
                trigger: "shared-worker connect event",
                policy: false,
            },
        );
    }
}

pub(super) struct MessageSend<'a> {
    pub(super) invocation: &'a Invocation,
    pub(super) node: NodeId,
    pub(super) ports: &'a IndexSet<String>,
    pub(super) payload: &'a IndexSet<String>,
    pub(super) transfer: &'a IndexSet<String>,
    pub(super) transfer_text: &'a [String],
}

pub(super) fn send_message(
    round: &mut Round,
    index: &CompilerIndex,
    values: &ValueState,
    events: &mut EventState,
    messages: &mut MessageState,
    session: &mut TsSession<'_>,
    request: MessageSend<'_>,
) {
    let MessageSend {
        invocation,
        node,
        ports,
        payload,
        transfer,
        transfer_text,
    } = request;
    let movement = if !transfer.is_empty() || !transfer_text.is_empty() {
        "transfer-request"
    } else if values.has_shared_buffer(payload, &mut std::collections::HashSet::new()) {
        "shared-memory-reference"
    } else {
        "structured-clone-request"
    };
    let call_arguments = session.ast().node_call_arguments(node);
    let payload_text = call_arguments
        .first()
        .map(|&argument| normalize_ws_truncated(&session.read().node_text(argument), 1200));
    let endpoints: Vec<(String, Option<String>)> = ports
        .iter()
        .filter_map(|port| {
            let endpoint = values.value_endpoint(port)?;
            let channel = messages.endpoint(&endpoint).map(|(_, channel)| channel);
            Some((endpoint, channel))
        })
        .collect();
    for (endpoint, channel_id) in endpoints {
        let owner_start = index
            .procedure(&invocation.procedure)
            .map(|procedure| session.node_span(procedure.node).start)
            .unwrap_or(0);
        let event = events.insert(
            session,
            invocation,
            owner_start,
            node,
            EventKind::Send(
                endpoint.clone(),
                channel_id,
                payload_text.clone(),
                (!transfer_text.is_empty()).then(|| transfer_text.to_vec()),
                movement.to_string(),
            ),
            round,
        );
        messages.send(
            event.id,
            invocation.context.clone(),
            endpoint,
            payload,
            transfer,
            round,
        );
    }
}
