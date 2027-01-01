use std::collections::HashSet;
use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regex::Regex;

use crate::anchors::{dec_inspect, side_node, to_flow_loc};
use crate::change_queries::{config_manifest_path, configuration_path, folded_files};
use archlens_core::js::{js_trim, locale_compare};
use archlens_core::model::{
    ChangeObservationsModel, FlowInspectTarget, FlowLocation, FlowSide, ObservationArtifactItem,
    ObservationCallItem, ObservationPropertyItem, ObservationSignatureItem, Observed,
    ReviewViewsData,
};

use super::anchors::{Nodes, decisions_of, execution_entry_required, present};
use super::boxes::bind_flow_arrow;

const MAX_PICKER_GROUP: usize = 40;

pub(super) fn is_config_path(path: &str) -> bool {
    config_manifest_path(path) || configuration_path(path)
}

/// Whether the text of an operation shows work that crosses a boundary. `\b` is JavaScript's ASCII
/// one.
pub(super) fn boundary(text: &str) -> bool {
    static BOUNDARY: LazyLock<Regex> = LazyLock::new(|| {
        let space = r"[\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";
        Regex::new(&format!(
            r"(?-u:\b)(?:postMessage|autorun|reaction|addEventListener)(?-u:\b)|(?-u:\b)new{space}+(?:Shared)?Worker(?-u:\b)"
        ))
        .expect("a fixed pattern")
    });
    BOUNDARY.is_match(text)
}

fn observed<T>(mut items: Vec<T>) -> Observed<T> {
    let total = items.len() as u64;
    items.truncate(MAX_PICKER_GROUP);
    Observed { total, items }
}

/// Calls and operations, then observed properties, of the production functions of both sides, in
/// the order the sides are read.
fn captured_observations(
    data: &ReviewViewsData,
    nodes_by_id: &Nodes,
) -> (Vec<ObservationCallItem>, Vec<ObservationPropertyItem>) {
    let mut calls = Vec::new();
    let mut properties = Vec::new();
    let skipped = |id: &str| {
        nodes_by_id
            .get(id)
            .is_some_and(|n| n.node.test || n.node.generated)
    };
    for side in [FlowSide::Base, FlowSide::Head] {
        let Some(snapshot) = decisions_of(data, side) else {
            continue;
        };
        let name = side.as_str();
        for call in &snapshot.calls {
            if skipped(&call.owner_id) {
                continue;
            }
            let function = snapshot.functions.get(&call.target_id);
            let (bindings, reason) = match bind_flow_arrow(function, Some(call), &[]) {
                Ok(bindings) => (Some(bindings), None),
                Err(reason) => (None, Some(reason.to_owned())),
            };
            let owner = nodes_by_id.get(call.owner_id.as_str());
            calls.push(ObservationCallItem {
                id: format!("{name}:call:{}", call.id),
                side,
                owner_name: owner
                    .map_or(&call.owner_id, |n| &n.node.qualified_name)
                    .clone(),
                kind: "call".to_owned(),
                text: js_trim(&call.text).to_owned(),
                location: to_flow_loc(side, &call.location),
                origin: "decision-ir".to_owned(),
                certainty: if function.is_some() {
                    "resolved"
                } else {
                    "possible"
                }
                .to_owned(),
                binding_unavailable_reason: reason,
                bindings,
                inspect: dec_inspect(side, &call.owner_id, &call.text, &call.location),
            });
        }
        let call_sites: HashSet<String> = snapshot
            .calls
            .iter()
            .map(|c| {
                let at = &c.location;
                format!("{}:{}:{}", at.file, at.line, js_trim(&c.text))
            })
            .collect();
        for function in snapshot.functions.values() {
            if skipped(&function.id) {
                continue;
            }
            for op in &function.operations {
                let kind = op.kind.as_str();
                if !matches!(kind, "construct" | "write" | "throw" | "call") {
                    continue;
                }
                let linked = op.target_id.as_ref().is_some_and(|id| !id.is_empty());
                let text = js_trim(&op.text);
                let at = &op.location;
                if kind == "call"
                    && (linked || call_sites.contains(&format!("{}:{}:{text}", at.file, at.line)))
                {
                    continue;
                }
                let certainty = if boundary(&op.text) && !linked {
                    "inferred"
                } else if kind == "call" {
                    "possible"
                } else {
                    "resolved"
                };
                let reason = if kind == "call" {
                    "Unlinked dynamic/boundary call without CallBinding in Decision IR."
                } else {
                    "Non-call operation in Decision IR."
                };
                calls.push(ObservationCallItem {
                    id: format!("{name}:op:{}", op.id),
                    side,
                    owner_name: function.name.clone(),
                    kind: op.kind.clone(),
                    text: text.to_owned(),
                    location: to_flow_loc(side, at),
                    origin: "decision-ir".to_owned(),
                    certainty: certainty.to_owned(),
                    binding_unavailable_reason: Some(reason.to_owned()),
                    bindings: None,
                    inspect: dec_inspect(side, &function.id, &op.text, at),
                });
            }
            for p in &function.inputs {
                if p.origin != "observed-property" {
                    continue;
                }
                let property = if p.path.is_empty() {
                    p.name.clone()
                } else {
                    p.path.join(".")
                };
                properties.push(ObservationPropertyItem {
                    id: format!("{name}:prop:{}:{}", function.id, p.key),
                    side,
                    owner_name: function.name.clone(),
                    location: to_flow_loc(side, &p.location),
                    inspect: dec_inspect(side, &function.id, &property, &p.location),
                    property_path: property,
                    label: "static observation".to_owned(),
                });
            }
        }
    }
    (calls, properties)
}

