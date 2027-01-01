use std::collections::{HashMap, HashSet};

use archlens_tsrs::TsSession;
use archlens_types::NodeId;

use super::index::CompilerIndex;
use super::keys::exec_key;
use super::round::Round;
use indexmap::{IndexMap, IndexSet};

pub(super) const MAX_CLONE_DEPTH: usize = 32;

// ---- Value lattice (mirrors src/execution/value-state.ts) ----
//
// Sets and maps keep insertion order, as JavaScript's do: ports, call targets and invocations are
// read by position.

#[derive(Clone, Debug)]
struct ExecValue {
    origin_id: Option<String>,
    kind: String,
    fields: IndexMap<String, IndexSet<String>>,
    procedure: Option<String>,
    endpoint: Option<String>,
    child: Option<String>,
}

pub(super) struct ValueState {
    values: IndexMap<String, ExecValue>,
    environment: IndexMap<String, IndexSet<String>>,
    returns: IndexMap<String, IndexSet<String>>,
}

#[derive(Default)]
pub(super) struct ValueLinks {
    pub(super) procedure: Option<String>,
    pub(super) endpoint: Option<String>,
    pub(super) child: Option<String>,
}

pub(super) struct ClonePolicy<'a> {
    pub(super) namespace: &'a str,
    pub(super) transferred: &'a IndexSet<String>,
}

impl ValueState {
    pub(super) fn new() -> Self {
        Self {
            values: IndexMap::new(),
            environment: IndexMap::new(),
            returns: IndexMap::new(),
        }
    }

    fn add_set(
        map: &mut IndexMap<String, IndexSet<String>>,
        id: String,
        incoming: &IndexSet<String>,
        round: &mut Round,
    ) {
        if incoming.is_empty() {
            return;
        }
        let entry = map.entry(id).or_default();
        for item in incoming {
            if entry.insert(item.clone()) {
                round.mark();
            }
        }
    }

    pub(super) fn ensure_value(
        &mut self,
        id: String,
        kind: &str,
        origin_id: Option<String>,
        links: ValueLinks,
        round: &mut Round,
    ) -> String {
        if !self.values.contains_key(&id) {
            self.values.insert(
                id.clone(),
                ExecValue {
                    origin_id,
                    kind: kind.to_string(),
                    fields: IndexMap::new(),
                    procedure: links.procedure,
                    endpoint: links.endpoint,
                    child: links.child,
                },
            );
            round.mark();
        }
        id
    }

    pub(super) fn field(
        &mut self,
        value_id: &str,
        name: &str,
        incoming: &IndexSet<String>,
        round: &mut Round,
    ) {
        if incoming.is_empty() {
            return;
        }
        if let Some(value) = self.values.get_mut(value_id) {
            let entry = value.fields.entry(name.to_string()).or_default();
            for item in incoming {
                if entry.insert(item.clone()) {
                    round.mark();
                }
            }
        }
    }

    pub(super) fn property(&self, values: &IndexSet<String>, name: &str) -> IndexSet<String> {
        let mut out = IndexSet::new();
        for id in values {
            if let Some(val) = self.values.get(id)
                && let Some(field) = val.fields.get(name)
            {
                out.extend(field.iter().cloned());
            }
        }
        out
    }

    pub(super) fn this_values(&self, ctx: &str, proc_id: &str) -> IndexSet<String> {
        let key = format!("{ctx}|this:{proc_id}");
        self.environment.get(&key).cloned().unwrap_or_default()
    }

    pub(super) fn one(id: String) -> IndexSet<String> {
        let mut set = IndexSet::new();
        set.insert(id);
        set
    }

