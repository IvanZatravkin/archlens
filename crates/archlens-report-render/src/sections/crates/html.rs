use super::picture::{
    layout_input as crate_layout_input, svg_from_layout as crate_svg_from_layout,
};
use crate::elk::ElkLayout;
use crate::html_values::or_empty;
use archlens_core::js::utf16_slice;
use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::truthy;
use archlens_report_model::sections::{CrateLimit, ReportCrates};

const CRATE_LEGEND_EDGES: [(&str, &str); 7] = [
    ("added", "added"),
    ("removed", "removed"),
    ("modified", "optional or features changed"),
    ("unchanged", "unchanged"),
    ("unchanged dev", "dev-dependency (tests only)"),
    ("unchanged build", "build-dependency"),
    ("unchanged optional", "optional, behind a feature"),
];

fn crate_legend() -> String {
    let edges: String = CRATE_LEGEND_EDGES
        .iter()
        .map(|(cls, words)| {
            format!(
                r#"<span class="cedge {cls}"><svg width="34" height="10" aria-hidden="true"><path class="w" d="M2,5L32,5"/></svg>{words}</span>"#
            )
        })
        .collect();
    format!(
        r#"<div class="legend crate-legend">{edges}<span><svg width="34" height="10" aria-hidden="true"><path class="cuse-sw" d="M2,5L32,5"/></svg>Rust use edge</span><span>labels: platform table and features as written, never evaluated; click an edge or module for source</span></div>"#
    )
}

fn format_limit(limit: &CrateLimit) -> String {
    let sides: Vec<&str> = limit.sides.iter().map(|s| s.as_str()).collect();
    let line = or_empty(
        limit
            .limit
            .line
            .filter(|&line| line != 0)
            .map(|line| format!(":{line}")),
    );
    format!(
        r#"Limit at {}: {} in <span class="mono">{}{line}</span>: {}."#,
        sides.join(" and "),
        esc(&limit.limit.kind),
        esc(&limit.limit.file),
        esc(&limit.limit.detail)
    )
}

pub(in crate::sections) fn html(
    c: &ReportCrates,
    elk: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    let missing: String = c
        .missing
        .iter()
        .map(|m| {
            format!(
                r#"<p class="hint">No Cargo workspace captured at {} ({}).</p>"#,
                esc(&utf16_slice(&m.revision, 0, Some(9))),
                m.side.as_str()
            )
        })
        .collect();
    let aside = if c.aside.is_empty() {
        String::new()
    } else {
        let chips: String = c
            .aside
            .iter()
            .map(|g| {
                format!(
                    r#"<span class="chip"><b>{}</b>{}</span>"#,
                    esc(&g.label),
                    esc(&g.members.join(", "))
                )
            })
            .collect();
        format!(r#"<div class="chips"><span>Unchanged, no edge drawn:</span>{chips}</div>"#)
    };
    let is_cfg = |l: &&CrateLimit| l.limit.kind == "cfg-module";
    let cfg: Vec<&CrateLimit> = c.limits.iter().filter(is_cfg).collect();
    let folded = cfg.len() > 6;
    let mut notes: Vec<String> = Vec::new();
    notes.extend(c.paths.iter().map(|p| {
        format!(
            r#"{} <span class="hint">(checked at {}: {})</span>"#,
            esc(&p.caption),
            p.side.as_str(),
            esc(&p.hops.join(", "))
        )
    }));
    notes.extend(c.evidence.iter().map(|e| {
        let target = or_empty(
            truthy(&e.target)
                .map(|t| format!(r#" (resolved to <span class="mono">{}</span>)"#, esc(t))),
        );
        format!(
            r#"The {} → {} edge is used{target} by <code>{}</code> at <span class="mono">{}:{}</span> ({})."#,
            esc(&e.from),
            esc(&e.to),
            esc(&e.text),
            esc(&e.file),
            e.line,
            e.side.as_str()
        )
    }));
    if !c.undrawn_between.is_empty() {
        notes.push(format!(
            "Not drawn between drawn crates: {}.",
            esc(&c.undrawn_between.join(", "))
        ));
    }
    notes.push(format!(
        "{} parsed edges are not drawn; the check proves none of them changed.",
        c.undrawn_total
    ));
    notes.extend(
        c.limits
            .iter()
            .filter(|l| !(folded && is_cfg(l)))
            .map(format_limit),
    );
    if folded {
        let items: String = cfg
            .iter()
            .map(|l| format!("<li>{}</li>", format_limit(l)))
            .collect();
        notes.push(format!(
            "<details><summary>{} cfg-gated module declarations not evaluated (explicit limits)</summary><ul>{items}</ul></details>",
            cfg.len()
        ));
    }
    let notes: String = notes.iter().map(|n| format!("<li>{n}</li>")).collect();
    let full_label = format!("{}: every crate and edge", c.title);
    let full_graph = crate_layout_input(&c.full);
    let picture_graph = crate_layout_input(&c.picture);
    let full_layout = elk.layout(&full_label, &full_graph)?;
    let picture_layout = if full_graph == picture_graph {
        None
    } else {
        Some(elk.layout(&c.title, &picture_graph)?)
    };
    let full = crate_svg_from_layout(&c.full, &full_layout, &full_label, "cf");
    let picture = picture_layout.as_ref().map_or_else(
        || crate_svg_from_layout(&c.picture, &full_layout, &c.title, "cp"),
        |layout| crate_svg_from_layout(&c.picture, layout, &c.title, "cp"),
    );
    let caption = or_empty(
        c.caption
            .as_ref()
            .map(|text| format!(r#"<p class="lead">{}</p>"#, esc(text))),
    );
    Ok(format!(
        r#"<section class="picture crates"><h2>{}</h2>{caption}{missing}{}{}{aside}<ul class="crate-notes">{notes}</ul><details class="crates-full"><summary>Full crate graph: {} crates, {} edges</summary>{full}</details></section>"#,
        esc(&c.title),
        crate_legend(),
        picture,
        c.full.nodes.len(),
        c.full.edges.len()
    ))
}
