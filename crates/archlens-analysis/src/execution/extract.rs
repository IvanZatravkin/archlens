use std::collections::HashSet;

use archlens_core::js::locale_compare;
use archlens_core::model::{ExecutionGap, ExecutionSnapshot};
use archlens_tsrs::TsSession;
use archlens_types::EngineSnapshot;
use archlens_types::ts_types::TypeScriptEvidence;

use super::bindings::BindingState;
use super::effects::Effects;
use super::entries;
use super::events::EventState;
use super::index::CompilerIndex;
use super::messages::MessageState;
use super::options::{DEFAULT_MAX_PASSES, ExecutionOptions};
use super::pass_state::PassState;
use super::propagation;
use super::round::Round;
use super::values::ValueState;

// @topic points-to-execution
/// Extracts a bounded, monotone execution snapshot from captured files and a live compiler session.
pub fn extract_execution(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    evidence: &TypeScriptEvidence,
) -> ExecutionSnapshot {
    extract_configured_execution(session, snapshot, evidence, &ExecutionOptions::default())
}

// @topic points-to-execution
pub fn extract_configured_execution(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    evidence: &TypeScriptEvidence,
    options: &ExecutionOptions,
) -> ExecutionSnapshot {
    let mut index = CompilerIndex::build(session, evidence);
    let mut values = ValueState::new();
    let mut events = EventState::default();
    let mut messages = MessageState::new();
    let mut bindings = BindingState::new();
    let mut state = PassState::new(options);
    let mut round = Round::default();
    entries::seed_entries(
        &mut state,
        &mut round,
        &mut index,
        &mut bindings,
        session,
        snapshot,
        options,
    );
    let max_passes = options
        .max_passes()
        .map_or(DEFAULT_MAX_PASSES, |passes| passes as u32);
    let outcome = {
        let mut effects = Effects {
            controller: &mut state,
            round: &mut round,
            index: &mut index,
            values: &mut values,
            events: &mut events,
            messages: &mut messages,
            bindings: &mut bindings,
        };
        propagation::propagate(&mut effects, session, max_passes)
    };

    state.merge_message_gaps(messages.gaps_snapshot());
    if !outcome.converged {
        let detail = format!(
            "Static propagation did not converge within {max_passes} passes. Reachability and endpoint sets are incomplete."
        );
        let (gap, gap_round) = super::gaps::execution_gap(
            session,
            "analysis-limit",
            &detail,
            "",
            None,
            None,
            round.number(),
        );
        state.record_gap(gap, gap_round);
    }
    add_undelivered_sends(&mut state, &events, &messages);
    let (contexts, reachable, gaps) = state.into_finished(round.number());
    let mut execution = ExecutionSnapshot {
        contexts,
        procedures: index.export_procedures(),
        reachable,
        bindings: bindings.snapshot(),
        events: events.snapshot(),
        messages: messages.finish(),
        gaps,
        complete: false,
        converged: outcome.converged,
        passes: outcome.passes,
    };
    order_by_id(&mut execution);
    execution
}

fn add_undelivered_sends(state: &mut PassState, events: &EventState, messages: &MessageState) {
    let delivered: HashSet<String> = messages
        .messages_snapshot()
        .into_iter()
        .map(|message| message.send_id)
        .collect();
    for send in messages.sends_snapshot() {
        if delivered.contains(&send.event_id) {
            continue;
        }
        let Some(event) = events.get(&send.event_id) else {
            continue;
        };
        let id = format!("unmatched:{}", send.event_id);
        state.add_final_gap(ExecutionGap {
            id,
            code: "receiver-unresolved".to_string(),
            detail: "No captured receiving handler on this endpoint. Delivery may be handled externally or through an unsupported wrapper.".to_string(),
            location: Some(event.location),
            context_id: Some(event.context_id),
            procedure_id: Some(event.procedure_id),
        });
    }
}

/// TypeScript lists each of these `sort((a, b) => a.id.localeCompare(b.id))`, and the report
/// numbers messages by position.
fn order_by_id(execution: &mut ExecutionSnapshot) {
    execution
        .contexts
        .sort_by(|left, right| locale_compare(&left.id, &right.id));
    execution
        .procedures
        .sort_by(|left, right| locale_compare(&left.id, &right.id));
    execution
        .reachable
        .sort_by(|left, right| locale_compare(&left.id, &right.id));
    execution
        .bindings
        .sort_by(|left, right| locale_compare(&left.id, &right.id));
    execution
        .events
        .sort_by(|left, right| locale_compare(&left.id, &right.id));
    execution
        .messages
        .sort_by(|left, right| locale_compare(&left.id, &right.id));
    execution
        .gaps
        .sort_by(|left, right| locale_compare(&left.id, &right.id));
}
