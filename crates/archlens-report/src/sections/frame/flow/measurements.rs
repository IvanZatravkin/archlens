use archlens_core::FrameCallShapeConfig;
use archlens_core::connectors::model::{
    ConnectorResult, GpuFrameFacts, GpuFrameMeasuredFlags, GpuFramePassFact, GpuFrameScenario,
    RevisionCheck,
};
use archlens_core::{as_measured_list, js};
use indexmap::IndexMap;

use crate::facts::ReportFacts;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::{
    CallShapeRule, FlowSide, FrameScope, FrameStepMeasurement, InputRevisionStatus, ResolvedAnchor,
};

use super::spec::{DEFAULT_VERSION, version_of};
use archlens_report_model::model::format_scenario_summary;
use archlens_report_model::sections::FrameGpuRun;

/// Coalescing is measured only when the GPU encoded fewer passes than it recorded ops.
pub(super) fn coalescing_measured(pass: &GpuFramePassFact) -> bool {
    matches!(
        (pass.recorded_ops, pass.encoded_passes),
        (Some(recorded), Some(encoded)) if encoded < recorded
    )
}

pub(super) fn input_path(result: &ConnectorResult<GpuFrameFacts>) -> Option<&str> {
    result.checks.inputs.first()?.path.as_deref()
}

pub(super) fn gpu_source_path(result: &ConnectorResult<GpuFrameFacts>) -> Option<&str> {
    input_path(result).or_else(|| result.facts.as_ref()?.source_path.as_deref())
}

pub(super) fn gpu_inputs<'a>(
    facts: &ReportFacts<'a>,
    side: FlowSide,
) -> Vec<&'a ConnectorResult<GpuFrameFacts>> {
    let sides = facts.data.gpu_frame.as_ref();
    as_measured_list(sides.and_then(|sides| match side {
        FlowSide::Base => sides.base.as_ref(),
        FlowSide::Head => sides.head.as_ref(),
    }))
}

/// The gpu-frame inputs a frame may draw from: all of the side's, or only the one `source` names.
pub(super) fn gpu_results<'a>(
    facts: &ReportFacts<'a>,
    side: FlowSide,
    source: Option<&Raw>,
) -> Vec<&'a ConnectorResult<GpuFrameFacts>> {
    let mut results = gpu_inputs(facts, side);
    if let Some(source) = source
        .and_then(Raw::as_str)
        .filter(|source| !js::js_trim(source).is_empty())
    {
        results.retain(|result| gpu_source_path(result) == Some(source));
    }
    results
}

pub(super) fn call_shape_rules<'a>(facts: &ReportFacts<'a>) -> &'a [FrameCallShapeConfig] {
    facts
        .data
        .frame_config
        .as_ref()
        .and_then(|config| config.call_shapes.as_deref())
        .unwrap_or_default()
}

fn short(revision: &str) -> String {
    js::utf16_slice(revision, 0, Some(9))
}

pub(super) fn revision_detail(revision: &RevisionCheck) -> String {
    let actual = revision.actual_revision.as_deref();
    let expected = revision
        .expected_revision
        .as_deref()
        .map(short)
        .unwrap_or_else(|| "unknown".into());
    match revision.status.as_str() {
        "matched" => actual.map(short).unwrap_or_else(|| "matched".into()),
        "mismatch" => format!(
            "{} does not match capture {} {expected}",
            actual.unwrap_or("unknown"),
            revision.expected_side.as_deref().unwrap_or("head"),
        ),
        "unchecked" => format!(
            "{} (capture revision unavailable)",
            actual.unwrap_or("input")
        ),
        _ => format!("no revision recorded (expected {expected})"),
    }
}

pub(super) fn pass_count_words(recorded: Option<f64>, encoded: Option<f64>) -> String {
    let records = recorded.map_or_else(
        || "unmeasured records".into(),
        |count| format!("{} records", js::number_to_string(count)),
    );
    let passes = encoded.map_or_else(
        || "unmeasured GPU passes".into(),
        |count| {
            let noun = if count == 1.0 { "pass" } else { "passes" };
            format!("{} GPU {noun}", js::number_to_string(count))
        },
    );
    format!("{records} → {passes}")
}

pub(super) type GpuPasses<'a> =
    IndexMap<&'a str, Vec<(&'a ConnectorResult<GpuFrameFacts>, &'a GpuFramePassFact)>>;

/// The step whose accesses are being checked.
pub(super) struct StepContext<'s, 'a> {
    pub(super) what: &'s str,
    pub(super) anchors: &'s [ResolvedAnchor],
    pub(super) measured: &'s [(&'a ConnectorResult<GpuFrameFacts>, &'a GpuFramePassFact)],
}

