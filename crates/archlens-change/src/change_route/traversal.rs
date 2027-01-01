use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;

use archlens_core::model::{EdgeDelta, FlowSide, ReviewViewsData};

use super::{Nodes, RouteGraph, Step, edge_on, is_production, locale_compare, source};

pub(super) fn change_nodes(data: &ReviewViewsData) -> Nodes<'_> {
    let code: HashSet<&str> = data
        .artifacts
        .iter()
        .filter(|a| a.category == "code")
        .flat_map(|a| [Some(a.path.as_str()), a.previous_path.as_deref()])
        .flatten()
        .collect();
    data.review
        .nodes
        .iter()
        .filter(|n| {
            is_production(&n.node)
                && (code.contains(n.node.file.as_str())
                    || (data.artifacts.is_empty() && !n.node.file.is_empty()))
        })
        .map(|n| (n.node.id.as_str(), n))
        .collect()
}

pub(super) fn route_graph<'a>(
    edges: &[&'a EdgeDelta],
    nodes: &Nodes<'a>,
    side: FlowSide,
) -> RouteGraph<'a> {
    let constructors: HashMap<&str, &str> = nodes
        .values()
        .copied()
        .filter_map(|n| crate::anchors::side_node(n, side))
        .filter(|s| s.kind == "constructor")
        .filter_map(|s| Some((s.owner_id.as_deref()?, s.id.as_str())))
        .collect();
    let mut outgoing = RouteGraph::new();
    for &edge in edges {
        let from = source(nodes, &edge.edge.source, side);
        let to = source(nodes, &edge.edge.target, side);
        let (Some(from), Some(to)) = (from, to) else {
            continue;
        };
        if edge_on(edge, side).is_none_or(|e| e.evidence.is_empty())
            || !is_production(from)
            || !is_production(to)
        {
            continue;
        }
        let target = match constructors.get(to.id.as_str()) {
            Some(&constructor) if edge.edge.kind == "construct" => constructor,
            _ => to.id.as_str(),
        };
        outgoing
            .entry(edge.edge.source.as_str())
            .or_default()
            .push(Step { edge, target });
    }
    for steps in outgoing.values_mut() {
        // localeCompare of the target, then of the edge id.
        steps.sort_by(|a, b| {
            locale_compare(a.target, b.target)
                .then_with(|| locale_compare(&a.edge.edge.id, &b.edge.edge.id))
        });
    }
    outgoing
}

/// Breadth-first: every node reached from `entry`, with the step that first reached it.
pub(super) fn walk<'a>(
    graph: &RouteGraph<'a>,
    entry: &'a str,
) -> IndexMap<&'a str, Option<Step<'a>>> {
    let mut previous = seed_queue(entry);
    expand_queue(graph, &mut previous);
    previous
}

fn seed_queue<'a>(entry: &'a str) -> IndexMap<&'a str, Option<Step<'a>>> {
    IndexMap::from([(entry, None)])
}

fn expand_queue<'a>(graph: &RouteGraph<'a>, previous: &mut IndexMap<&'a str, Option<Step<'a>>>) {
    let mut next = 0;
    while let Some((&id, _)) = previous.get_index(next) {
        next += 1;
        for &step in graph.get(id).into_iter().flatten() {
            previous.entry(step.target).or_insert(Some(step));
        }
    }
}