    pub(super) fn has_shared_buffer(
        &self,
        input: &IndexSet<String>,
        seen: &mut HashSet<String>,
    ) -> bool {
        for id in input {
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(val) = self.values.get(id) else {
                continue;
            };
            if val.kind == "shared-buffer" {
                return true;
            }
            if val.kind == "object" || val.kind == "instance" {
                for children in val.fields.values() {
                    if self.has_shared_buffer(children, seen) {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub(super) fn contains_kind(
        &self,
        input: &IndexSet<String>,
        kind: &str,
        seen: &mut HashSet<String>,
    ) -> bool {
        for id in input {
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(val) = self.values.get(id) else {
                continue;
            };
            if val.kind == kind {
                return true;
            }
            if val.kind == "object" || val.kind == "instance" {
                for children in val.fields.values() {
                    if self.contains_kind(children, kind, seen) {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub(super) fn resolved_values(&self, set: &IndexSet<String>, depth: usize) -> IndexSet<String> {
        if depth > 8 {
            return IndexSet::new();
        }
        let mut out = IndexSet::new();
        for id in set {
            if let Some(val) = self.values.get(id)
                && val.kind == "promise"
            {
                if let Some(inner) = val.fields.get("value") {
                    out.extend(self.resolved_values(inner, depth + 1));
                }
            } else {
                out.insert(id.clone());
            }
        }
        out
    }
    pub(super) fn environment(&self, key: &str) -> IndexSet<String> {
        self.environment.get(key).cloned().unwrap_or_default()
    }

    pub(super) fn returns(&self, key: &str) -> IndexSet<String> {
        self.returns.get(key).cloned().unwrap_or_default()
    }

    pub(super) fn value_kind(&self, id: &str) -> Option<String> {
        self.values.get(id).map(|value| value.kind.clone())
    }

    pub(super) fn value_procedure(&self, id: &str) -> Option<String> {
        self.values
            .get(id)
            .and_then(|value| value.procedure.clone())
    }

    pub(super) fn value_endpoint(&self, id: &str) -> Option<String> {
        self.values.get(id).and_then(|value| value.endpoint.clone())
    }

    pub(super) fn value_child(&self, id: &str) -> Option<String> {
        self.values.get(id).and_then(|value| value.child.clone())
    }

    pub(super) fn value_fields(&self, id: &str) -> IndexMap<String, IndexSet<String>> {
        self.values
            .get(id)
            .map(|value| value.fields.clone())
            .unwrap_or_default()
    }

    pub(super) fn add_environment(
        &mut self,
        key: String,
        incoming: &IndexSet<String>,
        round: &mut Round,
    ) {
        Self::add_set(&mut self.environment, key, incoming, round);
    }

    pub(super) fn add_return(
        &mut self,
        key: String,
        incoming: &IndexSet<String>,
        round: &mut Round,
    ) {
        Self::add_set(&mut self.returns, key, incoming, round);
    }
}

pub(super) fn function_values_of(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    expression: NodeId,
) -> IndexSet<String> {
    let direct = index.proc_for_declaration(session, Some(expression));
    let procedure = direct.or_else(|| {
        let declaration = super::syntax::local_declaration_of(session, expression);
        index.proc_for_declaration(session, declaration)
    });
    let Some(procedure) = procedure else {
        return IndexSet::new();
    };
    let id = format!("function:{procedure}");
    values.ensure_value(
        id.clone(),
        "function",
        None,
        ValueLinks {
            procedure: Some(procedure),
            ..ValueLinks::default()
        },
        round,
    );
    ValueState::one(id)
}

pub(super) fn clone_payload(
    values: &mut ValueState,
    input: &IndexSet<String>,
    policy: &ClonePolicy<'_>,
    seen: &mut HashMap<String, String>,
    depth: usize,
    bounded: &mut bool,
    round: &mut Round,
) -> IndexSet<String> {
    if depth > MAX_CLONE_DEPTH {
        *bounded = true;
        return IndexSet::new();
    }
    let mut output = IndexSet::new();
    for id in input {
        let Some(val) = values.values.get(id).cloned() else {
            continue;
        };
        if matches!(val.kind.as_str(), "function" | "worker" | "channel") {
            continue;
        }
        if val.kind == "port" {
            if !policy.transferred.contains(id) {
                continue;
            }
            let original = val.origin_id.clone().unwrap_or_else(|| id.clone());
            let new_id = exec_key(&["received-port", policy.namespace, &original]);
            values.ensure_value(
                new_id.clone(),
                "port",
                Some(original),
                ValueLinks {
                    endpoint: val.endpoint,
                    ..ValueLinks::default()
                },
                round,
            );
            output.insert(new_id);
            continue;
        }
        if val.kind == "shared-buffer" {
            output.insert(id.clone());
            continue;
        }
        if let Some(existing) = seen.get(id) {
            output.insert(existing.clone());
            continue;
        }
        let original = val.origin_id.clone().unwrap_or_else(|| id.clone());
        let new_id = exec_key(&["received", policy.namespace, &original]);
        let new_kind = if val.kind == "instance" {
            "object"
        } else {
            val.kind.as_str()
        };
        values.ensure_value(
            new_id.clone(),
            new_kind,
            Some(original),
            ValueLinks::default(),
            round,
        );
        seen.insert(id.clone(), new_id.clone());
        output.insert(new_id.clone());
        for (name, children) in &val.fields {
            let cloned = clone_payload(values, children, policy, seen, depth + 1, bounded, round);
            if !cloned.is_empty() {
                values.field(&new_id, name, &cloned, round);
            }
        }
    }
    output
}
