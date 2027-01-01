//! The renaming `review/build.ts` applies to the decisions of the head side.
//! @feature decision-and-execution-analysis

use std::collections::BTreeMap;

use indexmap::IndexMap;

use crate::execution_identity::renaming;
use archlens_core::model::{FlowFunction, FlowSnapshot};

// @topic decision-gate-extraction
/// Keeps the symbol ids of decisions aligned with Git rename correspondence.
pub fn canonicalize_decisions(
    snapshot: &FlowSnapshot,
    renames: &BTreeMap<String, String>,
) -> FlowSnapshot {
    let canonical = renaming(renames);
    // An empty optional id is falsy in the source and becomes absent.
    let optional = |id: &mut Option<String>| {
        if let Some(mut value) = id.take().filter(|value| !value.is_empty()) {
            canonical(&mut value);
            *id = Some(value);
        }
    };
    // As `Object.fromEntries`: a repeated id keeps its first place and takes the last value.
    let functions: IndexMap<String, FlowFunction> = snapshot
        .functions
        .values()
        .map(|function| {
            let mut function = function.clone();
            canonical(&mut function.id);
            for operation in &mut function.operations {
                optional(&mut operation.target_id);
                optional(&mut operation.written_symbol_id);
            }
            (function.id.clone(), function)
        })
        .collect();
    let mut calls = snapshot.calls.clone();
    for call in &mut calls {
        canonical(&mut call.target_id);
        canonical(&mut call.owner_id);
    }
    FlowSnapshot { functions, calls }
}
