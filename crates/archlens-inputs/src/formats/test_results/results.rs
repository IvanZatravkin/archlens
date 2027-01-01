use archlens_core::js::json_parse;
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use super::coverage::{TestToFiles, build_test_to_files_map};
use super::input::{Captured, TestResultsRawInput, text};
use super::suites::{parse_jest_results, parse_playwright_results};
use crate::formats::checks::{
    CaptureContext, ContentCheckParams, FailedConnectorParams, RevisionComparisonInput,
    build_connector_result, build_content_check, captured_line_count_for, captured_path_set,
    compare_revisions, make_failed_connector_result, not_available_content_check,
};
use crate::formats::load::parse_single_file;
use crate::formats::model::{
    ConnectorChecks, ConnectorResult, ContentCheck, InputCheckEntry, MissingInputReport,
    TestResultsFacts, TestSuiteFact,
};
fn check_test_results_content(
    suites: &[TestSuiteFact],
    test_to_files: &TestToFiles,
    captured: &Captured,
    context: Option<&CaptureContext>,
) -> ContentCheck {
    if captured.known.is_empty() {
        return not_available_content_check(None);
    }

    let mut max_lines: IndexMap<&str, u64> = IndexMap::new();
    let mut paths: IndexSet<&str> = IndexSet::new();
    for suite in suites {
        paths.insert(&suite.file);
        for line in suite.tests.iter().filter_map(|t| t.line) {
            let max = max_lines.entry(&suite.file).or_insert(0);
            *max = (*max).max(u64::from(line));
        }
    }
    for (test_file, exercised) in test_to_files {
        paths.insert(test_file);
        paths.extend(exercised.iter().map(String::as_str));
    }
    if paths.is_empty() {
        return not_available_content_check(None);
    }

    let mut matched_files = 0;
    let mut mismatched_files = Vec::new();
    let mut missing_from_capture = Vec::new();
    for &path in &paths {
        if !captured.known.contains(path) {
            missing_from_capture.push(path.to_string());
        } else if max_lines.get(path).is_some_and(|&max| {
            captured_line_count_for(path, context).is_some_and(|count| max > count)
        }) {
            mismatched_files.push(path.to_string());
        } else {
            matched_files += 1;
        }
    }
    build_content_check(ContentCheckParams {
        kind: "path-and-line-bounds".to_string(),
        matched_files,
        mapped_files: paths.len() as u64,
        mismatched_files: Some(mismatched_files),
        missing_from_capture: Some(missing_from_capture),
        detail: None,
    })
}

fn failed_result(
    input: &TestResultsRawInput,
    bytes: u64,
    expected_revision: &Option<String>,
    expected_side: &Option<String>,
    schema: &str,
    detail: String,
) -> ConnectorResult<TestResultsFacts> {
    make_failed_connector_result(FailedConnectorParams {
        connector_id: "test-results".to_string(),
        kind: "test-results".to_string(),
        path: input.source_path.clone(),
        suite: input.suite.clone(),
        presence: "present".to_string(),
        schema: schema.to_string(),
        reason: schema.to_string(),
        impact: "Test durations, failures, and test-to-file mappings are omitted.".to_string(),
        detail: Some(detail),
        bytes: Some(bytes),
        expected_revision: expected_revision.clone(),
        actual_revision: input.revision.clone(),
        expected_side: expected_side.clone(),
    })
}

// @topic external-input-connectors
/// The error is the message TypeScript throws, from a per-test map of the wrong shape.
pub fn parse_test_results(
    input: TestResultsRawInput,
    context: Option<&CaptureContext>,
) -> Result<ConnectorResult<TestResultsFacts>, String> {
    let expected_revision = context.and_then(|c| c.head_revision.clone());
    let expected_side = context.and_then(|c| c.revision_side.clone());
    let failed = |schema: &str, detail: String, bytes: u64| {
        failed_result(
            &input,
            bytes,
            &expected_revision,
            &expected_side,
            schema,
            detail,
        )
    };
    let (bytes, obj) = match parse_single_file(
        &input.raw,
        context,
        |bytes, cap| format!("Test results file ({bytes} bytes) exceeds {cap} byte cap."),
        json_parse,
        failed,
    ) {
        Ok(parsed) => parsed,
        Err(failed) => return Ok(failed),
    };
    let unknown = |detail: &str| Ok(failed("unknown-format", detail.to_string(), bytes));
    if !obj.is_object() {
        return unknown("Test results JSON must be a Jest or Playwright report object.");
    }
    let jest = obj.get("testResults").and_then(Value::as_array);
    let playwright = obj.get("suites").is_some_and(Value::is_array)
        && ["config", "stats", "errors"]
            .iter()
            .any(|key| obj.get(key).is_some());
    if jest.is_none() && !playwright {
        return unknown(
            "Unrecognized test report shape (expected Jest testResults or Playwright suites).",
        );
    }

    parse_recognized_test_results(
        &input,
        context,
        &obj,
        jest.map(|suites| suites.as_slice()),
        bytes,
        &expected_revision,
        &expected_side,
    )
}

