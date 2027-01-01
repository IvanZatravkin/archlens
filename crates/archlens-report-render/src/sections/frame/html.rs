use super::picture::frame_svg;
use crate::contract_svg::esc_svg;
use crate::elk::ElkLayout;
use crate::html_values::{caution_unless_matched, or_empty, parenthesised, set_text};
use archlens_core::connectors::model::GpuFrameMeasuredFlags;
use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::truthy;
use archlens_report_model::model::format_scenario_summary;
use archlens_report_model::sections::ReportFrame;

const FRAME_LEGEND: &str = r#"<div class="legend frame-legend"><span class="f-write"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L21,5"/><path class="tip" d="M20,0L30,5L20,10z"/></svg>write</span><span class="f-read"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L25,5"/><path class="tip-open" d="M19,1L27,5L19,9"/></svg>read</span><span class="f-upload"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L20,5"/><path class="tip" d="M20,5L25,1L30,5L25,9z"/></svg>upload</span><span class="f-fault"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L21,5"/><path class="tip" d="M20,0L30,5L20,10z"/></svg>fault</span><span>proof: call-shape · consistency · measured · authored; click any pass, resource or arrow for source</span></div>"#;

fn measured_flag(name: &str, measured: bool) -> String {
    format!(
        "{name}: {}",
        if measured { "measured" } else { "unmeasured" }
    )
}

fn measured_flags(flags: &GpuFrameMeasuredFlags) -> String {
    [
        measured_flag("passCounts", flags.pass_counts),
        measured_flag("timestamps", flags.timestamps),
        measured_flag("resourceAccesses", flags.resource_accesses),
    ]
    .join(" · ")
}

pub(in crate::sections) fn html(
    frame: &ReportFrame,
    elk: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    let caption =
        or_empty(set_text(&frame.caption).map(|c| format!(r#"<p class="hint">{}</p>"#, esc(&c))));
    let runs: String = frame
        .gpu_runs
        .iter()
        .map(|r| {
            let missing = or_empty(
                truthy(&r.missing_reason)
                    .map(|m| format!(r#"<span class="caution">{}</span>"#, esc(m))),
            );
            let unmatched = if r.unmatched_passes.is_empty() {
                String::new()
            } else {
                format!(
                    r#"<span class="hint">unmatched passes: {}</span>"#,
                    esc(&r.unmatched_passes.join(", "))
                )
            };
            format!(
                r#"<div class="frame-run"><span><b>gpu-frame</b> <span class="mono">{}</span></span><span>backend: {}</span><span>scope: <b>{}</b></span><span>revision: {}{}{}</span><span>scenario: <span class="mono">{}</span></span><span>{}</span>{missing}{unmatched}</div>"#,
                esc(r.source_path.as_deref().unwrap_or("none")),
                esc(&r.backend),
                esc(r.scope.as_str()),
                caution_unless_matched(r.revision_status),
                esc(r.revision_status.as_str()),
                parenthesised(&r.revision_detail),
                esc(&format_scenario_summary(&r.scenario)),
                esc(&measured_flags(&r.measured))
            )
        })
        .collect();
    let runs = if runs.is_empty() {
        r#"<p class="hint">No <span class="mono">gpu-frame</span> input attached; pass counts are unmeasured.</p>"#.to_string()
    } else {
        format!(r#"<div class="frame-runs">{runs}</div>"#)
    };
    let svg = frame_svg(frame, elk)?;
    let hazards: String = frame
        .hazards
        .iter()
        .map(|h| {
            format!(
                r#"<li class="fault"><b>[{}]</b> {}</li>"#,
                esc(h.proof.as_str()),
                esc(&h.message)
            )
        })
        .collect();
    let hazards = if hazards.is_empty() {
        r#"<p class="hint">YAML consistency (order and versions, not code proof): 0 hazards [consistency].</p>"#.to_string()
    } else {
        format!(r#"<ul class="frame-hazards">{hazards}</ul>"#)
    };
    Ok(format!(
        r#"<section class="picture frame-section"><h2>{}</h2>{caption}{runs}{FRAME_LEGEND}<div class="frame-scroll">{svg}</div>{hazards}</section>"#,
        esc_svg(Some(&frame.title))
    ))
}
