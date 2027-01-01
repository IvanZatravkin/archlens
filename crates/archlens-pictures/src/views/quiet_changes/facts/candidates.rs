use crate::facts::{Context, folder_of};
use archlens_change::decision_compare::{
    gate_deltas, input_deltas, operation_deltas, same_decision_shape,
};
use archlens_core::js::{js_trim, utf16_slice};
use archlens_core::model::{DecisionData, FlowFunction, NodeDelta, ReviewViewsData};
use archlens_core::workspace::folders::FolderResolver;
use std::collections::{HashMap, HashSet};

use super::super::types::{QuietUnitFact, UnitDetailFact};

fn is_caller_kind(kind: &str) -> bool {
    matches!(kind, "call" | "construct" | "reference" | "jsx")
}

fn clean(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_break = false;
    for c in s.chars() {
        let breaks = matches!(c, '\t' | '\r' | '\n');
        if !breaks {
            out.push(c);
        } else if !in_break {
            out.push(' ');
        }
        in_break = breaks;
    }
    utf16_slice(js_trim(&out), 0, Some(140))
}

struct CallerSite<'a> {
    file: &'a str,
    line: u32,
    caller: &'a str,
    kind: &'a str,
}

struct EdgeFacts<'a> {
    contract_edges_by_target: HashMap<&'a str, u64>,
    unchanged_callers: HashMap<&'a str, u64>,
    prod_callers: HashMap<&'a str, u64>,
    test_callers: HashMap<&'a str, u64>,
    caller_sites: HashMap<&'a str, Vec<CallerSite<'a>>>,
}

#[derive(Default)]
struct DecisionChanges {
    gates_added: u64,
    gates_removed: u64,
    gates_modified: u64,
    guarded_ops_changed: u64,
    writes_changed: u64,
    throws_changed: u64,
    defaults_changed: u64,
    decision_shape_changed: bool,
    details: Vec<UnitDetailFact>,
}

fn collect_edge_facts<'a>(data: &'a ReviewViewsData, context: &Context<'a>) -> EdgeFacts<'a> {
    let mut facts = EdgeFacts {
        contract_edges_by_target: HashMap::new(),
        unchanged_callers: HashMap::new(),
        prod_callers: HashMap::new(),
        test_callers: HashMap::new(),
        caller_sites: HashMap::new(),
    };

    for e in &data.review.edges {
        let Some(&source) = context.node_by_id.get(e.edge.source.as_str()) else {
            continue;
        };
        let target = e.edge.target.as_str();
        if e.changes.as_ref().and_then(|c| c.contract) == Some(true) {
            *facts.contract_edges_by_target.entry(target).or_default() += 1;
        }
        if !is_caller_kind(&e.edge.kind) {
            continue;
        }
        if source.status == "unchanged" {
            *facts.unchanged_callers.entry(target).or_default() += 1;
            let evidence = e
                .after
                .as_ref()
                .and_then(|a| a.evidence.first())
                .or_else(|| e.before.as_ref().and_then(|b| b.evidence.first()))
                .unwrap_or(&source.node.location);
            let sites = facts.caller_sites.entry(target).or_default();
            if sites.len() < 8 {
                sites.push(CallerSite {
                    file: &evidence.file,
                    line: evidence.line,
                    caller: if source.node.kind == "file" {
                        "(file)"
                    } else {
                        &source.node.qualified_name
                    },
                    kind: &e.edge.kind,
                });
            }
        }
        if e.after.is_some() {
            if source.node.test {
                *facts.test_callers.entry(target).or_default() += 1;
            } else if context.is_prod_node(source) {
                *facts.prod_callers.entry(target).or_default() += 1;
            }
        }
    }

    facts
}

