use indexmap::IndexMap;

use crate::text_ledger::{Panels, Writer, printed_value, tag};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::{
    inline, js_string, or_undefined, raw_truthy, strict_eq, truthy,
};
use archlens_report_model::model::beside_label;
use archlens_report_model::model::{
    ElementKind, PortDirection, PortModel, ReportElement, ResolvedPortTypeDef, feedback_label,
    proof_display,
};

use super::format::{
    Boxes, defined, differing_referenced_definition, format_feedback_item, format_port_value,
    inline_value, ref_type_key, uses_types,
};

pub(super) fn report_port_type_text(
    port: Option<&PortModel>,
) -> Result<Option<String>, ReportFileError> {
    let raw = port.and_then(|port| {
        defined(&port.derived_type)
            .or(defined(&port.authored_type))
            .or(defined(&port.display_type))
            .or(port.type_ref.as_ref())
    });
    raw.filter(|r| r.truthy())
        .map(format_port_value)
        .transpose()
}

pub(super) fn box_port<'a>(
    boxes: &Boxes<'a>,
    element: &Option<String>,
    direction: PortDirection,
    id: Option<&str>,
) -> Option<&'a PortModel> {
    let id = id?;
    let found = boxes.get(truthy(element)?).copied()?;
    let ports = match direction {
        PortDirection::Input => &found.inputs,
        PortDirection::Output => &found.outputs,
    };
    ports.iter().find(|port| port.id == id)
}

pub(super) struct ArrowEndpoints<'a> {
    pub(super) from_port_id: Option<&'a str>,
    pub(super) to_port_id: Option<&'a str>,
    pub(super) from_port: Option<&'a PortModel>,
    pub(super) to_port: Option<&'a PortModel>,
    /// The endpoint line of a half-addressed arrow without a type check.
    pub(super) single_endpoint: Option<String>,
}

pub(super) fn resolve_arrow_endpoints<'a>(
    e: &'a ReportElement,
    boxes: &Boxes<'a>,
) -> ArrowEndpoints<'a> {
    let proof = e.arrow_proof.as_ref();
    let from_evidence = proof
        .and_then(|p| p.from_endpoint.as_ref())
        .map(|x| &x.port);
    let to_evidence = proof.and_then(|p| p.to_endpoint.as_ref()).map(|x| &x.port);
    let from_port_id = e
        .from_port
        .as_deref()
        .or(from_evidence.map(|p| p.id.as_str()));
    let to_port_id = e.to_port.as_deref().or(to_evidence.map(|p| p.id.as_str()));
    let from_port =
        from_evidence.or_else(|| box_port(boxes, &e.from, PortDirection::Output, from_port_id));
    let to_port = to_evidence.or_else(|| box_port(boxes, &e.to, PortDirection::Input, to_port_id));

    let half_addressed = from_port_id.is_some() != to_port_id.is_some();
    let single_endpoint = proof
        .filter(|p| half_addressed && p.type_check.is_none())
        .and_then(|p| p.endpoint_check.as_ref())
        .map(|check| {
            let (element, id) = match from_port_id {
                Some(id) => (&e.from, Some(id)),
                None => (&e.to, to_port_id),
            };
            format!(
                "endpoint {}.{} {}: {} (single-endpoint check only; no two-port type mapping)",
                or_undefined(element),
                id.unwrap_or("undefined"),
                tag(check.proof),
                inline(beside_label(check.proof, &check.detail))
            )
        });

    ArrowEndpoints {
        from_port_id,
        to_port_id,
        from_port,
        to_port,
        single_endpoint,
    }
}

