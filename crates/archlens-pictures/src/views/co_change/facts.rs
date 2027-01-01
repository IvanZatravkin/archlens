use crate::facts::{
    Context, FolderKey, build_context, cmp_ci, folder_of, is_type_kind, short_revision, steps,
};
use archlens_core::js::number_to_string;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::{
    DEFAULT_FOLDER_DEPTH, FolderResolver, ordered_chained_history,
};
use indexmap::IndexSet;
use std::collections::{HashMap, HashSet};

use super::types::{
    CLUSTER_CUTOFF, CORAL_MIN_COMMITS, CoChangeCluster, CoChangeFacts, CoChangeFolderFact,
    CoChangePairFact, LeafOrder,
};

const V1_STEPS: [(&str, u64); 4] = [("a", 1), ("b", 2), ("c", 4), ("d", 6)];
// @topic cochange-statistics
/// Average-linkage (UPGMA) hierarchical clustering with Bar-Joseph (2001) optimal leaf ordering.
/// Ties go to the candidate met first, so the order of every loop is part of the result.
/// TypeScript's default `cutoff` is `CLUSTER_CUTOFF`.
pub fn optimal_leaf_order_cluster(items: &[String], dist: &[Vec<f64>], cutoff: f64) -> LeafOrder {
    let n = items.len();
    if n < 2 {
        return LeafOrder {
            ordered: items.to_vec(),
            clusters: Vec::new(),
            order_indices: (0..n).collect(),
        };
    }

    let total = 2 * n - 1;
    // Kept in ascending order: a merged node's number is above every number already there.
    let mut active: Vec<usize> = (0..n).collect();
    let mut size = vec![1.0_f64; total];
    let mut cluster_dist = vec![vec![0.0_f64; total]; total];
    for i in 0..n {
        cluster_dist[i][..n].copy_from_slice(&dist[i][..n]);
    }

    let mut merges: Vec<(usize, usize, f64)> = Vec::new();
    for step in 0..n - 1 {
        let (mut best_u, mut best_v) = (active[0], active[1]);
        let mut best_d = f64::INFINITY;
        for (i, &u) in active.iter().enumerate() {
            for &v in &active[i + 1..] {
                let d = cluster_dist[u][v];
                if d < best_d - 1e-12 {
                    best_d = d;
                    best_u = u;
                    best_v = v;
                }
            }
        }
        let id = n + step;
        let (size_u, size_v) = (size[best_u], size[best_v]);
        size[id] = size_u + size_v;
        active.retain(|&w| w != best_u && w != best_v);
        for &w in &active {
            let d = (size_u * cluster_dist[best_u][w] + size_v * cluster_dist[best_v][w])
                / (size_u + size_v);
            cluster_dist[id][w] = d;
            cluster_dist[w][id] = d;
        }
        active.push(id);
        merges.push((best_u, best_v, best_d));
    }

    let order_indices = optimal_order_indices(n, total, dist, &merges);

    let mut parent: Vec<Option<usize>> = vec![None; total];
    for (step, &(left, right, _)) in merges.iter().enumerate() {
        parent[left] = Some(n + step);
        parent[right] = Some(n + step);
    }
    let cluster_of: Vec<usize> = (0..n)
        .map(|leaf| {
            let mut current = leaf;
            while let Some(p) = parent[current] {
                if merges[p - n].2 <= cutoff + 1e-12 {
                    current = p;
                } else {
                    break;
                }
            }
            current
        })
        .collect();

    let ordered: Vec<String> = order_indices.iter().map(|&i| items[i].clone()).collect();
    let ids: Vec<usize> = order_indices.iter().map(|&i| cluster_of[i]).collect();
    let mut clusters: Vec<CoChangeCluster> = Vec::new();
    let mut start = 0;
    for k in 1..=ordered.len() {
        if k == ordered.len() || ids[k] != ids[start] {
            if k - start >= 2 {
                clusters.push(CoChangeCluster {
                    start: start as u64,
                    end: k as u64 - 1,
                    folders: ordered[start..k].to_vec(),
                });
            }
            start = k;
        }
    }

    LeafOrder {
        ordered,
        clusters,
        order_indices,
    }
}

