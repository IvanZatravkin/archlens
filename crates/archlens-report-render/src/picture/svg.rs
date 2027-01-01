use archlens_core::js::number_to_string as num;
use archlens_drawing::escape_xml as esc;

use crate::contract_svg::{
    proof_wire_classes, render_badge_pill_svg, render_bundle_bracket_svg, render_port_row_svg,
};
use crate::picture_route::{PortFace, distinct, min_max};
use archlens_report_model::records::{ArrowKind, PictureLevel, ProofLevel};

use super::geometry::{BoxGeometry, PictureGeometry, Point, Rect, TextClass, TextLine};
// @topic svg-diagram-drawing
/// The SVG of one text line.
pub fn text(line: &TextLine, cls: Option<&str>) -> String {
    let extra = match cls {
        Some(cls) if !cls.is_empty() => format!(" {cls}"),
        _ => String::new(),
    };
    format!(
        r#"<text class="t-{}{extra}" x="{}" y="{}">{}</text>"#,
        line.cls.as_str(),
        num(line.x),
        num(line.y),
        esc(&line.text)
    )
}

fn path(points: &[Point]) -> String {
    let points: Vec<String> = points
        .iter()
        .map(|p| format!("{},{}", num(p.x), num(p.y)))
        .collect();
    format!("M{}", points.join("L"))
}

// @topic svg-diagram-drawing
/// `KINDS`.
pub fn kinds() -> &'static [ArrowKind] {
    ArrowKind::ALL
}

// @topic svg-diagram-drawing
/// `TIP_PATHS[kind]`.
pub fn tip_path(kind: ArrowKind) -> &'static str {
    match kind {
        ArrowKind::Call => "M0,0L10,5L0,10z",
        ArrowKind::Return => "M0,1L10,5L0,9L3,5z",
        ArrowKind::Message => "M0,0L10,5L0,10",
        ArrowKind::Transfer => "M0,5L5,0L10,5L5,10z",
        ArrowKind::Gpu => "M0,0L7,0L10,5L7,10L0,10z",
        ArrowKind::Render => "M0,0L5,5L0,10M5,0L10,5L5,10",
        ArrowKind::Channel => "M0,5A5,5 0 1 0 10,5A5,5 0 1 0 0,5z",
    }
}

// @topic svg-diagram-drawing
/// `KIND_WORDS[kind]`.
pub fn kind_words(kind: ArrowKind) -> &'static str {
    match kind {
        ArrowKind::Call => "call in one thread",
        ArrowKind::Return => "data return",
        ArrowKind::Message => "message (a copy)",
        ArrowKind::Transfer => "transfer (the sender loses it)",
        ArrowKind::Gpu => "GPU commands",
        ArrowKind::Render => "renders (JSX)",
        ArrowKind::Channel => "declared channel (pattern only, not proof)",
    }
}

fn rect(r: Rect) -> String {
    format!(
        r#"x="{}" y="{}" width="{}" height="{}""#,
        num(r.x),
        num(r.y),
        num(r.w),
        num(r.h)
    )
}

fn text_lines(lines: &[TextLine]) -> String {
    lines.iter().map(|line| text(line, None)).collect()
}

fn render_tips(id: &str, proofs: &[ProofLevel]) -> String {
    let mut variants = vec![("", "")];
    if proofs.contains(&ProofLevel::Fault) {
        variants.push(("-fault", " proof-fault"));
    }
    if proofs.contains(&ProofLevel::NotChecked) {
        variants.push(("-unchecked", " proof-unchecked"));
    }
    let mut tips = String::new();
    for (suffix, extra) in variants {
        for &kind in kinds() {
            let name = kind.as_str();
            tips.push_str(&format!(
                r#"<marker id="{id}-tip-{name}{suffix}" class="{name}{extra}" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto-start-reverse"><path class="tip" d="{}"/></marker>"#,
                tip_path(kind)
            ));
        }
    }
    tips
}

