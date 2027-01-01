//! Mirrors `routeNodeIds` of `src/review/change-view.ts`: which declarations the changed route runs
//! through. Only the ids are kept, so the route's hops and gaps are not built.

#[cfg(test)]
mod tests;
mod traversal;
mod workers;

use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::anchors::side_node;
use archlens_core::js::{js_cmp, locale_compare};
use archlens_core::model::{Edge, EdgeDelta, FlowSide, NodeDelta, ReviewViewsData, SourceNode};
use archlens_core::workspace::folders::FolderResolver;

use traversal::{change_nodes, route_graph, walk};
use workers::worker_starts;

const SIDES: [FlowSide; 2] = [FlowSide::Base, FlowSide::Head];

/// The nodes of the review that routes may pass through, by id.
type Nodes<'a> = IndexMap<&'a str, &'a NodeDelta>;

#[derive(Clone, Copy)]
struct Step<'a> {
    edge: &'a EdgeDelta,
    target: &'a str,
}

type RouteGraph<'a> = IndexMap<&'a str, Vec<Step<'a>>>;

/// A Worker a route can continue into, keyed by the declaration that launches it.
struct Start<'a> {
    file_id: &'a str,
    /// Everything the Worker's file reaches, and the changed constructions in it.
    scope: Vec<&'a str>,
}

fn edge_on(edge: &EdgeDelta, side: FlowSide) -> Option<&Edge> {
    match side {
        FlowSide::Base => edge.before.as_ref(),
        FlowSide::Head => edge.after.as_ref(),
    }
}

fn source<'a>(nodes: &Nodes<'a>, id: &str, side: FlowSide) -> Option<&'a SourceNode> {
    nodes.get(id).copied().and_then(|n| side_node(n, side))
}

fn is_production(n: &SourceNode) -> bool {
    !n.test && !n.generated && n.kind != "package" && n.kind != "unresolved"
}

/// The pairs of areas that only one side connects, for each side.
fn boundary_pairs(
    data: &ReviewViewsData,
    nodes: &Nodes<'_>,
    folders: &FolderResolver,
) -> [HashSet<(String, String)>; 2] {
    let mut pairs: IndexMap<(String, String), [bool; 2]> = IndexMap::new();
    let mut areas: HashMap<&str, String> = HashMap::new();
    for edge in &data.review.edges {
        for (i, side) in SIDES.into_iter().enumerate() {
            let from = source(nodes, &edge.edge.source, side);
            let to = source(nodes, &edge.edge.target, side);
            let (Some(from), Some(to)) = (from, to) else {
                continue;
            };
            if edge_on(edge, side).is_none() || !is_production(from) || !is_production(to) {
                continue;
            }
            let mut area = |file| {
                areas
                    .entry(file)
                    .or_insert_with(|| folders.folder_of(file, AREA_DEPTH))
                    .clone()
            };
            let pair = (area(from.file.as_str()), area(to.file.as_str()));
            if pair.0 != pair.1 {
                pairs.entry(pair).or_default()[i] = true;
            }
        }
    }
    let mut only = [HashSet::new(), HashSet::new()];
    for (pair, [base, head]) in pairs {
        if base != head {
            only[usize::from(head)].insert(pair);
        }
    }
    only
}

const AREA_DEPTH: u32 = 4;

struct Selection<'a> {
    start: Option<&'a str>,
    path: Vec<Step<'a>>,
}

/// How much a path shows, compared field by field: it ends at a Worker launch, creations of added
/// declarations, calls to them, changed files touched, one-sided area boundaries crossed, whether
/// any relationship changed, and shortness.
type Score = [isize; 7];

struct Route<'a> {
    nodes: Nodes<'a>,
    folders: FolderResolver,
    files: HashSet<&'a str>,
    changed: IndexSet<&'a str>,
}

