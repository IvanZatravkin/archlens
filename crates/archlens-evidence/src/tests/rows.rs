use std::collections::HashSet;

use archlens_core::connectors::model::{TestResultsFacts, TestSuiteFact};
use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, EngineRelation};
use indexmap::IndexMap;
use serde_json::json;

use super::{SOURCE, TEST_RESULTS_BY_FILE, TEST_SUITE, file_location, gap};

#[derive(Default)]
pub(super) struct FileSummaries {
    by_path: IndexMap<String, FileSummary>,
    invalid: HashSet<String>,
}

pub(super) struct VerifiedFiles<'a, 'b> {
    files: &'a HashSet<String>,
    mismatched: &'a HashSet<&'b str>,
    target: &'a dyn Fn(&str) -> Option<String>,
}

impl<'a, 'b> VerifiedFiles<'a, 'b> {
    pub(super) fn new(
        files: &'a HashSet<String>,
        mismatched: &'a HashSet<&'b str>,
        target: &'a impl Fn(&str) -> Option<String>,
    ) -> Self {
        Self {
            files,
            mismatched,
            target,
        }
    }
}

#[derive(Default)]
struct FileSummary {
    duration_ms: f64,
    duration_incomplete: bool,
    total_tests: u64,
    passed_tests: u64,
    failed_tests: u64,
    skipped_tests: u64,
    suite_count: u64,
}

impl FileSummary {
    fn add(&mut self, suite: &TestSuiteFact, duration_ms: Option<f64>) -> bool {
        let Some(total_tests) = self.total_tests.checked_add(suite.total_tests) else {
            return false;
        };
        let Some(passed_tests) = self.passed_tests.checked_add(suite.passed_tests) else {
            return false;
        };
        let Some(failed_tests) = self.failed_tests.checked_add(suite.failed_tests) else {
            return false;
        };
        let Some(skipped_tests) = self.skipped_tests.checked_add(suite.skipped_tests) else {
            return false;
        };
        let Some(suite_count) = self.suite_count.checked_add(1) else {
            return false;
        };
        if let Some(total) = duration_ms
            .map(|ms| self.duration_ms + ms)
            .filter(|ms| ms.is_finite())
        {
            self.duration_ms = total;
        } else {
            self.duration_incomplete = true;
        }
        self.total_tests = total_tests;
        self.passed_tests = passed_tests;
        self.failed_tests = failed_tests;
        self.skipped_tests = skipped_tests;
        self.suite_count = suite_count;
        true
    }
}

pub(super) fn emit_verified_suites(
    output: &mut ProviderOutput,
    result_index: usize,
    facts: &TestResultsFacts,
    verified_files: &VerifiedFiles<'_, '_>,
    summaries: &mut FileSummaries,
) {
    for (suite_index, suite) in facts.suites.iter().enumerate() {
        let id = super::suite_id(result_index, suite_index);
        if verified_files.mismatched.contains(suite.file.as_str()) {
            gap(
                output,
                SOURCE.families,
                None,
                None,
                format!(
                    "Test suite {} has line references that do not match this capture.",
                    suite.file
                ),
            );
            continue;
        }

        let suite_file = verified_files
            .files
            .contains(suite.file.as_str())
            .then_some(suite.file.as_str());
        emit_suite_row(output, &id, suite, suite_file, facts.framework.as_str());

        let mappings = facts
            .mapping_available
            .then_some(suite.exercised_files.as_deref())
            .flatten()
            .unwrap_or_default();
        emit_exercised_files(output, suite, &id, mappings, verified_files, summaries);
        if mappings.is_empty() {
            gap(
                output,
                SOURCE.families,
                suite_file,
                Some(&id),
                format!(
                    "Test suite {} has no verified exercised-file mapping.",
                    suite.file
                ),
            );
        }
    }
}

fn suite_duration(suite: &TestSuiteFact) -> Option<f64> {
    (suite.duration_complete && suite.duration_ms.is_finite() && suite.duration_ms >= 0.0)
        .then_some(suite.duration_ms)
}

