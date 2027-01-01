use std::collections::HashSet;

use archlens_engine::{glob_match, sha256_hex};

use archlens_core::cycles::cycles;
use archlens_core::js::locale_compare;
use archlens_core::model::{Analysis, Edge, EdgeDelta, Finding, Location, NodeDelta};

use super::deltas::Deltas;
use super::impact::ImpactIndex;
use archlens_core::config::UserConfig;

pub(super) fn collect(
    base: &Analysis,
    head: &Analysis,
    deltas: &Deltas<'_>,
    graph: &ImpactIndex<'_>,
    config: &UserConfig,
    renames: &std::collections::BTreeMap<String, String>,
) -> Vec<Finding> {
    let mut findings = Vec::new();
    file_findings(&deltas.files, &mut findings);
    caller_findings(&deltas.nodes, &deltas.edges, graph, &mut findings);
    boundary_findings(&deltas.nodes, &deltas.edges, graph, config, &mut findings);
    cycle_findings(
        base,
        &deltas.head_nodes,
        &deltas.head_edges,
        &deltas.edges,
        &mut findings,
    );
    unresolved_findings(base, head, renames, &mut findings);
    dynamic_findings(head, &deltas.files, &mut findings);
    findings.sort_by(|a, b| {
        severity_rank(&a.severity)
            .cmp(&severity_rank(&b.severity))
            .then_with(|| locale_compare(&a.title, &b.title))
    });
    findings
}

fn file_findings(files: &[archlens_core::model::FileDelta], findings: &mut Vec<Finding>) {
    for file in files.iter().filter(|f| !f.changed_exports.is_empty()) {
        let removed: Vec<&str> = file
            .changed_exports
            .iter()
            .filter(|k| {
                file.before
                    .as_ref()
                    .is_some_and(|b| b.exports.contains_key(*k))
                    && !file
                        .after
                        .as_ref()
                        .is_some_and(|a| a.exports.contains_key(*k))
            })
            .map(String::as_str)
            .collect();
        let changed: Vec<&str> = file
            .changed_exports
            .iter()
            .filter(|k| {
                file.before
                    .as_ref()
                    .is_some_and(|b| b.exports.contains_key(*k))
                    && file
                        .after
                        .as_ref()
                        .is_some_and(|a| a.exports.contains_key(*k))
            })
            .map(String::as_str)
            .collect();
        let id = format!(
            "{}#file",
            file.previous_path.as_deref().unwrap_or(&file.path)
        );
        let location = Location {
            file: file.path.clone(),
            line: 1,
            end_line: 1,
            column: 1,
            end_column: None,
            start: None,
            end: None,
        };
        if !removed.is_empty() {
            push_finding(
                findings,
                ("removed-export", "warning"),
                format!("Exports removed: {}", removed.join(", ")),
                format!(
                    "{}. Verify downstream consumers. This is an observed surface change, not a proof of incompatibility.",
                    file.path
                ),
                vec![id.clone()],
                Vec::new(),
                vec![location.clone()],
            );
        }
        if !changed.is_empty() {
            push_finding(
                findings,
                ("public-contract", "warning"),
                format!("Public shape changed: {}", changed.join(", ")),
                format!(
                    "{}. Compare signatures and unchanged consumers before approval. Inferred types are limited by available dependencies.",
                    file.path
                ),
                vec![id],
                Vec::new(),
                vec![location],
            );
        }
    }
}

fn caller_findings(
    nodes: &[NodeDelta],
    edges: &[EdgeDelta],
    graph: &ImpactIndex<'_>,
    findings: &mut Vec<Finding>,
) {
    for node in nodes
        .iter()
        .filter(|n| n.node.kind != "file" && (n.api_changed == Some(true) || n.status == "removed"))
    {
        let callers: Vec<&EdgeDelta> = graph
            .incoming
            .get(node.node.id.as_str())
            .into_iter()
            .flat_map(|v| v.iter().map(|&ei| &edges[ei]))
            .filter(|edge| {
                matches!(
                    edge.edge.kind.as_str(),
                    "call" | "construct" | "reference" | "type-reference" | "jsx"
                ) && graph
                    .node_index
                    .get(&edge.edge.source)
                    .is_some_and(|&si| nodes[si].status == "unchanged")
            })
            .collect();
        if !callers.is_empty() {
            let mut node_ids = vec![node.node.id.clone()];
            node_ids.extend(callers.iter().map(|edge| edge.edge.source.clone()));
            let edge_ids = callers.iter().map(|edge| edge.edge.id.clone()).collect();
            let evidence = callers
                .iter()
                .flat_map(|edge| edge.edge.evidence.iter().cloned())
                .collect();
            push_finding(
                findings,
                ("caller", "warning"),
                format!("Unchanged consumers of {}", node.node.qualified_name),
                format!(
                    "{} observed relationship(s) reach a changed contract or removed declaration. Inspect these callers; static reachability does not establish a bug.",
                    callers.len()
                ),
                node_ids,
                edge_ids,
                evidence,
            );
        }
    }
}

