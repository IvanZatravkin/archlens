mod check;
mod resolve;

use crate::checker::Checker;
use crate::section::Resolution;
pub(super) use crate::section::empty::FIELDS;
pub(super) use crate::section::empty::{anchors, arrow_evidence, needs_side, query};
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::sections::{OutcomeSource, Outcomes as Model};
pub(super) use check::KEYS;
use indexmap::IndexMap;

pub(super) type Checked = IndexMap<OutcomeSource, Vec<check::PairedOutcomeEntry>>;

pub(super) fn check(checker: &mut Checker<'_>, spec: &Raw) -> Result<Checked, ReportFileError> {
    Ok(checker.check_outcomes(spec))
}

pub(super) fn resolve(
    spec: Option<&Raw>,
    checked: &Checked,
    ctx: &mut Resolution<'_, '_>,
) -> Result<Option<Model>, ReportFileError> {
    Ok(spec
        .and_then(Raw::as_map)
        .map(|spec| resolve::resolve_outcomes(spec, ctx.facts.data, checked)))
}
