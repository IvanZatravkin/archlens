//! Port of `src/report/crate-picture.ts`. ELK supplies the boxes and routes; Rust draws the SVG.

use archlens_core::js::number_to_string as num;
use indexmap::IndexMap;

use crate::picture::{Point, Rect, TextClass, advance};
use archlens_drawing::escape_xml as esc;
use archlens_report_model::sections::{
    CrateEdge, CrateGraph, CrateMarker, CrateModuleNode, CrateNode, CrateUseEdge,
    EdgeDependencyKind, Optionality,
};

const BAND_TOP: f64 = 32.0;
const BAND_PAD: f64 = 14.0;
const MARKERS: [&str; 4] = ["unchanged", "added", "removed", "modified"];

mod labels;
mod layout;

use labels::text_width;
pub(crate) use layout::{layout_input, svg_from_layout};

enum Drawn<'a> {
    Dep(&'a CrateEdge),
    Use(&'a CrateUseEdge),
}

impl Drawn<'_> {
    fn id(&self) -> &str {
        match self {
            Drawn::Dep(e) => &e.id,
            Drawn::Use(u) => &u.id,
        }
    }

    fn label(&self) -> Option<&str> {
        match self {
            Drawn::Dep(e) => e.label.as_deref().filter(|label| !label.is_empty()),
            Drawn::Use(u) => u.label.as_deref().filter(|label| !label.is_empty()),
        }
    }

    fn marker(&self) -> CrateMarker {
        match self {
            Drawn::Dep(e) => e.marker,
            Drawn::Use(u) => u.marker,
        }
    }
}

struct RouteLabel {
    rect: Rect,
    text: String,
}

struct Route {
    points: Vec<Point>,
    labels: Vec<RouteLabel>,
}

/// Coordinates returned by ELK, associated with the authored graph order for drawing.
struct Placed<'a> {
    crates: Vec<Rect>,
    modules: IndexMap<&'a str, Rect>,
    drawn: Vec<Drawn<'a>>,
    routes: Vec<Route>,
    width: f64,
    height: f64,
}

