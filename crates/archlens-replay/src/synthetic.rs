mod anchors;
mod arity;
mod changes;
mod definitions;
mod document;
mod fixtures;
mod ports;
mod proof;
mod run;
mod scan;
mod wire;

#[cfg(test)]
mod tests;

use archlens_core::{Analysis, ExecutionSnapshot, FlowSnapshot};
use archlens_tsrs::TsSession;
use archlens_types::EngineSnapshot;

pub use fixtures::{ReplayFixtures, SignatureArity, SyntheticReportOutput};

/// Extracts `[min, max]` argument arity from a TS, WGSL, or Rust callable signature.
/// Mirrors `src/report/contract-proof.ts:parseSignatureArity`.
pub fn parse_signature_arity(text: &str) -> Option<SignatureArity> {
    arity::parse_signature_arity(text)
}

/// Strips outer declaration wrappers and normalizes whitespace, punctuation spacing, and `{...}` delimiters.
/// Mirrors `src/report/port-types.ts:normalizeTypeDefForComparison`.
pub fn normalize_type_def_for_comparison(text: &str) -> String {
    definitions::normalize_type_def_for_comparison(text)
}

/// Runs the synthetic captured-span report proof matching `proof.cjs`.
pub fn run_synthetic_report_proof(
    snapshot: &EngineSnapshot,
    analysis: &Analysis,
    execution: Option<&ExecutionSnapshot>,
    decision: Option<&FlowSnapshot>,
    session: Option<&mut TsSession<'_>>,
    fixtures: &ReplayFixtures,
) -> SyntheticReportOutput {
    run::run_synthetic_report_proof(snapshot, analysis, execution, decision, session, fixtures)
}