pub(super) fn collect_candidates(
    data: &ReviewViewsData,
    context: &Context<'_>,
    folders: &FolderResolver,
    decisions: &DecisionData,
) -> Vec<QuietUnitFact> {
    let edge_facts = collect_edge_facts(data, context);
    let base_functions = &decisions.base.functions;
    let head_functions = &decisions.head.functions;
    let is_callable = |n: &NodeDelta| {
        matches!(n.node.kind.as_str(), "function" | "method" | "constructor")
            || n.node.callable == Some(true)
            || (base_functions.contains_key(&n.node.id) && head_functions.contains_key(&n.node.id))
    };

    let mut raw_units: Vec<QuietUnitFact> = Vec::new();
    let mut included_callable_owners: HashSet<&str> = HashSet::new();

    for n in &data.review.nodes {
        if !context.is_prod_node(n) || (!is_callable(n) && n.node.kind != "class") {
            continue;
        }
        if let Some(unit) = candidate_for_node(n, context, folders, decisions, &edge_facts) {
            if is_callable(n)
                && let Some(owner) = n.node.owner_id.as_deref().filter(|o| !o.is_empty())
            {
                included_callable_owners.insert(owner);
            }
            raw_units.push(unit);
        }
    }

    raw_units
        .into_iter()
        .filter(|u| {
            u.unit_kind != "class"
                || u.removed_export
                || !included_callable_owners.contains(u.id.as_str())
                || context
                    .children_by_owner
                    .get(u.id.as_str())
                    .into_iter()
                    .flatten()
                    .any(|k| {
                        k.status == "added"
                            || k.status == "removed"
                            || (k.node.kind == "property"
                                && k.node.callable != Some(true)
                                && k.api_changed == Some(true))
                    })
        })
        .collect()
}

fn candidate_for_node(
    n: &NodeDelta,
    context: &Context<'_>,
    folders: &FolderResolver,
    decisions: &DecisionData,
    edge_facts: &EdgeFacts<'_>,
) -> Option<QuietUnitFact> {
    let id = n.node.id.as_str();
    let canonical = context.canon_path(&n.node.file);
    let mut changes = decision_changes(
        decisions.base.functions.get(id),
        decisions.head.functions.get(id),
    );
    let gates_changed = changes.gates_added + changes.gates_removed + changes.gates_modified;
    let decision_changed = gates_changed
        + changes.guarded_ops_changed
        + changes.writes_changed
        + changes.throws_changed
        + changes.defaults_changed
        > 0
        || changes.decision_shape_changed;
    let owner = n.node.owner_id.as_deref().filter(|o| !o.is_empty());
    let public_surface = n.node.exported
        || owner
            .and_then(|o| context.node_by_id.get(o))
            .is_some_and(|o| o.node.exported);
    let contract_edges = edge_facts
        .contract_edges_by_target
        .get(id)
        .copied()
        .unwrap_or(0);
    let api_changed = n.status == "modified" && n.api_changed == Some(true);
    let removed_export = n.status == "removed" && n.node.exported;
    let contract_changed =
        (api_changed && (public_surface || contract_edges > 0)) || removed_export;

    if !decision_changed && !contract_changed {
        return None;
    }
    let side = n.after.as_ref().or(n.before.as_ref());
    let location = &side.unwrap_or(&n.node).location;
    append_contract_details(
        n,
        location,
        &mut changes.details,
        api_changed,
        removed_export,
        edge_facts.caller_sites.get(id),
    );

    let change_class = if decision_changed && !contract_changed {
        "quiet"
    } else if decision_changed {
        "both"
    } else {
        "contract"
    };
    Some(QuietUnitFact {
        id: n.node.id.clone(),
        name: n.node.qualified_name.clone(),
        unit_kind: n.node.kind.clone(),
        status: n.status.clone(),
        exported: public_surface,
        folder: folder_of(folders, canonical),
        file: location.file.clone(),
        start_line: location.line,
        end_line: location.end_line,
        gates_added: changes.gates_added,
        gates_removed: changes.gates_removed,
        gates_modified: changes.gates_modified,
        gates_changed,
        guarded_ops_changed: changes.guarded_ops_changed,
        writes_changed: changes.writes_changed,
        throws_changed: changes.throws_changed,
        defaults_changed: changes.defaults_changed,
        decision_shape_changed: changes.decision_shape_changed,
        decision_changed,
        api_changed,
        removed_export,
        contract_changed,
        contract_edges,
        unchanged_callers: edge_facts.unchanged_callers.get(id).copied().unwrap_or(0),
        prod_callers: edge_facts.prod_callers.get(id).copied().unwrap_or(0),
        test_callers: edge_facts.test_callers.get(id).copied().unwrap_or(0),
        details: changes.details,
        change_class: change_class.to_string(),
    })
}

fn decision_changes(
    before: Option<&FlowFunction>,
    after: Option<&FlowFunction>,
) -> DecisionChanges {
    let mut changes = DecisionChanges::default();
    if let (Some(before), Some(after)) = (before, after) {
        append_gate_changes(&mut changes, before, after);
        append_operation_changes(&mut changes, before, after);
        append_default_changes(&mut changes, before, after);
        changes.decision_shape_changed = !same_decision_shape(before, after);
    }
    changes
}

