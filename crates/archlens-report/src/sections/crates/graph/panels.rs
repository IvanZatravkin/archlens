use super::cargo::Cargo;
use crate::resolution::{SnippetSource, panel};
use archlens_core::{RustEdge, RustModule};
use archlens_report_model::doc::Raw;
use archlens_report_model::records::{FlowSide, PanelKind, PanelMarker, ReportPanel};
use archlens_report_model::sections::{
    CrateEdge, CrateMarker, CrateNode, EdgeDependencyKind, Optionality,
};
use archlens_report_model::text_scan::pattern;
use indexmap::IndexSet;
use regex::Regex;
use std::sync::LazyLock;

static CFG: LazyLock<Regex> = LazyLock::new(|| pattern(r"^cfg\((.*)\)$"));
static TARGET: LazyLock<Regex> =
    LazyLock::new(|| pattern(r#"target_[A-Za-z0-9_]+{s}*={s}*"([^"]+)""#));
static NOT: LazyLock<Regex> = LazyLock::new(|| pattern(r"^not\((.*)\)$"));

fn short_platform(platform: &str) -> String {
    let text = CFG.replace(platform, "$1");
    let text = TARGET.replace_all(&text, "$1");
    NOT.replace(&text, "not $1").into_owned()
}

// @topic rust-cargo-analysis
/// Platform and feature conditions as written, never evaluated.
pub fn condition_label(edge: &RustEdge) -> String {
    let platform = edge
        .platform
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(short_platform)
        .unwrap_or_default();
    let kind = if edge.dependency_kind == "normal" {
        ""
    } else {
        &edge.dependency_kind
    };
    let optional = match &edge.optional {
        None => String::new(),
        Some(o) if o.features.is_empty() => "optional".into(),
        Some(o) => format!("feature {}", o.features.join(", ")),
    };
    [platform.as_str(), kind, &optional]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

pub(super) fn short_module_label(m: &RustModule) -> String {
    if m.path.is_empty() {
        m.target.clone()
    } else {
        m.path.join("::")
    }
}

pub(super) fn panel_marker(marker: CrateMarker) -> Option<PanelMarker> {
    match marker {
        CrateMarker::Added => Some(PanelMarker::Added),
        CrateMarker::Removed => Some(PanelMarker::Removed),
        CrateMarker::Modified => Some(PanelMarker::Modified),
        CrateMarker::Unchanged => None,
    }
}

pub(super) fn crate_edge(
    id: String,
    from: &str,
    to: &str,
    marker: CrateMarker,
    resolved: &[&RustEdge],
    label: String,
    panel_id: String,
) -> CrateEdge {
    let kinds: IndexSet<&str> = resolved
        .iter()
        .map(|e| e.dependency_kind.as_str())
        .collect();
    let optional = resolved.iter().filter(|e| e.optional.is_some()).count();
    CrateEdge {
        id,
        from: from.to_string(),
        to: to.to_string(),
        marker,
        dependency_kind: match (kinds.len(), kinds.first()) {
            (1, Some(kind)) => {
                EdgeDependencyKind::from_name(kind).unwrap_or(EdgeDependencyKind::Mixed)
            }
            _ => EdgeDependencyKind::Mixed,
        },
        optional: if optional == 0 {
            Optionality::All(false)
        } else if optional == resolved.len() {
            Optionality::All(true)
        } else {
            Optionality::Mixed
        },
        label: Some(label).filter(|l| !l.is_empty()),
        panel_id,
    }
}

pub(super) fn crate_node(
    f: &Cargo,
    id: &str,
    snippets: &mut dyn SnippetSource,
    panels: &mut Vec<ReportPanel>,
) -> CrateNode {
    let side = if f.crates[1].contains(id) {
        FlowSide::Head
    } else {
        FlowSide::Base
    };
    let found = [f.sides[1], f.sides[0]]
        .into_iter()
        .flatten()
        .find_map(|s| s.crates.iter().find(|c| c.id == id));
    let panel_id = format!("crate-{id}");
    if let Some(c) = found
        && !panels.iter().any(|p| p.id == panel_id)
    {
        let mut new = panel(panel_id.clone(), PanelKind::Box, id.to_string());
        if c.external != 0 {
            new.authored = Some(Raw::Str(format!(
                "{} dependencies outside the workspace, not drawn",
                c.external
            )));
        }
        new.code = vec![snippets.snippet(side, &c.manifest, c.line, c.line, None, None)];
        panels.push(new);
    }
    CrateNode {
        id: id.to_string(),
        label: id.to_string(),
        panel_id: Some(panel_id),
        sub: None,
        collapsed: None,
        focus: None,
        marker: None,
        modules: Vec::new(),
    }
}