fn boundary_findings(
    nodes: &[NodeDelta],
    edges: &[EdgeDelta],
    graph: &ImpactIndex<'_>,
    config: &UserConfig,
    findings: &mut Vec<Finding>,
) {
    if let Some(rules) = &config.rules {
        for rule in rules {
            let kinds: Vec<&str> = match &rule.kinds {
                Some(ks) => ks.iter().map(String::as_str).collect(),
                None => vec!["import", "reexport"],
            };
            for edge in edges
                .iter()
                .filter(|edge| edge.status == "added" && kinds.contains(&edge.edge.kind.as_str()))
            {
                if let (Some(&si), Some(&ti)) = (
                    graph.node_index.get(&edge.edge.source),
                    graph.node_index.get(&edge.edge.target),
                ) {
                    let src = &nodes[si].node;
                    let dst = &nodes[ti].node;
                    if glob_match(&rule.from, &src.file) && glob_match(&rule.to, &dst.file) {
                        push_finding(
                            findings,
                            ("boundary", rule.severity.as_deref().unwrap_or("error")),
                            rule.name.clone(),
                            format!(
                                "New {} relationship violates configured rule: {} \u{2192} {}.",
                                edge.edge.kind, src.file, dst.file
                            ),
                            vec![src.id.clone(), dst.id.clone()],
                            vec![edge.edge.id.clone()],
                            edge.edge.evidence.clone(),
                        );
                    }
                }
            }
        }
    }
}

fn cycle_findings(
    base: &Analysis,
    head_nodes: &[archlens_core::model::SourceNode],
    head_edges: &[Edge],
    edges: &[EdgeDelta],
    findings: &mut Vec<Finding>,
) {
    let base_cycles = cycles(&base.nodes, &base.edges);
    let head_cycles = cycles(head_nodes, head_edges);
    let base_cycle_keys: HashSet<String> = base_cycles.iter().map(|c| c.join("\0")).collect();
    for cycle in head_cycles {
        if !base_cycle_keys.contains(&cycle.join("\0")) {
            let id_set: HashSet<&str> = cycle.iter().map(String::as_str).collect();
            let involved: Vec<&EdgeDelta> = edges
                .iter()
                .filter(|edge| {
                    edge.after.is_some()
                        && matches!(edge.edge.kind.as_str(), "import" | "reexport")
                        && id_set.contains(edge.edge.source.as_str())
                        && id_set.contains(edge.edge.target.as_str())
                })
                .collect();
            let detail = format!(
                "{}. Type-only imports are excluded. Members shown are an SCC, not necessarily one simple path.",
                cycle
                    .iter()
                    .map(|id| id.strip_suffix("#file").unwrap_or(id))
                    .collect::<Vec<_>>()
                    .join(" \u{2194} ")
            );
            push_finding(
                findings,
                ("cycle", "warning"),
                format!("New runtime import cycle ({} files)", cycle.len()),
                detail,
                cycle,
                involved.iter().map(|edge| edge.edge.id.clone()).collect(),
                involved
                    .iter()
                    .flat_map(|edge| edge.edge.evidence.iter().cloned())
                    .collect(),
            );
        }
    }
}

fn unresolved_findings(
    base: &Analysis,
    head: &Analysis,
    renames: &std::collections::BTreeMap<String, String>,
    findings: &mut Vec<Finding>,
) {
    let old_unknowns: HashSet<String> = base
        .unknowns
        .iter()
        .filter(|u| u.kind == "unresolved-import")
        .map(|u| format!("{}\0{}", u.file, u.detail))
        .collect();
    for unknown in head.unknowns.iter().filter(|u| {
        u.kind == "unresolved-import" && {
            let mapped = renames.get(&u.file).unwrap_or(&u.file);
            !old_unknowns.contains(&format!("{mapped}\0{}", u.detail))
        }
    }) {
        let mapped = renames.get(&unknown.file).unwrap_or(&unknown.file);
        push_finding(
            findings,
            ("unresolved", "warning"),
            format!("Unresolved import: {}", unknown.detail),
            format!(
                "{}. Target missing or unsupported resolution; do not interpret an absent graph edge as absence of a dependency.",
                unknown.file
            ),
            vec![format!("{mapped}#file")],
            Vec::new(),
            vec![Location {
                file: unknown.file.clone(),
                line: unknown.line,
                end_line: unknown.line,
                column: 1,
                end_column: None,
                start: None,
                end: None,
            }],
        );
    }
}

fn dynamic_findings(
    head: &Analysis,
    files: &[archlens_core::model::FileDelta],
    findings: &mut Vec<Finding>,
) {
    for file in files
        .iter()
        .filter(|f| f.status != "unchanged" && !f.formatting_only)
    {
        let dynamic: Vec<_> = head
            .unknowns
            .iter()
            .filter(|u| u.file == file.path && u.kind == "dynamic-boundary")
            .collect();
        if !dynamic.is_empty() {
            let base_name = file.path.rsplit('/').next().unwrap_or(&file.path);
            push_finding(
                findings,
                ("dynamic", "info"),
                format!("Dynamic routing needs review: {base_name}"),
                format!(
                    "{} event/reactivity/message call site(s) in a changed file. These are explicitly not reconstructed as runtime flows.",
                    dynamic.len()
                ),
                vec![format!(
                    "{}#file",
                    file.previous_path.as_deref().unwrap_or(&file.path)
                )],
                Vec::new(),
                dynamic
                    .iter()
                    .map(|unknown| Location {
                        file: unknown.file.clone(),
                        line: unknown.line,
                        end_line: unknown.line,
                        column: 1,
                        end_column: None,
                        start: None,
                        end: None,
                    })
                    .collect(),
            );
        }
    }
}

fn push_finding(
    findings: &mut Vec<Finding>,
    classification: (&str, &str),
    title: String,
    detail: String,
    node_ids: Vec<String>,
    edge_ids: Vec<String>,
    evidence: Vec<Location>,
) {
    let key_json = serde_json::json!([classification.0, &title, &node_ids, &edge_ids]).to_string();
    let id = sha256_hex(&key_json)[..18].to_string();
    findings.push(Finding {
        id,
        kind: classification.0.to_string(),
        severity: classification.1.to_string(),
        title,
        detail,
        node_ids,
        edge_ids,
        evidence,
    });
}

fn severity_rank(severity: &str) -> u8 {
    match severity {
        "error" => 0,
        "warning" => 1,
        _ => 2,
    }
}
