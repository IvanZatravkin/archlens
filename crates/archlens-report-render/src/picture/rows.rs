use std::sync::LazyLock;

use archlens_core::js::js_trim;

use crate::contract_svg::{PortPill, PortRowGeometry, PortRowText, PortTextClass, SourceTag};
use archlens_report_model::contract_proof::is_verified_proof;
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{PortDirection, PortModel, ReportElement, proof_display};

use super::geometry::{Point, Rect, TextClass};
use super::ports::{
    PAD, PORT_ITEM_GAP, PORT_NAME_FONT, PORT_ROW_GAP, PORT_ROW_H, PORT_ROW_LINE_STEP, PortChip,
    TypeDefs, plan_port_row, ports, shown, tag_advance,
};
use super::signatures::{SPACE, cap_chars, compact_signature, find_matching_paren};
use super::wrap::{advance, advance_font};

pub(super) struct LabelBlock {
    pub(super) cls: TextClass,
    pub(super) text: String,
    pub(super) proof_for: Option<String>,
}

pub(super) fn label(text: String) -> LabelBlock {
    LabelBlock {
        cls: TextClass::Label,
        text,
        proof_for: None,
    }
}

fn build_port_row(
    element: &ReportElement,
    p: &PortModel,
    frame: Rect,
    row_y: f64,
    types: &TypeDefs<'_>,
    target_box_w: f64,
) -> (PortRowGeometry, f64) {
    let plan = plan_port_row(p, types, target_box_w);
    let base_y = row_y + 15.0;
    let pin = Point {
        x: match p.direction {
            PortDirection::Input => frame.x,
            PortDirection::Output => frame.x + frame.w,
        },
        y: row_y + PORT_ROW_H / 2.0,
    };
    let mut cur_x = frame.x + PAD + 4.0;
    let feedback_y = row_y
        + PORT_ROW_H
        + if plan.two_line {
            PORT_ROW_LINE_STEP
        } else {
            0.0
        }
        + 2.0;
    let tag = |chip: &PortChip, x: f64, y: f64| SourceTag {
        rect: Rect {
            x,
            y,
            w: chip.w,
            h: 16.0,
        },
        text: chip.text.clone(),
    };
    let source_tags: Vec<SourceTag> = match &plan.inline_chip {
        Some(chip) => vec![tag(chip, cur_x, row_y + 3.0)],
        None => plan
            .feedback_chips
            .iter()
            .enumerate()
            .map(|(i, chip)| tag(chip, cur_x, feedback_y + i as f64 * PORT_ROW_LINE_STEP))
            .collect(),
    };
    if let Some(chip) = &plan.inline_chip {
        cur_x += chip.w + PORT_ITEM_GAP;
    }

    let name_w = advance_font(PORT_NAME_FONT, &p.name);
    let line = |text: &str, cls, x, y, w| PortRowText {
        text: text.to_string(),
        cls,
        x,
        y,
        w,
        panel_id: None,
    };
    let name_text = line(&p.name, PortTextClass::PortName, cur_x, base_y, name_w);
    cur_x += name_w + PORT_ITEM_GAP;

    let type_text = plan
        .type_label
        .as_deref()
        .filter(|l| !l.is_empty())
        .map(|label| {
            let w = advance(TextClass::Ref, label);
            let panel_id = shown(&p.type_ref).map(|id| {
                types
                    .get(id.as_str())
                    .map_or_else(|| format!("type-{id}"), |td| td.panel_id.clone())
            });
            let mut text = if plan.two_line {
                line(
                    label,
                    PortTextClass::PortType,
                    frame.x + PAD + 4.0,
                    base_y + PORT_ROW_LINE_STEP,
                    w,
                )
            } else {
                line(label, PortTextClass::PortType, cur_x, base_y, w)
            };
            text.panel_id = panel_id.filter(|id| !id.is_empty());
            if !plan.two_line {
                cur_x += w + PORT_ITEM_GAP;
            }
            text
        });
    let to_tag_text = p.to_tag.as_ref().filter(|tag| tag.truthy()).map(|tag| {
        let w = tag_advance(tag);
        let text = js_string(Some(tag));
        line(&text, PortTextClass::PortTag, cur_x, base_y, w)
    });

    let meta = proof_display(p.proof);
    let pill_w = advance(TextClass::Badge, meta.short_tag) + 10.0;
    let geometry = PortRowGeometry {
        port: p.clone(),
        box_id: element.id.clone(),
        row_rect: Rect {
            x: frame.x + PAD,
            y: row_y,
            w: frame.w - 2.0 * PAD,
            h: plan.row_h,
        },
        pin,
        two_line: plan.two_line.then_some(true),
        source_tag_rects: (!source_tags.is_empty()).then_some(source_tags),
        name_text,
        type_text,
        to_tag_text,
        proof_pill: (!is_verified_proof(p.proof)).then(|| PortPill {
            rect: Rect {
                x: frame.x + frame.w - PAD - 4.0 - pill_w,
                y: row_y + 3.0,
                w: pill_w,
                h: 16.0,
            },
            text: meta.short_tag.to_string(),
            cls: meta.pill_class.to_string(),
        }),
    };
    (geometry, plan.row_h)
}

