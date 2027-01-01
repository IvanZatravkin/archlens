//! Port of `src/report/resolve.ts`.

mod elements;
mod feedback;
mod model;
mod panels;
mod snippets;

#[cfg(test)]
mod tests;

pub use crate::resolution::SnippetSource;
pub use model::resolve_report;