impl<'a> Route<'a> {
    fn score(
        &self,
        candidate: &[Step<'a>],
        side: FlowSide,
        selected: &HashSet<(String, String)>,
        launches: bool,
    ) -> Score {
        let (mut creations, mut calls, mut changes) = (0, 0, false);
        let mut touched: HashSet<&str> = HashSet::new();
        let mut pairs: HashSet<(String, String)> = HashSet::new();
        for step in candidate {
            let from = source(&self.nodes, &step.edge.edge.source, side);
            let to = source(&self.nodes, step.target, side);
            let (Some(from), Some(to)) = (from, to) else {
                continue;
            };
            let pair = (
                self.folders.folder_of(&from.file, AREA_DEPTH),
                self.folders.folder_of(&to.file, AREA_DEPTH),
            );
            if selected.contains(&pair) {
                pairs.insert(pair);
            }
            let added = self
                .nodes
                .get(step.target)
                .is_some_and(|n| n.status == "added");
            creations += isize::from(added && step.edge.edge.kind == "construct");
            calls += isize::from(added && step.edge.edge.kind == "call");
            changes |= step.edge.status != "unchanged";
            for file in [from.file.as_str(), to.file.as_str()] {
                if self.files.contains(file) {
                    touched.insert(file);
                }
            }
        }
        [
            isize::from(launches),
            creations,
            calls,
            touched.len().cast_signed(),
            pairs.len().cast_signed(),
            isize::from(changes),
            -candidate.len().cast_signed(),
        ]
    }

    /// The most telling path on one side from `entry`.
    fn select(
        &self,
        entry: Option<&'a str>,
        side: FlowSide,
        graph: &RouteGraph<'a>,
        starts: &IndexMap<&'a str, Start<'a>>,
        selected: &HashSet<(String, String)>,
    ) -> Selection<'a> {
        let start = entry
            .and_then(|id| source(&self.nodes, id, side))
            .map(|s| s.id.as_str());
        let previous = start.map(|id| walk(graph, id)).unwrap_or_default();
        let mut best: Option<(Score, Vec<Step>)> = None;
        for (&id, &last) in &previous {
            let Some(last) = last else { continue };
            let launches = starts.contains_key(id);
            if !self.changed.contains(id) && last.edge.status == "unchanged" && !launches {
                continue;
            }
            let mut candidate: Vec<Step> = std::iter::successors(Some(last), |step| {
                previous
                    .get(step.edge.edge.source.as_str())
                    .copied()
                    .flatten()
            })
            .collect();
            candidate.reverse();
            let score = self.score(&candidate, side, selected, launches);
            if best.as_ref().is_none_or(|(top, _)| score > *top) {
                best = Some((score, candidate));
            }
        }
        Selection {
            start,
            path: best.map(|(_, path)| path).unwrap_or_default(),
        }
    }
}

/// Replaces the base path with the one the head path's first new construction branched from.
fn align_base<'a>(
    base: &mut Selection<'a>,
    head: &Selection<'a>,
    graph: &RouteGraph<'a>,
    changed: &IndexSet<&str>,
) {
    let Some(branch) = head
        .path
        .iter()
        .position(|s| s.edge.edge.kind == "construct" && s.edge.before.is_none())
    else {
        return;
    };
    let first = head.path[branch].edge;
    let steps_from = |id: &str| graph.get(id).map(Vec::as_slice).unwrap_or_default();
    let kind = first.edge.kind.as_str();
    let alternatives = || {
        steps_from(&first.edge.source)
            .iter()
            .filter(move |s| s.edge.edge.kind == kind)
    };
    let prior = alternatives().find(|s| s.edge.after.is_none()).or_else(|| {
        alternatives().find(|s| s.edge.status != "unchanged" || changed.contains(s.target))
    });
    let prefix: Option<Vec<Step>> = head.path[..branch]
        .iter()
        .map(|step| {
            steps_from(&step.edge.edge.source)
                .iter()
                .find(|before| before.edge.edge.id == step.edge.edge.id)
                .copied()
        })
        .collect();
    let Some(mut comparable) = prefix else {
        return;
    };
    comparable.extend(prior.copied());
    let mut at = base.start;
    let connected = comparable.iter().all(|step| {
        let follows = at == Some(step.edge.edge.source.as_str());
        at = Some(step.target);
        follows
    });
    if connected && !comparable.is_empty() {
        base.path = comparable;
    }
}

fn changed_files(data: &ReviewViewsData) -> HashSet<&str> {
    data.review
        .files
        .iter()
        .filter(|f| f.status != "unchanged")
        .flat_map(|f| {
            let previous = f.previous_path.as_deref().filter(|p| !p.is_empty());
            [Some(f.path.as_str()), previous]
        })
        .flatten()
        .collect()
}

fn changed_nodes<'a>(nodes: &Nodes<'a>, files: &HashSet<&str>) -> IndexSet<&'a str> {
    nodes
        .values()
        .filter(|n| {
            n.status != "unchanged"
                || (n.node.kind == "file" && files.contains(n.node.file.as_str()))
        })
        .map(|n| n.node.id.as_str())
        .collect()
}

fn route_edges<'a>(data: &'a ReviewViewsData, nodes: &Nodes<'a>) -> Vec<&'a EdgeDelta> {
    let mut edges: Vec<&EdgeDelta> = data
        .review
        .edges
        .iter()
        .filter(|e| {
            matches!(
                e.edge.kind.as_str(),
                "call" | "construct" | "import" | "reexport"
            ) && nodes.contains_key(e.edge.source.as_str())
                && nodes.contains_key(e.edge.target.as_str())
        })
        .collect();
    // localeCompare of the edge id.
    edges.sort_by(|a, b| locale_compare(&a.edge.id, &b.edge.id));
    edges
}

