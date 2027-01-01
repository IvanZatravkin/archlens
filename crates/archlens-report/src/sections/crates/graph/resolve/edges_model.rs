use super::super::cargo::{Cargo, SIDES, index};
use super::super::condition_label;
use super::super::panels::{crate_edge, panel_marker, short_module_label};
use super::super::spec::{
    Groups, keys_of, maps, marker_of_spec, matching_uses, text_of, truthy, truthy_text, wire_label,
};
use super::{anchors, edge_at};
use crate::resolution::{SnippetSource, panel};
use archlens_core::RustEdge;
use archlens_report_model::doc::RawMap;
use archlens_report_model::records::{FlowSide, PanelKind, ReportPanel};
use archlens_report_model::sections::{CrateEdge, CrateMarker, CrateModuleNode, CrateUseEdge};
use indexmap::{IndexMap, IndexSet};
use std::collections::HashSet;

pub(super) fn drawn_edges<'a>(
    f: &Cargo<'_>,
    spec: &'a RawMap,
    groups: &Groups<'a>,
    snippets: &mut dyn SnippetSource,
    panels: &mut Vec<ReportPanel>,
) -> (HashSet<String>, Vec<CrateEdge>) {
    let mut drawn_keys: HashSet<String> = HashSet::new();
    let mut edges = Vec::new();
    for (i, spec_edge) in maps(spec, "edges").enumerate() {
        let from = text_of(spec_edge, "from").unwrap_or_default();
        let to = text_of(spec_edge, "to").unwrap_or_default();
        let keys = keys_of(groups, spec_edge);
        drawn_keys.extend(keys.iter().cloned());
        let resolved: Vec<&RustEdge> = keys.iter().filter_map(|k| edge_at(f, k)).collect();
        let marker = marker_of_spec(spec_edge).unwrap_or(CrateMarker::Unchanged);
        let panel_id = format!("crate-edge-{i}");
        let count = if keys.len() > 1 {
            format!(" ({} parsed edges)", keys.len())
        } else {
            String::new()
        };
        let mut new = panel(
            panel_id.clone(),
            PanelKind::Arrow,
            format!("{from} → {to}{count}"),
        );
        new.marker = panel_marker(marker);
        new.authored = truthy(spec_edge, "caption").cloned();
        new.code = keys
            .iter()
            .flat_map(|k| anchors(f, k, &mut *snippets))
            .collect();
        panels.push(new);
        let conditions: IndexSet<String> = resolved.iter().map(|e| condition_label(e)).collect();
        let default = match (conditions.len(), conditions.first()) {
            (1, Some(only)) => only.as_str(),
            _ => "mixed",
        };
        edges.push(crate_edge(
            format!("e{i}"),
            from,
            to,
            marker,
            &resolved,
            wire_label(spec_edge, default),
            panel_id,
        ));
    }
    (drawn_keys, edges)
}

pub(super) fn modules<'data, 'spec>(
    f: &Cargo<'data>,
    spec: &'spec RawMap,
    snippets: &mut dyn SnippetSource,
    panels: &mut Vec<ReportPanel>,
) -> (
    IndexSet<&'spec str>,
    IndexMap<&'data str, Vec<CrateModuleNode>>,
) {
    let drawn_module_ids: IndexSet<&str> = maps(spec, "modules")
        .filter_map(|m| text_of(m, "id"))
        .collect();
    let mut modules_by_crate: IndexMap<&str, Vec<CrateModuleNode>> = IndexMap::new();
    for (i, m) in maps(spec, "modules").enumerate() {
        let id = text_of(m, "id").unwrap_or_default();
        let Some(module) = f.module(id) else { continue };
        let marker = marker_of_spec(m).unwrap_or(CrateMarker::Unchanged);
        let panel_id = format!("crate-mod-{i}");
        let mut code = Vec::new();
        for side in SIDES {
            let Some(sm) = f.modules[index(side)].get(id) else {
                continue;
            };
            let (file, line) = (&sm.anchor.file, sm.anchor.line);
            code.push(snippets.snippet(side, file, line, line, None, None));
            if sm.file != sm.anchor.file {
                code.push(snippets.snippet(side, &sm.file, 1, 1, None, None));
            }
        }
        let mut new = panel(panel_id.clone(), PanelKind::Box, id.to_string());
        new.marker = panel_marker(marker);
        new.authored = truthy(m, "caption").cloned();
        new.code = code;
        panels.push(new);
        modules_by_crate
            .entry(&module.crate_id)
            .or_default()
            .push(CrateModuleNode {
                id: format!("mod:{id}"),
                label: short_module_label(module),
                sub: truthy_text(m, "caption"),
                focus: m.get("focus").filter(|v| v.truthy()).map(|_| true),
                marker: Some(marker).filter(|m| *m != CrateMarker::Unchanged),
                panel_id,
            });
    }
    (drawn_module_ids, modules_by_crate)
}

pub(super) fn uses(
    f: &Cargo<'_>,
    spec: &RawMap,
    drawn_module_ids: &IndexSet<&str>,
    snippets: &mut dyn SnippetSource,
    panels: &mut Vec<ReportPanel>,
) -> Vec<CrateUseEdge> {
    let mut graph_uses = Vec::new();
    for (i, u) in maps(spec, "uses").enumerate() {
        let from = text_of(u, "from").unwrap_or_default();
        let to = text_of(u, "to").unwrap_or_default();
        let marker = marker_of_spec(u).unwrap_or(CrateMarker::Unchanged);
        let panel_id = format!("crate-use-{i}");
        let mut hits = Vec::new();
        for side in SIDES {
            if (marker == CrateMarker::Added && side == FlowSide::Base)
                || (marker == CrateMarker::Removed && side == FlowSide::Head)
            {
                continue;
            }
            for x in matching_uses(u, drawn_module_ids, f.side_uses(side)) {
                hits.push((side, x));
            }
        }
        let mut seen = HashSet::new();
        let mut code = Vec::new();
        for (side, x) in &hits {
            let (file, line) = (&x.anchor.file, x.anchor.line);
            if seen.insert((index(*side), file, line)) {
                code.push(snippets.snippet(*side, file, line, line, None, None));
            }
        }
        let paths: IndexSet<&str> = hits.iter().map(|(_, x)| x.path.as_str()).collect();
        let default = match (paths.len(), paths.first()) {
            (1, Some(path)) => format!("use {}", path.rsplit("::").next().unwrap_or_default()),
            (count, _) => format!("{count} uses"),
        };
        let mut new = panel(
            panel_id.clone(),
            PanelKind::Arrow,
            format!("use {from} → {to}"),
        );
        new.marker = panel_marker(marker);
        new.authored = truthy(u, "caption").cloned();
        new.code = code;
        panels.push(new);
        let end = |id: &str| {
            if drawn_module_ids.contains(id) {
                format!("mod:{id}")
            } else {
                id.to_string()
            }
        };
        graph_uses.push(CrateUseEdge {
            id: format!("u{i}"),
            from: end(from),
            to: end(to),
            marker,
            label: Some(wire_label(u, &default)),
            panel_id,
        });
    }
    graph_uses
}
