//! Port of `src/report/frame-picture.ts`; ELK lays out the rows and Rust draws their SVG.

mod edges;
mod rows;

use archlens_core::js::number_to_string as num;
use indexmap::IndexMap;
use serde_json::Value;

use crate::contract_svg::{SvgRect, render_badge_pill_svg};
use crate::elk::ElkLayout;
use crate::picture::{TextClass, advance};
use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::{js_string, js_string_or_empty};
use archlens_report_model::sections::{FrameAccessModel, FrameStepModel, ReportFrame};

const BADGE_H: f64 = 18.0;
const ROW_GAP: f64 = 28.0;

/// `value ? ` ${value}` : ''` and its kin print only a truthy value.
fn printed(value: &Option<Raw>) -> Option<String> {
    value
        .as_ref()
        .filter(|value| value.truthy())
        .map(|value| js_string(Some(value)))
}

struct NodeMeta<'a> {
    id: String,
    step: bool,
    title_lines: Vec<String>,
    sub_lines: Vec<String>,
    badge: Option<(String, &'static str)>,
    panel_id: &'a str,
    hazard: bool,
    seeded: bool,
    aria: String,
}

struct EdgeMeta<'a> {
    id: String,
    kind: edges::EdgeKind,
    access: &'a FrameAccessModel,
    step_title: String,
}

/// The nodes and edges of one row of steps. A resource that several rows use is drawn in each.
#[derive(Default)]
struct RowGeometry<'a> {
    meta: Vec<NodeMeta<'a>>,
    children: Vec<Value>,
    edge_meta: Vec<EdgeMeta<'a>>,
    edges: Vec<Value>,
}

struct LaidRow<'a> {
    laid: Value,
    geometry: RowGeometry<'a>,
    steps: &'a [FrameStepModel],
}

fn number(layout: &Value, key: &str) -> f64 {
    layout[key].as_f64().expect("ELK number")
}

fn render_node(m: &NodeMeta<'_>, b: SvgRect) -> String {
    let cx = b.x + b.w / 2.0;
    let lines = |cls: &str, lines: &[String], base: f64, step: f64| -> String {
        lines
            .iter()
            .enumerate()
            .map(|(i, line)| {
                format!(
                    r#"<text class="{cls}" x="{}" y="{}" text-anchor="middle">{}</text>"#,
                    num(cx),
                    num(base + i as f64 * step),
                    esc(line)
                )
            })
            .collect()
    };
    let title = lines("t-title", &m.title_lines, b.y + 20.0, 18.0);
    let sub_base = b.y + 20.0 + m.title_lines.len() as f64 * 18.0;
    let sub = lines("t-sub", &m.sub_lines, sub_base, 15.0);
    let (cls, rx, badge) = if m.step {
        let badge = m.badge.as_ref().map_or_else(String::new, |(text, cls)| {
            let w = (b.w - 12.0).min(advance(TextClass::Badge, text) + 14.0);
            let rect = SvgRect {
                x: cx - w / 2.0,
                y: b.y + b.h - BADGE_H - 7.0,
                w,
                h: BADGE_H,
            };
            render_badge_pill_svg(rect, text, Some(cls))
        });
        let cls = if m.hazard {
            "fstep fault proof-fault"
        } else {
            "fstep"
        };
        (cls.to_string(), 6, badge)
    } else {
        let cls: Vec<&str> = [
            "fres",
            if m.seeded { "seeded" } else { "" },
            if m.hazard { "fault proof-fault" } else { "" },
        ]
        .into_iter()
        .filter(|c| !c.is_empty())
        .collect();
        (cls.join(" "), 14, String::new())
    };
    format!(
        r#"<g class="{cls}" data-open="{}" tabindex="0" role="button" aria-label="{}"><rect class="frame" x="{}" y="{}" width="{}" height="{}" rx="{rx}"/>{title}{sub}{badge}</g>"#,
        esc(m.panel_id),
        esc(&m.aria),
        num(b.x),
        num(b.y),
        num(b.w),
        num(b.h),
    )
}

fn render_row(row: &LaidRow<'_>, y: f64) -> String {
    let laid_edges: IndexMap<&str, &Value> = row.laid["edges"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|edge| (edge["id"].as_str().expect("validated edge id"), edge))
        .collect();
    let mut order: Vec<usize> = (0..row.geometry.edge_meta.len()).collect();
    order.sort_by_key(|&i| row.geometry.edge_meta[i].access.hazard == Some(true));
    let edges: String = order
        .into_iter()
        .map(|i| {
            let meta = &row.geometry.edge_meta[i];
            edges::render_edge(meta, laid_edges[meta.id.as_str()])
        })
        .collect();
    let meta_by_id: IndexMap<&str, &NodeMeta<'_>> = row
        .geometry
        .meta
        .iter()
        .map(|meta| (meta.id.as_str(), meta))
        .collect();
    let nodes: String = row.laid["children"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|child| {
            let meta = meta_by_id[child["id"].as_str().expect("validated child id")];
            render_node(
                meta,
                SvgRect {
                    x: number(child, "x"),
                    y: number(child, "y"),
                    w: number(child, "width"),
                    h: number(child, "height"),
                },
            )
        })
        .collect();
    format!(
        r#"<g class="frame-row" transform="translate(0,{})">{edges}{nodes}</g>"#,
        num(y)
    )
}

const DEFS: &str = concat!(
    r#"<marker id="frame-tip-write" class="f-write" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip" d="M0,0L10,5L0,10z"/></marker>"#,
    r#"<marker id="frame-tip-read" class="f-read" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip-open" d="M1,1L9,5L1,9"/></marker>"#,
    r#"<marker id="frame-tip-upload" class="f-upload" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip" d="M0,5L5,1L10,5L5,9z"/></marker>"#,
    r#"<marker id="frame-tip-fault" class="f-fault proof-fault" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip" d="M0,0L10,5L0,10z"/></marker>"#,
);

/// Lays an ordered `frame:` graph out as left-to-right rows of steps; returns inline SVG.
pub(crate) fn frame_svg(
    frame: &ReportFrame,
    elk: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    let picture = js_string_or_empty(Some(&frame.title));
    let rows = rows::layout_rows(elk, &picture, frame, &frame.steps)?;
    let rows = rows::wrap_rows(elk, &picture, frame, rows)?;
    let mut y = 0.0;
    let body: String = rows
        .iter()
        .map(|row| {
            let svg = render_row(row, y);
            y += number(&row.laid, "height") + ROW_GAP;
            svg
        })
        .collect();
    let (width, height) = rows::measure(&rows);
    let (width, height) = (num(width), num(height));
    Ok(format!(
        r#"<svg class="frame-pic" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="group" aria-label="{}"><defs>{DEFS}</defs>{body}</svg>"#,
        esc(&picture),
    ))
}

#[cfg(test)]
mod tests;
