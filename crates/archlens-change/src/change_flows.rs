//! Mirrors `src/review/change-flows.ts`.

mod anchors;
mod arrows;
mod boxes;
mod lanes;
mod observations;
mod project;
mod search;

#[cfg(test)]
mod tests;

use archlens_core::model::AuthoredFlowsDocument;

/// The flows file given to a review: the document, or why it could not be used.
pub enum AuthoredFlows<'a> {
    Parsed(&'a AuthoredFlowsDocument),
    Refused { path: &'a str, error: &'a str },
}

pub use project::project_change_flows;
