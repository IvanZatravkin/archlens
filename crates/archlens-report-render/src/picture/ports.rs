use std::collections::{HashMap, HashSet};

use archlens_core::js::utf16_len;

use archlens_report_model::contract_proof::is_verified_proof;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::{js_length, js_string, not_a_function, unreadable};
use archlens_report_model::records::{
    ElementKind, PortDirection, PortModel, ReportElement, ReportPicture, ReportTypeModel,
    feedback_label, proof_display,
};

use super::geometry::{PictureFont, TextClass, picture_font};
use super::signatures::{cap_chars, collapse_space, compact_signature, truncate_type_to_width};
use super::wrap::{TextBlock, advance, advance_font, em};

pub(super) const BOX_W: f64 = 250.0;
pub(super) const PAD: f64 = 10.0;
pub(super) const LANE_PAD: f64 = 14.0;
pub(super) const LABEL_W: f64 = 140.0;
pub(super) const NODE_GAP: f64 = 30.0;
pub(super) const PORT_GAP: f64 = 46.0;
pub(super) const MAX_RATIO: f64 = 2.0;
pub(super) const PORT_ROW_H: f64 = 22.0;
pub(super) const PORT_ROW_LINE_STEP: f64 = 18.0;
pub(super) const PORT_ROW_GAP: f64 = 4.0;
pub(super) const PORT_TOP_PAD: f64 = 8.0;
pub(super) const PORT_ITEM_GAP: f64 = 6.0;
pub(super) const PORT_NAME_FONT: PictureFont = PictureFont {
    size: 12,
    weight: 600,
    mono: false,
};

pub(super) fn badge_width(marker: &str) -> f64 {
    advance(TextClass::Badge, marker) + 14.0
}

pub(super) fn has_explicit_ports(e: &ReportElement) -> bool {
    !e.inputs.is_empty() || !e.outputs.is_empty()
}

pub(super) fn zoom_reserve_width(e: &ReportElement) -> f64 {
    if e.zoom.as_deref().is_some_and(|zoom| !zoom.is_empty()) {
        advance(TextClass::Badge, "zoom ↗") + 12.0
    } else {
        0.0
    }
}

#[derive(Clone)]
pub(super) struct PortChip {
    pub(super) text: String,
    pub(super) w: f64,
}

pub(super) struct PlannedPortRow {
    pub(super) type_label: Option<String>,
    pub(super) two_line: bool,
    pub(super) row_h: f64,
    pub(super) required_w: f64,
    pub(super) inline_chip: Option<PortChip>,
    pub(super) feedback_chips: Vec<PortChip>,
}

pub(super) type TypeDefs<'a> = HashMap<&'a str, &'a ReportTypeModel>;

/// A port value the layout draws as text; only a truthy one is drawn.
pub(super) fn shown(value: &Option<Raw>) -> Option<String> {
    let value = value.as_ref().filter(|value| value.truthy())?;
    Some(js_string(Some(value)))
}

/// The width of a drawn port tag. TypeScript measures a list item by item, each item as one unit.
pub(super) fn tag_advance(tag: &Raw) -> f64 {
    let font = picture_font(TextClass::Badge);
    let Raw::List(list) = tag else {
        return advance_font(font, &js_string(Some(tag)));
    };
    let ems = list.items.iter().fold(0.0, |n, item| {
        n + em(js_string(Some(item)).chars(), font.weight >= 600)
    });
    (ems * f64::from(font.size)).ceil()
}

/// `p.displayType ?? p.typeRef`.
pub(super) fn port_type(p: &PortModel) -> Option<&Raw> {
    let display = p.display_type.as_ref();
    display
        .filter(|value| **value != Raw::Null)
        .or(p.type_ref.as_ref())
}

