use crate::facts::ReportFacts;
use crate::resolution::SnippetSource;
use archlens_report_model::doc::RawMap;
use archlens_report_model::records::{FrameCheckState, ReportPanel};

pub(crate) struct Resolution<'a, 'd> {
    pub facts: &'a ReportFacts<'d>,
    pub panels: &'a mut Vec<ReportPanel>,
    pub snippets: &'a mut dyn SnippetSource,
}

pub(crate) type ArrowEvidence<'a> = (&'a RawMap, &'a FrameCheckState);

// Sections explicitly import the operations for which they have no input or output.
pub(crate) mod empty {
    use super::ArrowEvidence;
    use crate::anchor_visit::Anchors;
    use crate::text_fields::Also;
    use archlens_report_model::doc::{Raw, RawMap};
    use archlens_report_model::records::FlowSide;

    pub(crate) const FIELDS: &[(&str, Also)] = &[];

    pub(crate) fn anchors(_: &RawMap, _: &mut Anchors<'_, '_>) {}

    pub(crate) fn query(_: &Raw) -> Option<serde_json::Value> {
        None
    }

    pub(crate) fn needs_side(_: &Raw, _: FlowSide) -> Result<bool, String> {
        Ok(false)
    }

    pub(crate) fn arrow_evidence<'a, T>(
        _: &'a RawMap,
        _: &'a T,
        _: FlowSide,
    ) -> Option<ArrowEvidence<'a>> {
        None
    }
}
