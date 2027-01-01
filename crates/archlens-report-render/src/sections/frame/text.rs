mod ledger;

pub(in crate::sections) use ledger::ledger;

use crate::text_ledger::{Panels, Writer, at_code, not_matched, prefixed_raw, printed_value, tag};
use archlens_core::js::number_to_string;
use archlens_report_model::doc::Raw;
use archlens_report_model::js_raw::{inline, raw_truthy, truthy};
use archlens_report_model::model::format_scenario_summary;
use archlens_report_model::records::{FrameStepMeasurement, ProofLevel, ReportPanel};
use archlens_report_model::sections::{
    FrameAccessModel, FrameGpuRun, FrameResourceVersionNode, FrameStepModel, ReportFrame,
};
use indexmap::IndexSet;

fn format_frame_measurement(m: &FrameStepMeasurement) -> String {
    let records = match m.recorded_ops {
        Some(ops) => format!("{} records", number_to_string(ops)),
        None => "unmeasured records".to_string(),
    };
    let passes = match m.encoded_passes {
        Some(passes) => format!(
            "{} GPU {}",
            number_to_string(passes),
            if passes == 1.0 { "pass" } else { "passes" }
        ),
        None => "unmeasured GPU passes".to_string(),
    };
    let count_proof = if m.recorded_ops.is_some() && m.encoded_passes.is_some() {
        "measured"
    } else {
        "unmeasured"
    };
    let timestamps = match m.duration_us {
        Some(us) => format!("{}us [measured]", number_to_string(us)),
        None => "unmeasured".to_string(),
    };
    let detail =
        truthy(&m.revision_detail).map_or_else(String::new, |d| format!(" ({})", inline(d)));
    let executed = match m.executed {
        None => "",
        Some(true) => " executed=yes",
        Some(false) => " executed=no",
    };
    let ops: String = [("loadOp", &m.load_op), ("storeOp", &m.store_op)]
        .into_iter()
        .filter_map(|(name, value)| truthy(value).map(|v| format!(" {name}={v}")))
        .collect();
    format!(
        "    {} ({}): {records} → {passes} [{count_proof}] timestamps={timestamps} source={} revision={}{}{detail}{executed}{ops}",
        m.scenario_label,
        m.scope.as_str(),
        m.source_path.as_deref().unwrap_or("none"),
        m.revision_status.as_str(),
        not_matched(m.revision_status),
    )
}

fn format_frame_gpu_run(run: &FrameGpuRun) -> String {
    let detail =
        truthy(&run.revision_detail).map_or_else(String::new, |d| format!(" ({})", inline(d)));
    let yes = |flag: bool| if flag { "yes" } else { "no" };
    let missing =
        truthy(&run.missing_reason).map_or_else(String::new, |r| format!(" ({})", inline(r)));
    let command =
        truthy(&run.command).map_or_else(String::new, |c| format!(" command={}", inline(c)));
    format!(
        "  gpu-frame: source={} backend={} scope={} revision={}{}{detail} scenario={} measured=[passCounts={}, timestamps={}, resourceAccesses={}]{missing}{command}",
        run.source_path.as_deref().unwrap_or("none"),
        run.backend,
        run.scope.as_str(),
        run.revision_status.as_str(),
        not_matched(run.revision_status),
        format_scenario_summary(&run.scenario),
        yes(run.measured.pass_counts),
        yes(run.measured.timestamps),
        yes(run.measured.resource_accesses),
    )
}

fn format_frame_resource(
    resource: &FrameResourceVersionNode,
    panel: Option<&ReportPanel>,
) -> String {
    let frame = panel.and_then(|p| p.frame.as_ref());
    let proof = frame.map_or(ProofLevel::Authored, |f| f.proof);
    let detail = frame.map_or("authored resource declaration", |f| &f.proof_detail);
    let meta: String = [
        frame
            .and_then(|f| raw_truthy(&f.format))
            .map(|v| format!(" format={}", printed_value(v))),
        frame
            .and_then(|f| raw_truthy(&f.size))
            .map(|v| format!(" size={}", printed_value(v))),
        (resource.seeded == Some(true)).then(|| " seeded".to_string()),
    ]
    .into_iter()
    .flatten()
    .collect();
    let sub = truthy(&resource.sub).map_or_else(String::new, |s| format!(" ({s})"));
    format!(
        "    version {} \"{}\" resource={} version={}{sub}{meta} {} ({}){}",
        resource.id,
        resource.title,
        resource.resource,
        printed_value(&resource.version),
        tag(proof),
        inline(detail),
        if resource.hazard == Some(true) {
            " HAZARD"
        } else {
            ""
        }
    )
}

fn panel_marker(panel: Option<&ReportPanel>) -> &'static str {
    let marker = panel.and_then(|p| p.marker);
    marker.map_or("unmarked", |m| m.as_str())
}

fn format_frame_step(
    step: &FrameStepModel,
    panel: Option<&ReportPanel>,
    single: bool,
    code: &[String],
) -> String {
    let marker = if single {
        String::new()
    } else {
        format!(" [{}]", panel_marker(panel))
    };
    let proof = panel
        .and_then(|p| p.frame.as_ref())
        .map_or_else(String::new, |f| {
            let detail = if f.proof_detail.is_empty() {
                String::new()
            } else {
                format!(" ({})", inline(&f.proof_detail))
            };
            format!(" {}{detail}", tag(f.proof))
        });
    let hazard = if step.hazard == Some(true) {
        " HAZARD"
    } else {
        ""
    };
    format!(
        "  pass {}. {} \"{}\" [{}]{marker}{proof}{hazard}{}",
        step.order + 1,
        step.id,
        printed_value(&step.title),
        printed_value(&step.kind),
        at_code(code)
    )
}

