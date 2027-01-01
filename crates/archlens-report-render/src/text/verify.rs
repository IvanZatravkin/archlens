mod arrows;

use indexmap::IndexMap;

use crate::report_footer::{
    also_changed, render_footer_text, show_verification_footer, summarize_report_proofs,
};
use crate::text_ledger::{Panels, ReportTextLedger, Verifier, prefixed, prefixed_raw, tag};
use archlens_report_model::doc::Raw;
use archlens_report_model::js_raw::{inline, js_string, raw_truthy, strict_eq, truthy};
use archlens_report_model::model::{
    ElementKind, PortModel, ReportElement, ReportModel, ReportPanel, ResolvedPortTypeDef,
    feedback_label,
};
use archlens_report_model::sections::Placement;

pub(super) use self::arrows::convert_text;
use super::format::{
    Boxes, also_line_limit, boxes_by_id, bundle_ends, differing_definition, footer_meta,
    format_also_changed_header, format_also_changed_line, format_element_header,
    format_feedback_item, format_port_value, format_type_header, inline_value, lane_status,
    movement, panels_by_id, ref_type_head, ref_type_key, short_revision, term_fields, uses_types,
};

// @topic report-claim-checking
/// `report.txt` and the record of what it says. A report whose text dropped a checked claim is
/// refused.
///
/// What the text failed to emit.
pub fn verify_emitted_report_ledger(model: &ReportModel, ledger: &ReportTextLedger) -> Vec<String> {
    let single = model.revision.is_some();
    let panels = panels_by_id(model);
    let mut check = Verifier {
        ledger,
        single,
        drops: Vec::new(),
    };

    verify_before_pictures(model, &panels, &mut check);
    let mut ref_types: IndexMap<String, &ResolvedPortTypeDef> = IndexMap::new();
    for (index, picture) in model.pictures.iter().enumerate() {
        verify_picture(model, index, picture, &panels, &mut ref_types, &mut check);
    }
    verify_after_pictures(model, &panels, &ref_types, &mut check);
    check.drops
}

fn verify_before_pictures(model: &ReportModel, panels: &Panels<'_>, check: &mut Verifier<'_>) {
    let panel = |id: &str| panels.get(id).copied();
    let preview = if model.preview_faults == Some(true) {
        "DIAGNOSTIC PREVIEW".to_string()
    } else {
        String::new()
    };
    check.lines(
        "header",
        "header",
        &[model.title.clone(), short_revision(model), preview],
    );
    if let Some(fingerprint) = &model.fingerprint {
        check.lines(
            "fingerprint",
            "fingerprint",
            &[format!("fingerprint {fingerprint} (matched)")],
        );
    }
    if let Some(lead) = truthy(&model.lead) {
        check.prose("lead", "lead", &[lead.to_string()]);
    }
    if let Some(note) = truthy(&model.note) {
        check.prose("note", "note", &[note.to_string()]);
    }
    for (index, term) in model.terms.iter().enumerate() {
        let (name, text) = term_fields(term).unwrap_or_default();
        let name = js_string(name);
        check.prose(
            &format!("term:{index}"),
            &format!("term {name}"),
            &[
                format!("term {name}:"),
                text.and_then(Raw::as_str).unwrap_or_default().to_string(),
            ],
        );
    }

    for lane in &model.lanes {
        let key = format!("lane:{}", lane.id);
        let label = format!("lane {}", lane.id);
        check.lines(
            &key,
            &label,
            &[
                format!("lane {} \"{}\" {}", lane.id, lane.label, lane_status(lane)),
                lane.caption.clone().unwrap_or_default(),
            ],
        );
        check.snippets(&key, &label, truthy(&lane.panel_id).and_then(panel));
    }

    for t in &model.types {
        let key = format!("type:{}", t.id);
        let label = format!("type {}", t.id);
        check.lines(&key, &label, &[format_type_header(t)]);
        if let Some(authored) = differing_definition(t) {
            check.prose(
                &key,
                &format!("{label} authored definition"),
                &[authored.as_str().unwrap_or_default().to_string()],
            );
        }
        if let Some(caption) = raw_truthy(&t.caption) {
            check.prose(
                &key,
                &format!("{label} caption"),
                &[format!("caption (authored): {}", js_string(Some(caption)))],
            );
        }
        check.snippets(&key, &label, panel(&t.panel_id));
    }

    crate::sections::ledger(&model.sections, Placement::BeforePictures, check, panels);
}

