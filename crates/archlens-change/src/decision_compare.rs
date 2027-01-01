//! Mirrors the comparisons of `src/decision/compare.ts` between the two sides of a function.
//!
//! Text is compared after trimming only: whitespace inside string and template literals is
//! significant.
//! @feature decision-and-execution-analysis

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use archlens_core::js::js_trim;
use archlens_core::model::{
    DecisionGate, DecisionInput, DecisionOperation, FlowFunction, GuardRef,
};

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Delta<T> {
    pub id: String,
    /// `added`, `removed`, `modified` or `unchanged`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<T>,
}

fn delta<T>(id: String, before: Option<T>, after: Option<T>, status: &str) -> Delta<T> {
    Delta {
        id,
        status: status.to_string(),
        before,
        after,
    }
}

fn matched_status(matched: bool, same: bool) -> &'static str {
    match (matched, same) {
        (false, _) => "added",
        (true, true) => "unchanged",
        (true, false) => "modified",
    }
}

// @topic decision-gate-extraction
pub fn input_deltas(
    a: Option<&FlowFunction>,
    b: Option<&FlowFunction>,
) -> Vec<Delta<DecisionInput>> {
    let by_key = |f: Option<&FlowFunction>| -> IndexMap<String, DecisionInput> {
        f.into_iter()
            .flat_map(|f| &f.inputs)
            .map(|i| (i.key.clone(), i.clone()))
            .collect()
    };
    let (before, after) = (by_key(a), by_key(b));
    let added_keys = after.keys().filter(|k| !before.contains_key(*k));
    let shape = |i: &DecisionInput| {
        (
            i.name.clone(),
            js_trim(&i.type_text).to_string(),
            i.optional,
            i.rest,
            i.default_value.as_ref().map(|d| d.text.clone()),
        )
    };
    before
        .keys()
        .chain(added_keys)
        .map(|key| {
            let (old, new) = (before.get(key), after.get(key));
            let status = match (old, new) {
                (None, _) => "added",
                (_, None) => "removed",
                (Some(old), Some(new)) => matched_status(true, shape(old) == shape(new)),
            };
            delta(key.clone(), old.cloned(), new.cloned(), status)
        })
        .collect()
}

fn guard_signature(guards: &[GuardRef], f: &FlowFunction) -> String {
    guards
        .iter()
        .map(|r| {
            let condition = f
                .gates
                .iter()
                .find(|g| g.id == r.id)
                .map_or("undefined", |g| g.condition.text.as_str());
            format!("{condition}:{}", r.arm)
        })
        .collect::<Vec<_>>()
        .join("|")
}

type GateShape<'a> = (
    &'a str,
    &'a str,
    &'a str,
    String,
    &'a [String],
    Vec<(&'a str, Option<&'a str>)>,
);

fn gate_shape<'a>(g: &'a DecisionGate, f: &'a FlowFunction) -> GateShape<'a> {
    let guarded = f
        .operations
        .iter()
        .filter(|o| {
            o.guards
                .iter()
                .any(|r| r.id == g.id && r.origin.as_deref() != Some("continuation"))
        })
        .map(|o| {
            let arm = o.guards.iter().find(|r| r.id == g.id);
            (js_trim(&o.text), arm.map(|r| r.arm.as_str()))
        })
        .collect();
    (
        &g.kind,
        &g.purpose,
        js_trim(&g.condition.text),
        guard_signature(&g.parents, f),
        &g.region,
        guarded,
    )
}

// @topic decision-gate-extraction
/// Exact syntax first; unique positional fallbacks are labeled changes, not semantic equivalence.
pub fn gate_deltas(a: Option<&FlowFunction>, b: Option<&FlowFunction>) -> Vec<Delta<DecisionGate>> {
    let old: &[DecisionGate] = a.map_or(&[], |f| &f.gates);
    let new: &[DecisionGate] = b.map_or(&[], |f| &f.gates);
    let text = |g: &DecisionGate| js_trim(&g.condition.text).to_string();
    let new_texts: HashSet<String> = new.iter().map(text).collect();
    let mut used = vec![false; old.len()];
    let mut result = Vec::new();
    for next in new {
        let wanted = text(next);
        let found = (0..old.len())
            .find(|&i| !used[i] && old[i].kind == next.kind && text(&old[i]) == wanted)
            // Only match a changed predicate by its slot if it has no unclaimed exact counterpart later.
            .or_else(|| {
                (0..old.len()).find(|&i| {
                    !used[i]
                        && old[i].id == next.id
                        && old[i].kind == next.kind
                        && !new_texts.contains(&text(&old[i]))
                })
            });
        let previous = found.map(|i| {
            used[i] = true;
            &old[i]
        });
        let same = match (previous, a, b) {
            (Some(previous), Some(a), Some(b)) => gate_shape(previous, a) == gate_shape(next, b),
            _ => false,
        };
        result.push(delta(
            next.id.clone(),
            previous.cloned(),
            Some(next.clone()),
            matched_status(previous.is_some(), same),
        ));
    }
    for (previous, _) in old.iter().zip(&used).filter(|(_, used)| !**used) {
        result.push(delta(
            format!("before:{}", previous.id),
            Some(previous.clone()),
            None,
            "removed",
        ));
    }
    result
}