fn append_gate_changes(changes: &mut DecisionChanges, before: &FlowFunction, after: &FlowFunction) {
    for gate in gate_deltas(Some(before), Some(after)) {
        if gate.status == "unchanged" {
            continue;
        }
        match gate.status.as_str() {
            "added" => changes.gates_added += 1,
            "removed" => changes.gates_removed += 1,
            _ => changes.gates_modified += 1,
        }
        let Some(g) = gate.after.as_ref().or(gate.before.as_ref()) else {
            continue;
        };
        changes.details.push(UnitDetailFact {
            kind: format!("gate:{}", gate.status),
            file: g.location.file.clone(),
            line: g.location.line,
            text: clean(&format!("{} ({})", g.kind, g.condition.text)),
        });
    }
}

fn append_operation_changes(
    changes: &mut DecisionChanges,
    before: &FlowFunction,
    after: &FlowFunction,
) {
    for operation in operation_deltas(Some(before), Some(after)) {
        if operation.status == "unchanged" {
            continue;
        }
        let Some(op) = operation.after.as_ref().or(operation.before.as_ref()) else {
            continue;
        };
        let guarded = [&operation.after, &operation.before]
            .into_iter()
            .flatten()
            .any(|side| !side.guards.is_empty());
        let is_write = op.kind == "write";
        let is_throw = op.kind == "throw" || op.terminal.as_deref() == Some("throw");
        if guarded {
            changes.guarded_ops_changed += 1;
        }
        if is_write {
            changes.writes_changed += 1;
        }
        if is_throw {
            changes.throws_changed += 1;
        }
        if is_write || is_throw || guarded {
            let tag = if is_throw {
                "throw"
            } else if is_write {
                "write"
            } else {
                "guardedOp"
            };
            changes.details.push(UnitDetailFact {
                kind: format!("{tag}:{}", operation.status),
                file: op.location.file.clone(),
                line: op.location.line,
                text: clean(op.display_text.as_ref().unwrap_or(&op.text)),
            });
        }
    }
}

fn append_default_changes(
    changes: &mut DecisionChanges,
    before: &FlowFunction,
    after: &FlowFunction,
) {
    for input in input_deltas(Some(before), Some(after)) {
        let default_text = |side: &Option<archlens_core::model::DecisionInput>| {
            side.as_ref()
                .and_then(|i| i.default_value.as_ref())
                .map(|d| d.text.clone())
        };
        let (old, new) = (default_text(&input.before), default_text(&input.after));
        if old == new {
            continue;
        }
        changes.defaults_changed += 1;
        let Some(value) = input.after.as_ref().or(input.before.as_ref()) else {
            continue;
        };
        changes.details.push(UnitDetailFact {
            kind: format!("default:{}", input.status),
            file: value.location.file.clone(),
            line: value.location.line,
            text: clean(&format!(
                "{}: {} -> {}",
                value.name,
                old.as_deref().unwrap_or("none"),
                new.as_deref().unwrap_or("none")
            )),
        });
    }
}

fn append_contract_details(
    n: &NodeDelta,
    location: &archlens_core::model::Location,
    details: &mut Vec<UnitDetailFact>,
    api_changed: bool,
    removed_export: bool,
    caller_sites: Option<&Vec<CallerSite<'_>>>,
) {
    let signature = |side: &Option<archlens_core::model::SourceNode>| {
        side.as_ref()
            .map_or("", |s| s.signature.as_str())
            .to_string()
    };
    let mut detail = |kind: String, file: &str, line: u32, text: String| {
        details.push(UnitDetailFact {
            kind,
            file: file.to_string(),
            line,
            text: clean(&text),
        });
    };
    if api_changed {
        detail(
            "contract:apiChanged".to_string(),
            &location.file,
            location.line,
            format!("{} -> {}", signature(&n.before), signature(&n.after)),
        );
    }
    if removed_export {
        detail(
            "contract:removedExport".to_string(),
            &location.file,
            location.line,
            format!(
                "removed export {}: {}",
                n.node.qualified_name,
                signature(&n.before)
            ),
        );
    }
    for site in caller_sites.into_iter().flatten() {
        detail(
            format!("caller:{}", site.kind),
            site.file,
            site.line,
            format!("unchanged caller {}", site.caller),
        );
    }
}
