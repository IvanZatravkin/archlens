mod edges_model;
mod evidence_model;

use self::edges_model::{drawn_edges, modules, uses};
use self::evidence_model::evidence;
use super::agent_text::format_agent_text;
use super::cargo::{Cargo, SIDES, index};
use super::condition_label;
use super::panels::{crate_edge, crate_node, panel_marker};
use super::paths::side_of;
use super::spec::{Groups, group_of, ids, items, maps, text_of, text_or, truthy_text};
use crate::resolution::{SnippetSource, panel};
use archlens_core::{ReviewViewsData, RustEdge, js};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{FlowSide, PanelKind, ReportPanel};
use archlens_report_model::sections::{
    CrateBand, CrateEdge, CrateGraph, CrateLimit, CrateMarker, CrateModuleNode, CrateNode,
    CrateNodeMarker, CratePathHops, MissingWorkspace, ReportCrates,
};
use indexmap::{IndexMap, IndexSet};
use std::collections::HashSet;

fn edge_at<'a>(f: &Cargo<'a>, key: &str) -> Option<&'a RustEdge> {
    f.edges[1].get(key).or_else(|| f.edges[0].get(key)).copied()
}

fn anchors(
    f: &Cargo<'_>,
    key: &str,
    snippets: &mut dyn SnippetSource,
) -> Vec<archlens_report_model::model::CodeSnippet> {
    let mut code = Vec::new();
    for side in SIDES {
        if let Some(e) = f.edges[index(side)].get(key) {
            let (file, line) = (&e.anchor.file, e.anchor.line);
            code.push(snippets.snippet(side, file, line, line, None, None));
        }
    }
    code
}

fn full_graph(
    f: &Cargo<'_>,
    all_keys: &IndexSet<&String>,
    snippets: &mut dyn SnippetSource,
    panels: &mut Vec<ReportPanel>,
) -> (Vec<CrateNode>, Vec<CrateEdge>) {
    let mut all_ids: Vec<&str> = f.all_crates().into_iter().collect();
    all_ids.sort_by(|a, b| js::js_cmp(a, b));
    let full_nodes = all_ids
        .into_iter()
        .map(|id| crate_node(f, id, snippets, panels))
        .collect();
    let mut full_edges = Vec::new();
    for (i, key) in all_keys.iter().enumerate() {
        let Some(e) = edge_at(f, key) else { continue };
        let marker = f
            .marker_of(key)
            .and_then(CrateMarker::from_name)
            .unwrap_or(CrateMarker::Unchanged);
        let panel_id = format!("crate-full-{i}");
        let mut new = panel(panel_id.clone(), PanelKind::Arrow, key.to_string());
        new.marker = panel_marker(marker);
        new.code = anchors(f, key, &mut *snippets);
        panels.push(new);
        full_edges.push(crate_edge(
            format!("full-{i}"),
            &e.from,
            &e.to,
            marker,
            &[e],
            condition_label(e),
            panel_id,
        ));
    }
    (full_nodes, full_edges)
}

fn graph_nodes<'data, 'spec>(
    f: &Cargo<'data>,
    spec: &'spec RawMap,
    groups: &Groups<'spec>,
    modules_by_crate: &IndexMap<&'data str, Vec<CrateModuleNode>>,
    snippets: &mut dyn SnippetSource,
    panels: &mut Vec<ReportPanel>,
) -> (HashSet<&'spec str>, Vec<CrateNode>) {
    let linked: HashSet<&str> = maps(spec, "edges")
        .flat_map(|e| [text_of(e, "from"), text_of(e, "to")])
        .flatten()
        .collect();
    let mut nodes = Vec::new();
    for c in maps(spec, "crates") {
        let id = text_of(c, "id").unwrap_or_default();
        let mut node = crate_node(f, id, snippets, panels);
        node.sub = truthy_text(c, "caption");
        node.focus = c.get("focus").filter(|v| v.truthy()).map(|_| true);
        node.marker = text_of(c, "marker")
            .and_then(CrateNodeMarker::from_name)
            .filter(|m| *m != CrateNodeMarker::Unchanged);
        node.modules = modules_by_crate.get(id).cloned().unwrap_or_default();
        nodes.push(node);
    }
    for g in groups.values().filter(|g| linked.contains(g.id)) {
        nodes.push(CrateNode {
            id: g.id.to_string(),
            label: g.label.to_string(),
            panel_id: None,
            sub: Some(g.members.join(", ")),
            collapsed: Some(true),
            focus: None,
            marker: None,
            modules: Vec::new(),
        });
    }
    (linked, nodes)
}

fn undrawn_between(
    f: &Cargo<'_>,
    spec: &RawMap,
    all_keys: &IndexSet<&String>,
    drawn_keys: &HashSet<String>,
) -> Vec<String> {
    let drawn: HashSet<&str> = maps(spec, "crates")
        .filter_map(|c| text_of(c, "id"))
        .collect();
    all_keys
        .iter()
        .filter(|k| !drawn_keys.contains(k.as_str()))
        .filter_map(|k| edge_at(f, k))
        .filter(|e| drawn.contains(e.from.as_str()) && drawn.contains(e.to.as_str()))
        .map(|e| {
            let mut condition = condition_label(e);
            if condition.is_empty() {
                condition = "normal, every platform".into();
            }
            format!("{} → {} ({condition})", e.from, e.to)
        })
        .collect()
}

