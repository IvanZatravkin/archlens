use crate::facts::{Context, FolderKey, area_of, cmp_ci, cmp_lower, cmp_str};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

fn layering(nodes: &[String], weights: &IndexMap<FolderKey, u64>) -> HashMap<String, u64> {
    let mut successors: HashMap<&str, Vec<&str>> = HashMap::new();
    fn reaches<'a>(successors: &HashMap<&'a str, Vec<&'a str>>, a: &'a str, b: &str) -> bool {
        let mut seen = HashSet::from([a]);
        let mut stack = vec![a];
        while let Some(u) = stack.pop() {
            if u == b {
                return true;
            }
            for &v in successors.get(u).into_iter().flatten() {
                if seen.insert(v) {
                    stack.push(v);
                }
            }
        }
        false
    }

    let mut sorted: Vec<(&FolderKey, u64)> = weights.iter().map(|(k, &w)| (k, w)).collect();
    sorted.sort_by(|((au, av), aw), ((bu, bv), bw)| {
        bw.cmp(aw)
            .then_with(|| cmp_str(au, bu))
            .then_with(|| cmp_str(av, bv))
    });
    let mut predecessors: HashMap<&str, Vec<&str>> = HashMap::new();
    for ((u, v), _) in sorted {
        if u != v && !reaches(&successors, v, u) {
            successors.entry(u).or_default().push(v);
            predecessors.entry(v).or_default().push(u);
        }
    }

    let mut tier: HashMap<String, u64> = HashMap::new();
    let mut todo: Vec<&str> = nodes.iter().map(String::as_str).collect();
    todo.sort_by(|a, b| cmp_str(a, b));
    while !todo.is_empty() {
        // The kept edges are acyclic, so some node always has all its predecessors placed.
        let ready = todo.iter().position(|n| {
            predecessors
                .get(n)
                .into_iter()
                .flatten()
                .all(|p| tier.contains_key(*p))
        });
        let n = todo.remove(ready.unwrap_or(0));
        let level = predecessors
            .get(n)
            .into_iter()
            .flatten()
            .map(|p| tier.get(*p).map_or(0, |t| t + 1))
            .max()
            .unwrap_or(0);
        tier.insert(n.to_string(), level);
    }
    tier
}

pub(super) fn folder_layers(
    context: &Context<'_>,
    head_total: &IndexMap<FolderKey, u64>,
    base_total: &IndexMap<FolderKey, u64>,
) -> (Vec<String>, HashMap<String, u64>) {
    let mut folders_alpha: Vec<String> = context.folder_meta.keys().cloned().collect();
    folders_alpha.sort_by(|a, b| cmp_ci(a, b));
    let combined: IndexMap<FolderKey, u64> = head_total
        .keys()
        .chain(base_total.keys())
        .map(|key| {
            let head = head_total.get(key).copied().unwrap_or(0);
            let base = base_total.get(key).copied().unwrap_or(0);
            (key.clone(), head * 1000 + base)
        })
        .collect();
    let tier = layering(&folders_alpha, &combined);
    let mut areas: Vec<String> = folders_alpha
        .iter()
        .map(|f| area_of(f).to_string())
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect();
    areas.sort_by(|a, b| cmp_str(a, b));
    let mut area_weights: IndexMap<FolderKey, u64> = IndexMap::new();
    for ((u, v), weight) in &combined {
        let (u, v) = (area_of(u), area_of(v));
        if u != v {
            *area_weights
                .entry((u.to_string(), v.to_string()))
                .or_default() += weight;
        }
    }
    let area_tier = layering(&areas, &area_weights);
    let mut ordered = folders_alpha.clone();
    ordered.sort_by(|a, b| {
        tier[a]
            .cmp(&tier[b])
            .then_with(|| area_tier[area_of(a)].cmp(&area_tier[area_of(b)]))
            .then_with(|| cmp_lower(area_of(a), area_of(b)))
            .then_with(|| cmp_lower(a, b))
    });
    (ordered, tier)
}