fn render_crate(n: &CrateNode, b: Rect, compound: bool, heads: &mut Vec<String>) -> String {
    let cls = [
        "crate",
        if compound { "compound" } else { "" },
        if n.focus == Some(true) { "focus" } else { "" },
        if n.collapsed == Some(true) {
            "collapsed"
        } else {
            ""
        },
        n.marker.map_or("", |m| m.as_str()),
    ]
    .into_iter()
    .filter(|c| !c.is_empty())
    .collect::<Vec<_>>()
    .join(" ");
    let cx = b.x + b.w / 2.0;
    let sub = n.sub.as_deref().filter(|sub| !sub.is_empty());
    let title_y = if compound {
        20.0
    } else if sub.is_some() {
        19.0
    } else {
        21.0
    };
    let mut labels = format!(
        r#"<text x="{}" y="{}">{}</text>"#,
        num(cx),
        num(b.y + title_y),
        esc(&n.label)
    );
    if let Some(sub) = sub {
        labels.push_str(&format!(
            r#"<text class="csub" x="{}" y="{}">{}</text>"#,
            num(cx),
            num(b.y + if compound { 36.0 } else { 37.0 }),
            esc(sub)
        ));
    }
    if compound {
        let width = text_width(&n.label, sub) + 12.0;
        let height = if sub.is_some() { 34.0 } else { 18.0 };
        heads.push(format!(
            r#"<g class="crate-head" aria-hidden="true"><rect class="crate-head-bg" x="{}" y="{}" width="{}" height="{}" rx="3"/>{labels}</g>"#,
            num(cx - width / 2.0),
            num(b.y + 6.0),
            num(width),
            num(height),
        ));
    }
    let inner = format!(
        r#"<rect x="{}" y="{}" width="{}" height="{}" rx="6"/>{}"#,
        num(b.x),
        num(b.y),
        num(b.w),
        num(b.h),
        if compound { "" } else { labels.as_str() },
    );
    match n.panel_id.as_deref().filter(|panel| !panel.is_empty()) {
        Some(panel) => format!(
            r#"<g class="{cls}" data-open="{}" tabindex="0" role="button" aria-label="{}">{inner}</g>"#,
            esc(panel),
            esc(&format!("{}: open its Cargo.toml", n.label)),
        ),
        None => format!(r#"<g class="{cls}">{inner}</g>"#),
    }
}

fn render_module(m: &CrateModuleNode, b: Rect) -> String {
    let cls = [
        "cmod",
        if m.focus == Some(true) { "focus" } else { "" },
        m.marker.map_or("", |m| m.as_str()),
    ]
    .into_iter()
    .filter(|c| !c.is_empty())
    .collect::<Vec<_>>()
    .join(" ");
    let cx = b.x + b.w / 2.0;
    let sub = m.sub.as_deref().filter(|sub| !sub.is_empty());
    let mut inner = format!(
        r#"<rect x="{}" y="{}" width="{}" height="{}" rx="4"/><text x="{}" y="{}">{}</text>"#,
        num(b.x),
        num(b.y),
        num(b.w),
        num(b.h),
        num(cx),
        num(b.y + if sub.is_some() { 16.0 } else { 18.0 }),
        esc(&m.label),
    );
    if let Some(sub) = sub {
        inner.push_str(&format!(
            r#"<text class="csub" x="{}" y="{}">{}</text>"#,
            num(cx),
            num(b.y + 32.0),
            esc(sub)
        ));
    }
    format!(
        r#"<g class="{cls}" data-open="{}" tabindex="0" role="button" aria-label="{}">{inner}</g>"#,
        esc(&m.panel_id),
        esc(&format!("module {}: open its Rust declaration", m.label)),
    )
}

fn render_edge(d: &Drawn<'_>, route: &Route, prefix: &str) -> String {
    let path: Vec<String> = route
        .points
        .iter()
        .map(|p| format!("{},{}", num(p.x), num(p.y)))
        .collect();
    let path = format!("M{}", path.join("L"));
    let labels: String = route
        .labels
        .iter()
        .map(|label| {
            format!(
                r#"<rect class="clabel-bg" x="{}" y="{}" width="{}" height="{}" rx="3"/><text class="clabel" x="{}" y="{}">{}</text>"#,
                num(label.rect.x),
                num(label.rect.y),
                num(label.rect.w),
                num(label.rect.h),
                num(label.rect.x + label.rect.w / 2.0),
                num(label.rect.y + 12.0),
                esc(&label.text),
            )
        })
        .collect();
    let marker = d.marker().as_str();
    let (cls, panel, aria, tip) = match d {
        Drawn::Dep(e) => {
            let kind = if e.dependency_kind == EdgeDependencyKind::Normal {
                ""
            } else {
                e.dependency_kind.as_str()
            };
            let optional = match e.optional {
                Optionality::All(true) => "optional",
                Optionality::Mixed => "mixed",
                Optionality::All(false) => "",
            };
            let cls: Vec<&str> = ["cedge", marker, kind, optional]
                .into_iter()
                .filter(|c| !c.is_empty())
                .collect();
            let label = d.label().map_or_else(String::new, |l| format!(", {l}"));
            (
                cls.join(" "),
                &e.panel_id,
                format!(
                    "{marker}: {} → {}{label}: open its Cargo.toml line",
                    e.from, e.to
                ),
                "tip",
            )
        }
        Drawn::Use(u) => {
            let label = d.label().map_or_else(String::new, |l| format!(", {l}"));
            (
                format!("cuse {marker}"),
                &u.panel_id,
                format!(
                    "{marker} use: {} → {}{label}: open its Rust source line",
                    u.from, u.to
                ),
                "utip",
            )
        }
    };
    format!(
        r#"<g class="{cls}" data-open="{}" tabindex="0" role="button" aria-label="{}"><path class="hit" d="{path}"/><path class="w" d="{path}" marker-end="url(#{prefix}-{tip}-{marker})"/>{labels}</g>"#,
        esc(panel),
        esc(&aria),
    )
}

fn draw(g: &CrateGraph, placed: &Placed<'_>, label: &str, prefix: &str) -> String {
    let mut svg: Vec<String> = Vec::new();
    let mut band_heads: Vec<(f64, f64, &str)> = Vec::new();
    for band in &g.bands {
        let boxes = band.members.iter().filter_map(|id| {
            let i = g.nodes.iter().position(|n| n.id == *id)?;
            Some(placed.crates[i])
        });
        let Some((x0, y0, x1, y1)) = boxes
            .map(|b| (b.x, b.y, b.x + b.w, b.y + b.h))
            .reduce(|a, b| (a.0.min(b.0), a.1.min(b.1), a.2.max(b.2), a.3.max(b.3)))
        else {
            continue;
        };
        let (x0, y0) = (x0 - BAND_PAD, y0 - BAND_TOP);
        let (x1, y1) = (x1 + BAND_PAD, y1 + BAND_PAD);
        svg.push(format!(
            r#"<g class="cband"><rect x="{}" y="{}" width="{}" height="{}" rx="8"/></g>"#,
            num(x0),
            num(y0),
            num(x1 - x0),
            num(y1 - y0),
        ));
        band_heads.push((x0, y0, &band.label));
    }

    // Compound crate frames go behind the edges and the module boxes.
    let mut heads: Vec<String> = Vec::new();
    for (n, b) in g.nodes.iter().zip(&placed.crates) {
        if !n.modules.is_empty() {
            svg.push(render_crate(n, *b, true, &mut heads));
        }
    }

    // Faint edges first, so changed ones draw on top.
    let mut order: Vec<usize> = (0..placed.drawn.len()).collect();
    order.sort_by_key(|&i| placed.drawn[i].marker() != CrateMarker::Unchanged);
    for i in order {
        svg.push(render_edge(&placed.drawn[i], &placed.routes[i], prefix));
    }

    for (x0, y0, text) in band_heads {
        svg.push(format!(
            r#"<g class="cband-head"><rect class="cband-bg" x="{}" y="{}" width="{}" height="18" rx="3"/><text class="cband-lbl" x="{}" y="{}">{}</text></g>"#,
            num(x0 + 8.0),
            num(y0 + 7.0),
            num(advance(TextClass::Title, text) + 8.0),
            num(x0 + 12.0),
            num(y0 + 20.0),
            esc(text),
        ));
    }
    svg.append(&mut heads);

    for (n, b) in g.nodes.iter().zip(&placed.crates) {
        if n.modules.is_empty() {
            svg.push(render_crate(n, *b, false, &mut heads));
            continue;
        }
        for m in &n.modules {
            svg.push(render_module(m, placed.modules[m.id.as_str()]));
        }
    }

    let tips: String = MARKERS
        .iter()
        .map(|m| {
            format!(
                r#"<marker id="{prefix}-tip-{m}" class="{m}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="tip" d="M0,0L10,5L0,10z"/></marker>"#
            )
        })
        .collect();
    let use_tips: String = MARKERS
        .iter()
        .map(|m| {
            format!(
                r#"<marker id="{prefix}-utip-{m}" class="use-tip {m}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="tip" d="M0,1L9,5L0,9L2.5,5z"/></marker>"#
            )
        })
        .collect();
    let width = num(placed.width.ceil());
    let height = num(placed.height.ceil());
    format!(
        r#"<svg class="pic crates-pic" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="group" aria-label="{}"><defs>{tips}{use_tips}</defs>{}</svg>"#,
        esc(label),
        svg.concat(),
    )
}

#[cfg(test)]
mod tests;
