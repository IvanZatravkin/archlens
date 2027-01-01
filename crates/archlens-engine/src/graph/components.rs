//! Iterative graph components and deterministic shortest closed paths.

use std::collections::VecDeque;

struct Frame {
    node: usize,
    next: usize,
    parent: Option<usize>,
}

// @topic scc-cycle-detection
/// Returns every strongly connected component in DFS completion order.
pub fn components(edges: &[Vec<usize>]) -> Vec<Vec<usize>> {
    let mut indices = vec![usize::MAX; edges.len()];
    let mut low = vec![0; edges.len()];
    let mut active = vec![false; edges.len()];
    let mut stack = Vec::new();
    let mut result = Vec::new();
    let mut counter = 0;

    for root in 0..edges.len() {
        if indices[root] != usize::MAX {
            continue;
        }
        let mut frames = vec![Frame {
            node: root,
            next: 0,
            parent: None,
        }];
        while !frames.is_empty() {
            let slot = frames.len() - 1;
            let node = frames[slot].node;
            if indices[node] == usize::MAX {
                indices[node] = counter;
                low[node] = counter;
                counter += 1;
                stack.push(node);
                active[node] = true;
            }

            if frames[slot].next < edges[node].len() {
                let child = edges[node][frames[slot].next];
                frames[slot].next += 1;
                if child >= edges.len() {
                    continue;
                }
                if indices[child] == usize::MAX {
                    frames.push(Frame {
                        node: child,
                        next: 0,
                        parent: Some(node),
                    });
                } else if active[child] {
                    low[node] = low[node].min(indices[child]);
                }
                continue;
            }

            let frame = frames.pop().expect("non-empty DFS stack");
            if let Some(parent) = frame.parent {
                low[parent] = low[parent].min(low[node]);
            }
            if low[node] == indices[node] {
                let mut component = Vec::new();
                while let Some(member) = stack.pop() {
                    active[member] = false;
                    component.push(member);
                    if member == node {
                        break;
                    }
                }
                result.push(component);
            }
        }
    }
    result
}

// @topic scc-cycle-detection
/// Finds the shortest cycle within `members`, breaking ties by its closed index sequence.
pub fn shortest_cycle(edges: &[Vec<usize>], members: &[usize]) -> Option<Vec<usize>> {
    // Most modules stand alone. Avoid allocating graph-sized buffers for each one.
    if let &[node] = members {
        return edges.get(node)?.contains(&node).then(|| vec![node, node]);
    }
    let mut included = vec![false; edges.len()];
    let mut ordered_members: Vec<usize> = members
        .iter()
        .copied()
        .filter(|&member| member < edges.len())
        .collect();
    ordered_members.sort_unstable();
    ordered_members.dedup();
    for &member in &ordered_members {
        included[member] = true;
    }

    let mut adjacency = vec![Vec::new(); edges.len()];
    for (from, neighbors) in edges.iter().enumerate() {
        if included[from] {
            adjacency[from] = neighbors
                .iter()
                .copied()
                .filter(|&to| to < edges.len() && included[to])
                .collect();
            adjacency[from].sort_unstable();
            adjacency[from].dedup();
        }
    }

    let mut best: Option<Vec<usize>> = None;
    for start in ordered_members {
        let mut distance = vec![usize::MAX; edges.len()];
        let mut previous = vec![None; edges.len()];
        let mut pending = VecDeque::new();
        distance[start] = 0;
        pending.push_back(start);

        while let Some(from) = pending.pop_front() {
            for &to in &adjacency[from] {
                if to == start {
                    let Some(candidate) = closed_path(&previous, start, from) else {
                        continue;
                    };
                    let improves = match &best {
                        None => true,
                        Some(current) => {
                            candidate.len() < current.len()
                                || (candidate.len() == current.len()
                                    && candidate.as_slice() < current.as_slice())
                        }
                    };
                    if improves {
                        best = Some(candidate);
                    }
                } else if distance[to] == usize::MAX {
                    distance[to] = distance[from] + 1;
                    previous[to] = Some(from);
                    pending.push_back(to);
                }
            }
        }
    }
    best
}

fn closed_path(previous: &[Option<usize>], start: usize, from: usize) -> Option<Vec<usize>> {
    let mut path = vec![from];
    let mut cursor = from;
    while cursor != start {
        cursor = previous[cursor]?;
        path.push(cursor);
    }
    path.reverse();
    path.push(start);
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::{components, shortest_cycle};

    #[test]
    fn components_include_singletons_in_dfs_order() {
        assert_eq!(
            components(&[vec![1], vec![0], vec![]]),
            [vec![1, 0], vec![2]]
        );
    }

    #[test]
    fn shortest_cycle_breaks_equal_length_ties_by_indices() {
        let edges = [vec![2, 1], vec![3], vec![3], vec![0]];
        assert_eq!(
            shortest_cycle(&edges, &[0, 1, 2, 3]),
            Some(vec![0, 1, 3, 0])
        );
    }

    #[test]
    fn shortest_cycle_includes_a_self_loop() {
        let edges = [vec![1], vec![1, 2], vec![0]];
        assert_eq!(shortest_cycle(&edges, &[0, 1, 2]), Some(vec![1, 1]));
    }

    #[test]
    fn shortest_cycle_uses_the_smallest_rotation() {
        let edges = [vec![2], vec![0], vec![1]];
        assert_eq!(shortest_cycle(&edges, &[2, 1, 0]), Some(vec![0, 2, 1, 0]));
    }
}
