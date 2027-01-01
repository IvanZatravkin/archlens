//! Port of `src/connectors/test-results.ts`.

use crate::formats::Entries;
use crate::formats::model::{ConnectorResult, TestResultsFacts};
use crate::input::{Input, apply_companion_revision_checks};

mod coverage;
mod input;
mod mappings;
mod results;
mod suites;

#[cfg(test)]
mod tests;

pub use crate::input::TestMappingPayload;
pub use input::TestResultsRawInput;
pub(super) use mappings::{MAPPING, read_mappings};
pub use results::parse_test_results;

pub mod api {
    pub use super::{TestMappingPayload, TestResultsRawInput, parse_test_results};
}

pub(super) type Facts = TestResultsFacts;
pub(super) const KINDS: &[&str] = &["test-results", "jest-json", "playwright-json"];
pub(super) const ENTRIES: Entries = Entries::Suites;

pub(super) fn parse(input: Input<'_>) -> Result<ConnectorResult<Facts>, String> {
    let data = input.data;
    let mut result = parse_test_results(
        TestResultsRawInput {
            raw: data.raw,
            source_path: data.source_path,
            suite: data.suite,
            revision: data.revision,
            root_dir: None,
            per_test_files: data.mappings.per_test_files.clone(),
            per_test_istanbul: data.mappings.per_test_istanbul.clone(),
            per_test_v8: data.mappings.per_test_v8.clone(),
        },
        input.context,
    )?;
    apply_companion_revision_checks(&mut result, data.companions, true);
    Ok(result)
}
