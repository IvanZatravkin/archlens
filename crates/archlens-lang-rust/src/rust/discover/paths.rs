use std::collections::VecDeque;

use rustc_hash::{FxHashMap, FxHashSet};

use archlens_engine::snapshot::js_cmp;

use super::{DiscoveredEdge, DiscoveredModule};

pub(super) fn resolve_module_paths(
    modules: &[DiscoveredModule],
    edges: &[Vec<DiscoveredEdge>],
    recovered: &[bool],
) -> (FxHashMap<usize, String>, FxHashMap<usize, String>) {
    let flat_edges: Vec<&DiscoveredEdge> = edges.iter().flatten().collect();
    let mut paths = FxHashMap::default();
    for (index, module) in modules.iter().enumerate() {
        if module.is_crate_root {
            paths.insert(index, "crate".to_string());
        }
    }
    let mut ambiguous = FxHashSet::default();
    let mut conflicts: FxHashMap<usize, FxHashSet<String>> = FxHashMap::default();
    while propagate_module_paths(&flat_edges, &mut paths, &mut ambiguous, &mut conflicts) {}
    let mut uncertain = recovered_paths(edges, recovered);
    for index in ambiguous {
        uncertain.insert(index, conflict_detail(index, &conflicts));
    }
    paths.retain(|index, _| !uncertain.contains_key(index));
    (paths, uncertain)
}

fn propagate_module_paths(
    edges: &[&DiscoveredEdge],
    paths: &mut FxHashMap<usize, String>,
    ambiguous: &mut FxHashSet<usize>,
    conflicts: &mut FxHashMap<usize, FxHashSet<String>>,
) -> bool {
    let mut changed = false;
    for edge in edges {
        if ambiguous.contains(&edge.from) {
            if ambiguous.insert(edge.to) {
                paths.remove(&edge.to);
                changed = true;
            }
            continue;
        }
        let Some(parent) = paths.get(&edge.from).cloned() else {
            continue;
        };
        if ambiguous.contains(&edge.to) {
            continue;
        }
        let candidate = format!("{parent}::{}", edge.suffix);
        match paths.get(&edge.to) {
            None => {
                paths.insert(edge.to, candidate);
                changed = true;
            }
            Some(existing) if *existing != candidate => {
                let conflicting_paths = conflicts.entry(edge.to).or_default();
                conflicting_paths.insert(existing.clone());
                conflicting_paths.insert(candidate);
                ambiguous.insert(edge.to);
                paths.remove(&edge.to);
                changed = true;
            }
            _ => {}
        }
    }
    changed
}

fn recovered_paths(edges: &[Vec<DiscoveredEdge>], recovered: &[bool]) -> FxHashMap<usize, String> {
    let mut uncertain = FxHashMap::default();
    let mut queue = VecDeque::new();
    for (index, has_error) in recovered.iter().enumerate() {
        if *has_error {
            uncertain.insert(
                index,
                "a recovered ancestor may hide a module mount".to_string(),
            );
            queue.push_back(index);
        }
    }
    while let Some(from) = queue.pop_front() {
        for edge in &edges[from] {
            uncertain.entry(edge.to).or_insert_with(|| {
                queue.push_back(edge.to);
                "a recovered ancestor may hide a module mount".to_string()
            });
        }
    }
    uncertain
}

fn conflict_detail(index: usize, conflicts: &FxHashMap<usize, FxHashSet<String>>) -> String {
    let Some(values) = conflicts.get(&index) else {
        return "an ancestor has conflicting authored module paths".to_string();
    };
    let mut sorted: Vec<&str> = values.iter().map(String::as_str).collect();
    sorted.sort_by(|a, b| js_cmp(a, b));
    format!("conflicting authored module paths: {}", sorted.join(", "))
}
