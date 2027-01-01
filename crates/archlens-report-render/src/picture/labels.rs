use archlens_core::js::js_trim;

use crate::picture_route::{LabelPill, LabelPlacement, line_hit_rect};
use archlens_report_model::records::{
    ArrowKind, PortDirection, ProofLevel, ReportElement, VISIBLE_WIRE_PROOF_TAGS, proof_display,
};

use super::geometry::{Point, ProofPill, Rect, TextClass, TextLine, WireGeometry, picture_font};
use super::ports::find_box_port;
use super::rows::{LabelBlock, label, mapping_blocks};
use super::sizing::{BundleGroup, Link, Sizing};
use super::wrap::{LINE, advance, wrap};

/// An arrow without an authored label carries a generated title; the wire's kind already says it.
pub(super) fn authored(a: &ReportElement) -> bool {
    let kind = a.arrow_kind.map_or("undefined", ArrowKind::as_str);
    let from = a.from.as_deref().unwrap_or("undefined");
    let to = a.to.as_deref().unwrap_or("undefined");
    a.title != format!("{kind}: {from} → {to}")
}

pub(super) fn channel_text(a: &ReportElement) -> Option<String> {
    match (
        a.channel_label.as_deref().filter(|label| !label.is_empty()),
        a.channel.as_deref().filter(|channel| !channel.is_empty()),
    ) {
        (Some(label), Some(channel)) if label != channel => Some(format!("{label} ({channel})")),
        _ => a.channel_label.clone().or_else(|| a.channel.clone()),
    }
}

pub(super) fn block_height(blocks: &[LabelBlock]) -> f64 {
    blocks.iter().fold(0.0, |h, block| {
        h + f64::from(picture_font(block.cls).size) * LINE
    })
}

/// Label lines bottom-aligned at `bottom`.
pub(super) fn lines_from_blocks(
    blocks: &[LabelBlock],
    x: f64,
    bottom: f64,
    center: bool,
) -> Vec<TextLine> {
    let mut y = bottom;
    let mut lines: Vec<TextLine> = blocks
        .iter()
        .rev()
        .map(|block| {
            let w = advance(block.cls, &block.text);
            let line = TextLine {
                text: block.text.clone(),
                cls: block.cls,
                x: if center { x - w / 2.0 } else { x },
                y,
                w,
                proof_for: block.proof_for.clone(),
            };
            y -= f64::from(picture_font(block.cls).size) * LINE;
            line
        })
        .collect();
    lines.reverse();
    lines
}

pub(super) fn visible_proof(a: &ReportElement) -> Option<ProofLevel> {
    a.arrow_proof
        .as_ref()
        .map(|p| p.proof)
        .filter(|p| VISIBLE_WIRE_PROOF_TAGS.contains(p))
}

pub(super) fn wire_proof_pill(
    a: &ReportElement,
    anchor_x: f64,
    lines: &[TextLine],
    bottom: f64,
    center: bool,
) -> Option<LabelPill> {
    let meta = proof_display(visible_proof(a)?);
    let w = advance(TextClass::Badge, meta.short_tag) + 10.0;
    let y = lines.first().map_or(bottom - 16.0, |top| {
        top.y - f64::from(picture_font(top.cls).size) - 19.0
    });
    let x = if center { anchor_x - w / 2.0 } else { anchor_x };
    Some(LabelPill {
        rect: Rect { x, y, w, h: 16.0 },
        text: meta.short_tag.to_string(),
        cls: meta.pill_class.to_string(),
    })
}

pub(super) fn font_size_of(cls: &str) -> f64 {
    let class = TextClass::ALL.into_iter().find(|c| c.as_str() == cls);
    f64::from(picture_font(class.expect("a label class")).size)
}

pub(super) fn hit_rect(line: &TextLine) -> Rect {
    line_hit_rect(line, f64::from(picture_font(line.cls).size))
}

pub(super) fn placement(lines: Vec<TextLine>, pill: Option<LabelPill>) -> LabelPlacement<TextLine> {
    LabelPlacement {
        lines,
        proof_pill: pill,
    }
}

