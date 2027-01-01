use indexmap::IndexMap;

use crate::report_footer::{
    also_changed, render_footer_text, show_verification_footer, summarize_report_proofs,
};
use crate::text_ledger::{Panels, ReportTextLedger, Writer, printed_value, tag};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::{inline, js_string, raw_truthy, truthy};
use archlens_report_model::model::beside_label;
use archlens_report_model::model::{
    ElementKind, ReportElement, ReportModel, ResolvedPortTypeDef, syntactic_proof_for,
};
use archlens_report_model::records::ReportPicture;
use archlens_report_model::records::SyntacticLanguage;
use archlens_report_model::sections::Placement;

use super::format::{
    also_line_limit, boxes_by_id, bundle_ends, differing_definition, footer_meta,
    format_also_changed_header, format_also_changed_line, format_element_header, format_lane,
    format_type_header, inline_value, movement, panels_by_id, ref_type_head, require_collapsible,
    short_revision, term_fields,
};
use super::ports::{format_arrow_wire, render_port, resolve_arrow_endpoints};
use super::verify::{convert_text, verify_emitted_report_ledger};

#[derive(Clone, Debug)]
pub struct ReportText {
    pub text: String,
    pub ledger: ReportTextLedger,
}

pub fn render_report_text_with_ledger(model: &ReportModel) -> Result<ReportText, ReportFileError> {
    let panels = panels_by_id(model);
    let mut ref_types: IndexMap<String, &ResolvedPortTypeDef> = IndexMap::new();
    let mut w = Writer {
        single: model.revision.is_some(),
        ..Writer::default()
    };

    render_opening(model, &panels, &mut w)?;
    for (index, picture) in model.pictures.iter().enumerate() {
        render_picture(index, picture, &panels, &mut ref_types, &mut w)?;
    }
    crate::sections::text(&model.sections, Placement::AfterPictures, &mut w, &panels);
    render_referenced_types(&ref_types, &mut w)?;
    render_also_changed(model, &mut w);
    render_footer(model, &mut w);
    validate_authored_values(model)?;

    let drops = verify_emitted_report_ledger(model, &w.ledger);
    if !drops.is_empty() {
        return Err(ReportFileError(format!(
            "Rendered report.txt omitted or contradicted checked evidence: {}",
            drops.join("; ")
        )));
    }
    Ok(ReportText {
        text: w.out.join("\n") + "\n",
        ledger: w.ledger,
    })
}

fn render_opening(
    model: &ReportModel,
    panels: &Panels<'_>,
    w: &mut Writer,
) -> Result<(), ReportFileError> {
    let panel = |id: &str| panels.get(id).copied();
    w.emit("header", model.title.clone());
    w.emit("header", short_revision(model));
    if let Some(fingerprint) = &model.fingerprint {
        w.emit(
            "fingerprint",
            format!("fingerprint {fingerprint} (matched)"),
        );
    }
    if model.preview_faults == Some(true) {
        w.emit(
            "header",
            "DIAGNOSTIC PREVIEW: faults detected; report check failed.".to_string(),
        );
    }
    if let Some(lead) = truthy(&model.lead) {
        w.emit("lead", lead.to_string());
    }
    if let Some(note) = truthy(&model.note) {
        w.emit("note", format!("note: {note}"));
    }
    for (index, term) in model.terms.iter().enumerate() {
        let (name, text) = term_fields(term)?;
        w.emit(
            &format!("term:{index}"),
            format!("term {}: {}", js_string(name), js_string(text)),
        );
    }
    for lane in &model.lanes {
        let key = format!("lane:{}", lane.id);
        let code = w.snippets(&key, truthy(&lane.panel_id).and_then(panel));
        w.emit(&key, format_lane(lane, &code));
    }

    if !model.types.is_empty() {
        w.raw("");
        w.raw("types:");
        for t in &model.types {
            let key = format!("type:{}", t.id);
            w.emit(&key, format_type_header(t));
            if let Some(authored) = differing_definition(t) {
                w.emit(&key, format!("    authored: {}", js_string(Some(authored))));
            }
            if let Some(caption) = raw_truthy(&t.caption) {
                w.emit(
                    &key,
                    format!("    caption (authored): {}", js_string(Some(caption))),
                );
            }
            w.indented_snippets(&key, panel(&t.panel_id), "    ");
        }
    }

    crate::sections::text(&model.sections, Placement::BeforePictures, w, panels);
    Ok(())
}

