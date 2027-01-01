//! Port of `src/report/facts.ts`.

mod changes;
mod gaps;
mod measured;
mod procedures;
mod rust;
mod side;
mod text;

#[cfg(test)]
mod tests;

use archlens_core::ReviewViewsData;
use indexmap::IndexMap;

use crate::hunks::source_lines;
use archlens_report_model::records::FlowSide;

// @topic report-claim-checking
pub struct ReportFacts<'a> {
    pub data: &'a ReviewViewsData,
    pub changed: Vec<archlens_report_model::records::ChangedFile>,
    /// Head path to index in `changed`.
    pub by_head: IndexMap<String, usize>,
    /// Base path to index in `changed`.
    pub by_base: IndexMap<String, usize>,
    pub base: SideFacts,
    pub head: SideFacts,
}

impl ReportFacts<'_> {
    pub fn side(&self, side: FlowSide) -> &SideFacts {
        match side {
            FlowSide::Base => &self.base,
            FlowSide::Head => &self.head,
        }
    }
}

impl<'a> ReportFacts<'a> {
    pub fn lines(&self, side: FlowSide, file: &str) -> Option<Vec<&'a str>> {
        let sources = match side {
            FlowSide::Base => &self.data.review.sources.base,
            FlowSide::Head => &self.data.review.sources.head,
        };
        sources.get(file).map(|text| source_lines(Some(text)))
    }
}

pub use changes::{ChangedLines, changed_lines, deletion_points, report_facts};
pub use procedures::{ProcedureAnchor, anchored_procedure, callable_at, in_context};
pub(crate) use rust::modules_not_recorded;
pub use side::{Caller, Loc, Message, SideFacts, context_alias};
pub use text::render_facts_text;
