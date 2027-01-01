mod check;
mod resolve;

#[cfg(test)]
mod tests;

use crate::anchor_visit::{Anchors, maps};
pub(super) use crate::section::empty::{FIELDS, arrow_evidence, needs_side, query};
use archlens_report_model::doc::RawMap;
use archlens_report_model::records::ResolvedAnchor;
use archlens_report_model::sections::IllustrationRows;
pub(super) use check::{KEYS, check};
pub(super) use resolve::resolve;

pub(super) type Checked = Option<IllustrationRows<Vec<ResolvedAnchor>>>;

pub(super) fn anchors<'a>(map: &'a RawMap, out: &mut Anchors<'_, 'a>) {
    for row in maps(map, "rows") {
        for frame in maps(row, "steps")
            .chain(maps(row, "compare"))
            .chain(maps(row, "cards"))
        {
            out.element(frame, None);
        }
    }
}