fn render_picture<'a>(
    index: usize,
    picture: &'a ReportPicture,
    panels: &Panels<'a>,
    ref_types: &mut IndexMap<String, &'a ResolvedPortTypeDef>,
    w: &mut Writer,
) -> Result<(), ReportFileError> {
    let boxes = render_picture_header(index, picture, w);
    for e in &picture.elements {
        render_element(index, e, &boxes, panels, ref_types, w)?;
    }
    render_picture_omissions(index, picture, w);
    Ok(())
}

fn render_picture_header<'a>(
    index: usize,
    picture: &'a ReportPicture,
    w: &mut Writer,
) -> super::format::Boxes<'a> {
    let header = format!("pic[{index}]:header");
    let meta: Vec<String> = [
        picture.level.map(|l| l.as_str().to_string()),
        truthy(&picture.overview).map(|o| format!("overview={o}")),
    ]
    .into_iter()
    .flatten()
    .collect();
    let meta = if meta.is_empty() {
        String::new()
    } else {
        format!(" [{}]", meta.join(" "))
    };
    w.raw("");
    w.emit(
        &header,
        format!(
            "picture {} ({}) \"{}\"{meta}",
            picture.id,
            picture.side.as_str(),
            picture.title
        ),
    );
    if let Some(empty) = truthy(&picture.empty) {
        w.emit(&header, format!("  empty-lane caption (authored): {empty}"));
    }
    for (lane, caption) in picture.lane_empty.iter().flatten() {
        w.emit(&header, format!("  laneEmpty {lane} (authored): {caption}"));
    }
    if !picture.bundles.is_empty() {
        w.emit(&header, format!("  bundles ({}):", picture.bundles.len()));
        for b in &picture.bundles {
            let (from, to) = bundle_ends(b);
            w.emit(
                &header,
                format!(
                    "    bundle {}: {from} -> {to} ({}) {}",
                    b.id,
                    b.port_names.join(", "),
                    tag(b.proof)
                ),
            );
        }
    }
    boxes_by_id(&picture.elements)
}

fn render_element<'a>(
    index: usize,
    e: &'a ReportElement,
    boxes: &super::format::Boxes<'a>,
    panels: &Panels<'a>,
    ref_types: &mut IndexMap<String, &'a ResolvedPortTypeDef>,
    w: &mut Writer,
) -> Result<(), ReportFileError> {
    let element_panel = panels.get(e.panel_id.as_str()).copied();
    let key = format!("pic[{index}]:elem:{}:{}", e.kind.as_str(), e.id);
    w.emit(&key, format_element_header(e, w.single));
    if let Some(wire) = format_arrow_wire(e, boxes)? {
        w.emit(&key, format!("    {wire}"));
    }
    if e.kind == ElementKind::Arrow
        && let Some(endpoint) = resolve_arrow_endpoints(e, boxes).single_endpoint
    {
        w.emit(
            &format!("pic[{index}]:endpoint:{}", e.id),
            format!("    {endpoint}"),
        );
    }
    if let Some(convert) = convert_text(e) {
        w.emit(&key, format!("    convert (authored): {convert}"));
    }
    if let Some(m) = element_panel.and_then(|p| p.message.as_ref()) {
        w.emit(
            &key,
            format!("    message {} {} -> {} {}", m.id, m.from, m.to, m.movement),
        );
    }
    if e.kind == ElementKind::Arrow {
        let proof_key = format!("pic[{index}]:proof:{}", e.id);
        if let Some(ap) = &e.arrow_proof {
            let reason = truthy(&ap.reason).map_or_else(String::new, |r| format!(" reason={r}"));
            let sites = ap
                .matched_sites
                .map_or_else(String::new, |s| format!(" matchedSites={s}"));
            w.emit(
                &proof_key,
                format!(
                    "    proof {} ({}){reason}{sites}",
                    tag(ap.proof),
                    inline(beside_label(ap.proof, &ap.proof_detail))
                ),
            );
            if let Some(t) = &ap.type_check {
                w.emit(
                    &proof_key,
                    format!(
                        "    type {}: {}",
                        tag(t.proof),
                        inline(beside_label(t.proof, &t.detail))
                    ),
                );
            }
            if let Some(f) = &ap.flow_check {
                let resource =
                    raw_truthy(&f.resource).map(|r| format!(" resource={}", js_string(Some(r))));
                let others = [("hostSite", &f.host_site), ("reason", &f.reason)]
                    .into_iter()
                    .filter_map(|(name, value)| truthy(value).map(|v| format!(" {name}={v}")));
                let extra: String = resource.into_iter().chain(others).collect();
                w.emit(
                    &proof_key,
                    format!(
                        "    flow {}: {}{extra}",
                        tag(f.proof),
                        inline(beside_label(f.proof, &f.detail))
                    ),
                );
            }
        } else {
            w.emit(
                &proof_key,
                "    proof [authored] (authored arrow; not statically checked)".to_string(),
            );
        }
    }
    w.indented_snippets(&key, element_panel, "    ");
    if let Some(m) = element_panel.and_then(|p| p.moved.as_ref()) {
        w.emit(&key, format!("    moved: {}", movement(m)));
    }
    if e.kind == ElementKind::Box {
        if let Some(sub) = truthy(&e.sub) {
            w.emit(&key, format!("    sub (authored): {sub}"));
        }
        if let Some(zoom) = truthy(&e.zoom) {
            w.emit(&key, format!("    zoom -> {zoom}"));
        }
    }
    if let Some(authored) = element_panel.and_then(|p| raw_truthy(&p.authored)) {
        let authored = printed_value(authored);
        w.emit(&key, format!("    authored: {authored}"));
    }
    if e.kind == ElementKind::Box {
        for port in e.inputs.iter().chain(&e.outputs) {
            render_port(w, ref_types, panels, index, &e.id, port)?;
        }
    }
    Ok(())
}

