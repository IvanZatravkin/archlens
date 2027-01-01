use crate::facts::{Context, FolderKey, area_of, cmp_ci, cmp_lower, cmp_str};
use indexmap::IndexMap;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use super::super::types::{
    ChangedEdgeFact, EDGE_KINDS, FolderPair, KindDeltaCounts, LinkBipartite, LinkFolderFact,
    LinkPairFact,
};

pub(super) const RV1_STEPS: [(&str, u64); 4] = [("a", 1), ("b", 4), ("c", 12), ("d", 30)];

type Graph<'a> = HashMap<&'a str, Vec<&'a str>>;
type PairEdges<'a> = IndexMap<(&'a str, &'a str), Vec<&'a ChangedEdgeFact>>;

fn runtime_graph(edges: &IndexMap<FolderKey, u64>) -> Graph<'_> {
    let mut graph = Graph::new();
    for (source, target) in edges.keys() {
        graph.entry(source).or_default().push(target);
    }
    graph
}

fn has_runtime_path(graph: &Graph<'_>, from: &str, to: &str) -> bool {
    let mut seen = HashSet::from([from]);
    let mut pending = vec![from];
    while let Some(current) = pending.pop() {
        if current == to {
            return true;
        }
        for &target in graph.get(current).into_iter().flatten() {
            if seen.insert(target) {
                pending.push(target);
            }
        }
    }
    false
}

pub(super) fn aggregate_links(
    context: &Context<'_>,
    changed_edges: &mut [ChangedEdgeFact],
    ordered: &[String],
    tier: &HashMap<String, u64>,
    base_runtime: &IndexMap<FolderKey, u64>,
    head_runtime: &IndexMap<FolderKey, u64>,
    all_folders: bool,
) -> (Vec<LinkFolderFact>, Vec<LinkPairFact>, LinkBipartite, usize) {
    let base_graph = runtime_graph(base_runtime);
    let head_graph = runtime_graph(head_runtime);

    changed_edges.sort_by(|a, b| {
        cmp_ci(&a.src_folder, &b.src_folder)
            .then_with(|| cmp_ci(&a.dst_folder, &b.dst_folder))
            .then_with(|| cmp_str(&a.status, &b.status))
            .then_with(|| cmp_str(&a.kind, &b.kind))
            .then_with(|| cmp_lower(&a.file, &b.file))
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| cmp_str(&a.src_sym, &b.src_sym))
            .then_with(|| cmp_str(&a.dst_sym, &b.dst_sym))
    });

    let mut by_pair: PairEdges<'_> = IndexMap::new();
    for e in changed_edges.iter() {
        by_pair
            .entry((&e.src_folder, &e.dst_folder))
            .or_default()
            .push(e);
    }
    by_pair.sort_by(|(au, av), _, (bu, bv), _| cmp_ci(au, bu).then_with(|| cmp_ci(av, bv)));

    let mut rows = initial_rows(ordered, tier, context);
    let pairs = aggregate_pairs(
        by_pair,
        &mut rows,
        tier,
        base_runtime,
        head_runtime,
        &base_graph,
        &head_graph,
    );
    let total_folders = rows.len();
    let folder_rows: Vec<LinkFolderFact> = rows
        .into_values()
        .filter(|r| all_folders || r.total_changed > 0)
        .collect();
    let bipartite = link_bipartite(&folder_rows, &pairs);
    (folder_rows, pairs, bipartite, total_folders)
}

fn initial_rows<'a>(
    ordered: &'a [String],
    tier: &HashMap<String, u64>,
    context: &Context<'_>,
) -> IndexMap<&'a str, LinkFolderFact> {
    ordered
        .iter()
        .enumerate()
        .map(|(order, label)| {
            let meta = &context.folder_meta[label.as_str()];
            let row = LinkFolderFact {
                label: label.clone(),
                area: area_of(label).to_string(),
                tier: tier[label],
                order: order as u64,
                base_files: meta.base_files,
                head_files: meta.head_files,
                changed_files: meta.changed_files,
                out_added: 0,
                out_removed: 0,
                out_modified: 0,
                in_added: 0,
                in_removed: 0,
                in_modified: 0,
                added: 0,
                added_runtime: 0,
                added_type: 0,
                added_coral_runtime: 0,
                removed: 0,
                removed_runtime: 0,
                removed_type: 0,
                modified: 0,
                total_changed: 0,
                coral_pairs: 0,
            };
            (label.as_str(), row)
        })
        .collect()
}