struct PictureVerify<'a, 'panels> {
    model: &'a ReportModel,
    index: usize,
    picture: &'a archlens_report_model::records::ReportPicture,
    boxes: Boxes<'a>,
    panels: &'panels Panels<'a>,
}

fn verify_picture<'a>(
    model: &'a ReportModel,
    index: usize,
    picture: &'a archlens_report_model::records::ReportPicture,
    panels: &Panels<'a>,
    ref_types: &mut IndexMap<String, &'a ResolvedPortTypeDef>,
    check: &mut Verifier<'_>,
) {
    let boxes = verify_picture_header(index, picture, check);
    let ctx = PictureVerify {
        model,
        index,
        picture,
        boxes,
        panels,
    };
    for e in &picture.elements {
        verify_element(&ctx, e, ref_types, check);
    }
    verify_omitted_links(index, picture, check);
}

fn verify_picture_header<'a>(
    index: usize,
    picture: &'a archlens_report_model::records::ReportPicture,
    check: &mut Verifier<'_>,
) -> Boxes<'a> {
    let mut needles = vec![
        format!(
            "picture {} ({}) \"{}\"",
            picture.id,
            picture.side.as_str(),
            picture.title
        ),
        prefixed("empty-lane caption (authored): ", &picture.empty),
    ];
    for (lane, caption) in picture.lane_empty.iter().flatten() {
        needles.push(format!("laneEmpty {lane} (authored): {caption}"));
    }
    for b in &picture.bundles {
        let (from, to) = bundle_ends(b);
        needles.push(format!("bundle {}: {from} -> {to}", b.id));
    }
    check.lines(
        &format!("pic[{index}]:header"),
        &format!("picture {}", picture.id),
        &needles,
    );
    boxes_by_id(&picture.elements)
}

fn verify_element<'a, 'panels>(
    ctx: &PictureVerify<'a, 'panels>,
    e: &'a ReportElement,
    ref_types: &mut IndexMap<String, &'a ResolvedPortTypeDef>,
    check: &mut Verifier<'_>,
) {
    let PictureVerify {
        model,
        index,
        picture,
        panels,
        ..
    } = *ctx;
    let element_panel = panels.get(e.panel_id.as_str()).copied();
    let key = format!("pic[{index}]:elem:{}:{}", e.kind.as_str(), e.id);
    let label = format!("{} {}/{}", e.kind.as_str(), picture.id, e.id);
    let is_box = e.kind == ElementKind::Box;
    let boxed = |value: &Option<String>| value.clone().filter(|_| is_box);
    check.lines(
        &key,
        &label,
        &[
            format_element_header(e, model.revision.is_some()),
            element_panel
                .and_then(|p| p.moved.as_ref())
                .map_or_else(String::new, |m| format!("moved: {}", movement(m))),
            prefixed("sub (authored): ", &boxed(&e.sub)),
            prefixed("zoom -> ", &boxed(&e.zoom)),
            element_panel.map_or_else(String::new, |p| prefixed_raw("authored: ", &p.authored)),
            element_panel
                .and_then(|p| p.message.as_ref())
                .map_or_else(String::new, |m| {
                    format!("message {} {} -> {} {}", m.id, m.from, m.to, m.movement)
                }),
        ],
    );
    check.snippets(&key, &label, element_panel);

    if !is_box {
        let arrow_ctx = arrows::ArrowVerify::new(model, index, picture, &ctx.boxes);
        arrows::verify_arrow(&arrow_ctx, e, &key, &label, check);
        return;
    }
    verify_box_ports(index, picture, e, panels, ref_types, check);
}

