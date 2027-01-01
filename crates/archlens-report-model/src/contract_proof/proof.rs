use crate::records::ArrowProofLevel;

// @topic report-claim-checking
/// `PROOF_RANK[level]`: a higher rank is a worse verdict.
pub fn proof_rank(level: ArrowProofLevel) -> u8 {
    match level {
        ArrowProofLevel::Fault => 6,
        ArrowProofLevel::NotChecked => 5,
        ArrowProofLevel::Authored => 4,
        ArrowProofLevel::SyntacticRust | ArrowProofLevel::SyntacticPython => 3,
        ArrowProofLevel::IrWgsl => 2,
        ArrowProofLevel::VerifiedMessage => 1,
        ArrowProofLevel::VerifiedTs => 0,
        // Frame-only levels are not arrow proofs; TypeScript has no rank for them, so they never win.
        ArrowProofLevel::CallShape | ArrowProofLevel::Consistency | ArrowProofLevel::Measured => 0,
    }
}

// @topic report-claim-checking
/// The weakest of the levels; `verified-ts` for none.
pub fn worst_proof(levels: &[ArrowProofLevel]) -> ArrowProofLevel {
    levels
        .iter()
        .fold(ArrowProofLevel::VerifiedTs, |worst, &level| {
            if proof_rank(level) > proof_rank(worst) {
                level
            } else {
                worst
            }
        })
}

// @topic report-claim-checking
pub fn is_verified_proof(level: ArrowProofLevel) -> bool {
    matches!(
        level,
        ArrowProofLevel::VerifiedTs
            | ArrowProofLevel::IrWgsl
            | ArrowProofLevel::VerifiedMessage
            | ArrowProofLevel::SyntacticRust
            | ArrowProofLevel::SyntacticPython
    )
}
