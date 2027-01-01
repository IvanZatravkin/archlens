use archlens_core::js::{is_js_space, js_trim, js_trim_end, utf16_len, utf16_slice};
use indexmap::{IndexMap, IndexSet};

use archlens_report_model::js_raw::{inline, or_undefined, raw_truthy, truthy};
use archlens_report_model::model::{
    ArrowKind, ElementKind, ProofLevel, ReportElement, ReportModel, ReportProofSummary,
    SYNTACTIC_PROOF_LEVELS,
};

pub(super) const VERIFIED_LEVELS: [ProofLevel; 3] = [
    ProofLevel::VerifiedTs,
    ProofLevel::VerifiedMessage,
    ProofLevel::IrWgsl,
];

pub(super) const FRAME_LEVELS: [ProofLevel; 6] = [
    ProofLevel::CallShape,
    ProofLevel::Consistency,
    ProofLevel::Measured,
    ProofLevel::Authored,
    ProofLevel::IrWgsl,
    ProofLevel::Fault,
];

pub(super) fn arrow_levels() -> impl Iterator<Item = ProofLevel> {
    VERIFIED_LEVELS
        .into_iter()
        .chain(SYNTACTIC_PROOF_LEVELS.iter().copied())
        .chain([
            ProofLevel::Authored,
            ProofLevel::NotChecked,
            ProofLevel::Fault,
        ])
}

const MAX_FOOTER_REASON_CHARS: usize = 120;

fn format_not_checked_reason(raw: &str) -> String {
    let lines: Vec<&str> = raw
        .split('\n')
        .map(js_trim)
        .filter(|line| !line.is_empty())
        .collect();
    let box_at = lines
        .iter()
        .position(|line| line.starts_with(['┌', '│', '└']));
    let condensed = match box_at {
        Some(at) if at > 0 => {
            let head = lines[..at].join(" ");
            let location = lines[at]
                .strip_prefix("┌─")
                .and_then(|rest| rest.split(is_js_space).find(|word| !word.is_empty()));
            match location {
                Some(location) => format!("{head} ({location})"),
                None => head,
            }
        }
        _ => lines.join(" "),
    };
    let condensed = inline(&condensed);
    if utf16_len(&condensed) <= MAX_FOOTER_REASON_CHARS {
        return condensed;
    }
    let cut = utf16_slice(&condensed, 0, Some(MAX_FOOTER_REASON_CHARS as isize - 1));
    format!("{}…", js_trim_end(&cut))
}

const TYPES_NOT_CHECKED: &str = "types not checked";