pub(super) fn into_wire(
    a: &ReportElement,
    points: Vec<Point>,
    ports: [Point; 2],
    placed: LabelPlacement<TextLine>,
    badge: bool,
    ends: (Option<String>, Option<String>),
) -> WireGeometry {
    WireGeometry {
        element: a.clone(),
        points,
        ports,
        lines: placed.lines,
        badge,
        proof_pill: placed.proof_pill.map(|pill| ProofPill {
            rect: pill.rect,
            text: pill.text,
            cls: pill.cls,
        }),
        from_panel_id: ends.0,
        to_panel_id: ends.1,
    }
}

// ---- Layout ----

pub(super) fn show_badge(link: Link<'_>, sizing: &Sizing<'_>) -> bool {
    link.arrow.marker.is_some()
        && sizing.boxes[link.from].element.marker != link.arrow.marker
        && sizing.boxes[link.to].element.marker != link.arrow.marker
}

pub(super) fn label_blocks(link: Link<'_>, width: f64, sizing: &Sizing<'_>) -> Vec<LabelBlock> {
    let arrow = link.arrow;
    let title = if authored(arrow) {
        Some(arrow.title.clone())
    } else if arrow.arrow_kind == Some(ArrowKind::Channel) {
        channel_text(arrow)
    } else {
        None
    };
    let mut blocks = Vec::new();
    if let Some(marker) = arrow.marker
        && show_badge(link, sizing)
    {
        blocks.push(LabelBlock {
            cls: TextClass::Badge,
            text: marker.as_str().to_string(),
            proof_for: None,
        });
    }
    if let Some(title) = title.filter(|title| !title.is_empty()) {
        blocks.extend(wrap(&title, TextClass::Label, width).into_iter().map(label));
    }
    if let Some(convert) = arrow
        .convert
        .as_deref()
        .filter(|convert| !convert.is_empty())
    {
        let text = format!("convert: {convert}");
        blocks.extend(wrap(&text, TextClass::Label, width).into_iter().map(label));
    }
    blocks.extend(mapping_blocks(arrow, width));
    blocks
}

pub(super) fn bundle_blocks(
    bundle: &BundleGroup<'_>,
    width: f64,
    sizing: &Sizing<'_>,
) -> Vec<LabelBlock> {
    let from = sizing.boxes[bundle.from].element;
    let to = sizing.boxes[bundle.to].element;
    let port_name = |element: &ReportElement, direction: PortDirection, id: &Option<String>| {
        find_box_port(element, direction, id)
            .map(|port| port.name.clone())
            .or_else(|| id.clone())
    };
    let mut blocks: Vec<LabelBlock> = wrap(&bundle.summary.label, TextClass::Label, width)
        .into_iter()
        .map(label)
        .collect();
    for arrow in &bundle.arrows {
        let proof = arrow
            .arrow_proof
            .as_ref()
            .map_or(ProofLevel::Authored, |proof| proof.proof);
        if !VISIBLE_WIRE_PROOF_TAGS.contains(&proof) {
            continue;
        }
        let output = port_name(from, PortDirection::Output, &arrow.from_port);
        let input = port_name(to, PortDirection::Input, &arrow.to_port);
        let name = match (
            output.as_deref().filter(|name| !name.is_empty()),
            input.as_deref().filter(|name| !name.is_empty()),
        ) {
            (Some(out), Some(into)) if out != into => format!("{out} → {into}"),
            _ => output.clone().or(input.clone()).unwrap_or_else(|| {
                if authored(arrow) {
                    arrow.title.clone()
                } else {
                    arrow.id.clone()
                }
            }),
        };
        let status = format!("({})", proof_display(proof).short_tag);
        let name = match js_trim(&name) {
            "" => arrow.id.as_str(),
            trimmed => trimmed,
        };
        let mut lines = wrap(name, TextClass::Label, width);
        let last = lines.pop().unwrap_or_default();
        blocks.extend(lines.into_iter().map(label));
        let joined = format!("{last} {status}");
        let (first, second) = if advance(TextClass::Label, &joined) <= width {
            (None, joined)
        } else {
            (Some(last), status)
        };
        blocks.extend(first.map(label));
        blocks.push(LabelBlock {
            proof_for: Some(arrow.id.clone()),
            ..label(second)
        });
    }
    blocks
}
