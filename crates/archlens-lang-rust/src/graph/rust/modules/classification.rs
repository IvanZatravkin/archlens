use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use archlens_engine::snapshot::js_cmp;
use archlens_types::EngineSnapshot;
use tree_sitter::Tree;

use crate::rust::DiscoveredGraph;

use super::super::syntax::{Src, has_inner_cfg_test};
use super::{Module, ModuleLimit};

pub(super) fn classify_cfg_test_and_kind(
    snapshot: &EngineSnapshot,
    trees: &BTreeMap<String, Tree>,
    discovered: &DiscoveredGraph,
    modules: &mut [Module],
) {
    let root_cfg_test: Vec<bool> = modules
        .iter()
        .map(|module| {
            let src = Src {
                file: &module.file,
                text: &snapshot.files[&module.file],
            };
            has_inner_cfg_test(src, trees[&module.file].root_node())
        })
        .collect();
    let root_kinds: HashMap<String, Option<&'static str>> = modules
        .iter()
        .filter(|module| module.is_crate_root)
        .map(|module| (module.file.clone(), module.crate_root_kind))
        .collect();
    let mut visited = vec![false; modules.len()];
    let mut reaching: HashMap<String, Vec<Option<&'static str>>> = HashMap::new();
    let mut queue = Vec::new();
    for (index, module) in modules.iter().enumerate() {
        if module.is_crate_root && !root_cfg_test[index] {
            visited[index] = true;
            reaching
                .entry(module.file.clone())
                .or_default()
                .push(module.crate_root_kind);
            queue.push(index);
        }
    }
    let mut head = 0;
    while head < queue.len() {
        for edge in &discovered.edges[queue[head]] {
            if edge.in_cfg_test || visited[edge.to] || root_cfg_test[edge.to] {
                continue;
            }
            visited[edge.to] = true;
            let target = &modules[edge.to];
            reaching
                .entry(target.file.clone())
                .or_default()
                .push(root_kinds.get(&target.root).copied().flatten());
            queue.push(edge.to);
        }
        head += 1;
    }
    let reached: HashSet<String> = modules
        .iter()
        .zip(&visited)
        .filter(|(_, visited)| **visited)
        .map(|(module, _)| module.file.clone())
        .collect();
    for (index, module) in modules.iter_mut().enumerate() {
        module.all_reachable_via_cfg_test = !visited[index];
        let kinds = reaching.get(&module.file).map(Vec::as_slice).unwrap_or(&[]);
        let all = |wanted: &[&str]| {
            !kinds.is_empty()
                && kinds
                    .iter()
                    .all(|kind| kind.is_some_and(|kind| wanted.contains(&kind)))
        };
        module.kind = if !reached.contains(&module.file) || all(&["test", "bench"]) {
            "test"
        } else if all(&["example"]) {
            "example"
        } else {
            "production"
        };
    }
}

pub(super) fn emit_path_limits(
    discovered: &DiscoveredGraph,
    modules: &[Module],
    limits: &mut Vec<ModuleLimit>,
) {
    for module in modules {
        let paths = discovered.by_file_paths.get(&module.file);
        let reasons = discovered.by_file_uncertain.get(&module.file);
        let count = paths.map_or(0, BTreeSet::len);
        if let Some(paths) = paths.filter(|_| count > 1) {
            limits.push(ModuleLimit::Path {
                file: module.file.clone(),
                detail: format!(
                    "Rust module {} has conflicting authored paths: {}.",
                    module.file,
                    sorted(paths).join(", ")
                ),
                target: None,
            });
        } else if let Some(reasons) = reasons {
            limits.push(ModuleLimit::Path {
                file: module.file.clone(),
                detail: format!(
                    "Rust module path for {} is incomplete: {}.",
                    module.file,
                    reasons.iter().cloned().collect::<Vec<_>>().join("; ")
                ),
                target: None,
            });
        }
    }
}

fn sorted(paths: &BTreeSet<String>) -> Vec<&str> {
    let mut paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    paths.sort_by(|a, b| js_cmp(a, b));
    paths
}
