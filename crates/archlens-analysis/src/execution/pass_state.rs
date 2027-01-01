use std::collections::HashMap;

use archlens_core::model::{ExecutionContext, ExecutionGap, Reachability};
use archlens_tsrs::TsSession;

use super::gaps::GapState;
use super::invocation::Invocation;
use super::options::{CallbackRule, ExecutionOptions};
use super::reach::{ReachSpec, ReachState};
use super::round::Round;

struct PassConfig {
    callback_rules: Vec<CallbackRule>,
    react_preset: bool,
    max_contexts: usize,
}

pub(super) struct PassState {
    reaches: ReachState,
    gaps: GapState,
    config: PassConfig,
    html_origins: HashMap<String, String>,
    active: Option<Invocation>,
}

impl PassState {
    pub(super) fn new(options: &ExecutionOptions) -> Self {
        Self {
            reaches: ReachState::new(),
            gaps: GapState::new(),
            config: PassConfig {
                callback_rules: options.callback_rules(),
                react_preset: options.react(),
                max_contexts: options
                    .max_contexts()
                    .map_or(super::options::DEFAULT_MAX_CONTEXTS, |count| count as usize),
            },
            html_origins: HashMap::new(),
            active: None,
        }
    }

    pub(super) fn set_active(&mut self, invocation: Option<Invocation>) {
        self.active = invocation;
    }

    pub(super) fn active(&self) -> Option<Invocation> {
        self.active.clone()
    }

    pub(super) fn invocations(&self) -> Vec<Invocation> {
        self.reaches.invocations()
    }

    pub(super) fn callback_rules(&self) -> &[CallbackRule] {
        &self.config.callback_rules
    }

    pub(super) fn react_preset(&self) -> bool {
        self.config.react_preset
    }

    pub(super) fn set_html_origin(&mut self, mode: String, file: String) {
        self.html_origins.insert(mode, file);
    }

    pub(super) fn html_origins(&self) -> &HashMap<String, String> {
        &self.html_origins
    }

    pub(super) fn add_context(
        &mut self,
        session: &mut TsSession<'_>,
        context: ExecutionContext,
        round: &mut Round,
    ) -> bool {
        if self.reaches.has_context(&context.id) {
            return true;
        }
        if self.reaches.context_count() >= self.config.max_contexts {
            let detail = format!(
                "Stopped at {} execution contexts. More contexts may exist.",
                self.config.max_contexts
            );
            let active = self.active.clone();
            let (gap, gap_round) = super::gaps::execution_gap(
                session,
                "context-limit",
                &detail,
                "",
                None,
                active.as_ref(),
                round.number(),
            );
            self.record_gap(gap, gap_round);
            return false;
        }
        self.reaches.insert_context(context, round);
        true
    }

    pub(super) fn context(&self, id: &str) -> Option<ExecutionContext> {
        self.reaches.context(id)
    }

    pub(super) fn reach(&mut self, spec: ReachSpec<'_>, round: &mut Round) {
        self.reaches.reach(spec, round);
    }

    pub(super) fn record_gap(&mut self, gap: ExecutionGap, round: i32) {
        self.gaps.record(gap, round);
    }

    pub(super) fn merge_message_gaps(&mut self, gaps: impl IntoIterator<Item = ExecutionGap>) {
        self.gaps.merge_message_gaps(gaps);
    }

    pub(super) fn add_final_gap(&mut self, gap: ExecutionGap) {
        self.gaps.insert_final(gap);
    }

    pub(super) fn into_finished(
        self,
        final_round: i32,
    ) -> (Vec<ExecutionContext>, Vec<Reachability>, Vec<ExecutionGap>) {
        (
            self.reaches.contexts(),
            self.reaches.reaches(),
            self.gaps.snapshot(final_round),
        )
    }
}
