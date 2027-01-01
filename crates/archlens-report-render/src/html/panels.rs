use std::collections::HashMap;

use archlens_core::js::number_to_string as num;
use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::truthy;
use archlens_report_model::model::*;

use crate::highlight::HighlightError;
use crate::html_values::{CAUTION_MARK, caution_unless_matched, or_empty, parenthesised, set_text};

use super::code::{CodeCache, explore_details};
use super::contracts::{bundle_panel, port_panel, type_panel};
use super::document::{authored, definition_list, row};

pub(super) struct ElementNotes<'a> {
    single: bool,
    box_sub_by_panel: HashMap<&'a str, &'a str>,
    authored_arrow_by_panel: HashMap<&'a str, &'a str>,
}

impl<'a> ElementNotes<'a> {
    pub(super) fn new(pictures: &'a [ReportPicture], single: bool) -> Self {
        let mut box_sub_by_panel = HashMap::new();
        let mut authored_arrow_by_panel = HashMap::new();
        for element in pictures.iter().flat_map(|picture| &picture.elements) {
            match element.kind {
                ElementKind::Box => {
                    if let Some(sub) = truthy(&element.sub) {
                        box_sub_by_panel.insert(element.panel_id.as_str(), sub);
                    }
                }
                ElementKind::Arrow => {
                    let derived = format!(
                        "{}: {} → {}",
                        element.arrow_kind.map_or("undefined", ArrowKind::as_str),
                        element.from.as_deref().unwrap_or("undefined"),
                        element.to.as_deref().unwrap_or("undefined")
                    );
                    if element.title != derived {
                        authored_arrow_by_panel
                            .insert(element.panel_id.as_str(), element.title.as_str());
                    }
                }
            }
        }
        Self {
            single,
            box_sub_by_panel,
            authored_arrow_by_panel,
        }
    }
}

pub(super) fn render_panel<'a>(
    p: &'a ReportPanel,
    notes: &ElementNotes<'a>,
    code: &mut CodeCache<'a>,
) -> Result<String, ReportFileError> {
    Ok(
        match (p.kind, &p.timing, &p.frame, &p.type_def, &p.port, &p.bundle) {
            (PanelKind::Timing, Some(timing), ..) => timing_panel(p, timing, code)?,
            (PanelKind::Frame, _, Some(frame), ..) => frame_panel(p, frame, code)?,
            (PanelKind::Type, _, _, Some(type_def), ..) => type_panel(p, type_def, code)?,
            (PanelKind::Port, _, _, _, Some(port), _) => port_panel(p, port, code)?,
            (PanelKind::Bundle, .., Some(bundle)) => bundle_panel(p, bundle, code)?,
            _ => element_panel(p, notes, code)?,
        },
    )
}

fn timing_panel<'a>(
    p: &'a ReportPanel,
    t: &'a ReportTimingPanelInfo,
    code: &mut CodeCache<'a>,
) -> Result<String, HighlightError> {
    let has_caution = t.revision_status != InputRevisionStatus::Matched
        || t.resolution_us.is_some()
        || t.status == TimingStatus::NotMeasured;
    let status = match t.status {
        TimingStatus::NotMeasured => "not measured",
        TimingStatus::Unmeasured => "unmeasured interval",
        TimingStatus::Instant => "point event",
        TimingStatus::Measured => "measured",
    };
    let pill = if has_caution {
        "timing-caution"
    } else {
        "timing"
    };
    let side = match t.side {
        FlowSide::Base => "Before (base)",
        FlowSide::Head => "After (head)",
    };
    let mut rows = vec![row("Side", side), row("Track", esc(&t.track_label))];
    if let Some(duration) = t.dur_us {
        rows.push(row(
            "Duration",
            format!(
                "{} ({} µs)",
                esc(&format_duration(duration, t.unit)),
                num(duration)
            ),
        ));
    }
    if let Some(start) = t.start_us {
        let raw = or_empty(t.raw_ts_us.map(|raw| format!(" (raw ts {} µs)", num(raw))));
        rows.push(row(
            if t.status == TimingStatus::Instant {
                "At"
            } else {
                "Start"
            },
            format!("+{}{raw}", esc(&format_duration(start, t.unit))),
        ));
    }
    rows.push(row(
        "Source file",
        format!(
            r#"<span class="mono">{}</span>"#,
            esc(t.source_path.as_deref().unwrap_or("none"))
        ),
    ));
    rows.push(row("Run", esc(t.run.as_deref().unwrap_or("not specified"))));
    rows.push(row(
        "Revision status",
        format!(
            "{}{}{}",
            caution_unless_matched(t.revision_status),
            esc(t.revision_status.as_str()),
            parenthesised(&t.revision_detail)
        ),
    ));
    rows.push(row(
        "Resolution",
        match t.resolution_us {
            Some(resolution) => format!(
                "{CAUTION_MARK}{} ({} µs poller resolution caveat)",
                esc(&format_duration(resolution, t.unit)),
                num(resolution)
            ),
            None => "none recorded (resolutionUs unset)".to_string(),
        },
    ));
    if let Some(reason) = truthy(&t.missing_reason) {
        rows.push(row("Reason", esc(reason)));
    }
    if let Some(file) = truthy(&t.file).filter(|_| p.code.is_empty()) {
        let line = or_empty(
            t.line
                .filter(|&line| line != 0.0 && !line.is_nan())
                .map(|line| format!(":{}", num(line))),
        );
        rows.push(row(
            "Location",
            format!(
                r#"<span class="mono">{}{line}</span> (not in captured sources)"#,
                esc(file)
            ),
        ));
    }
    Ok(format!(
        r#"<section class="pn" id="p-{}" hidden><span class="pill {pill}">{status}</span><h3>{}</h3>{}{}{}</section>"#,
        esc(&p.id),
        esc(&p.title),
        definition_list(&rows),
        code.snippets(&p.code)?,
        code.explore_block(&p.explore)?
    ))
}

