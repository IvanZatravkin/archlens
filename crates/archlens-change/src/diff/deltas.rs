use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use indexmap::IndexMap;

use archlens_core::model::{
    Analysis, Edge, EdgeChanges, EdgeDelta, FileDelta, FileInfo, NodeDelta, SourceNode,
};

pub(super) struct CanonicalIds<'a> {
    head_by_id: HashMap<&'a str, &'a SourceNode>,
    renames: &'a BTreeMap<String, String>,
}

impl<'a> CanonicalIds<'a> {
    fn new(head: &'a Analysis, renames: &'a BTreeMap<String, String>) -> Self {
        let head_by_id = head.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        Self {
            head_by_id,
            renames,
        }
    }

    pub(super) fn id(&self, id: &str) -> String {
        if let Some(node) = self.head_by_id.get(id)
            && let Some(old_file) = self.renames.get(&node.file)
        {
            return format!("{old_file}{}", &id[node.file.len()..]);
        }
        id.to_string()
    }
}

pub(super) struct Deltas<'a> {
    pub(super) canonical: CanonicalIds<'a>,
    pub(super) nodes: Vec<NodeDelta>,
    pub(super) edges: Vec<EdgeDelta>,
    pub(super) files: Vec<FileDelta>,
    pub(super) head_nodes: Vec<SourceNode>,
    pub(super) head_edges: Vec<Edge>,
}

pub(super) fn build<'a>(
    base: &Analysis,
    head: &'a Analysis,
    renames: &'a BTreeMap<String, String>,
) -> Deltas<'a> {
    let canonical = CanonicalIds::new(head, renames);
    let (old_nodes, new_nodes, nodes) = node_deltas(base, head, &canonical);
    let (edges, head_edges) = edge_deltas(base, head, &canonical, &old_nodes, &new_nodes);
    let files = file_deltas(base, head, renames);
    Deltas {
        canonical,
        nodes,
        edges,
        files,
        head_nodes: new_nodes.into_values().collect(),
        head_edges,
    }
}

fn node_deltas(
    base: &Analysis,
    head: &Analysis,
    canonical: &CanonicalIds<'_>,
) -> (
    IndexMap<String, SourceNode>,
    IndexMap<String, SourceNode>,
    Vec<NodeDelta>,
) {
    let old_nodes: IndexMap<String, SourceNode> = base
        .nodes
        .iter()
        .map(|n| (n.id.clone(), n.clone()))
        .collect();
    let new_nodes: IndexMap<String, SourceNode> = head
        .nodes
        .iter()
        .map(|n| {
            let cid = canonical.id(&n.id);
            let mut cloned = n.clone();
            cloned.id = cid.clone();
            cloned.owner_id = cloned.owner_id.as_deref().map(|id| canonical.id(id));
            (cid, cloned)
        })
        .collect();

    let ids = once_sorted(old_nodes.keys().chain(new_nodes.keys()));
    let nodes = ids
        .into_iter()
        .map(|id| {
            let id = id.clone();
            let before = old_nodes.get(&id).cloned();
            let after = new_nodes.get(&id).cloned();
            let node = after.as_ref().or(before.as_ref()).unwrap().clone();
            let equal = match (&before, &after) {
                (Some(b), Some(a)) => b.fingerprint == a.fingerprint,
                _ => false,
            };
            let status = status_of(before.as_ref(), after.as_ref(), equal);
            let api_changed = signature_changed(before.as_ref(), after.as_ref());
            NodeDelta {
                node,
                status,
                before,
                after,
                api_changed,
                impact: false,
                distance: None,
            }
        })
        .collect();
    (old_nodes, new_nodes, nodes)
}

fn edge_deltas(
    base: &Analysis,
    head: &Analysis,
    canonical: &CanonicalIds<'_>,
    old_nodes: &IndexMap<String, SourceNode>,
    new_nodes: &IndexMap<String, SourceNode>,
) -> (Vec<EdgeDelta>, Vec<Edge>) {
    let old_edges: IndexMap<String, Edge> = base
        .edges
        .iter()
        .map(|e| (e.id.clone(), e.clone()))
        .collect();
    let new_edges: IndexMap<String, Edge> = head
        .edges
        .iter()
        .map(|e| {
            let source = canonical.id(&e.source);
            let target = canonical.id(&e.target);
            let id = format!("{source}\0{}\0{target}", e.kind);
            let mut cloned = e.clone();
            cloned.source = source;
            cloned.target = target;
            cloned.id = id.clone();
            (id, cloned)
        })
        .collect();
    let ids = once_sorted(old_edges.keys().chain(new_edges.keys()));
    let edges = ids
        .into_iter()
        .map(|id| {
            let id = id.clone();
            let before = old_edges.get(&id).cloned();
            let after = new_edges.get(&id).cloned();
            let edge = after.as_ref().or(before.as_ref()).unwrap().clone();
            let before_sites = before.as_ref().map_or(0, |e| e.evidence.len());
            let after_sites = after.as_ref().map_or(0, |e| e.evidence.len());
            let usage = before.is_some()
                && after.is_some()
                && site_keys(before.as_ref()) != site_keys(after.as_ref());
            let route = before.is_some()
                && after.is_some()
                && route_keys(before.as_ref()) != route_keys(after.as_ref());
            let contract = if before.is_some() && after.is_some() {
                signature_changed(old_nodes.get(&edge.target), new_nodes.get(&edge.target))
            } else {
                Some(false)
            };
            let context = before.is_some()
                && after.is_some()
                && old_nodes.get(&edge.source).map(|n| &n.fingerprint)
                    != new_nodes.get(&edge.source).map(|n| &n.fingerprint);
            let equal = !usage && !route && contract != Some(true);
            let status = status_of(before.as_ref(), after.as_ref(), equal);
            let topology = if before.is_none() {
                "added"
            } else if after.is_none() {
                "removed"
            } else {
                "retained"
            }
            .to_string();
            EdgeDelta {
                edge,
                status,
                changes: Some(EdgeChanges {
                    topology,
                    usage,
                    route,
                    contract,
                    context,
                    before_sites,
                    after_sites,
                }),
                before,
                after,
            }
        })
        .collect();
    (edges, new_edges.into_values().collect())
}