// @topic decision-gate-extraction
pub fn operation_deltas(
    a: Option<&FlowFunction>,
    b: Option<&FlowFunction>,
) -> Vec<Delta<DecisionOperation>> {
    let old: &[DecisionOperation] = a.map_or(&[], |f| &f.operations);
    let new: &[DecisionOperation] = b.map_or(&[], |f| &f.operations);
    let mut used = vec![false; old.len()];
    let mut result = Vec::new();
    // The old position of each surviving operation, in the order of the new ones.
    let mut survivors: Vec<(usize, usize)> = Vec::new();
    for next in new {
        let found =
            (0..old.len()).find(|&i| !used[i] && js_trim(&old[i].text) == js_trim(&next.text));
        let previous = found.map(|i| {
            used[i] = true;
            survivors.push((result.len(), i));
            &old[i]
        });
        let same = match (previous, a, b) {
            (Some(previous), Some(a), Some(b)) => {
                guard_signature(&previous.guards, a) == guard_signature(&next.guards, b)
                    && previous.region == next.region
            }
            _ => false,
        };
        result.push(delta(
            next.id.clone(),
            previous.cloned(),
            Some(next.clone()),
            matched_status(previous.is_some(), same),
        ));
    }
    // Compare relative order of surviving operations, not line numbers shifted by inserts.
    let surviving_before = (0..old.len()).filter(|&i| used[i]);
    for (&(at, previous), expected) in survivors.iter().zip(surviving_before) {
        if previous != expected && result[at].status == "unchanged" {
            result[at].status = "modified".to_string();
        }
    }
    for (previous, _) in old.iter().zip(&used).filter(|(_, used)| !**used) {
        result.push(delta(
            format!("before:{}", previous.id),
            Some(previous.clone()),
            None,
            "removed",
        ));
    }
    result
}

// @topic decision-gate-extraction
/// Gates and guarded operations compared by position, kind, guarding gate branch and region; their
/// text is ignored. Unlike `gate_deltas` and `operation_deltas`, a rewritten condition keeps the
/// operations it guards in place.
pub fn same_decision_shape(a: &FlowFunction, b: &FlowFunction) -> bool {
    fn shape(f: &FlowFunction) -> impl PartialEq + '_ {
        let slot: HashMap<&str, usize> = f
            .gates
            .iter()
            .enumerate()
            .map(|(i, g)| (g.id.as_str(), i))
            .collect();
        let guards = |refs: &[GuardRef]| -> Vec<(Option<usize>, String, String)> {
            refs.iter()
                .map(|r| {
                    let origin = r.origin.as_deref().unwrap_or("branch");
                    (
                        slot.get(r.id.as_str()).copied(),
                        r.arm.clone(),
                        origin.to_string(),
                    )
                })
                .collect()
        };
        (
            f.gates
                .iter()
                .map(|g| (&g.kind, &g.purpose, guards(&g.parents), &g.region))
                .collect::<Vec<_>>(),
            f.operations
                .iter()
                .filter(|o| !o.guards.is_empty())
                .map(|o| (&o.kind, &o.terminal, guards(&o.guards), &o.region))
                .collect::<Vec<_>>(),
        )
    }
    shape(a) == shape(b)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn function(operations: &[(&str, &str)]) -> FlowFunction {
        let location = json!({"file": "a.ts", "line": 1, "endLine": 1, "column": 1});
        let operations: Vec<_> = operations
            .iter()
            .map(|(id, text)| {
                json!({"id": id, "kind": "call", "label": "", "text": text, "location": location,
                    "guards": [], "region": [], "refs": [], "callbacks": []})
            })
            .collect();
        serde_json::from_value(
            json!({"id": "f", "name": "f", "location": location, "inputs": [],
            "gates": [], "operations": operations, "limits": []}),
        )
        .expect("a flow function")
    }

    #[test]
    fn reordered_operations_are_modified() {
        let before = function(&[("1", "a()"), ("2", "b()"), ("3", "c()")]);
        let after = function(&[("x", "b()"), ("y", "a()"), ("z", " c() ")]);
        let statuses: Vec<_> = operation_deltas(Some(&before), Some(&after))
            .into_iter()
            .map(|d| (d.id, d.status))
            .collect();
        let expected = [("x", "modified"), ("y", "modified"), ("z", "unchanged")];
        assert_eq!(
            statuses,
            expected.map(|(id, status)| (id.to_string(), status.to_string()))
        );
    }
}
