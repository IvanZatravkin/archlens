mod resources;

use indexmap::IndexMap;

use crate::facts::ReportFacts;
use crate::resolution::{SnippetSource, panel_slug};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{
    AccessDirection, FrameCheckState, FrameCoalesces, FramePanelRole, FrameProofLevel,
    FrameStepMeasurement, InputRevisionStatus, ProofLevel, ReportPanel,
};

use super::measurements::{gpu_results, gpu_run, measurements, pass_count_words};
use super::panels::{frame_panel, panel_info};
use super::shape::{anchored_call_shape, snippet_text};
use super::spec::{pass_key, truthy, value_or};
use archlens_report_model::sections::{FrameResourceVersionNode, FrameStepModel, ReportFrame};

/// The maps of a list, each with its authored `id`.
fn identified(list: Option<&Raw>) -> impl Iterator<Item = (&str, &RawMap)> {
    list.and_then(Raw::as_list)
        .into_iter()
        .flat_map(|list| &list.items)
        .filter_map(Raw::as_map)
        .filter_map(|map| Some((map.get("id")?.as_str()?, map)))
}

struct Resolver<'c, 'a> {
    checked: &'c FrameCheckState,
    facts: &'c ReportFacts<'a>,
    resources: IndexMap<&'c str, &'c RawMap>,
    versions: IndexMap<String, FrameResourceVersionNode>,
    panels: &'c mut Vec<ReportPanel>,
    snippets: &'c mut dyn SnippetSource,
}

impl Resolver<'_, '_> {
    fn step_coalesces(
        step: &RawMap,
        claim: Option<&archlens_report_model::records::CheckedCoalesce>,
        measurements: &[FrameStepMeasurement],
        counted: &str,
    ) -> Option<FrameCoalesces> {
        match claim {
            Some(claim) => Some(FrameCoalesces {
                proof: claim.proof,
                proof_detail: if counted.is_empty() {
                    claim.proof_detail.clone()
                } else {
                    counted.to_string()
                },
                caption: step
                    .get("coalesces")
                    .and_then(Raw::as_map)
                    .and_then(|authored| truthy(authored, "caption")),
            }),
            None => measurements.first().map(|first| FrameCoalesces {
                proof: if first.recorded_ops.is_some() || first.encoded_passes.is_some() {
                    ProofLevel::Measured
                } else {
                    ProofLevel::Authored
                },
                proof_detail: counted.to_string(),
                caption: None,
            }),
        }
    }

    fn step_proof(
        &self,
        step_anchors: &[archlens_report_model::records::ResolvedAnchor],
        measurements: &[FrameStepMeasurement],
        counted: String,
    ) -> (FrameProofLevel, String) {
        let found = (!step_anchors.is_empty())
            .then(|| {
                anchored_call_shape(&snippet_text(self.facts, step_anchors), &self.checked.rules)
            })
            .flatten();
        let proof = if measurements
            .iter()
            .any(|m| m.recorded_ops.is_some() && m.encoded_passes.is_some())
        {
            ProofLevel::Measured
        } else if found.is_some() {
            ProofLevel::CallShape
        } else {
            ProofLevel::Authored
        };
        let detail = if !measurements.is_empty() {
            counted
        } else if let Some(found) = found {
            format!("matched {found}")
        } else if step_anchors.is_empty() {
            "authored pass step".into()
        } else {
            "anchored pass entry; no call-shape pattern matched".into()
        };
        (proof, detail)
    }

    fn step(
        &mut self,
        order: usize,
        step_id: &str,
        step: &RawMap,
        measurements: Vec<FrameStepMeasurement>,
    ) -> FrameStepModel {
        let reads = resources::accesses(self, step, step_id, AccessDirection::Read);
        let writes = resources::accesses(self, step, step_id, AccessDirection::Write);
        let checked = self.checked;
        let step_anchors = checked
            .step_anchors
            .get(&step.id)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let claim = checked.coalesce_anchors.get(&step.id);
        let mut all_anchors = step_anchors.to_vec();
        all_anchors.extend(claim.iter().flat_map(|claim| claim.anchors.iter().cloned()));

        let counted = measurements
            .iter()
            .map(|m| {
                format!(
                    "{}: {}",
                    m.scenario_label,
                    pass_count_words(m.recorded_ops, m.encoded_passes)
                )
            })
            .collect::<Vec<_>>()
            .join("; ");
        let coalesces = Self::step_coalesces(step, claim, &measurements, &counted);
        let (proof, detail) = self.step_proof(step_anchors, &measurements, counted);

        let hazards = checked
            .hazards
            .iter()
            .filter(|h| h.step_id == step_id)
            .map(|h| h.message.as_str())
            .collect::<Vec<_>>();
        let panel_id = panel_slug(&format!("frame-step-{step_id}"));
        let worst = measurements
            .iter()
            .find(|m| m.revision_status != InputRevisionStatus::Matched)
            .or_else(|| measurements.first());
        let title = value_or(step, "title", step_id);
        let kind = value_or(step, "kind", "");
        let guard = truthy(step, "guard");
        let caption = truthy(step, "caption");

        let mut info = panel_info(FramePanelRole::Step, proof, &detail);
        info.kind = Some(kind.clone());
        info.guard = guard.clone();
        info.coalesces = coalesces.clone();
        info.measurements = measurements.clone();
        info.revision_status = worst.map(|m| m.revision_status);
        info.revision_detail = worst.and_then(|m| m.revision_detail.clone());
        info.hazard = (!hazards.is_empty()).then(|| hazards.join("; "));
        let panel = frame_panel(
            &panel_id,
            format!("{}. {}", order + 1, js_string(Some(&title))),
            caption.clone(),
            info,
            &all_anchors,
            self.snippets,
        );
        self.panels.push(panel);
        FrameStepModel {
            id: step_id.into(),
            order,
            title,
            kind,
            guard,
            coalesces,
            measurements,
            reads,
            writes,
            caption,
            hazard: (!hazards.is_empty()).then_some(true),
            panel_id,
        }
    }
}

// @topic report-claim-checking
/// `spec` is a frame that `check_frame` found no failure in other than faults.
pub fn resolve_frame(
    spec: &RawMap,
    checked: &FrameCheckState,
    facts: &ReportFacts<'_>,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> ReportFrame {
    let results = gpu_results(facts, checked.side, spec.get("source"));
    let step_passes: Vec<&str> = identified(spec.get("steps"))
        .filter_map(|(_, step)| pass_key(step))
        .collect();
    let gpu_runs = results
        .iter()
        .map(|result| gpu_run(result, &step_passes))
        .collect();
    let mut resolver = Resolver {
        checked,
        facts,
        resources: identified(spec.get("resources")).collect(),
        versions: IndexMap::new(),
        panels,
        snippets,
    };
    let steps = identified(spec.get("steps"))
        .enumerate()
        .map(|(order, (id, step))| {
            let measured = measurements(&results, pass_key(step));
            resolver.step(order, id, step, measured)
        })
        .collect();
    ReportFrame {
        title: value_or(spec, "title", "Frame graph"),
        caption: truthy(spec, "caption"),
        side: checked.side,
        gpu_runs,
        resources: resolver.versions.into_values().collect(),
        steps,
        hazards: checked.hazards.clone(),
    }
}
