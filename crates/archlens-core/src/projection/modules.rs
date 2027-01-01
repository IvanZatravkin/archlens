use std::collections::{BTreeMap, HashSet};

use archlens_engine::snapshot::sha256_hex;
use archlens_types::ModuleTargetState;
use archlens_types::ts_types::{ModuleObservation, TypeScriptEvidence};

use crate::model::{Edge, ImportRoute, Location, Occurrence, SourceNode, Unknown};

use super::{by_id, file_id, id_of, package_name, relation_id, sort_unknowns};

fn is_importer_relative(specifier: &str) -> bool {
    specifier == "."
        || specifier == ".."
        || specifier.starts_with("./")
        || specifier.starts_with("../")
}

fn target_state_label(state: ModuleTargetState) -> &'static str {
    match state {
        ModuleTargetState::Internal => "internal",
        ModuleTargetState::External => "external",
        ModuleTargetState::LocalMissing => "local-missing",
        ModuleTargetState::Uncaptured => "uncaptured",
        ModuleTargetState::Unclassified => "unclassified",
        ModuleTargetState::Dynamic => "dynamic",
    }
}

/// Project canonical module observations into ArchLens package/unresolved nodes, edges, and unknowns.
pub fn project_modules(facts: &TypeScriptEvidence) -> (Vec<SourceNode>, Vec<Edge>, Vec<Unknown>) {
    let mut nodes: BTreeMap<String, SourceNode> = BTreeMap::new();
    let mut edges: BTreeMap<String, Edge> = BTreeMap::new();
    let mut unknowns: Vec<Unknown> = Vec::new();

    let shadowed_requires: HashSet<(&str, u32, u32)> = facts
        .symbol_sites
        .iter()
        .filter(|site| site.require_is_shadowed == Some(true))
        .map(|site| (site.span.file.as_str(), site.span.start, site.span.end))
        .collect();

    for site in &facts.module_sites {
        if shadowed_requires.contains(&(site.span.file.as_str(), site.span.start, site.span.end)) {
            continue;
        }
        project_module_site(site, &mut nodes, &mut edges, &mut unknowns);
    }

    sort_unknowns(&mut unknowns);
    (by_id(nodes), by_id(edges), unknowns)
}

fn project_module_site(
    site: &ModuleObservation,
    nodes: &mut BTreeMap<String, SourceNode>,
    edges: &mut BTreeMap<String, Edge>,
    unknowns: &mut Vec<Unknown>,
) {
    let loc = Location::from(&site.span);
    let source = site
        .owner
        .as_ref()
        .map(id_of)
        .unwrap_or_else(|| file_id(&site.span.file));
    let Some((target_id, route)) = project_module_target(site, &loc, nodes, unknowns) else {
        return;
    };

    if site.target.state != ModuleTargetState::Internal {
        unknowns.push(Unknown {
            file: loc.file.clone(),
            line: loc.line,
            kind: if site.target.state == ModuleTargetState::External {
                "external-import"
            } else {
                "unresolved-import"
            }
            .to_string(),
            detail: site.specifier.clone().unwrap_or_else(|| site.text.clone()),
            location: None,
            reason: None,
            candidates: None,
            selected_signature: None,
            worker_entry: None,
        });
    }

    add_module_edge(site, source, target_id, route, loc, edges);
}

fn project_module_target(
    site: &ModuleObservation,
    loc: &Location,
    nodes: &mut BTreeMap<String, SourceNode>,
    unknowns: &mut Vec<Unknown>,
) -> Option<(String, ImportRoute)> {
    match site.target.state {
        ModuleTargetState::Internal => Some(project_internal_target(site)),
        ModuleTargetState::External => Some(project_external_target(site, loc, nodes)),
        ModuleTargetState::Dynamic => {
            unknowns.push(Unknown {
                file: loc.file.clone(),
                line: loc.line,
                kind: "dynamic-import".to_string(),
                detail: site.text.clone(),
                location: None,
                reason: None,
                candidates: None,
                selected_signature: None,
                worker_entry: None,
            });
            None
        }
        state => Some(project_unresolved_target(site, state, loc, nodes)),
    }
}

fn project_internal_target(site: &ModuleObservation) -> (String, ImportRoute) {
    let file = site.target.file.as_deref().unwrap_or_else(|| {
        panic!(
            "Internal module target has no file at {}:{}",
            site.span.file, site.span.line
        )
    });
    let via = if file == site.span.file {
        "local"
    } else {
        "direct"
    };
    (
        file_id(file),
        ImportRoute {
            specifier: site.specifier.clone().unwrap_or_default(),
            entry_file: Some(file.to_string()),
            implementation_file: Some(file.to_string()),
            via: via.to_string(),
        },
    )
}