fn render_lanes(g: &PictureGeometry) -> String {
    g.lanes
        .iter()
        .map(|lane| {
            let head = format!(
                r#"<rect class="hd" {}/>{}"#,
                rect(lane.header),
                text_lines(&lane.lines)
            );
            let constraint = lane
                .top_wire_constraint
                .as_deref()
                .filter(|wire| !wire.is_empty())
                .map_or_else(String::new, |wire| {
                format!(r#" data-wire-constraint="{}""#, esc(wire))
            });
            let head = match lane
                .lane
                .panel_id
                .as_deref()
                .filter(|panel| !panel.is_empty())
            {
                Some(panel) => format!(
                    r#"<g class="lh" data-open="{}" tabindex="0" role="button" aria-label="{}: show the code that creates this lane">{head}</g>"#,
                    esc(panel),
                    esc(&lane.lane.label)
                ),
                None => format!(r#"<g class="lh">{head}</g>"#),
            };
            format!(
                r#"<rect class="lane"{constraint} {}/>{head}"#,
                rect(lane.frame)
            )
        })
        .collect()
}

fn marked(marker: Option<&str>) -> String {
    marker.map_or_else(String::new, |marker| format!("{marker}: "))
}

fn render_box(box_geometry: &BoxGeometry) -> String {
    let element = &box_geometry.element;
    let marker = element.marker.map(|marker| marker.as_str());
    let badge = box_geometry.badge.as_ref().map_or_else(String::new, |badge| {
        format!(
            r#"<rect class="pill-r {}" {} rx="8"/><text class="t-badge pill-t" x="{}" y="{}" text-anchor="middle">{}</text>"#,
            badge.text,
            rect(badge.rect),
            num(badge.rect.x + badge.rect.w / 2.0),
            num(badge.rect.y + 12.0),
            esc(&badge.text)
        )
    });
    let zoom = box_geometry.zoom_link.as_ref().map_or_else(String::new, |zoom| {
        format!(
            r##"<a class="zoom-link" href="#pic-{}"><text class="t-badge zoom-link-t" x="{}" y="{}" text-anchor="end">{}</text></a>"##,
            esc(&zoom.target_id),
            num(zoom.x),
            num(zoom.y),
            esc(&zoom.text)
        )
    });
    let ports: String = box_geometry
        .ports
        .iter()
        .flatten()
        .map(render_port_row_svg)
        .collect();
    format!(
        r#"<g class="bx {}" data-open="{}" tabindex="0" role="button" aria-label="{}"><rect class="frame" {} rx="6"/>{}{zoom}{ports}{badge}</g>"#,
        marker.unwrap_or(""),
        esc(&element.panel_id),
        esc(&format!("{}{}", marked(marker), element.title)),
        rect(box_geometry.frame),
        text_lines(&box_geometry.lines)
    )
}

fn render_boxes(g: &PictureGeometry) -> String {
    g.boxes.iter().map(render_box).collect()
}

fn render_wires(g: &PictureGeometry, id: &str) -> String {
    g.wires
        .iter()
        .map(|wire| {
            let element = &wire.element;
            let kind = element.arrow_kind.unwrap_or(ArrowKind::Call);
            let marker = element.marker.map(|marker| marker.as_str());
            let proof = element.arrow_proof.as_ref().map(|proof| proof.proof);
            let mut classes = vec!["wire".to_string(), kind.as_str().to_string()];
            classes.extend(proof.map(proof_wire_classes).unwrap_or_default());
            let suffix = match proof {
                Some(ProofLevel::Fault) => "-fault",
                Some(ProofLevel::NotChecked) => "-unchecked",
                _ => "",
            };
            let pill = wire.proof_pill.as_ref().map_or_else(String::new, |pill| {
                render_badge_pill_svg(pill.rect, &pill.text, Some(&pill.cls))
            });
            let mut ends = String::new();
            if let Some(from) = wire
                .from_panel_id
                .as_deref()
                .filter(|from| !from.is_empty())
            {
                ends.push_str(&format!(r#" data-from-port="{}""#, esc(from)));
            }
            if let Some(to) = wire
                .to_panel_id
                .as_deref()
                .filter(|to| !to.is_empty())
            {
                ends.push_str(&format!(r#" data-to-port="{}""#, esc(to)));
            }
            let labels: String = wire
                .lines
                .iter()
                .map(|line| text(line, marker.filter(|_| line.cls == TextClass::Badge)))
                .collect();
            let d = path(&wire.points);
            format!(
                r#"<g class="{}"{ends} data-open="{}" tabindex="0" role="button" aria-label="{}" data-wire-id="{}"><path class="w" d="{d}" marker-end="url(#{id}-tip-{}{suffix})"/><path class="hit" d="{d}"/>{pill}{labels}</g>"#,
                classes.join(" "),
                esc(&element.panel_id),
                esc(&format!(
                    "{}{}: {}",
                    marked(marker),
                    kind_words(kind),
                    element.title
                )),
                esc(&element.id),
                kind.as_str()
            )
        })
        .collect()
}

pub(super) fn cross_bundle_brackets(
    from: Rect,
    to: Rect,
    src_side: PortFace,
    dst_side: PortFace,
    src_pins: &[Point],
    dst_pins: &[Point],
) -> (Point, Point, bool, Vec<String>) {
    let rail = |frame: Rect, side: PortFace| match side {
        PortFace::East => frame.x + frame.w + 10.0,
        PortFace::West => frame.x - 10.0,
    };
    let (src_rail_x, dst_rail_x) = (rail(from, src_side), rail(to, dst_side));
    let src_ys: Vec<f64> = src_pins.iter().map(|p| p.y).collect();
    let dst_ys: Vec<f64> = dst_pins.iter().map(|p| p.y).collect();
    let (src_min, src_max) = min_max(&src_ys);
    let (dst_min, dst_max) = min_max(&dst_ys);
    let src_mid = Point {
        x: src_rail_x,
        y: (src_min + src_max) / 2.0,
    };
    let has_dst_rail = dst_max - dst_min > 0.5;
    let dst_end = if has_dst_rail {
        Point {
            x: dst_rail_x,
            y: (dst_min + dst_max) / 2.0,
        }
    } else {
        dst_pins[0]
    };
    let pin_x = |pins: &[Point], y: f64| pins.iter().find(|p| p.y == y).map_or(f64::NAN, |p| p.x);
    let seg = |x1: f64, y1: f64, x2: f64, y2: f64| {
        format!("M{},{}L{},{}", num(x1), num(y1), num(x2), num(y2))
    };
    let mut bracket_paths = Vec::new();
    for y in distinct(&src_ys) {
        bracket_paths.push(seg(pin_x(src_pins, y), y, src_rail_x, y));
    }
    if src_max - src_min > 0.5 {
        bracket_paths.push(seg(src_rail_x, src_min, src_rail_x, src_max));
    }
    if has_dst_rail {
        for y in distinct(&dst_ys) {
            bracket_paths.push(seg(dst_rail_x, y, pin_x(dst_pins, y), y));
        }
        bracket_paths.push(seg(dst_rail_x, dst_min, dst_rail_x, dst_max));
    }
    (src_mid, dst_end, has_dst_rail, bracket_paths)
}

// @topic svg-diagram-drawing
pub fn picture_svg(geometry: &PictureGeometry) -> String {
    let id = esc(&geometry.picture.id);
    let bundles = geometry.bundles.as_deref().unwrap_or(&[]);
    let proofs: Vec<ProofLevel> = geometry
        .wires
        .iter()
        .filter_map(|wire| wire.element.arrow_proof.as_ref().map(|proof| proof.proof))
        .chain(bundles.iter().map(|bundle| bundle.summary.proof))
        .collect();
    let tips = render_tips(&id, &proofs);
    let lanes = render_lanes(geometry);
    let wires = render_wires(geometry, &id);
    let bundles: String = bundles.iter().map(render_bundle_bracket_svg).collect();
    let boxes = render_boxes(geometry);
    let nav = match geometry
        .picture
        .overview
        .as_deref()
        .filter(|overview| !overview.is_empty())
    {
        Some(overview) if geometry.picture.level == Some(PictureLevel::Detail) => format!(
            r##"<p class="pic-nav"><a href="#pic-{0}">← Back to {0}</a></p>"##,
            esc(overview)
        ),
        _ => String::new(),
    };
    let empty: String = geometry
        .empty
        .iter()
        .map(|line| text(line, Some("empty")))
        .collect();
    let title = esc(&geometry.picture.title);
    let (width, height) = (num(geometry.width), num(geometry.height));
    format!(
        r#"<section class="picture" id="pic-{id}"><h2>{title}</h2>{nav}<svg class="pic" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="group" aria-label="{title}"><defs>{tips}</defs>{lanes}{wires}{bundles}{boxes}{empty}</svg></section>"#
    )
}