fn optimal_order_indices(
    n: usize,
    total: usize,
    dist: &[Vec<f64>],
    merges: &[(usize, usize, f64)],
) -> Vec<usize> {
    let mut leaves: Vec<Vec<usize>> = (0..total)
        .map(|i| if i < n { vec![i] } else { Vec::new() })
        .collect();
    let key = |v: usize, u: usize, w: usize| (v * n + u) * n + w;
    let mut best: HashMap<usize, (f64, Vec<usize>)> =
        (0..n).map(|i| (key(i, i, i), (0.0, vec![i]))).collect();

    for (step, &(left, right, _)) in merges.iter().enumerate() {
        let v = n + step;
        let left_leaves = leaves[left].clone();
        let right_leaves = leaves[right].clone();
        leaves[v] = [left_leaves.as_slice(), right_leaves.as_slice()].concat();
        for &u in &left_leaves {
            for &w in &right_leaves {
                let mut best_1 = f64::INFINITY;
                let mut order_1: Vec<usize> = Vec::new();
                let mut best_2 = f64::INFINITY;
                let mut order_2: Vec<usize> = Vec::new();
                for &m in &left_leaves {
                    let (Some(entry), Some(reverse)) =
                        (best.get(&key(left, u, m)), best.get(&key(left, m, u)))
                    else {
                        continue;
                    };
                    for &k in &right_leaves {
                        let (Some(other), Some(other_reverse)) =
                            (best.get(&key(right, k, w)), best.get(&key(right, w, k)))
                        else {
                            continue;
                        };
                        let between = dist[m][k];
                        let cost_1 = entry.0 + between + other.0;
                        if cost_1 < best_1 - 1e-12 {
                            best_1 = cost_1;
                            order_1 = [entry.1.as_slice(), other.1.as_slice()].concat();
                        }
                        let cost_2 = other_reverse.0 + between + reverse.0;
                        if cost_2 < best_2 - 1e-12 {
                            best_2 = cost_2;
                            order_2 = [other_reverse.1.as_slice(), reverse.1.as_slice()].concat();
                        }
                    }
                }
                best.insert(key(v, u, w), (best_1, order_1));
                best.insert(key(v, w, u), (best_2, order_2));
            }
        }
    }

    let root = total - 1;
    let mut best_cost = f64::INFINITY;
    let mut order_indices: Vec<usize> = Vec::new();
    for u in 0..n {
        for w in 0..n {
            if let Some((cost, order)) = best.get(&key(root, u, w))
                && *cost < best_cost - 1e-12
            {
                best_cost = *cost;
                order_indices.clone_from(order);
            }
        }
    }
    order_indices
}

// @topic cochange-statistics
pub fn build_co_change_facts(
    data: &ReviewViewsData,
    folders: &FolderResolver,
) -> Result<CoChangeFacts, String> {
    if !super::available(data) {
        return Err(
            "The report has no history section; rerun archlens-review with --history.".to_string(),
        );
    }
    let context = build_context(data, folders);
    let events = ordered_chained_history(data);
    let mut folders_alpha: Vec<String> = context
        .head_prod_files
        .keys()
        .map(|p| folder_of(folders, p))
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect();
    folders_alpha.sort_by(|a, b| cmp_ci(a, b));
    let mut commits: HashMap<&str, HashSet<usize>> = folders_alpha
        .iter()
        .map(|f| (f.as_str(), HashSet::new()))
        .collect();

    for (index, event) in events.iter().enumerate() {
        for f in &event.files {
            if !context.is_history_prod_path(&f.path) {
                continue;
            }
            let folder = folder_of(folders, &f.path);
            if let Some(set) = commits.get_mut(folder.as_str()) {
                set.insert(index);
            }
        }
    }
    let shared = |a: &str, b: &str| commits[a].intersection(&commits[b]).count();

    let (active, inactive): (Vec<String>, Vec<String>) = folders_alpha
        .iter()
        .cloned()
        .partition(|f| !commits[f.as_str()].is_empty());
    let mut dist = vec![vec![0.0_f64; active.len()]; active.len()];
    for i in 0..active.len() {
        for j in i + 1..active.len() {
            let both = shared(&active[i], &active[j]);
            let union =
                commits[active[i].as_str()].len() + commits[active[j].as_str()].len() - both;
            let d = if union == 0 {
                0.0
            } else {
                1.0 - both as f64 / union as f64
            };
            dist[i][j] = d;
            dist[j][i] = d;
        }
    }

    let order = optimal_leaf_order_cluster(&active, &dist, CLUSTER_CUTOFF);
    let mut ordered = order.ordered;
    ordered.extend(inactive);

    let pairs = build_pair_facts(data, &context, folders, &commits, &folders_alpha);

    let head_revision = &context.capture_audit.head_revision;
    let notes = vec![
        format!(
            "Population: {} depth-{DEFAULT_FOLDER_DEPTH} head production folders at {}.",
            ordered.len(),
            short_revision(head_revision.as_deref().unwrap_or("head"))
        ),
        format!(
            "Co-change: shared commits across {} commits after chaining renames to newest paths.",
            events.len()
        ),
        format!(
            "Seriation: active folders ordered by optimal-leaf-ordered average-linkage clustering on Jaccard distance (cluster cutoff <= {}); inactive folders follow in path order.",
            number_to_string(CLUSTER_CUTOFF)
        ),
    ];
    let folder_facts = ordered
        .iter()
        .map(|label| CoChangeFolderFact {
            label: label.clone(),
            active_commits: commits[label.as_str()].len() as u64,
        })
        .collect();

    Ok(CoChangeFacts {
        view: "V1".to_string(),
        base_revision: context.capture_audit.base_revision.clone(),
        head_revision: head_revision.clone(),
        commits_count: events.len() as u64,
        coral_min_commits: CORAL_MIN_COMMITS,
        cluster_cutoff: CLUSTER_CUTOFF,
        folder_depth: DEFAULT_FOLDER_DEPTH,
        steps: steps(&V1_STEPS),
        notes,
        clusters: order.clusters,
        folders: folder_facts,
        pairs,
    })
}