/// The errors TypeScript throws while it lays a picture out, in the order it meets them: the port
/// rows are measured first, an arrow must end on boxes, and the mapped types are read as strings.
pub(super) fn check_layout_values(
    picture: &ReportPicture,
    types: &TypeDefs<'_>,
    target_box_w: f64,
) -> Result<(), ReportFileError> {
    let ports = picture
        .elements
        .iter()
        .filter(|e| e.kind == ElementKind::Box)
        .flat_map(|e| e.inputs.iter().chain(&e.outputs));
    for p in ports {
        let source_tag = p.source_tag.as_ref().filter(|_| p.feedback.is_empty());
        let not_text = [source_tag, p.to_tag.as_ref()]
            .into_iter()
            .flatten()
            .any(|tag| tag.truthy() && matches!(tag, Raw::Bool(_) | Raw::Num(_) | Raw::Map(_)));
        if not_text {
            return Err(ReportFileError("value is not iterable".into()));
        }
        if let Some(value) = port_type(p).filter(|value| value.truthy())
            && value.as_str().is_none()
        {
            return Err(not_a_function(Some(value), "raw", "replace"));
        }
        type_label(p, types, target_box_w)?;
    }
    let boxes: HashSet<&str> = picture
        .elements
        .iter()
        .filter(|e| e.kind == ElementKind::Box)
        .map(|e| e.id.as_str())
        .collect();
    let on_a_box = |end: &Option<String>| end.as_deref().is_some_and(|id| boxes.contains(id));
    let bundle_ends = picture.bundles.iter().flat_map(|b| [&b.from, &b.to]);
    if !bundle_ends.into_iter().all(on_a_box) {
        return Err(unreadable(None, "lane"));
    }
    let arrows = || {
        picture
            .elements
            .iter()
            .filter(|e| e.kind == ElementKind::Arrow && e.backward != Some(true))
    };
    if !arrows().flat_map(|a| [&a.from, &a.to]).all(on_a_box) {
        return Err(unreadable(None, "lane"));
    }
    for arrow in arrows() {
        let check = arrow
            .arrow_proof
            .as_ref()
            .and_then(|p| p.type_check.as_ref());
        let sides = check.map(|check| [&check.out_type, &check.in_type]);
        if let Some([Some(out), Some(into)]) = sides.map(|sides| sides.map(Option::as_ref))
            && out.truthy()
            && into.truthy()
            && let Some(value) = [out, into].into_iter().find(|v| v.as_str().is_none())
        {
            return Err(not_a_function(Some(value), "raw", "trim"));
        }
    }
    Ok(())
}

/// The type a port row draws, `None` when it draws none. A named type's label that is not text
/// throws when TypeScript picks it, which is by its `length`.
pub(super) fn type_label(
    p: &PortModel,
    types: &TypeDefs<'_>,
    target_box_w: f64,
) -> Result<Option<String>, ReportFileError> {
    let clean = port_type(p)
        .and_then(Raw::as_str)
        .map_or_else(String::new, collapse_space);
    if clean.is_empty() {
        return Ok(None);
    }
    let max_px = (target_box_w - 2.0 * (PAD + 4.0)).max(80.0);
    let size = f64::from(picture_font(TextClass::Ref).size);
    let max_chars = (max_px / (0.61 * size)).floor().max(24.0) as usize;
    let compacted = compact_signature(&clean, max_chars);
    let named = shown(&p.type_ref)
        .and_then(|id| types.get(id.as_str()))
        .map(|td| &td.label)
        .filter(|label| {
            label.truthy()
                && label.as_str() != Some(p.name.as_str())
                && (utf16_len(&clean) > 20 || compacted != clean)
        });
    let named = match named {
        Some(label) if js_length(Some(label))?.is_some_and(|n| n < utf16_len(&clean) as f64) => {
            let text = label.as_str();
            Some(text.ok_or_else(|| not_a_function(Some(label), "td.label", "replace"))?)
        }
        _ => None,
    };
    let label = match named {
        Some(label) => cap_chars(&collapse_space(label), max_chars),
        None => compacted,
    };
    Ok(Some(truncate_type_to_width(&label, max_px)))
}

