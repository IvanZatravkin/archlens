//! Runtime file-import cycles backed by the shared iterative SCC implementation.
//! Mirrors `src/core/cycles.ts`.

use archlens_engine::graph::components::components;
use rustc_hash::FxHashMap;

use crate::js::js_cmp;
use crate::model::{Edge, SourceNode};

// @topic scc-cycle-detection
/// Returns sorted strongly connected components of size > 1 over `import` and `reexport` edges between file nodes.
pub fn cycles(nodes: &[SourceNode], edges: &[Edge]) -> Vec<Vec<String>> {
    let ids: Vec<&str> = nodes
        .iter()
        .filter(|node| node.kind == "file")
        .map(|node| node.id.as_str())
        .collect();
    let indices: FxHashMap<&str, usize> = ids
        .iter()
        .enumerate()
        .map(|(index, id)| (*id, index))
        .collect();
    let mut adjacency = vec![Vec::new(); ids.len()];
    for edge in edges {
        if matches!(edge.kind.as_str(), "import" | "reexport")
            && let (Some(&from), Some(&to)) = (
                indices.get(edge.source.as_str()),
                indices.get(edge.target.as_str()),
            )
        {
            adjacency[from].push(to);
        }
    }

    components(&adjacency)
        .into_iter()
        .filter(|component| component.len() > 1)
        .map(|component| {
            let mut names: Vec<String> = component
                .into_iter()
                .map(|index| ids[index].to_string())
                .collect();
            names.sort_by(|left, right| js_cmp(left, right));
            names
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Location;

    fn file_node(id: &str) -> SourceNode {
        SourceNode {
            id: id.to_string(),
            file: id.trim_end_matches("#file").to_string(),
            name: id.to_string(),
            qualified_name: id.to_string(),
            kind: "file".to_string(),
            location: Location {
                file: id.to_string(),
                line: 1,
                end_line: 1,
                column: 1,
                end_column: None,
                start: None,
                end: None,
            },
            fingerprint: String::new(),
            signature: String::new(),
            signature_evidence: None,
            exported: false,
            test: false,
            generated: false,
            owner_id: None,
            component: None,
            callable: None,
            type_only: None,
            package_name: None,
            import_resolution: None,
            import_candidates: None,
            external_packages: None,
        }
    }

    fn edge(src: &str, dst: &str, kind: &str) -> Edge {
        Edge {
            id: format!("{src}\0{kind}\0{dst}"),
            source: src.to_string(),
            target: dst.to_string(),
            kind: kind.to_string(),
            evidence: Vec::new(),
            certainty: "compiler".to_string(),
            occurrences: None,
        }
    }

    #[test]
    fn finds_runtime_scc_and_ignores_type_import() {
        let nodes = vec![
            file_node("a#file"),
            file_node("b#file"),
            file_node("c#file"),
        ];
        let edges = vec![
            edge("a#file", "b#file", "import"),
            edge("b#file", "a#file", "reexport"),
            edge("b#file", "c#file", "type-import"),
            edge("c#file", "a#file", "type-import"),
        ];
        let sccs = cycles(&nodes, &edges);
        assert_eq!(sccs, vec![vec!["a#file".to_string(), "b#file".to_string()]]);
    }

    #[test]
    fn a_cycle_is_listed_in_javascript_order() {
        let (bmp, astral) = ("\u{e000}#file", "\u{10000}#file");
        let nodes = vec![file_node(bmp), file_node(astral)];
        let edges = vec![edge(bmp, astral, "import"), edge(astral, bmp, "import")];
        assert_eq!(cycles(&nodes, &edges), [[astral, bmp]]);
    }
}
