use archlens_core::js::utf16_len;
use archlens_report_model::contract_proof::worst_proof;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::{
    js_length, js_string_or_empty, not_a_function, strict_eq, truthy,
};
use archlens_report_model::model::*;

use crate::contract_svg::esc_svg;
use crate::highlight::HighlightError;
use crate::html_values::{or_empty, set_text};
use archlens_drawing::escape_xml as esc;

use super::code::CodeCache;
use super::document::{authored, definition_list, row};

mod ports;

pub(super) use ports::port_panel;

/// `a ?? b ?? …`: the first value that is neither absent nor null, else the last one.
fn coalesce<'r>(values: &[Option<&'r Raw>]) -> Option<&'r Raw> {
    values
        .iter()
        .copied()
        .find(|v| !matches!(v, None | Some(Raw::Null)))
        .unwrap_or_else(|| values.last().copied().flatten())
}

/// `value ?? '?'` inside a template literal.
fn or_question(value: Option<&Raw>) -> String {
    match value {
        None | Some(Raw::Null) => "?".to_string(),
        value => js_string_or_empty(value),
    }
}

/// Whether a port's signature needs its own block: long, multi-line or not the displayed one.
fn needs_full_signature(full: &Raw, display: Option<&Raw>) -> Result<bool, ReportFileError> {
    if js_length(Some(full))?.is_some_and(|length| length > 44.0) {
        return Ok(true);
    }
    let multiline = match full {
        Raw::Str(text) => text.contains('\n'),
        Raw::List(list) => list.items.iter().any(|item| item.as_str() == Some("\n")),
        _ => return Err(not_a_function(Some(full), "fullSig", "includes")),
    };
    Ok(multiline || !strict_eq(Some(full), display))
}

fn format_wire_checks(
    type_check: Option<&ArrowTypeCheck>,
    flow_check: Option<&ArrowFlowCheck>,
) -> Vec<String> {
    let mut checks = Vec::new();
    if let Some(check) = type_check {
        let meta = proof_display(check.proof);
        checks.push(format!(
            r#"type: <span class="pill {}">{}</span>{}"#,
            meta.pill_class,
            esc(meta.short_tag),
            esc(beside_label(check.proof, &check.detail))
        ));
    }
    if let Some(check) = flow_check {
        let meta = proof_display(check.proof);
        let extras: Vec<String> = [
            set_text(&check.resource).map(|r| format!("resource {}", esc(&r))),
            truthy(&check.host_site).map(|s| format!("at {}", esc(s))),
        ]
        .into_iter()
        .flatten()
        .collect();
        let extras = if extras.is_empty() {
            String::new()
        } else {
            format!(" ({})", extras.join(", "))
        };
        checks.push(format!(
            r#"flow: <span class="pill {}">{}</span>{}{extras}"#,
            meta.pill_class,
            esc(meta.short_tag),
            esc(beside_label(check.proof, &check.detail))
        ));
    }
    checks
}