fn parse_recognized_test_results(
    input: &TestResultsRawInput,
    context: Option<&CaptureContext>,
    obj: &Value,
    jest: Option<&[Value]>,
    bytes: u64,
    expected_revision: &Option<String>,
    expected_side: &Option<String>,
) -> Result<ConnectorResult<TestResultsFacts>, String> {
    let captured = Captured::new(captured_path_set(context));

    // The caller's root directory, else the one a Playwright report records.
    let root_dir = input
        .root_dir
        .as_deref()
        .or_else(|| obj.get("config").and_then(|c| text(c, "rootDir")));
    let extracted = match jest {
        Some(raw_suites) => parse_jest_results(raw_suites, input.root_dir.as_deref(), &captured),
        None => parse_playwright_results(obj, root_dir, &captured),
    };
    let (mut suites, total_duration_ms) = match extracted {
        Ok(extracted) => extracted,
        Err(detail) => {
            return Ok(failed_result(
                input,
                bytes,
                expected_revision,
                expected_side,
                "unknown-format",
                detail,
            ));
        }
    };

    let mapping = build_test_to_files_map(input, root_dir, &captured)?;
    let mapping_available = mapping.is_some();
    let test_to_files = mapping.unwrap_or_default();
    if mapping_available {
        for suite in &mut suites {
            let exercised = test_to_files.get(&suite.file).cloned().unwrap_or_default();
            suite.exercised_files = Some(exercised);
        }
    }

    let missing_inputs = if mapping_available {
        Vec::new()
    } else {
        vec![MissingInputReport {
            kind: "test-file-coverage".to_string(),
            path: None,
            reason: "missing".to_string(),
            impact: "Per-test source file mapping is unavailable (testToFiles omitted)."
                .to_string(),
        }]
    };
    let framework = if jest.is_some() { "jest" } else { "playwright" };
    let checks = ConnectorChecks {
        revision: compare_revisions(RevisionComparisonInput {
            expected_revision: expected_revision.clone(),
            declared_revision: input.revision.clone(),
            embedded_revision: text(obj, "revision").map(str::to_string),
            expected_side: expected_side.clone(),
        }),
        content: check_test_results_content(&suites, &test_to_files, &captured, context),
        presence: "present".to_string(),
        schema: "accepted".to_string(),
        inputs: vec![InputCheckEntry {
            kind: format!("{framework}-json"),
            path: input
                .source_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .map(str::to_string),
            suite: input
                .suite
                .as_deref()
                .filter(|suite| !suite.is_empty())
                .map(str::to_string),
            presence: "present".to_string(),
            schema: Some("accepted".to_string()),
            bytes: Some(bytes),
            detail: None,
        }],
        missing_inputs,
    };

    let total = |count: fn(&TestSuiteFact) -> u64| suites.iter().map(count).sum::<u64>();
    let facts = TestResultsFacts {
        schema_version: 1,
        framework: framework.to_string(),
        total_duration_ms,
        total_suites: suites.len() as u64,
        total_tests: total(|s| s.total_tests),
        passed_tests: total(|s| s.passed_tests),
        failed_tests: total(|s| s.failed_tests),
        skipped_tests: total(|s| s.skipped_tests),
        mapping_available,
        failures: suites
            .iter()
            .flat_map(|s| &s.tests)
            .filter(|t| t.status == "failed")
            .cloned()
            .collect(),
        suites,
        test_to_files,
    };
    Ok(build_connector_result("test-results", Some(facts), checks))
}
