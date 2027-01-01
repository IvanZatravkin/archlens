use super::measured::comma_or_none;
use super::side::SIDES;
use archlens_core::{ReviewViewsData, RustAnchor};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::records::FlowSide;

pub(super) fn revision_or_directory(revision: Option<&str>) -> &str {
    revision.filter(|r| !r.is_empty()).unwrap_or("directory")
}

/// The ` path:line@base path:line@head` anchors of a change.
fn anchors(base: Option<&RustAnchor>, head: Option<&RustAnchor>) -> String {
    let shown = |anchor: Option<&RustAnchor>, side: &str| {
        anchor.map(|a| format!("{}:{}@{side}", a.file, a.line))
    };
    [shown(base, "base"), shown(head, "head")]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" ")
}

/// What `facts` and the crate check stop with where the TypeScript crashes on the absent list.
pub(crate) const MODULES_NOT_RECORDED: &str =
    "This review doesn't record modules and uses. Build it again with a newer ArchLens.";

pub(crate) fn modules_not_recorded() -> ReportFileError {
    ReportFileError(MODULES_NOT_RECORDED.to_string())
}

pub(super) fn push_rust(
    out: &mut Vec<String>,
    data: &ReviewViewsData,
) -> Result<(), ReportFileError> {
    let Some(rust) = &data.rust else {
        return Ok(());
    };
    let (Some(module_changes), Some(use_changes)) = (&rust.module_changes, &rust.use_changes)
    else {
        return Err(modules_not_recorded());
    };
    for side in SIDES {
        let (graph, meta) = match side {
            FlowSide::Base => (&rust.base, &data.review.base),
            FlowSide::Head => (&rust.head, &data.review.head),
        };
        let name = side.as_str();
        let Some(graph) = graph else {
            out.push(format!(
                "crates at {name}: No Cargo workspace captured at {}",
                revision_or_directory(meta.revision.as_deref())
            ));
            continue;
        };
        let (Some(modules), Some(uses)) = (&graph.modules, &graph.uses) else {
            return Err(modules_not_recorded());
        };
        out.push(format!(
            "crates at {name}: {} crates, {} workspace edges, {} modules, {} local uses ({})",
            graph.crates.len(),
            graph.edges.len(),
            modules.len(),
            uses.len(),
            comma_or_none(graph.crates.iter().map(|c| c.id.clone()))
        ));
        for limit in &graph.limits {
            let line = limit
                .line
                .filter(|&l| l != 0)
                .map_or_else(String::new, |l| format!(":{l}"));
            out.push(format!(
                "  limit {} {}{line}: {}",
                limit.kind, limit.file, limit.detail
            ));
        }
    }
    out.push(format!("crate edge changes: {}", rust.changes.len()));
    for c in &rust.changes {
        let anchors = anchors(
            c.base.as_ref().map(|e| &e.anchor),
            c.head.as_ref().map(|e| &e.anchor),
        );
        out.push(format!("  {} {} {anchors}", c.change, c.key));
    }
    out.push(format!("module changes: {}", module_changes.len()));
    for m in module_changes {
        let module = m.head.as_ref().or(m.base.as_ref());
        let kind = module.map_or("", |m| m.kind.as_str());
        let anchors = anchors(
            m.base.as_ref().map(|m| &m.anchor),
            m.head.as_ref().map(|m| &m.anchor),
        );
        out.push(format!("  {} {} [{kind}] {anchors}", m.change, m.id));
    }
    out.push(format!("use edge changes: {}", use_changes.len()));
    for u in use_changes {
        let Some(edge) = u.head.as_ref().or(u.base.as_ref()) else {
            continue;
        };
        let anchors = anchors(
            u.base.as_ref().map(|u| &u.anchor),
            u.head.as_ref().map(|u| &u.anchor),
        );
        out.push(format!(
            "  {} {} -> {} ({}) {anchors}",
            u.change, edge.from, edge.to, edge.path
        ));
    }
    Ok(())
}