fn missing_workspaces(f: &Cargo<'_>) -> Vec<MissingWorkspace> {
    let missing: Vec<MissingWorkspace> = SIDES
        .into_iter()
        .filter(|s| f.sides[index(*s)].is_none())
        .map(|side| MissingWorkspace {
            side,
            revision: f.revision(side),
        })
        .collect();
    missing
}

fn limits(f: &Cargo<'_>) -> Vec<CrateLimit> {
    let mut limits_by_key: IndexMap<String, CrateLimit> = IndexMap::new();
    for side in SIDES {
        for l in f.sides[index(side)].into_iter().flat_map(|s| &s.limits) {
            let line = l.line.map_or_else(String::new, |n| n.to_string());
            let key = format!("{}\0{}\0{line}\0{}", l.kind, l.file, l.detail);
            let entry = limits_by_key.entry(key).or_insert_with(|| CrateLimit {
                limit: l.clone(),
                sides: Vec::new(),
            });
            if !entry.sides.contains(&side) {
                entry.sides.push(side);
            }
        }
    }
    let limits: Vec<CrateLimit> = limits_by_key.into_values().collect();
    limits
}

fn bands(spec: &RawMap) -> Vec<CrateBand> {
    maps(spec, "bands")
        .map(|b| CrateBand {
            label: text_of(b, "label").unwrap_or_default().to_string(),
            members: items(b, "members")
                .iter()
                .map(|m| js_string(Some(m)))
                .collect(),
        })
        .collect()
}

fn aside(groups: &Groups<'_>, linked: &HashSet<&str>) -> Vec<CrateBand> {
    let owned = |members: &[&str]| members.iter().map(|m| m.to_string()).collect::<Vec<_>>();
    groups
        .values()
        .filter(|g| !linked.contains(g.id))
        .map(|g| CrateBand {
            label: g.label.to_string(),
            members: owned(&g.members),
        })
        .collect()
}

fn path_claims(spec: &RawMap, groups: &Groups<'_>) -> Vec<CratePathHops> {
    maps(spec, "paths")
        .map(|p| {
            let from = text_of(p, "from").unwrap_or_default();
            let to = text_of(p, "to").unwrap_or_default();
            CratePathHops {
                caption: text_of(p, "caption").unwrap_or_default().to_string(),
                side: text_of(p, "side")
                    .and_then(side_of)
                    .unwrap_or(FlowSide::Head),
                hops: items(p, "through")
                    .iter()
                    .filter_map(Raw::as_str)
                    .flat_map(|t| ids(groups, t))
                    .map(|m| format!("{from} → {m} → {to}"))
                    .collect(),
            }
        })
        .collect()
}

// @topic [report-claim-checking, rust-cargo-analysis]
/// Resolves a checked crates block into the presenters' model, adding code panels per crate,
/// module, dependency and use edge.
pub fn resolve_crates(
    spec: &Raw,
    data: &ReviewViewsData,
    snippets: &mut dyn SnippetSource,
    panels: &mut Vec<ReportPanel>,
) -> Result<ReportCrates, ReportFileError> {
    let f = Cargo::new(data)?;
    let empty = RawMap::new(0, []);
    let spec = spec.as_map().unwrap_or(&empty);
    let groups: Groups = maps(spec, "groups")
        .map(group_of)
        .map(|g| (g.id, g))
        .collect();
    let all_keys: IndexSet<&String> = f.edges.iter().flat_map(|side| side.keys()).collect();

    let (full_nodes, full_edges) = full_graph(&f, &all_keys, snippets, panels);
    let (drawn_keys, edges) = drawn_edges(&f, spec, &groups, snippets, panels);
    let (drawn_module_ids, modules_by_crate) = modules(&f, spec, snippets, panels);
    let graph_uses = uses(&f, spec, &drawn_module_ids, snippets, panels);
    let (linked, nodes) = graph_nodes(&f, spec, &groups, &modules_by_crate, snippets, panels);
    let undrawn_between = undrawn_between(&f, spec, &all_keys, &drawn_keys);
    let missing = missing_workspaces(&f);
    let limits = limits(&f);
    let agent_text = format_agent_text(&f, spec, &groups, &missing, &limits);
    let bands = bands(spec);
    let aside = aside(&groups, &linked);
    let paths = path_claims(spec, &groups);
    let evidence = evidence(&f, data, spec, &groups, snippets);

    Ok(ReportCrates {
        title: text_or(spec, "title", "Crate dependencies"),
        caption: truthy_text(spec, "caption"),
        missing,
        picture: CrateGraph {
            bands,
            nodes,
            edges,
            uses: graph_uses,
        },
        aside,
        paths,
        evidence,
        undrawn_between,
        undrawn_total: all_keys.len().saturating_sub(drawn_keys.len()),
        limits,
        full: CrateGraph {
            bands: Vec::new(),
            nodes: full_nodes,
            edges: full_edges,
            uses: Vec::new(),
        },
        agent_text,
    })
}