fn build_pair_facts(
    data: &ReviewViewsData,
    context: &Context<'_>,
    folders: &FolderResolver,
    commits: &HashMap<&str, HashSet<usize>>,
    folders_alpha: &[String],
) -> Vec<CoChangePairFact> {
    let shared = |a: &str, b: &str| commits[a].intersection(&commits[b]).count();

    let mut runtime_links: HashSet<FolderKey> = HashSet::new();
    for e in &data.review.edges {
        if e.after.as_ref().is_none_or(|a| is_type_kind(&a.kind)) {
            continue;
        }
        let (Some(&source), Some(&target)) = (
            context.node_by_id.get(e.edge.source.as_str()),
            context.node_by_id.get(e.edge.target.as_str()),
        ) else {
            continue;
        };
        if !context.is_prod_node(source) || !context.is_prod_node(target) {
            continue;
        }
        let a = folder_of(folders, context.canon_path(&source.node.file));
        let b = folder_of(folders, context.canon_path(&target.node.file));
        if a == b || !commits.contains_key(a.as_str()) || !commits.contains_key(b.as_str()) {
            continue;
        }
        runtime_links.insert(if cmp_ci(&a, &b).is_le() {
            (a, b)
        } else {
            (b, a)
        });
    }

    let mut pairs: Vec<CoChangePairFact> = Vec::new();
    for (i, a) in folders_alpha.iter().enumerate() {
        for b in &folders_alpha[i + 1..] {
            let cochange = shared(a, b) as u64;
            if cochange == 0 {
                continue;
            }
            let runtime_link = runtime_links.contains(&(a.clone(), b.clone()));
            pairs.push(CoChangePairFact {
                a: a.clone(),
                b: b.clone(),
                cochange,
                runtime_link,
                coral: cochange >= CORAL_MIN_COMMITS && !runtime_link,
            });
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Equal distances everywhere but two pairs: the merge and leaf orders are decided by which
    /// candidate is met first.
    #[test]
    fn leaf_order_breaks_ties_as_typescript_does() {
        let items = ["a", "b", "c", "d", "e"].map(String::from);
        let dist = [
            [0.0, 1.0, 0.5, 1.0, 1.0],
            [1.0, 0.0, 1.0, 0.5, 1.0],
            [0.5, 1.0, 0.0, 1.0, 1.0],
            [1.0, 0.5, 1.0, 0.0, 1.0],
            [1.0, 1.0, 1.0, 1.0, 0.0],
        ]
        .map(|row| row.to_vec());
        let result = optimal_leaf_order_cluster(&items, &dist, CLUSTER_CUTOFF);
        assert_eq!(result.order_indices, [0, 2, 4, 3, 1]);
        let ranges: Vec<_> = result.clusters.iter().map(|c| (c.start, c.end)).collect();
        assert_eq!(ranges, [(0, 1), (3, 4)]);
    }
}
