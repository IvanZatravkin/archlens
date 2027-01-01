//! Mirrors `src/summaries/facts.ts`.
//! @feature folder-summary-trees

mod build;
mod exports;
mod folder;
mod input;
mod modules;
mod paths;
mod ranking;
mod roles;
mod tooling;
mod usage;
mod workspace;

#[cfg(test)]
mod tests;

pub use build::build_summaries_facts;
pub use input::{FromAnalysisOptions, FromReviewOptions, from_analysis, from_review};
pub(crate) use paths::collapse_spaces;
pub use paths::{cmp_ci, is_excluded_section_path, physical_dir_of, short_path_in_dir};
pub use roles::extract_file_role;
