use super::cargo::Cargo;
use super::spec::{Groups, keys_of, maps, text_or};
use archlens_core::{RustAnchor, RustEdge, js};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::{CrateLimit, MissingWorkspace};
use serde_json::json;

fn format_changes(
    f: &Cargo,
    both: impl Fn(Option<&RustAnchor>, Option<&RustAnchor>) -> String,
    out: &mut Vec<String>,
) {
    let features = |e: Option<&RustEdge>| {
        let names = e.and_then(|e| e.optional.as_ref()).map(|o| &o.features);
        js::json_stringify(&json!(names))
    };
    out.extend(f.changes.values().map(|c| {
        let optional = if c.change == "modified" {
            format!(
                " optional {} -> {}",
                features(c.base.as_ref()),
                features(c.head.as_ref())
            )
        } else {
            String::new()
        };
        let anchors = both(
            c.base.as_ref().map(|e| &e.anchor),
            c.head.as_ref().map(|e| &e.anchor),
        );
        format!("  {} {}{optional} {anchors}", c.change, c.key)
    }));
    out.extend(f.module_changes.values().map(|m| {
        let kind = m
            .head
            .as_ref()
            .or(m.base.as_ref())
            .map_or("", |module| module.kind.as_str());
        let anchors = both(
            m.base.as_ref().map(|x| &x.anchor),
            m.head.as_ref().map(|x| &x.anchor),
        );
        format!("  module {} {} [{kind}] {anchors}", m.change, m.id)
    }));
    out.extend(f.use_changes.values().filter_map(|u| {
        let edge = u.head.as_ref().or(u.base.as_ref())?;
        let anchors = both(
            u.base.as_ref().map(|x| &x.anchor),
            u.head.as_ref().map(|x| &x.anchor),
        );
        Some(format!(
            "  use {} {} -> {} ({}) {anchors}",
            u.change, edge.from, edge.to, edge.path
        ))
    }));
}

pub(super) fn format_agent_text(
    f: &Cargo,
    spec: &archlens_report_model::doc::RawMap,
    groups: &Groups<'_>,
    missing: &[MissingWorkspace],
    limits: &[CrateLimit],
) -> Vec<String> {
    let short = |s: FlowSide| js::utf16_slice(&f.revision(s), 0, Some(9));
    let at = |anchor: Option<&RustAnchor>, side: FlowSide| {
        anchor.map(|a| format!("{}:{}@{}", a.file, a.line, side.as_str()))
    };
    let both = |base: Option<&RustAnchor>, head: Option<&RustAnchor>| {
        [at(base, FlowSide::Base), at(head, FlowSide::Head)]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let mut agent_text = vec![format!(
        "crates {}..{}: {} -> {} workspace edges, {} -> {} crates, {} -> {} modules, {} -> {} local uses",
        short(FlowSide::Base),
        short(FlowSide::Head),
        f.edges[0].len(),
        f.edges[1].len(),
        f.crates[0].len(),
        f.crates[1].len(),
        f.modules[0].len(),
        f.modules[1].len(),
        f.uses[0].len(),
        f.uses[1].len()
    )];
    agent_text.extend(
        missing
            .iter()
            .map(|m| format!("  No Cargo workspace captured at {}", m.revision)),
    );
    format_changes(f, both, &mut agent_text);
    agent_text.extend(maps(spec, "edges").map(|e| {
        format!(
            "  drawn {} -> {} [{}] {} parsed edge(s)",
            js_string(e.get("from")),
            js_string(e.get("to")),
            text_or(e, "marker", "unchanged"),
            keys_of(groups, e).len()
        )
    }));
    agent_text.extend(maps(spec, "modules").map(|m| {
        format!(
            "  drawn module {} [{}]",
            js_string(m.get("id")),
            text_or(m, "marker", "unchanged")
        )
    }));
    agent_text.extend(maps(spec, "uses").map(|u| {
        format!(
            "  drawn use {} -> {} [{}]",
            js_string(u.get("from")),
            js_string(u.get("to")),
            text_or(u, "marker", "unchanged")
        )
    }));
    agent_text.extend(limits.iter().map(|l| {
        let line = match l.limit.line {
            Some(n) if n != 0 => format!(":{n}"),
            _ => String::new(),
        };
        let sides: Vec<_> = l.sides.iter().map(|s| s.as_str()).collect();
        format!(
            "  limit {} {}{line} at {}: {}",
            l.limit.kind,
            l.limit.file,
            sides.join(" and "),
            l.limit.detail
        )
    }));

    agent_text
}
