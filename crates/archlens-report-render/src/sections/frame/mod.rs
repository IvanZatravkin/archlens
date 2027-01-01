mod html;
mod picture;
mod text;

pub(super) use html::html;
pub(super) use text::{ledger, text};

use archlens_report_model::model::ReportProofSummary;
use archlens_report_model::records::ProofLevel;
use archlens_report_model::sections::Frame;

pub(super) use super::no_pictures as has_pictures;

pub(super) fn proofs(frame: &Frame, summary: &mut ReportProofSummary) {
    let hazards = frame.hazards.len();
    summary.fault_count += hazards;
    for step in &frame.steps {
        for access in step.reads.iter().chain(&step.writes) {
            *summary.frame_accesses.entry(access.proof).or_default() += 1;
            if access.proof == ProofLevel::Fault || (access.hazard == Some(true) && hazards == 0) {
                summary.fault_count += 1;
            }
        }
    }
}