fn aggregate_pairs<'edges, 'folders>(
    by_pair: PairEdges<'edges>,
    rows: &mut IndexMap<&'folders str, LinkFolderFact>,
    tier: &HashMap<String, u64>,
    base_runtime: &IndexMap<FolderKey, u64>,
    head_runtime: &IndexMap<FolderKey, u64>,
    base_graph: &Graph<'_>,
    head_graph: &Graph<'_>,
) -> Vec<LinkPairFact> {
    let mut pairs: Vec<LinkPairFact> = Vec::new();
    for ((u, v), list) in by_pair {
        let count = |status: &str, runtime: bool| {
            list.iter()
                .filter(|e| e.status == status && e.runtime == runtime)
                .count() as u64
        };
        let (added_runtime, added_type) = (count("added", true), count("added", false));
        let (removed_runtime, removed_type) = (count("removed", true), count("removed", false));
        let (modified_runtime, modified_type) = (count("modified", true), count("modified", false));
        let added = added_runtime + added_type;
        let removed = removed_runtime + removed_type;
        let modified = modified_runtime + modified_type;
        let total_changed = added + removed + modified;

        let mut by_kind: IndexMap<String, KindDeltaCounts> = IndexMap::new();
        for kind in EDGE_KINDS {
            let of = |status: &str| {
                list.iter()
                    .filter(|e| e.kind == kind && e.status == status)
                    .count() as u64
            };
            let counts = KindDeltaCounts {
                added: of("added"),
                removed: of("removed"),
                modified: of("modified"),
            };
            if counts != KindDeltaCounts::default() {
                by_kind.insert(kind.to_string(), counts);
            }
        }

        let key = (u.to_string(), v.to_string());
        let upward = tier[u] >= tier[v];
        let was_cycle = has_runtime_path(base_graph, u, v) && has_runtime_path(base_graph, v, u);
        let new_cycle = added_runtime > 0 && has_runtime_path(head_graph, v, u) && !was_cycle;
        let coral = new_cycle || (upward && added_runtime > 0);
        let dominant = if added == 0 && removed == 0 {
            "modified"
        } else {
            match added.cmp(&removed) {
                Ordering::Greater => "added",
                Ordering::Less => "removed",
                Ordering::Equal => "both",
            }
        };
        let bucket = RV1_STEPS
            .iter()
            .rev()
            .find(|(_, min)| total_changed >= *min)
            .map_or(RV1_STEPS[0].0, |step| step.0);
        let flagged = |flag: &str| {
            list.iter()
                .filter(|e| e.flags.iter().any(|f| f == flag))
                .count() as u64
        };

        pairs.push(LinkPairFact {
            src: u.to_string(),
            dst: v.to_string(),
            added,
            removed,
            modified,
            total_changed,
            added_runtime,
            added_type,
            removed_runtime,
            removed_type,
            modified_runtime,
            modified_type,
            contract_modified: flagged("contract"),
            route_modified: flagged("route"),
            usage_modified: flagged("usage"),
            base_runtime: base_runtime.get(&key).copied().unwrap_or(0),
            head_runtime: head_runtime.get(&key).copied().unwrap_or(0),
            upward,
            new_cycle,
            coral,
            dominant: dominant.to_string(),
            bucket: bucket.to_string(),
            by_kind,
        });

        for (end, is_out) in [(u, true), (v, false)] {
            let row = &mut rows[end];
            if is_out {
                row.out_added += added;
                row.out_removed += removed;
                row.out_modified += modified;
            } else {
                row.in_added += added;
                row.in_removed += removed;
                row.in_modified += modified;
            }
            row.added += added;
            row.added_runtime += added_runtime;
            row.added_type += added_type;
            row.added_coral_runtime += if coral { added_runtime } else { 0 };
            row.removed += removed;
            row.removed_runtime += removed_runtime;
            row.removed_type += removed_type;
            row.modified += modified;
            row.total_changed += total_changed;
            row.coral_pairs += u64::from(coral);
        }
    }
    pairs
}

fn link_bipartite(folder_rows: &[LinkFolderFact], pairs: &[LinkPairFact]) -> LinkBipartite {
    let top_end = |sum: fn(&LinkFolderFact) -> u64, cycle_end: fn(&LinkPairFact) -> &String| {
        let mut sorted: Vec<&LinkFolderFact> = folder_rows.iter().collect();
        sorted.sort_by(|a, b| sum(b).cmp(&sum(a)).then_with(|| a.order.cmp(&b.order)));
        sorted
            .into_iter()
            .take(24)
            .filter(|r| sum(r) > 0)
            .map(|r| r.label.as_str())
            .chain(
                pairs
                    .iter()
                    .filter(|p| p.new_cycle)
                    .map(|p| cycle_end(p).as_str()),
            )
            .collect::<HashSet<&str>>()
    };
    let callers = top_end(|r| r.out_added + r.out_removed + r.out_modified, |p| &p.src);
    let targets = top_end(|r| r.in_added + r.in_removed + r.in_modified, |p| &p.dst);
    let listed = |set: &HashSet<&str>| -> Vec<String> {
        folder_rows
            .iter()
            .filter(|r| set.contains(r.label.as_str()))
            .map(|r| r.label.clone())
            .collect()
    };
    LinkBipartite {
        min_changed_edges: 8,
        callers: listed(&callers),
        targets: listed(&targets),
        ribbon_pairs: pairs
            .iter()
            .filter(|p| {
                callers.contains(p.src.as_str())
                    && targets.contains(p.dst.as_str())
                    && (p.total_changed >= 8 || p.new_cycle)
            })
            .map(|p| FolderPair {
                src: p.src.clone(),
                dst: p.dst.clone(),
            })
            .collect(),
    }
}