fn route_roots<'a>(
    edges: &[&'a EdgeDelta],
    graphs: &[RouteGraph<'a>; 2],
    starts: &[IndexMap<&'a str, Start<'a>>; 2],
    changed: &IndexSet<&'a str>,
) -> Vec<&'a str> {
    let callers: IndexSet<&str> = edges
        .iter()
        .filter(|e| changed.contains(e.edge.target.as_str()) || e.status != "unchanged")
        .map(|e| e.edge.source.as_str())
        .collect();
    let mut incoming: HashSet<&str> = graphs
        .iter()
        .flatten()
        .filter(|&(&from, _)| changed.contains(from) || callers.contains(from))
        .flat_map(|(&from, steps)| {
            steps
                .iter()
                .map(|s| s.target)
                .filter(move |&target| target != from)
        })
        .collect();
    incoming.extend(starts.iter().flat_map(|s| s.values().map(|s| s.file_id)));
    let entries = if callers.is_empty() {
        changed
    } else {
        &callers
    };
    let mut roots: Vec<&str> = entries
        .iter()
        .copied()
        .filter(|id| !incoming.contains(id))
        .collect();
    if roots.is_empty() {
        roots = entries.iter().copied().collect();
    }
    // Plain `.sort()`: UTF-16 order.
    roots.sort_by(|a, b| js_cmp(a, b));
    roots
}

fn most_changes_reached<'a>(
    roots: &[&'a str],
    nodes: &Nodes<'a>,
    graphs: &[RouteGraph<'a>; 2],
    starts: &[IndexMap<&'a str, Start<'a>>; 2],
    changed: &IndexSet<&'a str>,
) -> Option<&'a str> {
    let changes_reached = |id: &str| {
        let mut reachable: HashSet<&str> = HashSet::new();
        for (graph, starts) in graphs.iter().zip(starts) {
            let Some((&entry, _)) = nodes.get_key_value(id) else {
                continue;
            };
            let local = walk(graph, entry);
            for (owner, start) in starts {
                if local.contains_key(owner) {
                    reachable.extend(&start.scope);
                }
            }
            reachable.extend(local.into_keys());
        }
        reachable.iter().filter(|id| changed.contains(*id)).count()
    };
    // The first of the roots that reach the most changes.
    roots
        .iter()
        .map(|&id| (changes_reached(id), id))
        .reduce(|best, next| if next.0 > best.0 { next } else { best })
        .map(|(_, id)| id)
}

fn route_lanes<'a>(
    route: &Route<'a>,
    entry: Option<&'a str>,
    graphs: &[RouteGraph<'a>; 2],
    starts: &[IndexMap<&'a str, Start<'a>>; 2],
    boundaries: &[HashSet<(String, String)>; 2],
) -> [Vec<&'a str>; 2] {
    let [mut base, head] = std::array::from_fn(|i| {
        route.select(entry, SIDES[i], &graphs[i], &starts[i], &boundaries[i])
    });
    align_base(&mut base, &head, &graphs[0], &route.changed);

    [&base, &head].map(|lane| {
        let start = lane.start;
        start
            .into_iter()
            .chain(
                start
                    .into_iter()
                    .flat_map(|_| lane.path.iter().map(|s| s.target)),
            )
            .collect::<Vec<_>>()
    })
}

/// The ids on the changed route: both sides' lanes, then the Workers they continue into.
pub fn route_node_ids(data: &ReviewViewsData) -> Result<IndexSet<String>, String> {
    let nodes = change_nodes(data);
    let folders = FolderResolver::new(data);
    let boundaries = boundary_pairs(data, &nodes, &folders);
    let files = changed_files(data);
    let changed = changed_nodes(&nodes, &files);
    let edges = route_edges(data, &nodes);
    let graphs = SIDES.map(|side| route_graph(&edges, &nodes, side));
    let starts = [
        worker_starts(data, &nodes, &edges, &graphs[0], SIDES[0], &files)?,
        worker_starts(data, &nodes, &edges, &graphs[1], SIDES[1], &files)?,
    ];
    let roots = route_roots(&edges, &graphs, &starts, &changed);
    let entry = most_changes_reached(&roots, &nodes, &graphs, &starts, &changed);
    let route = Route {
        nodes,
        folders,
        files,
        changed,
    };
    let lanes = route_lanes(&route, entry, &graphs, &starts, &boundaries);
    let continuations = lanes.iter().zip(&starts).filter_map(|(lane, starts)| {
        let follow = starts.get(lane.last()?)?;
        Some(follow.file_id)
    });
    Ok(lanes
        .iter()
        .flatten()
        .copied()
        .chain(continuations)
        .map(str::to_string)
        .collect())
}
