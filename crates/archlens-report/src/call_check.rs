//! Port of `src/report/call-check.ts`.

mod compiler;
mod index;
mod limits;
mod omitted;
mod render;
mod returns;
mod scope;
mod syntax;
mod targets;
mod verdict;

#[cfg(test)]
pub(crate) mod tests;

pub use compiler::check_picture_arrow_call;
pub use index::{CallSideIndex, build_call_side_index, span_end_line, spans_overlap_lines};
pub use omitted::{ChangedScope, collect_omitted_call_links};
pub use render::check_picture_arrow_render;
pub use returns::check_picture_arrow_return;
pub(crate) use scope::listed_box_ids;
pub use scope::{
    BoxOverlap, BoxScope, BoxScopeResult, LineRange, build_box_scopes, location_owned_by_scope,
};
pub use verdict::ArrowCallCheckResult;
pub(crate) use verdict::{labelled_fault, unchecked};

#[cfg(test)]
use crate::ts_receipt::{TsReturnReceiptOutcome, TsReturnReceiptTarget};
#[cfg(test)]
use archlens_report_model::doc::RawMap;
#[cfg(test)]
use archlens_report_model::records::{FlowSide, ResolvedAnchor};
