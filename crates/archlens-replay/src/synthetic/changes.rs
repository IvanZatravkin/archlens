use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use archlens_core::{Analysis, ExecutionSnapshot, FlowSnapshot, SourceNode};
use regex::Regex;
use serde_json::{Map, Value, json};

static BOUNDARY_OP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\bpostMessage\b|\bautorun\b|\breaction\b|\baddEventListener\b|\bnew\s+(?:Shared)?Worker\b)")
        .unwrap()
});

fn summarize_decision_expr(expr: Option<&archlens_core::DecisionExpression>) -> Value {
    match expr {
        None => json!({ "unavailableReason": "Argument not passed at call site." }),
        Some(e) => match e.kind.as_str() {
            "literal" => match &e.value {
                None | Some(Value::Null) if e.text == "undefined" => {
                    json!({ "value": "undefined" })
                }
                Some(v) => json!({ "value": serde_json::to_string(v).unwrap_or_default() }),
                None => json!({ "value": "null" }),
            },
            "object" => json!({ "value": "object" }),
            "input" => json!({ "unavailableReason": "Caller input not known." }),
            "unknown" => json!({
                "unavailableReason": e.reason.as_deref().unwrap_or("Expression is outside the bounded literal/input evaluator.")
            }),
            _ => json!({
                "unavailableReason": "Expression is outside the bounded literal/input evaluator."
            }),
        },
    }
}

struct ChangeFlowLists {
    calls_and_ops: Vec<(u8, String, u32, Value)>,
    static_obs: Vec<(u8, String, u32, Value)>,
}

fn append_call_records(
    snap: &FlowSnapshot,
    by_id: &HashMap<&str, &SourceNode>,
    side_rank: u8,
    side: &str,
    rev_key: &str,
    calls_and_ops: &mut Vec<(u8, String, u32, Value)>,
) -> HashSet<String> {
    let mut call_loc_keys: HashSet<String> = HashSet::new();
    for call in &snap.calls {
        let trimmed = call.text.trim();
        call_loc_keys.insert(format!(
            "{}:{}:{}",
            call.location.file, call.location.line, trimmed
        ));
        let owner = by_id.get(call.owner_id.as_str()).copied();
        if owner.is_some_and(|o| o.test || o.generated) {
            continue;
        }
        let callee = snap.functions.get(&call.target_id);
        let owner_name = owner
            .map(|o| o.qualified_name.as_str())
            .unwrap_or(call.owner_id.as_str());
        let mut item = Map::new();
        item.insert("id".to_string(), json!(format!("{side}:call:{}", call.id)));
        item.insert("side".to_string(), json!(side));
        item.insert("ownerName".to_string(), json!(owner_name));
        item.insert("kind".to_string(), json!("call"));
        item.insert("text".to_string(), json!(trimmed));
        item.insert(
            "location".to_string(),
            json!({
                "side": side,
                "file": call.location.file,
                "line": call.location.line,
                "endLine": call.location.end_line,
            }),
        );
        item.insert("origin".to_string(), json!("decision-ir"));
        item.insert(
            "certainty".to_string(),
            json!(if callee.is_some() {
                "resolved"
            } else {
                "possible"
            }),
        );
        if let Some(fn_info) = callee {
            let roots: Vec<_> = fn_info
                .inputs
                .iter()
                .filter(|p| p.origin == "parameter" && p.path.len() <= 1)
                .collect();
            if roots.is_empty() {
                item.insert(
                    "bindingUnavailableReason".to_string(),
                    json!("Callee declares no modeled parameter inputs."),
                );
            } else {
                let bindings: Vec<Value> =
                    roots
                        .iter()
                        .map(|p| {
                            let pos = p.position as usize;
                            let is_spread =
                                p.rest || call.spread_from.is_some_and(|sf| p.position >= sf);
                            let arg_expr = call.args.get(pos);
                            let arg_text = arg_expr
                                .map(|a| a.text.as_str())
                                .unwrap_or(if is_spread { "...spread" } else { "(omitted)" });
                            let mut b = Map::new();
                            b.insert("parameter".to_string(), json!(p.name));
                            b.insert("argument".to_string(), json!(arg_text));
                            if let Value::Object(sum) = summarize_decision_expr(arg_expr) {
                                for (k, v) in sum {
                                    b.insert(k, v);
                                }
                            }
                            Value::Object(b)
                        })
                        .collect();
                item.insert("bindings".to_string(), Value::Array(bindings));
            }
        } else {
            item.insert(
                "bindingUnavailableReason".to_string(),
                json!("Callee parameters are not in captured Decision IR."),
            );
        }
        let mut inspect = Map::new();
        inspect.insert("kind".to_string(), json!("decision-evidence"));
        inspect.insert("id".to_string(), json!(call.owner_id));
        inspect.insert("label".to_string(), json!(call.text));
        inspect.insert(rev_key.to_string(), json!(call.location));
        item.insert("inspect".to_string(), Value::Object(inspect));
        calls_and_ops.push((
            side_rank,
            call.location.file.clone(),
            call.location.line,
            Value::Object(item),
        ));
    }
    call_loc_keys
}

