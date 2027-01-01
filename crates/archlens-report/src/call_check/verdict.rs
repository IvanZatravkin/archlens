use archlens_report_model::records::{
    ArrowProofLevel, ArrowProofModel, FindingLevel, proof_display,
};

// @topic report-claim-checking
#[derive(Clone, Debug)]
pub struct ArrowCallCheckResult {
    pub proof: ArrowProofModel,
    pub finding_level: FindingLevel,
    pub finding_message: String,
}

fn proof_model(proof: ArrowProofLevel, proof_detail: String) -> ArrowProofModel {
    ArrowProofModel {
        proof,
        proof_detail,
        reason: None,
        matched_sites: None,
        type_check: None,
        flow_check: None,
        corroboration: None,
        endpoint_check: None,
        from_endpoint: None,
        to_endpoint: None,
        reason_before_detail: false,
    }
}

pub(super) fn label(level: ArrowProofLevel) -> &'static str {
    proof_display(level).label
}

/// A warning whose text is printed as it is.
pub(super) fn unchecked_message(reason: &str, message: String) -> ArrowCallCheckResult {
    let mut proof = proof_model(ArrowProofLevel::NotChecked, message.clone());
    proof.reason = Some(reason.to_string());
    ArrowCallCheckResult {
        proof,
        finding_level: FindingLevel::Warn,
        finding_message: message,
    }
}

/// A warning labelled `not checked`.
pub(crate) fn unchecked(reason: &str, detail: &str) -> ArrowCallCheckResult {
    unchecked_message(
        reason,
        format!("{}: {detail}", label(ArrowProofLevel::NotChecked)),
    )
}

pub(crate) fn labelled_fault(detail: &str) -> String {
    format!("{}: {detail}", label(ArrowProofLevel::Fault))
}

/// A call, return or render fault: no site matched, and only the finding carries the label.
pub(super) fn no_match_fault(detail: String) -> ArrowCallCheckResult {
    let finding_message = labelled_fault(&detail);
    let mut proof = proof_model(ArrowProofLevel::Fault, detail);
    proof.matched_sites = Some(0);
    ArrowCallCheckResult {
        proof,
        finding_level: FindingLevel::Fail,
        finding_message,
    }
}

pub(super) fn passed(
    level: ArrowProofLevel,
    detail: String,
    matched: usize,
) -> ArrowCallCheckResult {
    let mut proof = proof_model(level, detail.clone());
    proof.matched_sites = Some(matched);
    ArrowCallCheckResult {
        proof,
        finding_level: FindingLevel::Pass,
        finding_message: detail,
    }
}
