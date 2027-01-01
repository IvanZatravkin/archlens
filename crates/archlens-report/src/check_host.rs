use crate::assignability::{TsAssignabilityCheck, TsAssignabilityOutcome};
use archlens_report_model::doc::Raw;
use archlens_report_model::records::{FlowSide, ResolvedAnchor};

// @topic report-claim-checking
/// Callbacks for checks that share the findings and anchor resolver.
pub trait CheckHost {
    fn fail(&mut self, what: &str, message: &str);
    fn warn(&mut self, what: &str, message: &str);
    fn pass(&mut self, what: &str, message: &str);
    /// A failure that also marks the finding as a fault.
    fn fault(&mut self, what: &str, message: &str);
    /// `captionRefs`: checks every `file:line` the text names.
    fn caption_refs(&mut self, text: Option<&Raw>, side: FlowSide, what: &str);
    /// Resolves an authored anchor, recording why it could not be.
    fn resolve_anchor(&mut self, anchor: Option<&Raw>, what: &str) -> Option<ResolvedAnchor>;
    /// `None` when the host has no TypeScript checker.
    fn check_ts_pairs(
        &mut self,
        _side: FlowSide,
        _checks: &[TsAssignabilityCheck],
    ) -> Option<Vec<TsAssignabilityOutcome>> {
        None
    }
}