fn append_function_records(
    snap: &FlowSnapshot,
    by_id: &HashMap<&str, &SourceNode>,
    side_rank: u8,
    side: &str,
    rev_key: &str,
    call_loc_keys: &HashSet<String>,
    lists: &mut ChangeFlowLists,
) {
    for fn_info in snap.functions.values() {
        let owner = by_id.get(fn_info.id.as_str()).copied();
        if owner.is_some_and(|o| o.test || o.generated) {
            continue;
        }
        for op in &fn_info.operations {
            if !matches!(op.kind.as_str(), "construct" | "write" | "throw" | "call") {
                continue;
            }
            let trimmed = op.text.trim();
            if op.kind == "call"
                && (op.target_id.is_some()
                    || call_loc_keys.contains(&format!(
                        "{}:{}:{}",
                        op.location.file, op.location.line, trimmed
                    )))
            {
                continue;
            }
            let certainty = if BOUNDARY_OP_RE.is_match(&op.text) && op.target_id.is_none() {
                "inferred"
            } else if op.kind == "call" {
                "possible"
            } else {
                "resolved"
            };
            let reason = if op.kind == "call" {
                "Unlinked dynamic/boundary call without CallBinding in Decision IR."
            } else {
                "Non-call operation in Decision IR."
            };
            let mut inspect = Map::new();
            inspect.insert("kind".to_string(), json!("decision-evidence"));
            inspect.insert("id".to_string(), json!(fn_info.id));
            inspect.insert("label".to_string(), json!(op.text));
            inspect.insert(rev_key.to_string(), json!(op.location));
            lists.calls_and_ops.push((
                side_rank,
                op.location.file.clone(),
                op.location.line,
                json!({
                    "id": format!("{side}:op:{}", op.id),
                    "side": side,
                    "ownerName": fn_info.name,
                    "kind": op.kind,
                    "text": trimmed,
                    "location": {
                        "side": side,
                        "file": op.location.file,
                        "line": op.location.line,
                        "endLine": op.location.end_line,
                    },
                    "origin": "decision-ir",
                    "certainty": certainty,
                    "bindingUnavailableReason": reason,
                    "inspect": Value::Object(inspect),
                }),
            ));
        }
        for p in &fn_info.inputs {
            if p.origin != "observed-property" {
                continue;
            }
            let prop = if p.path.is_empty() {
                p.name.clone()
            } else {
                p.path.join(".")
            };
            let mut inspect = Map::new();
            inspect.insert("kind".to_string(), json!("decision-evidence"));
            inspect.insert("id".to_string(), json!(fn_info.id));
            inspect.insert("label".to_string(), json!(prop));
            inspect.insert(rev_key.to_string(), json!(p.location));
            lists.static_obs.push((
                side_rank,
                p.location.file.clone(),
                p.location.line,
                json!({
                    "id": format!("{side}:prop:{}:{}", fn_info.id, p.key),
                    "side": side,
                    "ownerName": fn_info.name,
                    "propertyPath": prop,
                    "label": "static observation",
                    "location": {
                        "side": side,
                        "file": p.location.file,
                        "line": p.location.line,
                        "endLine": p.location.end_line,
                    },
                    "inspect": Value::Object(inspect),
                }),
            ));
        }
    }
}

pub(super) fn build_change_flows(
    analysis: &Analysis,
    execution: Option<&ExecutionSnapshot>,
    decision: Option<&FlowSnapshot>,
) -> Value {
    let entry_req = execution.is_none_or(|e| e.contexts.is_empty());
    let by_id: HashMap<&str, &SourceNode> =
        analysis.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut lists = ChangeFlowLists {
        calls_and_ops: Vec::new(),
        static_obs: Vec::new(),
    };

    if let Some(snap) = decision {
        // Mirror `proof.cjs`'s synthetic two-sided `ReviewViewsData` (`decisions: { base, head }`).
        for (side_rank, side, rev_key) in [(1u8, "base", "before"), (0u8, "head", "after")] {
            let call_loc_keys = append_call_records(
                snap,
                &by_id,
                side_rank,
                side,
                rev_key,
                &mut lists.calls_and_ops,
            );
            append_function_records(
                snap,
                &by_id,
                side_rank,
                side,
                rev_key,
                &call_loc_keys,
                &mut lists,
            );
        }
    }

    let mut calls_and_ops = lists.calls_and_ops;
    let mut static_obs = lists.static_obs;
    calls_and_ops.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    static_obs.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    let calls_total = calls_and_ops.len();
    let calls_items: Vec<Value> = calls_and_ops
        .into_iter()
        .take(40)
        .map(|(_, _, _, v)| v)
        .collect();
    let obs_total = static_obs.len();
    let obs_items: Vec<Value> = static_obs
        .into_iter()
        .take(40)
        .map(|(_, _, _, v)| v)
        .collect();

    json!({
        "schemaVersion": 1,
        "usable": false,
        "executionEntryRequired": entry_req,
        "flows": [],
        "observations": {
            "executionEntryRequired": entry_req,
            "callsAndOps": { "total": calls_total, "items": calls_items },
            "staticObservations": { "total": obs_total, "items": obs_items },
            "collaboratorSignatures": { "total": 0, "items": [] },
            "nonCodeArtifacts": { "total": 0, "items": [] },
        },
    })
}
