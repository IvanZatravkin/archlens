//! The questions change flows ask of a review, from `src/review/metadata.ts`, `queries.ts` and
//! `small-edit.ts`.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

use archlens_core::model::{
    Artifact, Edge, EdgeDelta, FileDelta, FileInfo, FlowSide, Occurrence, ReviewViewsData,
};

static CONFIGURATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|/)(?:[^/]+\.config\.[^/]+|\.[^/]*rc(?:\.[^/]+)?|[^/]+\.(?:ya?ml|toml|ini))$")
        .expect("a fixed pattern")
});

static CONFIG_MANIFEST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\.(?:json|jsonc|ya?ml|toml|lock|ini|cfg|conf|env|properties)$",
        r"|(?:^|/)(?:go\.mod|cargo\.lock|requirements(?:-[^/]+)?\.txt|cmakelists\.txt",
        r"|\.(?:env(?:\.[^/]+)?|editorconfig|[^/]*rc(?:\.[^/]+)?))$"
    ))
    .expect("a fixed pattern")
});

// @topic source-classification
pub fn configuration_path(path: &str) -> bool {
    // JavaScript's `i` flag without `u` folds no non-ASCII letter onto an ASCII one.
    CONFIGURATION.is_match(&path.to_ascii_lowercase())
}

// @topic source-classification
pub fn config_manifest_path(path: &str) -> bool {
    // JavaScript's `i` flag without `u` folds no non-ASCII letter onto an ASCII one.
    CONFIG_MANIFEST.is_match(&path.to_ascii_lowercase())
}

/// The first of `sites` whose text does not also appear in `others`, counted as a multiset rather
/// than by line number.
fn first_unmatched(sites: &[Occurrence], others: &[Occurrence]) -> Option<usize> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for o in others {
        *counts.entry(&o.fingerprint).or_default() += 1;
    }
    sites
        .iter()
        .position(|o| match counts.get_mut(o.fingerprint.as_str()) {
            Some(n) if *n > 0 => {
                *n -= 1;
                false
            }
            _ => true,
        })
}

fn occurrences(side: Option<&Edge>) -> &[Occurrence] {
    side.and_then(|e| e.occurrences.as_deref())
        .unwrap_or_default()
}

/// The side and occurrence index to show for an edge: an actually new or removed one first.
pub fn preferred_site(edge: &EdgeDelta) -> (FlowSide, usize) {
    let before = occurrences(edge.before.as_ref());
    let after = occurrences(edge.after.as_ref());
    if let Some(i) = first_unmatched(after, before) {
        return (FlowSide::Head, i);
    }
    if let Some(i) = first_unmatched(before, after) {
        return (FlowSide::Base, i);
    }
    let side = if edge.after.is_some() {
        FlowSide::Head
    } else {
        FlowSide::Base
    };
    (side, 0)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FoldedKind {
    Tests,
    Generated,
    Docs,
    Configuration,
    ReexportOnly,
}

impl FoldedKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tests => "tests",
            Self::Generated => "generated",
            Self::Docs => "docs",
            Self::Configuration => "configuration",
            Self::ReexportOnly => "re-export-only",
        }
    }
}

fn reexport_only(data: &ReviewViewsData, path: &str) -> bool {
    let source = format!("{path}#file");
    let mut edges = data
        .review
        .edges
        .iter()
        .filter(|e| e.edge.source == source)
        .peekable();
    edges.peek().is_some()
        && edges.all(|e| matches!(e.edge.kind.as_str(), "reexport" | "type-import"))
        && !data
            .review
            .nodes
            .iter()
            .any(|n| n.node.file == path && n.node.kind != "file")
}

/// Changed files a review folds away from the declaration being read, in the first kind that holds.
pub fn folded_files(data: &ReviewViewsData) -> Vec<(FoldedKind, &Artifact)> {
    let files: HashMap<&str, &FileDelta> = data
        .review
        .files
        .iter()
        .map(|f| (f.path.as_str(), f))
        .collect();
    data.artifacts
        .iter()
        .filter(|artifact| artifact.status != "unchanged")
        .filter_map(|artifact| {
            let info = files.get(artifact.path.as_str());
            let sides = info.map(|f| [&f.after, &f.before]);
            let flag =
                |of: fn(&FileInfo) -> bool| sides.is_some_and(|s| s.into_iter().flatten().any(of));
            let kind = if flag(|i| i.test) {
                FoldedKind::Tests
            } else if flag(|i| i.generated) {
                FoldedKind::Generated
            } else if artifact.category == "markdown" {
                FoldedKind::Docs
            } else if artifact.category == "json" || configuration_path(&artifact.path) {
                FoldedKind::Configuration
            } else if artifact.category == "code" && reexport_only(data, &artifact.path) {
                FoldedKind::ReexportOnly
            } else {
                return None;
            };
            Some((kind, artifact))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    //! The expected values in `change_route_cases.json` are what `dist/review/small-edit.js`,
    //! `queries.js` and `metadata.js` answered for the same inputs.
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn folding_sites_and_configuration_paths_match_typescript() {
        let cases: Value = serde_json::from_str(include_str!("change_route_cases.json")).unwrap();
        let data: ReviewViewsData =
            serde_json::from_value(cases["folded"]["data"].clone()).unwrap();
        let folded: Vec<_> = folded_files(&data)
            .into_iter()
            .map(|(kind, artifact)| (kind.as_str(), artifact.path.as_str()))
            .collect();
        assert_eq!(json!(folded), cases["folded"]["expected"]);
        for case in cases["sites"].as_array().unwrap() {
            let edge: EdgeDelta = serde_json::from_value(case[0].clone()).unwrap();
            let (side, index) = preferred_site(&edge);
            let found = json!({ "side": side.as_str(), "index": index });
            assert_eq!(found, case[1], "{}", case[0]);
        }
        for case in cases["configuration"].as_array().unwrap() {
            let path = case[0].as_str().unwrap();
            assert_eq!(json!(configuration_path(path)), case[1], "{path}");
        }
    }
}
