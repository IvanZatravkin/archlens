use indexmap::IndexMap;

use archlens_core::model::{ExecutionContext, Location, Reachability};

use super::invocation::Invocation;
use super::keys::exec_key;
use super::round::Round;

pub(super) struct ReachState {
    contexts: IndexMap<String, ExecutionContext>,
    reaches: IndexMap<String, Reachability>,
    invokes: IndexMap<String, Invocation>,
}

pub(super) struct ReachSpec<'a> {
    pub(super) known_procedure: bool,
    pub(super) context: &'a str,
    pub(super) procedure: &'a str,
    pub(super) via: &'a str,
    pub(super) location: Location,
    pub(super) from: Option<&'a str>,
    pub(super) trigger: &'a str,
    pub(super) policy: bool,
}

impl ReachState {
    pub(super) fn new() -> Self {
        Self {
            contexts: IndexMap::new(),
            reaches: IndexMap::new(),
            invokes: IndexMap::new(),
        }
    }

    pub(super) fn context(&self, id: &str) -> Option<ExecutionContext> {
        self.contexts.get(id).cloned()
    }

    pub(super) fn has_context(&self, id: &str) -> bool {
        self.contexts.contains_key(id)
    }

    pub(super) fn context_count(&self) -> usize {
        self.contexts.len()
    }

    pub(super) fn insert_context(&mut self, context: ExecutionContext, round: &mut Round) {
        self.contexts.entry(context.id.clone()).or_insert_with(|| {
            round.mark();
            context
        });
    }

    pub(super) fn invocations(&self) -> Vec<Invocation> {
        self.invokes.values().cloned().collect()
    }

    pub(super) fn contexts(&self) -> Vec<ExecutionContext> {
        self.contexts.values().cloned().collect()
    }

    pub(super) fn reaches(&self) -> Vec<Reachability> {
        self.reaches.values().cloned().collect()
    }

    pub(super) fn reach(&mut self, spec: ReachSpec<'_>, round: &mut Round) {
        if !spec.known_procedure {
            return;
        }
        let inv_key = exec_key(&[spec.context, spec.procedure]);
        self.invokes.entry(inv_key).or_insert_with(|| {
            round.mark();
            Invocation {
                context: spec.context.to_string(),
                procedure: spec.procedure.to_string(),
            }
        });
        let line_s = spec.location.line.to_string();
        let col_s = spec.location.column.to_string();
        let id = exec_key(&[
            spec.context,
            spec.procedure,
            spec.from.unwrap_or(""),
            spec.via,
            &spec.location.file,
            &line_s,
            &col_s,
        ]);
        if self.reaches.contains_key(&id) {
            return;
        }
        self.reaches.insert(
            id.clone(),
            Reachability {
                id,
                context_id: spec.context.to_string(),
                procedure_id: spec.procedure.to_string(),
                from_procedure: spec.from.map(str::to_string),
                via: spec.via.to_string(),
                trigger: spec.trigger.to_string(),
                location: spec.location,
                policy: spec.policy.then_some(true),
            },
        );
        round.mark();
    }
}
