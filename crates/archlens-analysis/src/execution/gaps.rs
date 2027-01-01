use indexmap::IndexMap;

use archlens_core::model::ExecutionGap;
use archlens_core::model::Location;
use archlens_tsrs::TsSession;
use archlens_types::NodeId;

use super::invocation::Invocation;
use super::keys::exec_key;

pub(super) fn execution_gap(
    session: &mut TsSession<'_>,
    code: &str,
    detail: &str,
    ast_key: &str,
    node: Option<NodeId>,
    invocation: Option<&Invocation>,
    round: i32,
) -> (ExecutionGap, i32) {
    let context_id = invocation.map(|item| item.context.as_str()).unwrap_or("");
    let id = exec_key(&[code, context_id, ast_key, detail]);
    let location = node.map(|node| Location::from(&session.node_span(node)));
    let gap = ExecutionGap {
        id,
        code: code.to_string(),
        detail: detail.to_string(),
        location,
        context_id: invocation.map(|item| item.context.clone()),
        procedure_id: invocation.map(|item| item.procedure.clone()),
    };
    (gap, if invocation.is_some() { round } else { -1 })
}

pub(super) struct GapState {
    items: IndexMap<String, ExecutionGap>,
    rounds: std::collections::HashMap<String, i32>,
}

impl GapState {
    pub(super) fn new() -> Self {
        Self {
            items: IndexMap::new(),
            rounds: std::collections::HashMap::new(),
        }
    }

    pub(super) fn record(&mut self, gap: ExecutionGap, round: i32) {
        self.items.entry(gap.id.clone()).or_insert(gap.clone());
        self.rounds.insert(gap.id, round);
    }

    pub(super) fn snapshot(&self, final_round: i32) -> Vec<ExecutionGap> {
        self.items
            .values()
            .filter(|gap| match self.rounds.get(&gap.id) {
                None => true,
                Some(&round) => round == -1 || round == final_round,
            })
            .cloned()
            .collect()
    }

    pub(super) fn merge_message_gaps(&mut self, gaps: impl IntoIterator<Item = ExecutionGap>) {
        for gap in gaps {
            self.items.entry(gap.id.clone()).or_insert(gap);
        }
    }

    pub(super) fn insert_final(&mut self, gap: ExecutionGap) {
        self.items.insert(gap.id.clone(), gap);
    }
}
