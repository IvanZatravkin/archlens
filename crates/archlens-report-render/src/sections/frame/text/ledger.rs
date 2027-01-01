use super::{
    format_frame_gpu_run, format_frame_measurement, panel_marker, resource_versions_header,
};
use crate::text_ledger::{Panels, Verifier, prefixed_raw, printed_value, tag};
use archlens_report_model::js_raw::raw_truthy;
use archlens_report_model::sections::ReportFrame;

pub(in crate::sections) fn ledger(
    frame: &ReportFrame,
    check: &mut Verifier<'_>,
    panels: &Panels<'_>,
) {
    let single = check.single;
    ledger_header(frame, check);
    ledger_gpu_runs(frame, check);
    ledger_resources(frame, check, panels);
    ledger_steps(frame, check, panels, single);
    ledger_hazards(frame, check);
}

fn ledger_header(frame: &ReportFrame, check: &mut Verifier<'_>) {
    check.lines(
        "frame:header",
        "frame header",
        &[
            format!(
                "frame \"{}\" ({})",
                printed_value(&frame.title),
                frame.side.as_str()
            ),
            "pass order: authored order from the report; this is not a runtime trace".to_string(),
            prefixed_raw("", &frame.caption),
        ],
    );
}

fn ledger_gpu_runs(frame: &ReportFrame, check: &mut Verifier<'_>) {
    if frame.gpu_runs.is_empty() {
        check.lines(
            "frame:gpus",
            "gpu-frame none",
            &["gpu-frame: none (no gpu-frame input attached)".to_string()],
        );
    }
    for (i, run) in frame.gpu_runs.iter().enumerate() {
        let unmatched = if run.unmatched_passes.is_empty() {
            String::new()
        } else {
            format!(
                "unmatched gpu-frame passes: {}",
                run.unmatched_passes.join(", ")
            )
        };
        check.lines(
            &format!("frame:gpu:{i}"),
            &format!("gpu-frame run {}", i + 1),
            &[format_frame_gpu_run(run), unmatched],
        );
    }
}

fn ledger_resources(frame: &ReportFrame, check: &mut Verifier<'_>, panels: &Panels<'_>) {
    let panel = |id: &str| panels.get(id).copied();
    if !frame.resources.is_empty() {
        check.lines(
            "frame:resources",
            "frame resource versions header",
            &[resource_versions_header(&frame.resources)],
        );
        for r in &frame.resources {
            let key = format!("frame:res:{}", r.id);
            let label = format!("frame resource {}", r.id);
            let resource_panel = panel(&r.panel_id);
            check.lines(
                &key,
                &label,
                &[
                    format!(
                        "version {} \"{}\" resource={} version={}",
                        r.id,
                        r.title,
                        r.resource,
                        printed_value(&r.version)
                    ),
                    resource_panel
                        .map_or_else(String::new, |p| prefixed_raw("authored: ", &p.authored)),
                ],
            );
            check.snippets(&key, &label, resource_panel);
        }
    }
}

fn ledger_steps(frame: &ReportFrame, check: &mut Verifier<'_>, panels: &Panels<'_>, single: bool) {
    let panel = |id: &str| panels.get(id).copied();
    for step in &frame.steps {
        let step_panel = panel(&step.panel_id);
        let key = format!("frame:step:{}", step.id);
        let label = format!("frame step {}", step.id);
        let marker = if single {
            String::new()
        } else {
            format!(" [{}]", panel_marker(step_panel))
        };
        let coalesces = step.coalesces.as_ref();
        let mut needles = vec![
            format!(
                "pass {}. {} \"{}\" [{}]{marker}",
                step.order + 1,
                step.id,
                printed_value(&step.title),
                printed_value(&step.kind)
            ),
            step_panel
                .and_then(|p| p.frame.as_ref())
                .map_or_else(String::new, |f| tag(f.proof)),
            hazard_needle(step.hazard),
            raw_truthy(&step.guard).map_or_else(String::new, |g| {
                format!("guard: {} [authored]", printed_value(g))
            }),
            prefixed_raw("authored: ", &step.caption),
            coalesces.map_or_else(String::new, |c| {
                format!("coalesces: [{}]", c.proof.as_str())
            }),
            coalesces.map_or_else(String::new, |c| prefixed_raw("authored: ", &c.caption)),
        ];
        needles.extend(step.measurements.iter().map(format_frame_measurement));
        check.lines(&key, &label, &needles);
        check.snippets(&key, &label, step_panel);
        for access in step.writes.iter().chain(&step.reads) {
            let key = format!("frame:access:{}", access.id);
            let label = format!("frame access {}", access.id);
            check.lines(
                &key,
                &label,
                &[
                    format!(
                        "{} {}@{} mode={}",
                        access.direction.as_str(),
                        access.resource,
                        printed_value(&access.version),
                        access.mode
                    ),
                    format!("[{}]", access.proof.as_str()),
                    prefixed_raw("authored: ", &access.caption),
                ],
            );
            check.snippets(&key, &label, panel(&access.panel_id));
        }
    }
}

fn ledger_hazards(frame: &ReportFrame, check: &mut Verifier<'_>) {
    let hazards: Vec<String> = if frame.hazards.is_empty() {
        vec!["none [consistency]".to_string()]
    } else {
        frame
            .hazards
            .iter()
            .map(|h| {
                format!(
                    "HAZARD [{}] {}: {}",
                    h.proof.as_str(),
                    h.kind.as_str(),
                    h.message
                )
            })
            .collect()
    };
    check.lines("frame:hazards", "frame hazards", &hazards);
}

fn hazard_needle(hazard: Option<bool>) -> String {
    if hazard == Some(true) {
        "HAZARD".to_string()
    } else {
        String::new()
    }
}
