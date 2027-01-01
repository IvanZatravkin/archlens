use std::collections::{BTreeMap, BTreeSet, HashMap};

use archlens_types::ts_types::{DynamicBoundary, SymbolObservation, TypeScriptEvidence};

use crate::js::{js_cmp, utf16_slice};
use crate::model::{Analysis, Edge, ImportRoute, Location, Occurrence, Unknown, WorkerEntryInfo};

use super::{by_id, file_id, id_of, package_name, relation_id, sort_unknowns};

/// Project canonical symbol observations and dynamic boundaries into an ArchLens analysis.
pub fn project_relations(facts: &TypeScriptEvidence, analysis: &mut Analysis) {
    let node_meta: HashMap<String, (Option<String>, bool, String)> = analysis
        .nodes
        .iter()
        .map(|node| {
            (
                node.id.clone(),
                (node.owner_id.clone(), node.exported, node.kind.clone()),
            )
        })
        .collect();

    let mut edges: BTreeMap<String, Edge> = analysis
        .edges
        .drain(..)
        .map(|edge| (edge.id.clone(), edge))
        .collect();
    let mut packages: HashMap<String, BTreeSet<String>> = HashMap::new();
    let mut unknowns: Vec<Unknown> = Vec::new();
    let mut calls = 0usize;
    let mut resolved_calls = 0usize;

    project_module_packages(facts, &mut packages);
    project_symbol_sites(
        facts,
        &node_meta,
        &mut edges,
        &mut packages,
        &mut unknowns,
        &mut calls,
        &mut resolved_calls,
    );

    let exported_packages = exported_packages(&node_meta, &packages);
    apply_exported_packages(&mut analysis.nodes, &exported_packages);
    unknowns.extend(project_dynamic_boundaries(facts));

    analysis.edges = by_id(edges);
    analysis.unknowns.extend(unknowns);
    sort_unknowns(&mut analysis.unknowns);
    analysis.metrics.edges = analysis.edges.len();
    analysis.metrics.calls = calls;
    analysis.metrics.resolved_calls = resolved_calls;
}

fn project_module_packages(
    facts: &TypeScriptEvidence,
    packages: &mut HashMap<String, BTreeSet<String>>,
) {
    for site in &facts.module_sites {
        if site.target.state == archlens_types::ModuleTargetState::External
            && let Some(ref owner) = site.owner
            && let Some(ref spec) = site.specifier
        {
            attribute_package(packages, id_of(owner), package_name(spec));
        }
    }
}

fn project_symbol_sites(
    facts: &TypeScriptEvidence,
    node_meta: &HashMap<String, (Option<String>, bool, String)>,
    edges: &mut BTreeMap<String, Edge>,
    packages: &mut HashMap<String, BTreeSet<String>>,
    unknowns: &mut Vec<Unknown>,
    calls: &mut usize,
    resolved_calls: &mut usize,
) {
    for observation in &facts.symbol_sites {
        project_symbol_site(
            observation,
            node_meta,
            edges,
            packages,
            unknowns,
            calls,
            resolved_calls,
        );
    }
}

fn project_symbol_site(
    observation: &SymbolObservation,
    node_meta: &HashMap<String, (Option<String>, bool, String)>,
    edges: &mut BTreeMap<String, Edge>,
    packages: &mut HashMap<String, BTreeSet<String>>,
    unknowns: &mut Vec<Unknown>,
    calls: &mut usize,
    resolved_calls: &mut usize,
) {
    let kind = observation.kind.as_str();
    let is_call = kind == "call" || kind == "construct";
    if is_call {
        *calls += 1;
    }
    if let Some(ref pkg) = observation.external_package
        && let Some(ref owner) = observation.owner
    {
        attribute_package(packages, id_of(owner), pkg.clone());
    }
    let Some(ref target_ref) = observation.target else {
        record_unresolved_symbol(observation, is_call, unknowns);
        return;
    };

    if project_symbol_edge(observation, target_ref, node_meta, edges) && is_call {
        *resolved_calls += 1;
    }
}

fn record_unresolved_symbol(
    observation: &SymbolObservation,
    is_call: bool,
    unknowns: &mut Vec<Unknown>,
) {
    if is_call || observation.reason.is_some() || observation.candidates.is_some() {
        let has_loc = observation.reason.is_some()
            || observation.candidates.is_some()
            || observation.selected_signature.is_some();
        unknowns.push(Unknown {
            file: observation.span.file.clone(),
            line: observation.span.line,
            kind: if is_call {
                "unresolved-call"
            } else {
                "unresolved-reference"
            }
            .to_string(),
            detail: utf16_slice(&observation.operand, 0, Some(160)),
            location: has_loc.then(|| Location::from(&observation.span)),
            reason: observation.reason.clone(),
            candidates: observation
                .candidates
                .as_ref()
                .map(|items| items.iter().map(Location::from).collect()),
            selected_signature: observation.selected_signature.as_ref().map(Location::from),
            worker_entry: None,
        });
    }
}