fn emit_suite_row(
    output: &mut ProviderOutput,
    id: &str,
    suite: &TestSuiteFact,
    suite_file: Option<&str>,
    framework: &str,
) {
    let mut attrs = json!({
        "suiteFile": &suite.file,
        "framework": framework,
        "outcome": &suite.status,
    });
    if let Some(ms) = suite_duration(suite) {
        attrs["durationMs"] = json!(ms);
    } else {
        gap(
            output,
            &[TEST_SUITE],
            suite_file,
            Some(id),
            format!(
                "Test suite {} has incomplete timing. Its durationMs is unknown.",
                suite.file
            ),
        );
    }
    attrs["totalTests"] = json!(suite.total_tests);
    attrs["passedTests"] = json!(suite.passed_tests);
    attrs["failedTests"] = json!(suite.failed_tests);
    attrs["skippedTests"] = json!(suite.skipped_tests);
    if let Some(path) = suite_file {
        attrs["joinKey"] = json!(path);
    } else {
        gap(
            output,
            &[TEST_SUITE],
            None,
            Some(id),
            format!(
                "Test suite {} is not a listed file in this capture.",
                suite.file
            ),
        );
    }
    output.entities.push(EngineEntity {
        id: id.into(),
        kind: "extension".into(),
        subkind: Some(TEST_SUITE.kind.into()),
        provider: TEST_SUITE.provider.into(),
        name: Some(suite.file.clone()),
        qualified_name: None,
        exported: None,
        location: file_location(suite_file),
        certainty: "measured".into(),
        text: None,
        attrs: Some(attrs),
    });
}

fn emit_exercised_files(
    output: &mut ProviderOutput,
    suite: &TestSuiteFact,
    id: &str,
    mappings: &[String],
    verified_files: &VerifiedFiles<'_, '_>,
    summaries: &mut FileSummaries,
) {
    let duration_ms = suite_duration(suite);
    let mut seen_files = HashSet::new();
    for path in mappings {
        if !seen_files.insert(path.as_str()) {
            continue;
        }
        if !verified_files.files.contains(path.as_str()) {
            gap(
                output,
                SOURCE.families,
                None,
                Some(id),
                format!(
                    "Test suite {} maps to {path}, which is not a listed file in this capture.",
                    suite.file
                ),
            );
            continue;
        }
        if verified_files.mismatched.contains(path.as_str()) {
            gap(
                output,
                SOURCE.families,
                Some(path),
                Some(id),
                format!(
                    "Test suite {} maps to {path}, whose content does not match this capture.",
                    suite.file
                ),
            );
            continue;
        }

        if let Some(to) = (verified_files.target)(path) {
            output.relations.push(EngineRelation {
                kind: "extension-link".into(),
                from: id.into(),
                to: Some(to),
                to_text: None,
                external: Some(false),
                site: None,
                provider: TEST_SUITE.provider.into(),
                location: file_location(Some(path)),
                certainty: "measured".into(),
                resolved: true,
                attrs: Some(json!({"role": "exercised"})),
            });
        } else {
            gap(
                output,
                SOURCE.families,
                Some(path),
                Some(id),
                format!(
                    "Test suite {} has an ambiguous exercised-file target for {path}.",
                    suite.file
                ),
            );
        }

        if summaries.invalid.contains(path) {
            continue;
        }
        let summary = summaries.by_path.entry(path.to_owned()).or_default();
        if !summary.add(suite, duration_ms) {
            summaries.invalid.insert(path.to_owned());
            gap(
                output,
                &[TEST_RESULTS_BY_FILE],
                Some(path),
                None,
                format!(
                    "Test result counts for {path} exceeded the supported range and were omitted."
                ),
            );
        }
    }
}

pub(super) fn emit_file_summaries(output: &mut ProviderOutput, summaries: FileSummaries) {
    for (path, summary) in summaries.by_path {
        if summaries.invalid.contains(&path) {
            continue;
        }
        let id = format!("{}:file:{path}", TEST_RESULTS_BY_FILE.provider);
        let mut attrs = json!({"joinKey": path});
        if summary.duration_incomplete {
            gap(
                output,
                &[TEST_RESULTS_BY_FILE],
                Some(&path),
                Some(&id),
                format!(
                    "Test results for {path} have incomplete timing. Total durationMs is unknown."
                ),
            );
        } else {
            attrs["durationMs"] = json!(summary.duration_ms);
        }
        attrs["totalTests"] = json!(summary.total_tests);
        attrs["passedTests"] = json!(summary.passed_tests);
        attrs["failedTests"] = json!(summary.failed_tests);
        attrs["skippedTests"] = json!(summary.skipped_tests);
        attrs["suiteCount"] = json!(summary.suite_count);
        output.entities.push(EngineEntity {
            id,
            kind: "extension".into(),
            subkind: Some(TEST_RESULTS_BY_FILE.kind.into()),
            provider: TEST_RESULTS_BY_FILE.provider.into(),
            name: Some(path.clone()),
            qualified_name: None,
            exported: None,
            location: file_location(Some(&path)),
            certainty: "measured".into(),
            text: None,
            attrs: Some(attrs),
        });
    }
}