fn file_deltas(
    base: &Analysis,
    head: &Analysis,
    renames: &BTreeMap<String, String>,
) -> Vec<FileDelta> {
    let old_files: IndexMap<String, FileInfo> = base
        .files
        .iter()
        .map(|f| (f.path.clone(), f.clone()))
        .collect();
    let new_files: IndexMap<String, FileInfo> = head
        .files
        .iter()
        .map(|f| {
            let key = renames
                .get(&f.path)
                .cloned()
                .unwrap_or_else(|| f.path.clone());
            (key, f.clone())
        })
        .collect();
    let ids = once_sorted(old_files.keys().chain(new_files.keys()));
    ids.into_iter()
        .map(|id| {
            let id = id.clone();
            let before = old_files.get(&id).cloned();
            let after = new_files.get(&id).cloned();
            let path = after.as_ref().or(before.as_ref()).unwrap().path.clone();
            let export_names = once_sorted(
                before
                    .iter()
                    .chain(after.iter())
                    .flat_map(|file| file.exports.keys()),
            );
            let changed_exports = export_names
                .into_iter()
                .filter(|k| {
                    let a = before.as_ref().and_then(|b| b.exports.get(*k));
                    let b = after.as_ref().and_then(|af| af.exports.get(*k));
                    match (a, b) {
                        (None, None) => false,
                        (Some(_), None) | (None, Some(_)) => true,
                        (Some(av), Some(bv)) => av != bv && av.is_some() && bv.is_some(),
                    }
                })
                .cloned()
                .collect();
            let previous_path = match (&before, &after) {
                (Some(b), Some(a)) if b.path != a.path => Some(b.path.clone()),
                _ => None,
            };
            let equal = match (&before, &after) {
                (Some(b), Some(a)) => b.hash == a.hash && b.path == a.path,
                _ => false,
            };
            let formatting_only = match (&before, &after) {
                (Some(b), Some(a)) => b.hash != a.hash && b.semantic_hash == a.semantic_hash,
                _ => false,
            };
            let status = status_of(before.as_ref(), after.as_ref(), equal);
            FileDelta {
                path,
                previous_path,
                status,
                formatting_only,
                before,
                after,
                changed_exports,
            }
        })
        .collect()
}

fn site_keys(edge: Option<&Edge>) -> Vec<String> {
    let mut out: Vec<String> = match edge {
        Some(edge) => match &edge.occurrences {
            Some(occs) => occs.iter().map(|o| o.fingerprint.clone()).collect(),
            None => edge.evidence.iter().map(|_| "?".to_string()).collect(),
        },
        None => Vec::new(),
    };
    // `.sort()` without a comparator: UTF-16 order.
    out.sort_by(|a, b| archlens_core::js::js_cmp(a, b));
    out
}

fn route_keys(edge: Option<&Edge>) -> Vec<String> {
    let mut set: BTreeSet<String> = BTreeSet::new();
    if let Some(edge) = edge
        && let Some(occs) = &edge.occurrences
    {
        for occurrence in occs {
            set.insert(serde_json::to_string(&occurrence.route).unwrap_or_else(|_| "null".into()));
        }
    }
    set.into_iter().collect()
}

fn status_of<T>(before: Option<&T>, after: Option<&T>, equal: bool) -> String {
    if before.is_none() {
        "added".to_string()
    } else if after.is_none() {
        "removed".to_string()
    } else if equal {
        "unchanged".to_string()
    } else {
        "modified".to_string()
    }
}

fn signature_changed(before: Option<&SourceNode>, after: Option<&SourceNode>) -> Option<bool> {
    let (Some(b), Some(a)) = (before, after) else {
        return Some(false);
    };
    let unavailable = |node: &SourceNode| {
        node.signature_evidence
            .as_deref()
            .is_some_and(|list| list.iter().any(|e| e.status == "unavailable"))
    };
    if unavailable(b) || unavailable(a) {
        return None;
    }
    Some(b.signature != a.signature)
}

/// `[...new Set(keys)].sort()`: each key once, by UTF-16 units.
fn once_sorted<'a>(keys: impl Iterator<Item = &'a String>) -> Vec<&'a String> {
    let mut keys: Vec<&String> = keys.collect::<HashSet<_>>().into_iter().collect();
    keys.sort_by(|a, b| archlens_core::js::js_cmp(a, b));
    keys
}