fn project_symbol_edge(
    observation: &SymbolObservation,
    target_ref: &archlens_types::ts_types::DeclRef,
    node_meta: &HashMap<String, (Option<String>, bool, String)>,
    edges: &mut BTreeMap<String, Edge>,
) -> bool {
    let kind = observation.kind.as_str();
    let source = observation
        .owner
        .as_ref()
        .map(id_of)
        .unwrap_or_else(|| file_id(&observation.span.file));
    let target = id_of(target_ref);
    if !node_meta.contains_key(&source) || !node_meta.contains_key(&target) {
        return false;
    }
    if (kind == "reference" || kind == "type-reference") && source == target {
        return false;
    }

    let id = relation_id(&source, kind, &target);
    let loc = Location::from(&observation.span);
    let edge = edges.entry(id.clone()).or_insert_with(|| Edge {
        id,
        source: source.clone(),
        target,
        kind: kind.to_string(),
        evidence: Vec::new(),
        certainty: "compiler".to_string(),
        occurrences: Some(Vec::new()),
    });

    let duplicate = edge.evidence.iter().any(|prior| {
        if let (Some(ps), Some(pe)) = (prior.start, prior.end) {
            Some(ps) == loc.start && Some(pe) == loc.end
        } else {
            prior.line == loc.line && prior.column == loc.column
        }
    });
    if duplicate {
        return false;
    }

    edge.evidence.push(loc.clone());
    let route = observation.route.as_ref().map(|r| ImportRoute {
        specifier: r.specifier.clone(),
        entry_file: r.entry_file.clone(),
        implementation_file: Some(r.implementation_file.clone()),
        via: r.via.clone(),
    });
    edge.occurrences
        .get_or_insert_with(Vec::new)
        .push(Occurrence {
            location: loc,
            owner_id: source,
            text: observation.text.clone(),
            fingerprint: observation.fingerprint.clone(),
            route,
        });
    true
}

fn attribute_package(
    packages: &mut HashMap<String, BTreeSet<String>>,
    owner: String,
    name: String,
) {
    packages.entry(owner).or_default().insert(name);
}

fn exported_packages(
    node_meta: &HashMap<String, (Option<String>, bool, String)>,
    packages: &HashMap<String, BTreeSet<String>>,
) -> HashMap<String, BTreeSet<String>> {
    let mut exported_packages: HashMap<String, BTreeSet<String>> = HashMap::new();
    for (id, names) in packages {
        let mut current = Some(id.as_str());
        while let Some(cur_id) = current {
            let Some((owner_id, exported, kind)) = node_meta.get(cur_id) else {
                break;
            };
            if *exported && kind != "file" {
                exported_packages
                    .entry(cur_id.to_string())
                    .or_default()
                    .extend(names.iter().cloned());
            }
            current = owner_id.as_deref();
        }
    }
    exported_packages
}

fn apply_exported_packages(
    nodes: &mut [crate::model::SourceNode],
    exported_packages: &HashMap<String, BTreeSet<String>>,
) {
    for node in nodes {
        if node.exported && node.kind != "file" {
            let mut list: Vec<String> = exported_packages
                .get(&node.id)
                .map(|set| set.iter().cloned().collect())
                .unwrap_or_default();
            // `.sort()` without a comparator: UTF-16 order.
            list.sort_by(|a, b| js_cmp(a, b));
            node.external_packages = Some(list);
        }
    }
}

fn project_dynamic_boundaries(facts: &TypeScriptEvidence) -> Vec<Unknown> {
    let mut unknowns = Vec::new();
    for boundary in &facts.dynamic_boundaries {
        unknowns.push(dynamic_boundary_unknown(boundary));
    }
    unknowns
}

fn dynamic_boundary_unknown(boundary: &DynamicBoundary) -> Unknown {
    let worker_entry = match &boundary.worker_entry {
        None => None,
        Some(None) => Some(None),
        Some(Some(we)) => Some(Some(WorkerEntryInfo {
            owner: boundary
                .owner
                .as_ref()
                .map(id_of)
                .unwrap_or_else(|| file_id(&boundary.span.file)),
            specifier: we.specifier.clone(),
        })),
    };
    Unknown {
        file: boundary.span.file.clone(),
        line: boundary.span.line,
        kind: "dynamic-boundary".to_string(),
        detail: format!(
            "{} — callback/message routing not reconstructed",
            boundary.label
        ),
        location: None,
        reason: None,
        candidates: None,
        selected_signature: None,
        worker_entry,
    }
}
