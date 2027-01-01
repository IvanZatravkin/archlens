//! Port of `src/report/frame.ts`. `spec` is the authored `frame` value; maps that TypeScript keys
//! by authored object are keyed by its `NodeId`.

mod access;
mod check;
mod measurements;
mod panels;
mod resolve;
mod shape;
mod spec;
mod versions;
mod wgsl;

#[cfg(test)]
mod tests;

use std::rc::Rc;

use archlens_engine::graph::Engine;

use archlens_report_model::records::FlowSide;

pub use check::check_frame;
pub use resolve::resolve_frame;

// @topic report-claim-checking
pub struct FrameCheckOptions<'a> {
    pub get_engine: Option<&'a dyn Fn(FlowSide) -> Option<Rc<Engine>>>,
}

#[cfg(test)]
use crate::check_host::CheckHost;
#[cfg(test)]
use crate::resolution::SnippetSource;
#[cfg(test)]
use archlens_report_model::doc::{Raw, RawMap};
#[cfg(test)]
use archlens_report_model::js_raw::js_string;
#[cfg(test)]
use archlens_report_model::records::ResolvedAnchor;
#[cfg(test)]
use archlens_types::graph::{
    Located, WgslEntryAccessMode, WgslPosition, WgslResourceClass, WgslStage, WgslStorageAccess,
};
#[cfg(test)]
use measurements::{call_shape_rules, side_name};
#[cfg(test)]
use shape::{anchored_call_shape, compiled_rules};
#[cfg(test)]
use wgsl::{WgslVerdict, check_access_wgsl};