fn format_frame_access(access: &FrameAccessModel, code: &[String]) -> Vec<String> {
    let ops: String = [
        ("loadOp", &access.load_op),
        ("storeOp", &access.store_op),
        ("slot", &access.slot),
    ]
    .into_iter()
    .map(|(name, value)| prefixed_raw(&format!(" {name}="), value))
    .collect();
    let shown = &access.resource_title;
    let same = matches!(shown, Raw::Str(title) if *title == access.resource);
    let title = if shown.truthy() && !same {
        format!(" resource=\"{}\"", printed_value(shown))
    } else {
        String::new()
    };
    let hazard = if access.hazard == Some(true) {
        " HAZARD"
    } else {
        ""
    };
    let line = format!(
        "    {} {}@{} mode={}{ops}{title} [{}] ({}){hazard}{}",
        access.direction.as_str(),
        access.resource,
        printed_value(&access.version),
        access.mode,
        access.proof.as_str(),
        inline(&access.proof_detail),
        at_code(code)
    );
    match raw_truthy(&access.caption) {
        Some(caption) => vec![line, format!("      authored: {}", printed_value(caption))],
        None => vec![line],
    }
}

fn resource_versions_header(resources: &[FrameResourceVersionNode]) -> String {
    let distinct: IndexSet<&str> = resources.iter().map(|r| r.resource.as_str()).collect();
    let noun = if distinct.len() == 1 {
        "resource"
    } else {
        "resources"
    };
    format!(
        "resource versions ({} across {} {noun}):",
        resources.len(),
        distinct.len()
    )
}

pub(in crate::sections) fn text(frame: &ReportFrame, w: &mut Writer, panels: &Panels<'_>) {
    let panel = |id: &str| panels.get(id).copied();
    let single = w.single;
    w.raw("");
    w.emit(
        "frame:header",
        format!(
            "frame \"{}\" ({})",
            printed_value(&frame.title),
            frame.side.as_str()
        ),
    );
    w.emit(
        "frame:header",
        "  pass order: authored order from the report; this is not a runtime trace".to_string(),
    );
    if let Some(caption) = raw_truthy(&frame.caption) {
        let caption = printed_value(caption);
        w.emit("frame:header", format!("  authored: {caption}"));
    }
    if frame.gpu_runs.is_empty() {
        w.emit(
            "frame:gpus",
            "  gpu-frame: none (no gpu-frame input attached)".to_string(),
        );
    }
    for (i, run) in frame.gpu_runs.iter().enumerate() {
        let key = format!("frame:gpu:{i}");
        w.emit(&key, format_frame_gpu_run(run));
        if !run.unmatched_passes.is_empty() {
            w.emit(
                &key,
                format!(
                    "    unmatched gpu-frame passes: {}",
                    run.unmatched_passes.join(", ")
                ),
            );
        }
    }
    if !frame.resources.is_empty() {
        w.emit(
            "frame:resources",
            format!("  {}", resource_versions_header(&frame.resources)),
        );
        for r in &frame.resources {
            let resource_panel = panel(&r.panel_id);
            let key = format!("frame:res:{}", r.id);
            w.emit(&key, format_frame_resource(r, resource_panel));
            if let Some(authored) = resource_panel.and_then(|p| raw_truthy(&p.authored)) {
                let authored = printed_value(authored);
                w.emit(&key, format!("      authored: {authored}"));
            }
            w.indented_snippets(&key, resource_panel, "      ");
        }
    }
    for step in &frame.steps {
        let step_panel = panel(&step.panel_id);
        let key = format!("frame:step:{}", step.id);
        let code = w.snippets(&key, step_panel);
        w.emit(&key, format_frame_step(step, step_panel, single, &code));
        for m in &step.measurements {
            w.emit(&key, format_frame_measurement(m));
        }
        if let Some(caption) = raw_truthy(&step.caption) {
            let caption = printed_value(caption);
            w.emit(&key, format!("    authored: {caption}"));
        }
        if let Some(c) = &step.coalesces {
            w.emit(
                &key,
                format!("    coalesces: [{}] ({})", c.proof.as_str(), c.proof_detail),
            );
            if let Some(caption) = raw_truthy(&c.caption) {
                let caption = printed_value(caption);
                w.emit(&key, format!("      authored: {caption}"));
            }
        }
        if let Some(guard) = raw_truthy(&step.guard) {
            let guard = printed_value(guard);
            w.emit(&key, format!("    guard: {guard} [authored]"));
        }
        for access in step.writes.iter().chain(&step.reads) {
            let key = format!("frame:access:{}", access.id);
            let code = w.snippets(&key, panel(&access.panel_id));
            for line in format_frame_access(access, &code) {
                w.emit(&key, line);
            }
        }
    }
    w.raw("  hazards (YAML consistency, not code proof):");
    if frame.hazards.is_empty() {
        w.emit("frame:hazards", "    none [consistency]".to_string());
    }
    for h in &frame.hazards {
        w.emit(
            "frame:hazards",
            format!(
                "    HAZARD [{}] {}: {}",
                h.proof.as_str(),
                h.kind.as_str(),
                h.message
            ),
        );
    }
}