fn check_line(type_check: Option<&ArrowTypeCheck>, flow_check: Option<&ArrowFlowCheck>) -> String {
    let checks = format_wire_checks(type_check, flow_check);
    if checks.is_empty() {
        String::new()
    } else {
        format!(r#"<div class="hint">{}</div>"#, checks.join(" · "))
    }
}

/// `derivedType ?? authoredType ?? displayType`.
fn port_type(port: &PortModel) -> Option<&Raw> {
    coalesce(&[
        port.derived_type.as_ref(),
        port.authored_type.as_ref(),
        port.display_type.as_ref(),
    ])
}

fn format_endpoint(endpoint: &ArrowEndpointEvidence) -> String {
    let port = &endpoint.port;
    let meta = proof_display(port.proof);
    let full_type = port_type(port).filter(|t| t.truthy());
    let slot = or_empty(
        set_text(&port.slot).map(|s| format!(r#" <span class="mono">{}</span>"#, esc(&s))),
    );
    let typed = or_empty(full_type.map(|t| format!(" — <code>{}</code>", esc_svg(Some(t)))));
    let link = if port.panel_id.is_empty() {
        String::new()
    } else {
        format!(
            r##" <a href="#open={}">open port</a>"##,
            esc(&port.panel_id)
        )
    };
    format!(
        r#"<span class="pill {}">{}</span>{} · <code>{}</code>{slot}{typed}{link}"#,
        meta.pill_class,
        esc(meta.short_tag),
        esc(&endpoint.box_title),
        esc(&port.name)
    )
}

fn inline_code(text: &str) -> String {
    format!("<code>{}</code>", esc(text))
}

fn type_def_block(text: &str) -> String {
    format!(r#"<pre class="mono type-def">{}</pre>"#, esc(text))
}

pub(super) fn arrow_proof_list(proof: &ArrowProofModel) -> String {
    let meta = proof_display(proof.proof);
    let mut rows = vec![row(
        "Arrow proof",
        format!(
            "{} ({})",
            esc(meta.label),
            esc(beside_label(proof.proof, &proof.proof_detail))
        ),
    )];
    if let Some(endpoint) = &proof.from_endpoint {
        rows.push(row("Producer port", format_endpoint(endpoint)));
    }
    if let Some(endpoint) = &proof.to_endpoint {
        rows.push(row("Consumer port", format_endpoint(endpoint)));
    }
    if let (Some(check), None) = (&proof.endpoint_check, &proof.type_check) {
        let meta = proof_display(check.proof);
        rows.push(row(
            "Endpoint check",
            format!(
                r#"<span class="pill {}">{}</span>{} (single-endpoint check only; no two-port type mapping)"#,
                meta.pill_class,
                esc(meta.label),
                esc(beside_label(check.proof, &check.detail))
            ),
        ));
    }
    if let Some(check) = &proof.type_check {
        let meta = proof_display(check.proof);
        let mapping = if check.out_type.is_some() || check.in_type.is_some() {
            let expression = format!(
                "{} → {}",
                or_question(check.out_type.as_ref()),
                or_question(check.in_type.as_ref())
            );
            if expression.contains('\n') || utf16_len(&expression) > 80 {
                type_def_block(&expression)
            } else {
                format!("{} ", inline_code(&expression))
            }
        } else {
            String::new()
        };
        let convert = or_empty(
            truthy(&check.convert)
                .map(|c| format!(r#" · <span class="au">authored</span>convert: {}"#, esc(c))),
        );
        rows.push(row(
            "Type mapping",
            format!(
                r#"{mapping}<span class="pill {}">{}</span>{}{convert}"#,
                meta.pill_class,
                esc(meta.label),
                esc(beside_label(check.proof, &check.detail))
            ),
        ));
    }
    if let Some(check) = &proof.flow_check {
        let meta = proof_display(check.proof);
        let extras: Vec<String> = [
            set_text(&check.resource).map(|r| format!("resource: {}", inline_code(&r))),
            truthy(&check.host_site)
                .map(|s| format!(r#"host site: <span class="mono">{}</span>"#, esc(s))),
        ]
        .into_iter()
        .flatten()
        .collect();
        let extras = if extras.is_empty() {
            String::new()
        } else {
            format!(" ({})", extras.join("; "))
        };
        rows.push(row(
            "Flow proof",
            format!(
                r#"<span class="pill {}">{}</span>{}{extras}"#,
                meta.pill_class,
                esc(meta.label),
                esc(beside_label(check.proof, &check.detail))
            ),
        ));
    }
    if let Some(sites) = proof.matched_sites {
        rows.push(row("Matched sites", sites.to_string()));
    }
    definition_list(&rows)
}

pub(super) fn type_panel<'a>(
    p: &'a ReportPanel,
    td: &'a ReportTypeModel,
    code: &mut CodeCache<'a>,
) -> Result<String, HighlightError> {
    let meta = proof_display(td.proof);
    let mut rows = vec![
        row("Kind", esc_svg(Some(&td.kind))),
        row(
            "Proof",
            format!("{} ({})", esc(meta.label), esc(&td.proof_detail)),
        ),
        row(
            "Definition",
            type_def_block(&js_string_or_empty(Some(&td.definition))),
        ),
    ];
    if let Some(definition) = &td.authored_definition
        && !strict_eq(Some(definition), Some(&td.definition))
    {
        rows.push(row(
            "Authored definition",
            type_def_block(&js_string_or_empty(Some(definition))),
        ));
    }
    if let Some(caption) = set_text(&td.caption) {
        rows.push(row(
            "Caption",
            format!(r#"<span class="au">authored</span>{}"#, esc(&caption)),
        ));
    }
    Ok(format!(
        r#"<section class="pn" id="p-{}" hidden><span class="pill {}">{}</span><h3>{}</h3>{}{}{}{}</section>"#,
        esc(&p.id),
        meta.pill_class,
        esc(meta.label),
        esc_svg(Some(&td.label)),
        authored(&p.authored),
        definition_list(&rows),
        code.snippets(&p.code)?,
        code.explore_block(&p.explore)?
    ))
}

pub(super) fn bundle_panel<'a>(
    p: &'a ReportPanel,
    bundle: &'a PanelBundle,
    code: &mut CodeCache<'a>,
) -> Result<String, HighlightError> {
    let proofs: Vec<ProofLevel> = bundle.items.iter().map(|item| item.proof).collect();
    let meta = proof_display(worst_proof(&proofs));
    let items: String = bundle.items.iter().map(bundle_item).collect();
    Ok(format!(
        r#"<section class="pn" id="p-{}" hidden><span class="pill {}">{}</span><h3>{}</h3><p class="hint">{} → {} ({} bundled)</p><ul class="bundle-items">{items}</ul>{}{}</section>"#,
        esc(&p.id),
        meta.pill_class,
        esc(meta.label),
        esc(&p.title),
        esc(bundle.from_title.as_deref().unwrap_or_default()),
        esc(bundle.to_title.as_deref().unwrap_or_default()),
        bundle.items.len(),
        code.snippets(&p.code)?,
        code.explore_block(&p.explore)?
    ))
}

/// The checked type of one side of a bundled wire, else its port's.
fn bundled_type<'r>(checked: Option<&'r Raw>, port: &'r Option<PortModel>) -> Option<&'r Raw> {
    coalesce(&[checked, port.as_ref().and_then(port_type)])
}

fn bundle_item(item: &BundleItem) -> String {
    let meta = proof_display(item.proof);
    let ports = if item.from_port.is_some() || item.to_port.is_some() {
        let name = |port: &Option<PortModel>| esc(port.as_ref().map_or("?", |p| &p.name));
        format!(
            r#" (<span class="mono">{} → {}</span>)"#,
            name(&item.from_port),
            name(&item.to_port)
        )
    } else {
        String::new()
    };
    let check = item.type_check.as_ref();
    let out_type = bundled_type(check.and_then(|c| c.out_type.as_ref()), &item.from_port);
    let in_type = bundled_type(check.and_then(|c| c.in_type.as_ref()), &item.to_port);
    let mapping = if out_type.is_some() || in_type.is_some() {
        format!(
            " · <code>{} → {}</code>",
            esc(&or_question(out_type)),
            esc(&or_question(in_type))
        )
    } else {
        String::new()
    };
    let convert = or_empty(
        check
            .and_then(|c| truthy(&c.convert))
            .map(|c| format!(r#" · <span class="au">authored</span>convert: {}"#, esc(c))),
    );
    format!(
        r#"<li><span class="pill {}">{}</span><b>{}</b>{ports}{mapping}{convert} — {}{}</li>"#,
        meta.pill_class,
        esc(meta.short_tag),
        esc(&item.arrow_title),
        esc(beside_label(item.proof, &item.proof_detail)),
        check_line(check, item.flow_check.as_ref())
    )
}