pub(super) fn plan_port_row(
    p: &PortModel,
    types: &TypeDefs<'_>,
    target_box_w: f64,
) -> PlannedPortRow {
    let chip = |text: String| {
        let w = advance(TextClass::Badge, &text) + 10.0;
        PortChip { text, w }
    };
    let feedback_chips: Vec<PortChip> = p
        .feedback
        .iter()
        .map(|entry| chip(feedback_label(std::slice::from_ref(entry))))
        .collect();
    let inline_chip = p
        .source_tag
        .as_ref()
        .filter(|tag| tag.truthy() && feedback_chips.is_empty())
        .map(|tag| PortChip {
            text: js_string(Some(tag)),
            w: tag_advance(tag) + 10.0,
        });
    let pad_w = 2.0 * (PAD + 4.0);
    let name_w = advance_font(PORT_NAME_FONT, &p.name) + PORT_ITEM_GAP;
    let to_tag_w = p
        .to_tag
        .as_ref()
        .filter(|tag| tag.truthy())
        .map_or(0.0, |tag| tag_advance(tag) + PORT_ITEM_GAP);
    let proof_w = if is_verified_proof(p.proof) {
        0.0
    } else {
        advance(TextClass::Badge, proof_display(p.proof).short_tag) + 10.0
    };
    let fixed_w = pad_w
        + name_w
        + to_tag_w
        + proof_w
        + inline_chip.as_ref().map_or(0.0, |c| c.w + PORT_ITEM_GAP);
    let chip_line_w = pad_w + feedback_chips.iter().fold(0.0, |max, c| c.w.max(max));
    let row_h = PORT_ROW_H + feedback_chips.len() as f64 * PORT_ROW_LINE_STEP;
    let mut plan = PlannedPortRow {
        type_label: None,
        two_line: false,
        row_h,
        required_w: fixed_w.max(chip_line_w),
        inline_chip,
        feedback_chips,
    };
    // `check_layout_values` has already returned the errors of this call.
    let Some(label) = type_label(p, types, target_box_w).ok().flatten() else {
        return plan;
    };
    let type_w = advance(TextClass::Ref, &label);
    let single_w = fixed_w + type_w + PORT_ITEM_GAP;
    plan.type_label = Some(label);
    if single_w <= target_box_w {
        plan.required_w = single_w.max(chip_line_w);
    } else {
        let second_w = PAD + 4.0 + type_w + PAD + 4.0;
        plan.two_line = true;
        plan.row_h += PORT_ROW_LINE_STEP;
        plan.required_w = fixed_w.max(second_w).max(chip_line_w);
    }
    plan
}

pub(super) fn ports(e: &ReportElement) -> impl Iterator<Item = &PortModel> {
    e.inputs.iter().chain(&e.outputs)
}

pub(super) fn box_min_width(e: &ReportElement, types: &TypeDefs<'_>, target_box_w: f64) -> f64 {
    ports(e).fold(BOX_W, |w, p| {
        w.max(plan_port_row(p, types, target_box_w).required_w)
    })
}

pub(super) fn box_text(e: &ReportElement, box_w: f64) -> Vec<TextBlock> {
    let title_w = box_w - 2.0 * PAD - zoom_reserve_width(e);
    let body_w = box_w - 2.0 * PAD;
    let mut blocks = vec![(TextClass::Title, e.title.clone(), title_w.max(80.0))];
    if let Some(sub) = e.sub.as_deref().filter(|sub| !sub.is_empty()) {
        blocks.push((TextClass::Sub, sub.to_string(), body_w));
    }
    if !e.refs.is_empty() {
        blocks.push((TextClass::Ref, e.refs.join(" · "), body_w));
    }
    blocks
}

pub(super) fn port_block_height(e: &ReportElement, types: &TypeDefs<'_>, target_box_w: f64) -> f64 {
    let count = e.inputs.len() + e.outputs.len();
    if count == 0 {
        return 0.0;
    }
    let rows = ports(e).fold(0.0, |sum, p| {
        sum + plan_port_row(p, types, target_box_w).row_h
    });
    PORT_TOP_PAD + rows + (count - 1) as f64 * PORT_ROW_GAP
}

pub(super) fn find_box_port<'a>(
    e: &'a ReportElement,
    direction: PortDirection,
    port_id: &Option<String>,
) -> Option<&'a PortModel> {
    let id = port_id.as_deref().filter(|id| !id.is_empty())?;
    let list = match direction {
        PortDirection::Input => &e.inputs,
        PortDirection::Output => &e.outputs,
    };
    list.iter().find(|p| p.id == id)
}