fn frame_panel<'a>(
    p: &'a ReportPanel,
    fp: &'a ReportFramePanelInfo,
    code: &mut CodeCache<'a>,
) -> Result<String, HighlightError> {
    let hazard = truthy(&fp.hazard);
    let shown_proof = if hazard.is_some() {
        ProofLevel::Fault
    } else {
        fp.proof
    };
    let rows = frame_rows(fp, hazard);
    let mut explore = String::new();
    for item in &p.explore {
        explore.push_str(&code.explore_head(item)?);
    }
    if !p.explore.is_empty() {
        explore = explore_details(&explore);
    }
    Ok(format!(
        r#"<section class="pn" id="p-{}" hidden><span class="pill {}">{}</span><h3>{}</h3>{}{}{}{explore}</section>"#,
        esc(&p.id),
        proof_display(shown_proof).pill_class,
        esc(if hazard.is_some() {
            "fault"
        } else {
            fp.proof.as_str()
        }),
        esc(&p.title),
        authored(&p.authored),
        definition_list(&rows),
        code.snippets(&p.code)?
    ))
}

fn frame_rows(fp: &ReportFramePanelInfo, hazard: Option<&str>) -> Vec<(String, String)> {
    let mut rows = vec![row(
        "Proof level",
        format!("{} ({})", esc(fp.proof.as_str()), esc(&fp.proof_detail)),
    )];
    if let Some(kind) = set_text(&fp.kind) {
        rows.push(row("Pass kind", esc(&kind)));
    }
    if let (Some(direction), Some(mode)) = (fp.direction, truthy(&fp.mode)) {
        rows.push(row(
            "Access",
            format!("{} · {}", esc(direction.as_str()), esc(mode)),
        ));
    }
    if let Some(resource) = truthy(&fp.resource) {
        let version = or_empty(set_text(&fp.version).map(|v| format!("@{}", esc(&v))));
        rows.push(row("Resource", format!("{}{version}", esc(resource))));
    }
    let allocation: Vec<String> = [set_text(&fp.format), set_text(&fp.size)]
        .into_iter()
        .flatten()
        .map(|part| esc(&part))
        .collect();
    if !allocation.is_empty() {
        rows.push(row("Allocation", allocation.join(" · ")));
    }
    if fp.seeded == Some(true) {
        rows.push(row("Seeded", "yes (pre-frame / initial version)"));
    }
    if let Some(op) = set_text(&fp.load_op) {
        rows.push(row("loadOp", esc(&op)));
    }
    if let Some(op) = set_text(&fp.store_op) {
        rows.push(row("storeOp", esc(&op)));
    }
    if let Some(slot) = set_text(&fp.slot) {
        rows.push(row(
            "Binding slot",
            format!(r#"<span class="mono">{}</span>"#, esc(&slot)),
        ));
    }
    if let Some(guard) = set_text(&fp.guard) {
        rows.push(row("Guard", format!("{} [authored]", esc(&guard))));
    }
    if let Some(coalesces) = &fp.coalesces {
        let caption =
            or_empty(set_text(&coalesces.caption).map(|text| format!(" — {}", esc(&text))));
        rows.push(row(
            "Coalescing",
            format!(
                "[{}] {}{caption}",
                esc(coalesces.proof.as_str()),
                esc(&coalesces.proof_detail)
            ),
        ));
    }
    if let Some(status) = fp.revision_status {
        rows.push(row(
            "Revision status",
            format!(
                "{}{}{}",
                caution_unless_matched(status),
                esc(status.as_str()),
                parenthesised(&fp.revision_detail)
            ),
        ));
    }
    for measurement in &fp.measurements {
        rows.push(frame_measurement_row(
            measurement.revision_status,
            measurement.recorded_ops,
            measurement.encoded_passes,
            measurement.duration_us,
            measurement.scope.as_str(),
            &measurement.scenario_label,
        ));
    }
    if let Some(hazard) = hazard {
        rows.push(row(
            "Consistency hazard",
            format!(r#"<span class="fault">{}</span>"#, esc(hazard)),
        ));
    }
    rows
}

fn frame_measurement_row(
    revision_status: InputRevisionStatus,
    recorded_ops: Option<f64>,
    encoded_passes: Option<f64>,
    duration_us: Option<f64>,
    scope: &str,
    scenario_label: &str,
) -> (String, String) {
    let records = match recorded_ops {
        Some(count) => format!("{} records", num(count)),
        None => "unmeasured records".to_string(),
    };
    let passes = match encoded_passes {
        Some(count) => format!(
            "{} GPU {}",
            num(count),
            if count == 1.0 { "pass" } else { "passes" }
        ),
        None => "unmeasured GPU passes".to_string(),
    };
    let timestamps = match duration_us {
        Some(duration) => format!("{} µs", num(duration)),
        None => "unmeasured".to_string(),
    };
    row(
        "Measured",
        format!(
            r#"{}{} → {} · timestamps: {} · scope: {} · <span class="mono">{}</span>"#,
            caution_unless_matched(revision_status),
            esc(&records),
            esc(&passes),
            esc(&timestamps),
            esc(scope),
            esc(scenario_label)
        ),
    )
}

/// The panel of a lane, box or arrow, and of any panel without the data of its own kind.
fn element_panel<'a>(
    p: &'a ReportPanel,
    notes: &ElementNotes<'a>,
    code: &mut CodeCache<'a>,
) -> Result<String, HighlightError> {
    let explore = code.explore_items(&p.explore)?;
    let is_lane = p.kind == PanelKind::Lane;
    let marker = p.marker.map(PanelMarker::as_str);
    let pill = if notes.single && !is_lane {
        String::new()
    } else {
        format!(
            r#"<span class="pill {}">{}</span>"#,
            marker.unwrap_or(""),
            if is_lane {
                "lane"
            } else {
                marker.unwrap_or("unmarked")
            }
        )
    };
    let proof_pill = or_empty(p.arrow_proof.as_ref().map(|proof| {
        let meta = proof_display(proof.proof);
        format!(
            r#"<span class="pill {}">{}</span>"#,
            meta.pill_class,
            esc(meta.label)
        )
    }));
    let moved = or_empty(p.moved.as_ref().map(|m| {
        let end = |name: &Option<String>| esc(name.as_deref().unwrap_or_default());
        format!("<p>{} → {}</p>", end(&m.from), end(&m.to))
    }));
    let mut extra = String::new();
    for text in [
        notes.box_sub_by_panel.get(p.id.as_str()),
        notes.authored_arrow_by_panel.get(p.id.as_str()),
    ]
    .into_iter()
    .flatten()
    {
        if !text.is_empty() && p.authored.as_ref().and_then(Raw::as_str) != Some(*text) {
            extra.push_str(&format!(
                r#"<p><span class="au">authored</span>{}</p>"#,
                esc(text)
            ));
        }
    }
    let lane = if is_lane {
        let context = match truthy(&p.context) {
            Some(context) => format!("Execution context {}. ", esc(context)),
            None => "No execution context: this lane rests on its anchor alone. ".to_string(),
        };
        format!(r#"<p class="hint">{context}The code that creates this lane:</p>"#)
    } else {
        String::new()
    };
    let message = or_empty(p.message.as_ref().map(|m| {
        format!(
            r#"<p class="hint">Message {}: {} → {}, {}.</p>"#,
            esc(&m.id),
            esc(&m.from),
            esc(&m.to),
            esc(&m.movement)
        )
    }));
    let proof = or_empty(
        p.arrow_proof
            .as_ref()
            .map(super::contracts::arrow_proof_list),
    );
    Ok(format!(
        r#"<section class="pn" id="p-{}" hidden>{pill}{proof_pill}<h3>{}</h3>{moved}{}{extra}{lane}{message}{proof}{}{}</section>"#,
        esc(&p.id),
        esc(&p.title),
        authored(&p.authored),
        code.snippets(&p.code)?,
        explore_details(&explore)
    ))
}