/// The cause in `/^(.*?);\s*types not checked$/`.
fn types_cause(text: &str) -> Option<&str> {
    let before = js_trim_end(text.strip_suffix(TYPES_NOT_CHECKED)?).strip_suffix(';')?;
    // `.` does not cross a line terminator
    (!before.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some(before)
}

/// Distinct not-checked reasons. Type-mapping reasons end in "; types not checked", so they share
/// one entry that names each cause.
#[derive(Default)]
struct Reasons {
    reasons: IndexSet<String>,
    type_causes: IndexSet<String>,
    types_unchecked: bool,
}

impl Reasons {
    fn add(&mut self, raw: &str) {
        let text = js_trim(raw);
        let matched = types_cause(text);
        match matched {
            Some(cause) if !js_trim(cause).is_empty() => {
                self.type_causes.insert(format_not_checked_reason(cause));
            }
            _ if matched.is_some() || text == "port types not checked" => {
                self.types_unchecked = true;
            }
            _ => {
                self.reasons.insert(format_not_checked_reason(text));
            }
        }
    }

    fn list(self) -> Vec<String> {
        let mut out: Vec<String> = self.reasons.into_iter().collect();
        if !self.type_causes.is_empty() {
            let causes: Vec<String> = self.type_causes.into_iter().collect();
            out.push(format_not_checked_reason(&format!(
                "{TYPES_NOT_CHECKED}: {}",
                causes.join(", ")
            )));
        } else if self.types_unchecked {
            out.push(TYPES_NOT_CHECKED.to_string());
        }
        out
    }
}

fn zero_port_counts() -> IndexMap<ProofLevel, usize> {
    arrow_levels().map(|level| (level, 0)).collect()
}

fn is_authored_arrow_title(element: &ReportElement) -> bool {
    element.title
        != format!(
            "{}: {} → {}",
            element.arrow_kind.map_or("undefined", ArrowKind::as_str),
            or_undefined(&element.from),
            or_undefined(&element.to),
        )
}

pub(super) fn has_authored_labels(model: &ReportModel) -> bool {
    truthy(&model.lead).is_some()
        || truthy(&model.note).is_some()
        || !model.terms.is_empty()
        || model.lanes.iter().any(|l| truthy(&l.caption).is_some())
        || model.also.iter().any(|a| truthy(&a.caption).is_some())
        || model
            .panels
            .iter()
            .any(|p| raw_truthy(&p.authored).is_some())
        || model.pictures.iter().any(|picture| {
            truthy(&picture.empty).is_some()
                || picture.lane_empty.as_ref().is_some_and(|m| !m.is_empty())
                || picture.elements.iter().any(|e| match e.kind {
                    ElementKind::Box => truthy(&e.sub).is_some(),
                    ElementKind::Arrow => {
                        is_authored_arrow_title(e) || truthy(&e.convert).is_some()
                    }
                })
        })
}

// @topic report-claim-checking
/// Counts of arrows, ports, frame accesses, faults and omitted links, and whether the report has
/// authored labels.
pub fn summarize_report_proofs(model: &ReportModel) -> ReportProofSummary {
    let mut arrows = zero_port_counts();
    let mut ports = zero_port_counts();
    let mut not_checked = Reasons::default();
    let mut fault_count = 0;
    let mut omitted_link_count = 0;

    for picture in &model.pictures {
        omitted_link_count += picture.omitted_links.len();
        for element in &picture.elements {
            if element.kind == ElementKind::Arrow {
                let arrow = element.arrow_proof.as_ref();
                let proof = arrow.map_or(ProofLevel::Authored, |a| a.proof);
                *arrows.entry(proof).or_default() += 1;
                if proof == ProofLevel::Fault {
                    fault_count += 1;
                }
                if proof == ProofLevel::NotChecked {
                    // Sentences only; reason codes stay in the machine-readable output.
                    let flow = arrow.and_then(|a| a.flow_check.as_ref());
                    let types = arrow.and_then(|a| a.type_check.as_ref());
                    let flow_detail = flow
                        .filter(|c| c.proof == ProofLevel::NotChecked)
                        .map(|c| c.detail.as_str());
                    let type_detail = types
                        .filter(|c| c.proof == ProofLevel::NotChecked)
                        .map(|c| c.detail.as_str());
                    for detail in [flow_detail, type_detail].into_iter().flatten() {
                        if !detail.is_empty() {
                            not_checked.add(detail);
                        }
                    }
                    if flow.is_none() && types.is_none() {
                        let fallback = arrow.map(|a| a.proof_detail.as_str());
                        if let Some(fallback) = fallback.filter(|text| !text.is_empty()) {
                            not_checked.add(fallback);
                        }
                    }
                }
            }
            for port in element.inputs.iter().chain(&element.outputs) {
                *ports.entry(port.proof).or_default() += 1;
                if port.proof == ProofLevel::Fault {
                    fault_count += 1;
                }
                if port.proof == ProofLevel::NotChecked && !port.proof_detail.is_empty() {
                    not_checked.add(&port.proof_detail);
                }
            }
        }
    }

    let mut summary = ReportProofSummary {
        arrows,
        ports,
        frame_accesses: IndexMap::new(),
        not_checked_reasons: not_checked.list(),
        fault_count,
        omitted_link_count,
        authored_labels_present: has_authored_labels(model),
    };
    crate::sections::proofs(&model.sections, &mut summary);
    summary
}