/// Declarations off the routes whose public shape changed, unavailable ones last.
fn collaborator_signatures(
    data: &ReviewViewsData,
    route_node_ids: &IndexSet<String>,
) -> Vec<ObservationSignatureItem> {
    let signature =
        |s: &Option<archlens_core::model::SourceNode>| s.as_ref().map(|s| s.signature.clone());
    let mut items: Vec<ObservationSignatureItem> = data
        .review
        .nodes
        .iter()
        .filter(|n| {
            !n.node.test
                && !n.node.generated
                && !matches!(n.node.kind.as_str(), "package" | "file" | "unresolved")
                && !n.node.file.is_empty()
                && n.status != "unchanged"
                && !route_node_ids.contains(&n.node.id)
                && (n.status == "added"
                    || n.status == "removed"
                    || n.api_changed != Some(false)
                    || signature(&n.before) != signature(&n.after))
        })
        .map(|n| {
            let side = if n.after.is_some() {
                FlowSide::Head
            } else {
                FlowSide::Base
            };
            let location = &side_node(n, side).unwrap_or(&n.node).location;
            let signature_status = match (n.api_changed, n.status.as_str()) {
                (None, _) => "unavailable",
                (_, "added") => "added",
                (_, "removed") => "removed",
                _ => "changed",
            };
            ObservationSignatureItem {
                id: n.node.id.clone(),
                name: n.node.qualified_name.clone(),
                file: n.node.file.clone(),
                status: n.status.clone(),
                signature_status: signature_status.to_owned(),
                before_signature: present(n.before.as_ref().map(|s| s.signature.as_str())),
                after_signature: present(n.after.as_ref().map(|s| s.signature.as_str())),
                location: to_flow_loc(side, location),
                inspect: FlowInspectTarget::ChangeNode {
                    id: n.node.id.clone(),
                },
            }
        })
        .collect();
    items.sort_by(|a, b| {
        (a.signature_status == "unavailable")
            .cmp(&(b.signature_status == "unavailable"))
            .then_with(|| locale_compare(&a.file, &b.file)) // localeCompare
            .then(a.location.line.cmp(&b.location.line))
    });
    items
}

/// Changed files that are not production code to read.
fn non_code_artifacts(data: &ReviewViewsData) -> Vec<ObservationArtifactItem> {
    let folded: IndexMap<&str, &str> = folded_files(data)
        .into_iter()
        .map(|(kind, artifact)| (artifact.path.as_str(), kind.as_str()))
        .collect();
    static SCRIPT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\.(?:sh|bash|py|cjs|mjs|ps1)$").expect("a fixed pattern"));
    let mut items: Vec<ObservationArtifactItem> = data
        .artifacts
        .iter()
        .filter(|a| {
            a.status != "unchanged"
                && (a.category != "code"
                    || folded.contains_key(a.path.as_str())
                    || is_config_path(&a.path))
        })
        .map(|a| {
            let kind_label = match folded.get(a.path.as_str()) {
                Some(&"docs") => "doc",
                Some(&"tests") => "test",
                Some(&"generated") => "generated",
                _ if SCRIPT.is_match(&a.path.to_ascii_lowercase()) => "script",
                _ => "artifact",
            };
            ObservationArtifactItem {
                path: a.path.clone(),
                previous_path: present(a.previous_path.as_deref()),
                category: a.category.clone(),
                kind_label: kind_label.to_owned(),
                status: a.status.clone(),
                inspect: FlowInspectTarget::File {
                    path: a.path.clone(),
                },
            }
        })
        .collect();
    items.sort_by(|a, b| locale_compare(&a.path, &b.path)); // localeCompare
    items
}

pub(super) fn project_observations(
    data: &ReviewViewsData,
    nodes_by_id: &Nodes,
    route_node_ids: &IndexSet<String>,
) -> ChangeObservationsModel {
    let (mut calls, mut properties) = captured_observations(data, nodes_by_id);
    let changed: HashSet<&str> = data
        .artifacts
        .iter()
        .filter(|a| a.status != "unchanged")
        .flat_map(|a| {
            let previous = a.previous_path.as_deref().filter(|p| !p.is_empty());
            [Some(a.path.as_str()), previous].into_iter().flatten()
        })
        .collect();
    // Changed files first, head before base, then by place.
    let by_place = |a: (FlowSide, &FlowLocation), b: (FlowSide, &FlowLocation)| {
        (!changed.contains(a.1.file.as_str()))
            .cmp(&!changed.contains(b.1.file.as_str()))
            .then_with(|| (a.0 == FlowSide::Base).cmp(&(b.0 == FlowSide::Base)))
            .then_with(|| locale_compare(&a.1.file, &b.1.file)) // localeCompare
            .then(a.1.line.cmp(&b.1.line))
    };
    calls.sort_by(|a, b| by_place((a.side, &a.location), (b.side, &b.location)));
    properties.sort_by(|a, b| by_place((a.side, &a.location), (b.side, &b.location)));
    ChangeObservationsModel {
        execution_entry_required: execution_entry_required(data),
        calls_and_ops: observed(calls),
        static_observations: observed(properties),
        collaborator_signatures: observed(collaborator_signatures(data, route_node_ids)),
        non_code_artifacts: observed(non_code_artifacts(data)),
    }
}
