mod check;
mod resolve;

use crate::checker::Checker;
use crate::section::Resolution;
pub(super) use crate::section::empty::{anchors, arrow_evidence, needs_side, query};
use crate::text_fields::Also;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::sections::Timings as Model;
pub(super) use check::KEYS;

pub(super) const FIELDS: &[(&str, Also)] = &[
    ("axisLabel", Also::Null),
    ("base.run", Also::Scalar),
    ("head.run", Also::Scalar),
    ("tracks[].label", Also::Null),
];

pub(super) type Checked = ();

pub(super) fn check(checker: &mut Checker<'_>, spec: &Raw) -> Result<Checked, ReportFileError> {
    checker.check_timings(spec);
    Ok(())
}

pub(super) fn resolve(
    spec: Option<&Raw>,
    _: &Checked,
    ctx: &mut Resolution<'_, '_>,
) -> Result<Option<Model>, ReportFileError> {
    spec.and_then(Raw::as_map)
        .map(|spec| resolve::resolve_timings(spec, ctx.facts, ctx.panels, ctx.snippets))
        .transpose()
}
