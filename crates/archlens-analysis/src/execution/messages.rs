use indexmap::{IndexMap, IndexSet};

use archlens_core::model::{ExecutionGap, MessageLink};

use super::keys::exec_key;
use super::round::Round;

// ---- Message state (mirrors src/execution/message-state.ts) ----

#[derive(Clone, Debug)]
pub(super) struct Endpoint {
    pub(super) peer: String,
    pub(super) channel: String,
}

#[derive(Clone, Debug)]
pub(super) struct Listener {
    pub(super) event_id: String,
    pub(super) context: String,
    pub(super) callback: String,
    pub(super) endpoint: String,
    pub(super) raw_payload: bool,
}

#[derive(Clone, Debug)]
pub(super) struct SendRecord {
    pub(super) event_id: String,
    pub(super) context: String,
    pub(super) endpoint: String,
    pub(super) payload: IndexSet<String>,
    pub(super) transfers: IndexSet<String>,
}

pub(super) struct MessageState {
    endpoints: IndexMap<String, Endpoint>,
    listeners: IndexMap<String, Listener>,
    sends: IndexMap<String, SendRecord>,
    messages: IndexMap<String, MessageLink>,
    gaps: IndexMap<String, ExecutionGap>,
}

impl MessageState {
    pub(super) fn new() -> Self {
        Self {
            endpoints: IndexMap::new(),
            listeners: IndexMap::new(),
            sends: IndexMap::new(),
            messages: IndexMap::new(),
            gaps: IndexMap::new(),
        }
    }

    pub(super) fn pair(&mut self, id: &str, round: &mut Round) -> (String, String) {
        let p1 = format!("{id}:1");
        let p2 = format!("{id}:2");
        if !self.endpoints.contains_key(&p1) {
            self.endpoints.insert(
                p1.clone(),
                Endpoint {
                    peer: p2.clone(),
                    channel: id.to_string(),
                },
            );
            self.endpoints.insert(
                p2.clone(),
                Endpoint {
                    peer: p1.clone(),
                    channel: id.to_string(),
                },
            );
            round.mark();
        }
        (p1, p2)
    }

    pub(super) fn listen(&mut self, listener: Listener, round: &mut Round) {
        let id = exec_key(&[&listener.event_id, &listener.endpoint, &listener.callback]);
        if !self.listeners.contains_key(&id) {
            self.listeners.insert(id, listener);
            round.mark();
        }
    }

    pub(super) fn send(
        &mut self,
        event_id: String,
        context: String,
        endpoint: String,
        payload: &IndexSet<String>,
        transfers: &IndexSet<String>,
        round: &mut Round,
    ) {
        let id = exec_key(&[&event_id, &endpoint]);
        let record = self.sends.entry(id).or_insert_with(|| {
            round.mark();
            SendRecord {
                event_id,
                context,
                endpoint,
                payload: IndexSet::new(),
                transfers: IndexSet::new(),
            }
        });
        for v in payload {
            if record.payload.insert(v.clone()) {
                round.mark();
            }
        }
        for v in transfers {
            if record.transfers.insert(v.clone()) {
                round.mark();
            }
        }
    }

    pub(super) fn add_message(&mut self, msg: MessageLink, round: &mut Round) {
        if self.messages.get(&msg.id) != Some(&msg) {
            self.messages.insert(msg.id.clone(), msg);
            round.mark();
        }
    }

    pub(super) fn add_gap(&mut self, gap: ExecutionGap, round: &mut Round) {
        if !self.gaps.contains_key(&gap.id) {
            self.gaps.insert(gap.id.clone(), gap);
            round.mark();
        }
    }

    pub(super) fn endpoint(&self, id: &str) -> Option<(String, String)> {
        self.endpoints
            .get(id)
            .map(|endpoint| (endpoint.peer.clone(), endpoint.channel.clone()))
    }

    pub(super) fn listeners_for(&self, endpoint: &str) -> Vec<Listener> {
        self.listeners
            .values()
            .filter(|listener| listener.endpoint == endpoint)
            .cloned()
            .collect()
    }

    pub(super) fn sends_snapshot(&self) -> Vec<SendRecord> {
        self.sends.values().cloned().collect()
    }

    pub(super) fn messages_snapshot(&self) -> Vec<MessageLink> {
        self.messages.values().cloned().collect()
    }

    pub(super) fn gaps_snapshot(&self) -> Vec<ExecutionGap> {
        self.gaps.values().cloned().collect()
    }

    pub(super) fn remove_gap(&mut self, id: &str) {
        self.gaps.shift_remove(id);
    }

    pub(super) fn finish(self) -> Vec<MessageLink> {
        self.messages.into_values().collect()
    }
}
