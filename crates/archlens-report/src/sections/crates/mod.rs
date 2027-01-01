mod graph;

use crate::checker::Checker;
use crate::section::Resolution;
pub(super) use crate::section::empty::{anchors, arrow_evidence, needs_side, query};
use crate::text_fields::Also;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::sections::Crates as Model;

// Graph validation checks the list shape before reporting unknown keys.
pub(super) const KEYS: Option<crate::checker::keys::Kind> = None;
pub(super) const FIELDS: &[(&str, Also)] = &[
    ("crates[].caption", Also::BlankOrList),
    ("modules[].caption", Also::BlankOrList),
    ("edges[].caption", Also::Scalar),
    ("uses[].caption", Also::Scalar),
];

pub(super) type Checked = ();

pub(super) fn check(checker: &mut Checker<'_>, spec: &Raw) -> Result<Checked, ReportFileError> {
    graph::check_crates(spec, checker.facts.data, checker)
}

pub(super) fn resolve(
    spec: Option<&Raw>,
    _: &Checked,
    ctx: &mut Resolution<'_, '_>,
) -> Result<Option<Model>, ReportFileError> {
    spec.map(|spec| graph::resolve_crates(spec, ctx.facts.data, ctx.snippets, ctx.panels))
        .transpose()
}