pub(super) fn format_arrow_wire(
    e: &ReportElement,
    boxes: &Boxes<'_>,
) -> Result<Option<String>, ReportFileError> {
    if e.kind != ElementKind::Arrow {
        return Ok(None);
    }
    let ends = resolve_arrow_endpoints(e, boxes);
    if ends.from_port_id.is_none() && ends.to_port_id.is_none() {
        return Ok(None);
    }
    let reference = |element: &Option<String>, port: Option<&str>| match port {
        Some(port) => format!("{}.{port}", or_undefined(element)),
        None => or_undefined(element).to_string(),
    };
    let proof = e.arrow_proof.as_ref();
    let types = proof.and_then(|p| p.type_check.as_ref());
    let out_checked = types.and_then(|t| t.out_type.as_ref());
    let in_checked = types.and_then(|t| t.in_type.as_ref());
    let out_type = match out_checked {
        Some(checked) => Some(format_port_value(checked)?),
        None => report_port_type_text(ends.from_port)?,
    };
    let in_type = match in_checked {
        Some(checked) => Some(format_port_value(checked)?),
        None => report_port_type_text(ends.to_port)?,
    };
    // A half-addressed arrow has no type mapping unless its type check provides one.
    let mapped = (ends.from_port_id.is_some()
        && ends.to_port_id.is_some()
        && (out_type.is_some() || in_type.is_some()))
        || out_checked.is_some()
        || in_checked.is_some();
    let type_part = if mapped {
        format!(
            ": {} → {}",
            out_type.as_deref().unwrap_or("?"),
            in_type.as_deref().unwrap_or("?")
        )
    } else {
        String::new()
    };
    let parts: Vec<String> = [
        types.map(|t| ("type", t.proof)),
        proof
            .and_then(|p| p.flow_check.as_ref())
            .map(|f| ("flow", f.proof)),
    ]
    .into_iter()
    .flatten()
    .map(|(name, level)| format!("{name} {}", proof_display(level).short_tag))
    .collect();
    let proof_tag = if !parts.is_empty() {
        format!("[{}]", parts.join("; "))
    } else {
        proof.map_or_else(|| "[authored]".to_string(), |p| tag(p.proof))
    };
    let detail = proof
        .filter(|p| !p.proof_detail.is_empty())
        .map_or_else(String::new, |p| {
            format!(" ({})", inline(beside_label(p.proof, &p.proof_detail)))
        });
    Ok(Some(format!(
        "wire {} → {}{type_part} {proof_tag}{detail}",
        reference(&e.from, ends.from_port_id),
        reference(&e.to, ends.to_port_id)
    )))
}

pub(super) fn render_port<'a>(
    w: &mut Writer,
    ref_types: &mut IndexMap<String, &'a ResolvedPortTypeDef>,
    panels: &Panels<'_>,
    picture: usize,
    element: &str,
    port: &'a PortModel,
) -> Result<(), ReportFileError> {
    let panel = panels.get(port.panel_id.as_str()).copied();
    let key = format!(
        "pic[{picture}]:port:{element}:{}:{}",
        port.direction.as_str(),
        port.id
    );
    let identity = if port.id != port.name {
        format!(" (port id={})", port.id)
    } else {
        String::new()
    };
    let type_text = match raw_truthy(&port.display_type) {
        Some(display) => Some(format_port_value(display)?),
        None => raw_truthy(&port.type_ref).map(|r| js_string(Some(r))),
    };
    let type_part = type_text.map_or_else(String::new, |t| format!(": {t}"));
    let meta: Vec<String> = [
        &port.source_tag,
        &port.to_tag,
        &port.mode,
        &port.slot,
        &port.version,
        &port.message_id,
    ]
    .into_iter()
    .filter_map(|value| raw_truthy(value).map(|v| js_string(Some(v))))
    .collect();
    // an empty list is truthy and joins to nothing: no brackets then
    let meta = meta.join(" ");
    let meta = if meta.is_empty() {
        String::new()
    } else {
        format!(" ({meta})")
    };
    let wiring = port
        .wiring
        .map_or_else(String::new, |w| format!(" [{}]", w.as_str()));
    w.emit(
        &key,
        format!(
            "    {} {}{type_part} {}{meta} — {}{identity}{wiring}",
            port.direction.as_str(),
            port.name,
            tag(port.proof),
            inline(&port.proof_detail)
        ),
    );
    if let (Some(authored), Some(derived)) = (&port.authored_type, &port.derived_type)
        && !strict_eq(Some(authored), Some(derived))
    {
        let authored = format_port_value(authored)?;
        let derived = format_port_value(derived)?;
        w.emit(
            &key,
            format!("      authoredType={authored} derivedType={derived}"),
        );
    }
    if let Some(type_ref) = raw_truthy(&port.type_ref) {
        w.emit(&key, format!("      typeRef={}", js_string(Some(type_ref))));
    }
    if let Some(authored) = panel.and_then(|p| raw_truthy(&p.authored)) {
        let authored = printed_value(authored);
        w.emit(&key, format!("      authored: {authored}"));
    }
    w.indented_snippets(&key, panel, "      ");
    match panel.filter(|p| !p.feedback_items.is_empty()) {
        Some(panel) => {
            for item in &panel.feedback_items {
                w.emit(&key, format_feedback_item(item));
            }
        }
        None if !port.feedback.is_empty() => w.emit(
            &key,
            format!(
                "      feedback: {}",
                inline(&feedback_label(&port.feedback))
            ),
        ),
        None => {}
    }
    if !port.resolved_definitions.is_empty() {
        w.emit(
            &key,
            format!("      {}", uses_types(&port.resolved_definitions)),
        );
        for def in &port.resolved_definitions {
            ref_types.insert(ref_type_key(def)?, def);
            if let Some(authored) = differing_referenced_definition(def) {
                let authored = inline_value(authored)?;
                w.emit(
                    &key,
                    format!("        authored {}: {authored}", printed_value(&def.name)),
                );
            }
        }
    }
    Ok(())
}