pub(super) struct ProofInputs<'a, 'f> {
    pub(super) facts: &'a ReportFacts<'f>,
    pub(super) rules: &'a [CallShapeRule],
}

pub(super) fn observed_in_trace(
    measured: &[(&ConnectorResult<GpuFrameFacts>, &GpuFramePassFact)],
    access: &RawMap,
    mode: &str,
) -> bool {
    let resource = access.get("resource").and_then(Raw::as_str);
    let version = version_of(access);
    let slot = access.get("slot");
    measured.iter().any(|(result, pass)| {
        result
            .facts
            .as_ref()
            .is_some_and(|facts| facts.measured.resource_accesses)
            && pass.accesses.iter().flatten().any(|seen| {
                Some(seen.resource.as_str()) == resource
                    && seen.mode == mode
                    && version.as_str() == Some(seen.version.as_deref().unwrap_or(DEFAULT_VERSION))
                    && match (&seen.slot, slot) {
                        (Some(seen), Some(slot)) => slot.as_str() == Some(seen.as_str()),
                        _ => true,
                    }
            })
    })
}

pub(super) fn side_name(side: FlowSide) -> &'static str {
    match side {
        FlowSide::Base => "base",
        FlowSide::Head => "head",
    }
}

pub(super) fn scope_of(scope: &str) -> FrameScope {
    if scope == FrameScope::FullFrame.as_str() {
        FrameScope::FullFrame
    } else {
        FrameScope::Partial
    }
}

pub(super) fn revision_status(revision: &RevisionCheck) -> InputRevisionStatus {
    InputRevisionStatus::ALL
        .iter()
        .copied()
        .find(|status| status.as_str() == revision.status)
        .unwrap_or(InputRevisionStatus::Unchecked)
}

pub(super) fn gpu_run(
    result: &ConnectorResult<GpuFrameFacts>,
    step_passes: &[&str],
) -> FrameGpuRun {
    let source_path = gpu_source_path(result)
        .filter(|path| !path.is_empty())
        .map(str::to_string);
    let revision = &result.checks.revision;
    let Some(facts) = &result.facts else {
        let reason = result
            .status_lines
            .iter()
            .find(|line| line.starts_with("Missing input:"))
            .or_else(|| {
                result
                    .checks
                    .missing_inputs
                    .first()
                    .map(|missing| &missing.impact)
            })
            .cloned()
            .unwrap_or_else(|| "gpu-frame input unavailable".into());
        return FrameGpuRun {
            source_path,
            backend: "unknown".into(),
            scope: FrameScope::Partial,
            scenario: GpuFrameScenario::new(),
            measured: GpuFrameMeasuredFlags {
                pass_counts: false,
                timestamps: false,
                resource_accesses: false,
            },
            revision_status: revision_status(revision),
            revision_detail: Some(revision_detail(revision)),
            missing_reason: Some(reason),
            command: None,
            unmatched_passes: Vec::new(),
        };
    };
    FrameGpuRun {
        source_path,
        backend: facts.backend.clone(),
        scope: scope_of(&facts.scope),
        scenario: facts.scenario.clone(),
        measured: facts.measured.clone(),
        revision_status: revision_status(revision),
        revision_detail: Some(revision_detail(revision)),
        missing_reason: None,
        command: facts.command.clone().filter(|command| !command.is_empty()),
        unmatched_passes: facts
            .passes
            .iter()
            .filter(|pass| !step_passes.contains(&pass.id.as_str()))
            .map(|pass| pass.id.clone())
            .collect(),
    }
}

pub(super) fn measurements(
    results: &[&ConnectorResult<GpuFrameFacts>],
    key: Option<&str>,
) -> Vec<FrameStepMeasurement> {
    let mut out = Vec::new();
    for result in results {
        let Some(facts) = &result.facts else {
            continue;
        };
        for pass in facts
            .passes
            .iter()
            .filter(|pass| Some(pass.id.as_str()) == key)
        {
            out.push(FrameStepMeasurement {
                source_path: gpu_source_path(result)
                    .filter(|path| !path.is_empty())
                    .map(str::to_string),
                scenario_label: format_scenario_summary(&facts.scenario),
                scope: scope_of(&facts.scope),
                revision_status: revision_status(&result.checks.revision),
                revision_detail: Some(revision_detail(&result.checks.revision)),
                recorded_ops: pass.recorded_ops.map(|count| count as f64),
                encoded_passes: pass.encoded_passes.map(|count| count as f64),
                duration_us: pass.duration_us,
                executed: pass.executed,
                load_op: pass.load_op.clone(),
                store_op: pass.store_op.clone(),
            });
        }
    }
    out
}