pub(super) fn build_port_rows(
    element: &ReportElement,
    frame: Rect,
    start_y: f64,
    types: &TypeDefs<'_>,
    target_box_w: f64,
) -> Vec<PortRowGeometry> {
    let mut row_top = start_y;
    ports(element)
        .map(|p| {
            let (geometry, row_h) = build_port_row(element, p, frame, row_top, types, target_box_w);
            row_top += row_h + PORT_ROW_GAP;
            geometry
        })
        .collect()
}

// ---- Wire labels ----

/// Formats one side of a wire `out → in` label, within `max_chars` and free of ambiguous chained
/// arrows.
pub(super) fn format_mapping_side(raw: &str, max_chars: usize) -> String {
    static NAME_PREFIX: LazyLock<fancy_regex::Regex> = LazyLock::new(|| {
        let pattern = r"^[A-Za-z_$][A-Za-z0-9_$.:]*\s*/\s*(?=[(@{\[]|(?:pub|async|fn|function|impl)(?![A-Za-z0-9_])|[^\n\r\x{2028}\x{2029}]*(?:->|→))"
            .replace(r"\s", &format!("[{SPACE}]"));
        fancy_regex::Regex::new(&pattern).expect("a valid pattern")
    });
    let stripped = NAME_PREFIX.replace(js_trim(raw), "");
    let compacted = cap_chars(&compact_signature(&stripped, max_chars), max_chars);
    let has_arrow = |text: &str| text.contains('→') || text.contains("->");
    if !has_arrow(&compacted) {
        return compacted;
    }
    let inner = cap_chars(&compact_signature(&stripped, max_chars - 2), max_chars - 2);
    if !has_arrow(&inner) {
        return inner;
    }
    let chars: Vec<char> = inner.chars().collect();
    if inner.starts_with('(') && find_matching_paren(&chars, 0) == Some(chars.len() - 1) {
        return inner;
    }
    format!("({inner})")
}

/// The wire's type mapping, `out → in`, each side compacted to 22 characters; two lines when one
/// would not fit.
pub(super) fn mapping_blocks(a: &ReportElement, width: f64) -> Vec<LabelBlock> {
    let Some(proof) = &a.arrow_proof else {
        return Vec::new();
    };
    let Some(check) = &proof.type_check else {
        return Vec::new();
    };
    // `check_layout_values` refused a truthy type that is not text.
    let (Some(out), Some(into)) = (shown(&check.out_type), shown(&check.in_type)) else {
        return Vec::new();
    };
    let resource = proof
        .flow_check
        .as_ref()
        .and_then(|flow| shown(&flow.resource));
    let mut out = format_mapping_side(&out, 22);
    if let Some(resource) = resource {
        out = format!("{out} ({resource})");
    }
    let into = format_mapping_side(&into, 22);
    let whole = format!("{out} → {into}");
    if advance(TextClass::Label, &whole) <= width {
        return vec![label(whole)];
    }
    vec![label(out), label(format!("→ {into}"))]
}
