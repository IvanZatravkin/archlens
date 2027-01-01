use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::{js_string_or_empty, strict_eq, truthy};
use archlens_report_model::model::{PortModel, ReportPanel, feedback_label, proof_display};

use crate::contract_svg::esc_svg;
use crate::html_values::{or_empty, set_text};
use archlens_drawing::escape_xml as esc;

use super::super::code::CodeCache;
use super::super::document::{authored, definition_list, row};
use super::{inline_code, needs_full_signature, port_type, type_def_block};

pub(in crate::html) fn port_panel<'a>(
    p: &'a ReportPanel,
    pt: &'a PortModel,
    code: &mut CodeCache<'a>,
) -> Result<String, ReportFileError> {
    let meta = proof_display(pt.proof);
    let rows = port_rows(p, pt)?;
    Ok(format!(
        r#"<section class="pn" id="p-{}" hidden><span class="pill {}">{}</span><h3>{}</h3>{}{}{}{}</section>"#,
        esc(&p.id),
        meta.pill_class,
        esc(meta.label),
        esc(&p.title),
        authored(&p.authored),
        definition_list(&rows),
        code.snippets(&p.code)?,
        code.explore_block(&p.explore)?
    ))
}

fn port_rows(p: &ReportPanel, pt: &PortModel) -> Result<Vec<(String, String)>, ReportFileError> {
    let meta = proof_display(pt.proof);
    let mut rows = vec![
        row("Direction", esc(pt.direction.as_str())),
        row("Name", inline_code(&pt.name)),
        row(
            "Proof",
            format!("{} ({})", esc(meta.label), esc(&pt.proof_detail)),
        ),
    ];
    if let Some(display) = set_text(&pt.display_type) {
        rows.push(row("Displayed type", inline_code(&display)));
    }
    if let Some(full) = port_type(pt).filter(|t| t.truthy())
        && needs_full_signature(full, pt.display_type.as_ref())?
    {
        let full = js_string_or_empty(Some(full));
        rows.push(row("Full signature", type_def_block(&full)));
    }
    match (&pt.authored_type, &pt.derived_type) {
        (Some(written), Some(derived)) if !strict_eq(Some(written), Some(derived)) => {
            rows.push(row(
                "Authored type",
                inline_code(&js_string_or_empty(Some(written))),
            ));
            rows.push(row(
                "Derived type",
                inline_code(&js_string_or_empty(Some(derived))),
            ));
        }
        _ => {
            if let Some(derived) = set_text(&pt.derived_type) {
                rows.push(row("Derived type", inline_code(&derived)));
            }
            if let Some(written) = set_text(&pt.authored_type) {
                rows.push(row("Authored type", inline_code(&written)));
            }
        }
    }
    if let Some(type_ref) = set_text(&pt.type_ref) {
        rows.push(row("Type ref", inline_code(&type_ref)));
    }
    if let Some(mode) = set_text(&pt.mode) {
        rows.push(row("Mode", esc(&mode)));
    }
    if let Some(slot) = set_text(&pt.slot) {
        rows.push(row(
            "Slot",
            format!(r#"<span class="mono">{}</span>"#, esc(&slot)),
        ));
    }
    for (label, value) in [
        ("Version", &pt.version),
        ("Source tag", &pt.source_tag),
        ("Target tag", &pt.to_tag),
        ("Message", &pt.message_id),
    ] {
        if let Some(value) = set_text(value) {
            rows.push(row(label, esc(&value)));
        }
    }
    if let Some(wiring) = pt.wiring {
        rows.push(row("Wiring", esc(wiring.as_str())));
    }
    if let Some(feedback) = port_feedback_row(p, pt) {
        rows.push(feedback);
    }
    rows.extend(port_definition_rows(pt));
    Ok(rows)
}

fn port_feedback_row(p: &ReportPanel, pt: &PortModel) -> Option<(String, String)> {
    if !p.feedback_items.is_empty() {
        let items: String = p
            .feedback_items
            .iter()
            .map(|item| {
                let meta = proof_display(item.proof);
                format!(
                    r##"<li><span class="pill {}">{}</span>{} <a href="#open={}">open arrow panel</a>{}</li>"##,
                    meta.pill_class,
                    esc(meta.short_tag),
                    esc(&item.label),
                    esc(&item.panel_id),
                    super::check_line(item.type_check.as_ref(), item.flow_check.as_ref())
                )
            })
            .collect();
        Some(row(
            "Feedback",
            format!(r#"<ul class="bundle-items">{items}</ul>"#),
        ))
    } else if !pt.feedback.is_empty() {
        Some(row("Feedback", esc(&feedback_label(&pt.feedback))))
    } else {
        None
    }
}

fn port_definition_rows(pt: &PortModel) -> Vec<(String, String)> {
    let mut rows = Vec::new();
    for def in &pt.resolved_definitions {
        let source = or_empty(truthy(&def.source).map(|s| format!(", {}", esc(s))));
        let link = or_empty(
            truthy(&def.panel_id)
                .map(|id| format!(r##" <a href="#open={}">open type panel</a>"##, esc(id))),
        );
        let definition = js_string_or_empty(Some(&def.definition));
        rows.push((
            format!(
                "{} ({}{source})",
                esc_svg(Some(&def.name)),
                esc_svg(Some(&def.kind))
            ),
            format!("{}{link}", type_def_block(&definition)),
        ));
        if let Some(written) = &def.authored_definition
            && written.truthy()
            && !strict_eq(Some(written), Some(&def.definition))
        {
            rows.push(row(
                "Authored definition",
                type_def_block(&js_string_or_empty(Some(written))),
            ));
        }
    }
    rows
}