fn project_external_target(
    site: &ModuleObservation,
    loc: &Location,
    nodes: &mut BTreeMap<String, SourceNode>,
) -> (String, ImportRoute) {
    let spec = site.specifier.as_deref().unwrap_or_else(|| {
        panic!(
            "External module site has no specifier at {}:{}",
            site.span.file, site.span.line
        )
    });
    let name = package_name(spec);
    let target_id = format!("@package/{name}");
    nodes
        .entry(target_id.clone())
        .or_insert_with(|| SourceNode {
            id: target_id.clone(),
            file: String::new(),
            name: name.clone(),
            qualified_name: name.clone(),
            kind: "package".to_string(),
            location: loc.clone(),
            fingerprint: sha256_hex(&target_id),
            signature: site
                .target
                .reason
                .clone()
                .unwrap_or_else(|| "external package".to_string()),
            signature_evidence: None,
            exported: false,
            test: false,
            generated: false,
            owner_id: None,
            component: None,
            callable: None,
            type_only: None,
            package_name: Some(name),
            import_resolution: Some("external".to_string()),
            import_candidates: Some(site.target.candidates.clone().unwrap_or_default()),
            external_packages: None,
        });
    (
        target_id,
        ImportRoute {
            specifier: spec.to_string(),
            entry_file: None,
            implementation_file: None,
            via: "external".to_string(),
        },
    )
}

fn project_unresolved_target(
    site: &ModuleObservation,
    state: ModuleTargetState,
    loc: &Location,
    nodes: &mut BTreeMap<String, SourceNode>,
) -> (String, ImportRoute) {
    let spec = site.specifier.as_deref().unwrap_or_else(|| {
        panic!(
            "Unresolved module site has no specifier at {}:{}",
            site.span.file, site.span.line
        )
    });
    let local = matches!(
        state,
        ModuleTargetState::LocalMissing | ModuleTargetState::Uncaptured
    );
    let candidates: Vec<String> = match site.target.candidates.as_deref() {
        Some(c) if !c.is_empty() => c.to_vec(),
        _ if state == ModuleTargetState::Uncaptured => {
            site.target.file.clone().into_iter().collect()
        }
        _ => Vec::new(),
    };
    let suffix = if local && is_importer_relative(spec) && !candidates.is_empty() {
        format!("/{}", sha256_hex(candidates.join("\0")))
    } else {
        String::new()
    };
    let target_id = format!(
        "@unresolved/{}/{spec}{suffix}",
        if local { "local" } else { "unknown" }
    );
    nodes
        .entry(target_id.clone())
        .or_insert_with(|| SourceNode {
            id: target_id.clone(),
            file: String::new(),
            name: spec.to_string(),
            qualified_name: spec.to_string(),
            kind: "unresolved".to_string(),
            location: loc.clone(),
            fingerprint: sha256_hex(&target_id),
            signature: site
                .target
                .reason
                .clone()
                .unwrap_or_else(|| target_state_label(state).to_string()),
            signature_evidence: None,
            exported: false,
            test: false,
            generated: false,
            owner_id: None,
            component: None,
            callable: None,
            type_only: None,
            package_name: None,
            import_resolution: Some(
                if local {
                    "local-missing"
                } else {
                    "unclassified"
                }
                .to_string(),
            ),
            import_candidates: Some(candidates),
            external_packages: None,
        });
    (
        target_id,
        ImportRoute {
            specifier: spec.to_string(),
            entry_file: None,
            implementation_file: None,
            via: "unknown".to_string(),
        },
    )
}

fn add_module_edge(
    site: &ModuleObservation,
    source: String,
    target_id: String,
    route: ImportRoute,
    loc: Location,
    edges: &mut BTreeMap<String, Edge>,
) {
    let id = relation_id(&source, &site.kind, &target_id);
    let occurrence = Occurrence {
        location: loc.clone(),
        owner_id: source.clone(),
        text: site.text.clone(),
        fingerprint: site.fingerprint.clone(),
        route: Some(route),
    };
    if let Some(edge) = edges.get_mut(&id) {
        let occurrences = edge.occurrences.get_or_insert_with(Vec::new);
        let exists = occurrences.iter().any(|prior| {
            prior.location.file == loc.file
                && prior.location.start == loc.start
                && prior.location.end == loc.end
        });
        if !exists {
            edge.evidence.push(loc);
            occurrences.push(occurrence);
        }
    } else {
        edges.insert(
            id.clone(),
            Edge {
                id,
                source,
                target: target_id,
                kind: site.kind.clone(),
                evidence: vec![loc],
                certainty: "syntax".to_string(),
                occurrences: Some(vec![occurrence]),
            },
        );
    }
}
