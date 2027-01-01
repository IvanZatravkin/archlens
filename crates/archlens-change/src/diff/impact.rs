use std::collections::{HashMap, HashSet, VecDeque};

use archlens_core::model::{EdgeDelta, NodeDelta};

pub(super) struct ImpactIndex<'a> {
    pub(super) node_index: HashMap<String, usize>,
    pub(super) incoming: HashMap<&'a str, Vec<usize>>,
}

pub(super) fn apply<'a>(nodes: &mut [NodeDelta], edges: &'a [EdgeDelta]) -> ImpactIndex<'a> {
    // 5-hop impact traversal over incoming edges.
    let node_index: HashMap<String, usize> = nodes
        .iter()
        .enumerate()
        .map(|(i, node)| (node.node.id.clone(), i))
        .collect();
    let mut incoming: HashMap<&str, Vec<usize>> = HashMap::new();
    for (ei, edge) in edges.iter().enumerate() {
        incoming
            .entry(edge.edge.target.as_str())
            .or_default()
            .push(ei);
    }
    let index = ImpactIndex {
        node_index,
        incoming,
    };

    let mut queue: VecDeque<(usize, u32)> = VecDeque::new();
    let mut seen: HashSet<usize> = HashSet::new();
    for (i, node) in nodes.iter().enumerate() {
        if node.status != "unchanged" {
            seen.insert(i);
            queue.push_back((i, 0));
        }
    }
    while let Some((idx, depth)) = queue.pop_front() {
        if depth >= 5 {
            continue;
        }
        let target_id = nodes[idx].node.id.clone();
        if let Some(in_edges) = index.incoming.get(target_id.as_str()) {
            for &ei in in_edges {
                let src_id = &edges[ei].edge.source;
                if let Some(&src_idx) = index.node_index.get(src_id)
                    && seen.insert(src_idx)
                {
                    nodes[src_idx].distance = Some(depth + 1);
                    if nodes[src_idx].status == "unchanged" {
                        nodes[src_idx].impact = true;
                    }
                    queue.push_back((src_idx, depth + 1));
                }
            }
        }
    }
    index
}