fn render_picture_omissions(index: usize, picture: &ReportPicture, w: &mut Writer) {
    if !picture.omitted_links.is_empty() || !picture.omitted_notes.is_empty() {
        let key = format!("pic[{index}]:omitted");
        w.emit(
            &key,
            format!("  omitted links between drawn boxes ({}):", picture.id),
        );
        for link in &picture.omitted_links {
            let samples: Vec<String> = link
                .samples
                .iter()
                .map(|s| format!("{}:{}", s.file, s.line))
                .collect();
            let changed = if link.changed {
                format!(" changed={}/{}", link.changed_sites, link.sites)
            } else {
                String::new()
            };
            let samples = if samples.is_empty() {
                String::new()
            } else {
                format!("; {}", samples.join(", "))
            };
            w.emit(
                &key,
                format!(
                    "    {} -> {} ({} sites{changed}{samples})",
                    link.from, link.to, link.sites
                ),
            );
        }
        for note in &picture.omitted_notes {
            w.emit(&key, format!("    note: {note}"));
        }
        w.emit(
            &key,
            "    completeness boundary: only resolved internal calls/constructs between drawn boxes are listed; dynamic or unresolvable calls may be omitted.".to_string(),
        );
    }
}

fn render_referenced_types(
    ref_types: &IndexMap<String, &ResolvedPortTypeDef>,
    w: &mut Writer,
) -> Result<(), ReportFileError> {
    if !ref_types.is_empty() {
        w.raw("");
        w.raw(&format!("referenced types ({}):", ref_types.len()));
        for (key, def) in ref_types {
            w.emit(
                &format!("refType:{key}"),
                format!(
                    "  type {}: {}",
                    ref_type_head(def),
                    inline_value(&def.definition)?
                ),
            );
        }
    }
    Ok(())
}

fn render_also_changed(model: &ReportModel, w: &mut Writer) {
    if let Some(files) = also_changed(model) {
        w.raw("");
        w.emit("also:header", format_also_changed_header(files.len()));
        for file in files {
            let limit = also_line_limit(model, file);
            w.emit(
                &format!("also:{}", file.file),
                format_also_changed_line(file, limit.as_deref()),
            );
        }
    }
}

fn render_footer(model: &ReportModel, w: &mut Writer) {
    if show_verification_footer(model) {
        let summary = summarize_report_proofs(model);
        w.raw("");
        let strict = model.strict == Some(true);
        for line in render_footer_text(&summary, footer_meta(model)) {
            let arrows = strict && line.starts_with("  arrows (");
            w.emit("footer", line);
            if arrows {
                for &language in SyntacticLanguage::ALL {
                    let level = syntactic_proof_for(language);
                    let count = summary.arrows.get(&level).copied().unwrap_or(0);
                    w.emit(
                        &format!("footer:syntactic-{}", language.as_str()),
                        format!("  {count} syntactic ({})", language.label()),
                    );
                }
            }
        }
    }
}

fn validate_authored_values(model: &ReportModel) -> Result<(), ReportFileError> {
    // TypeScript's check collapses the spaces of each term's text, which only a string can do
    for term in &model.terms {
        let (_, text) = term_fields(term)?;
        require_collapsible(text)?;
    }
    for t in &model.types {
        require_collapsible(differing_definition(t))?;
    }
    Ok(())
}

/// `report.txt`: checked facts, quotes, counts and markers in report order.
pub fn render_report_text(model: &ReportModel) -> Result<String, ReportFileError> {
    render_report_text_with_ledger(model).map(|report| report.text)
}
