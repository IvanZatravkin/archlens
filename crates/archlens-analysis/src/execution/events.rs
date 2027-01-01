use archlens_engine::snapshot::sha256_hex;
use archlens_tsrs::TsSession;
use archlens_types::NodeId;

use archlens_core::model::{Location, RuntimeEvent};

use super::event_kind::EventKind;
use super::invocation::Invocation;
use super::round::Round;
use super::syntax::normalize_ws_truncated;

#[derive(Default)]
pub(super) struct EventState {
    events: indexmap::IndexMap<String, RuntimeEvent>,
}

impl EventState {
    pub(super) fn get(&self, id: &str) -> Option<RuntimeEvent> {
        self.events.get(id).cloned()
    }

    pub(super) fn snapshot(&self) -> Vec<RuntimeEvent> {
        self.events.values().cloned().collect()
    }

    pub(super) fn insert(
        &mut self,
        session: &mut TsSession<'_>,
        invocation: &Invocation,
        owner_start: u32,
        node: NodeId,
        kind: EventKind,
        round: &mut Round,
    ) -> RuntimeEvent {
        let (
            kind,
            target_context_id,
            endpoint,
            channel_id,
            payload,
            transfer,
            movement,
            callback_id,
            trigger,
        ) = event_fields(kind);
        let span = session.node_span(node);
        let relative = (span.start as i64 - owner_start as i64).to_string();
        let text = normalize_ws_truncated(&session.read().node_text(node), 1200);
        let text_hash = sha256_hex(&text);
        let id = super::keys::exec_key(&[
            &invocation.context,
            &invocation.procedure,
            &kind,
            &text_hash[..12],
            &relative,
            endpoint.as_deref().unwrap_or(""),
            callback_id.as_deref().unwrap_or(""),
            target_context_id.as_deref().unwrap_or(""),
        ]);
        let next = RuntimeEvent {
            id: id.clone(),
            context_id: invocation.context.clone(),
            procedure_id: invocation.procedure.clone(),
            kind,
            location: Location::from(&span),
            text,
            target_context_id,
            endpoint,
            channel_id,
            payload,
            transfer,
            movement,
            callback_id,
            trigger,
        };
        if self.events.get(&id) != Some(&next) {
            self.events.insert(id, next.clone());
            round.mark();
        }
        next
    }
}

type EventFields = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<Vec<String>>,
    Option<String>,
    Option<String>,
    Option<String>,
);

fn event_fields(kind: EventKind) -> EventFields {
    match kind {
        EventKind::Await => (
            "await".to_string(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some("await · same execution context".to_string()),
        ),
        EventKind::Spawn(target) => (
            "spawn".to_string(),
            Some(target),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ),
        EventKind::Terminate(target) => (
            "terminate".to_string(),
            target,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ),
        EventKind::Close(endpoint) => (
            "close".to_string(),
            None,
            endpoint,
            None,
            None,
            None,
            None,
            None,
            None,
        ),
        EventKind::Schedule(callback, trigger) => (
            "schedule".to_string(),
            None,
            None,
            None,
            None,
            None,
            None,
            Some(callback),
            Some(trigger),
        ),
        EventKind::Receive(endpoint, channel, callback) => (
            "receive".to_string(),
            None,
            Some(endpoint),
            channel,
            None,
            None,
            None,
            Some(callback),
            None,
        ),
        EventKind::Send(endpoint, channel, payload, transfer, movement) => (
            "send".to_string(),
            None,
            Some(endpoint),
            channel,
            payload,
            transfer,
            Some(movement),
            None,
            None,
        ),
    }
}