fn verify_box_ports<'a>(
    index: usize,
    picture: &archlens_report_model::records::ReportPicture,
    e: &'a ReportElement,
    panels: &Panels<'_>,
    ref_types: &mut IndexMap<String, &'a ResolvedPortTypeDef>,
    check: &mut Verifier<'_>,
) {
    for port in e.inputs.iter().chain(&e.outputs) {
        let port_panel = panels.get(port.panel_id.as_str()).copied();
        let key = format!(
            "pic[{index}]:port:{}:{}:{}",
            e.id,
            port.direction.as_str(),
            port.id
        );
        let label = format!("port {}/{}.{}", picture.id, e.id, port.id);
        check.lines(&key, &label, &port_needles(port, port_panel));
        check.snippets(&key, &label, port_panel);
        for def in &port.resolved_definitions {
            if let Ok(key) = ref_type_key(def) {
                ref_types.insert(key, def);
            }
        }
    }
}

fn verify_omitted_links(
    index: usize,
    picture: &archlens_report_model::records::ReportPicture,
    check: &mut Verifier<'_>,
) {
    if !picture.omitted_links.is_empty() || !picture.omitted_notes.is_empty() {
        let mut needles = vec![format!(
            "omitted links between drawn boxes ({}):",
            picture.id
        )];
        needles.extend(picture.omitted_notes.iter().map(|n| format!("note: {n}")));
        needles.push("completeness boundary:".to_string());
        check.lines(
            &format!("pic[{index}]:omitted"),
            &format!("picture {} omitted links", picture.id),
            &needles,
        );
    }
}

fn verify_after_pictures(
    model: &ReportModel,
    panels: &Panels<'_>,
    ref_types: &IndexMap<String, &ResolvedPortTypeDef>,
    check: &mut Verifier<'_>,
) {
    crate::sections::ledger(&model.sections, Placement::AfterPictures, check, panels);
    for (key, def) in ref_types {
        let head = ref_type_head(def);
        check.lines(
            &format!("refType:{key}"),
            &format!("referenced type {head}"),
            &[format!(
                "type {head}: {}",
                inline_value(&def.definition).unwrap_or_default()
            )],
        );
    }
    if let Some(files) = also_changed(model) {
        check.lines(
            "also:header",
            "also changed header",
            &[format_also_changed_header(files.len())],
        );
        for file in files {
            let limit = also_line_limit(model, file);
            check.lines(
                &format!("also:{}", file.file),
                &format!("also {}", file.file),
                &[format_also_changed_line(file, limit.as_deref())],
            );
        }
    }

    if show_verification_footer(model) {
        let footer = render_footer_text(&summarize_report_proofs(model), footer_meta(model));
        check.lines("footer", "footer", &footer);
        check.lines(
        "footer",
        "footer count scope",
        &["count scope: drawn picture elements and declared frame accesses in this report; not a source census".to_string()],
    );
    }
}

fn port_needles(port: &PortModel, panel: Option<&ReportPanel>) -> Vec<String> {
    // a value that cannot be printed has already refused the report while it was written
    let printed = |value: &Raw| format_port_value(value).unwrap_or_default();
    let mismatch = match (&port.authored_type, &port.derived_type) {
        (Some(authored), Some(derived)) if !strict_eq(Some(authored), Some(derived)) => format!(
            "authoredType={} derivedType={}",
            printed(authored),
            printed(derived)
        ),
        _ => String::new(),
    };
    let mut needles = vec![
        format!("{} {}", port.direction.as_str(), port.name),
        tag(port.proof),
        if port.id != port.name {
            format!("(port id={})", port.id)
        } else {
            String::new()
        },
        port.wiring
            .map_or_else(String::new, |w| format!("[{}]", w.as_str())),
        raw_truthy(&port.display_type).map_or_else(String::new, printed),
        mismatch,
        raw_truthy(&port.type_ref)
            .map_or_else(String::new, |r| format!("typeRef={}", js_string(Some(r)))),
        panel.map_or_else(String::new, |p| prefixed_raw("authored: ", &p.authored)),
    ];
    match panel.filter(|p| !p.feedback_items.is_empty()) {
        Some(panel) => needles.extend(panel.feedback_items.iter().map(format_feedback_item)),
        None if !port.feedback.is_empty() => needles.push(format!(
            "feedback: {}",
            inline(&feedback_label(&port.feedback))
        )),
        None => {}
    }
    if !port.resolved_definitions.is_empty() {
        needles.push(uses_types(&port.resolved_definitions));
    }
    needles
}
