mod check;
mod compare;
mod resolve;

#[cfg(test)]
mod paired_tests;

use crate::section::Resolution;
pub(super) use crate::section::empty::{FIELDS, anchors, arrow_evidence, needs_side};
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::sections::BarPicture;
pub(super) use check::{KEYS, check};

pub(super) type Checked = Option<BarPicture>;

pub(super) fn query(spec: &Raw) -> Option<serde_json::Value> {
    serde_json::to_value(spec.as_map()?.get("query")?).ok()
}

pub(super) fn resolve(
    _: Option<&Raw>,
    checked: &Checked,
    _: &mut Resolution<'_, '_>,
) -> Result<Option<BarPicture>, ReportFileError> {
    Ok(checked.clone())
}
