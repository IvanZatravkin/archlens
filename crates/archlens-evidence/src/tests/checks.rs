use archlens_core::connectors::checks::CaptureContext;
use archlens_core::connectors::model::{
    ConnectorChecks, ContentCheck, RevisionCheck, TestResultsFacts, TestSuiteFact,
};
use archlens_core::model::{MeasuredSideResult, Sides};
use archlens_core::review_bundle::MeasuredInputs;
use archlens_engine::to_engine_snapshot;
use archlens_inputs::test_results::{TestResultsRawInput, parse_test_results};
use archlens_query::EngineQuery;
use archlens_types::EngineSnapshot;
use archlens_types::graph::ProviderOutput;
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::super::{Capture, Inputs};
use super::{SOURCE, TEST_RESULTS_BY_FILE, TEST_SUITE};

mod links;

fn suite(
    file: &str,
    status: &str,
    duration_ms: f64,
    total_tests: u64,
    passed_tests: u64,
    failed_tests: u64,
    exercised_files: Vec<String>,
) -> TestSuiteFact {
    TestSuiteFact {
        file: file.into(),
        status: status.into(),
        duration_ms,
        duration_complete: true,
        total_tests,
        passed_tests,
        failed_tests,
        skipped_tests: 0,
        tests: Vec::new(),
        exercised_files: Some(exercised_files),
    }
}

fn facts(
    suites: Vec<TestSuiteFact>,
    test_to_files: IndexMap<String, Vec<String>>,
) -> TestResultsFacts {
    let total_tests = suites.iter().map(|suite| suite.total_tests).sum();
    let passed_tests = suites.iter().map(|suite| suite.passed_tests).sum();
    let failed_tests = suites.iter().map(|suite| suite.failed_tests).sum();
    let total_duration_ms = suites.iter().map(|suite| suite.duration_ms).sum();
    TestResultsFacts {
        schema_version: 1,
        framework: "jest".into(),
        total_duration_ms,
        total_suites: suites.len() as u64,
        total_tests,
        passed_tests,
        failed_tests,
        skipped_tests: 0,
        mapping_available: true,
        failures: Vec::new(),
        suites,
        test_to_files,
    }
}

fn result(
    facts: TestResultsFacts,
    revision_status: &str,
    expected_revision: &str,
    actual_revision: &str,
) -> archlens_core::connectors::model::ConnectorResult<TestResultsFacts> {
    archlens_core::connectors::model::ConnectorResult {
        schema_version: 1,
        connector_id: "test-results".into(),
        facts: Some(facts),
        checks: ConnectorChecks {
            revision: RevisionCheck {
                status: revision_status.into(),
                expected_revision: Some(expected_revision.into()),
                actual_revision: Some(actual_revision.into()),
                expected_side: Some("head".into()),
                detail: None,
            },
            content: ContentCheck {
                status: "matched".into(),
                kind: "path-and-line-bounds".into(),
                matched_files: 6,
                mapped_files: 6,
                mismatched_files: Some(Vec::new()),
                missing_from_capture: Some(Vec::new()),
                detail: None,
            },
            presence: "present".into(),
            schema: "accepted".into(),
            inputs: Vec::new(),
            missing_inputs: Vec::new(),
        },
        status_lines: Vec::new(),
    }
}

fn collect_results(
    head: &EngineSnapshot,
    code: &[ProviderOutput],
    measured: &MeasuredInputs,
) -> ProviderOutput {
    let capture = Capture {
        head,
        code,
        inputs: Inputs {
            history: None,
            measured: Some(measured),
            runtime: None,
            changed: None,
            extra: None,
        },
    };
    (SOURCE.collect)(&capture).unwrap().unwrap()
}

fn assert_matching_rows(output: &ProviderOutput) {
    let failed = output
        .entities
        .iter()
        .find(|row| {
            row.subkind.as_deref() == Some(TEST_SUITE.kind)
                && row.name.as_deref() == Some("tests/unmapped.test.js")
        })
        .unwrap();
    assert_eq!(
        failed.attrs.as_ref().and_then(|attrs| attrs.get("outcome")),
        Some(&json!("failed"))
    );
    assert_eq!(
        failed
            .attrs
            .as_ref()
            .and_then(|attrs| attrs.get("failedTests")),
        Some(&json!(1))
    );
    assert!(output.entities.iter().all(|row| {
        row.subkind.as_deref() != Some(TEST_SUITE.kind)
            || row.name.as_deref() != Some("tests/stale.test.js")
    }));
    assert_eq!(
        output
            .entities
            .iter()
            .filter(|row| row.subkind.as_deref() == Some(TEST_RESULTS_BY_FILE.kind))
            .count(),
        1
    );
    assert_eq!(output.relations.len(), 2);
    assert!(output.relations.iter().all(|relation| {
        relation.kind == "extension-link"
            && relation.to.as_deref() == Some("repository:file:src/a.rs")
            && relation.attrs.as_ref().and_then(|attrs| attrs.get("role"))
                == Some(&json!("exercised"))
    }));
}

fn assert_attached_summaries(head: &EngineSnapshot, output: ProviderOutput) {
    let engine = super::super::engine(head, vec![output]);
    let answer = engine
        .query_all(&json!([
            ["repositoryFiles"],
            ["attach", {"kind": TEST_RESULTS_BY_FILE.kind, "as": "test"}]
        ]))
        .unwrap();
    let measured = answer
        .items
        .iter()
        .find(|item| item.location.file == "src/a.rs")
        .unwrap();
    assert_eq!(
        measured
            .attrs
            .as_ref()
            .and_then(|attrs| attrs.get("test.durationMs"))
            .and_then(Value::as_f64),
        Some(10.25)
    );
    assert_eq!(
        measured
            .attrs
            .as_ref()
            .and_then(|attrs| attrs.get("test.totalTests"))
            .and_then(Value::as_u64),
        Some(7)
    );
    let absent = answer
        .items
        .iter()
        .find(|item| item.location.file == "src/b.rs")
        .unwrap();
    assert!(absent.attrs.as_ref().is_none_or(|attrs| {
        attrs.get("test.durationMs").is_none() && attrs.get("test.failedTests").is_none()
    }));
    assert!(answer.limits.iter().any(|limit| {
        limit.detail.contains("tests/unmapped.test.js")
            && limit.detail.contains("exercised-file mapping")
    }));
    assert!(answer.limits.iter().any(|limit| {
        limit.detail.contains("tests/stale.test.js")
            && limit.detail.contains("revision does not match")
    }));
}

#[test]
fn query_attaches_only_verified_file_summaries_and_keeps_gaps_named() {
    let mut head = to_engine_snapshot(&Default::default(), &Default::default());
    head.revision = Some("current".into());
    for path in [
        "src/a.rs",
        "src/b.rs",
        "tests/unit.test.js",
        "tests/second.test.js",
        "tests/unmapped.test.js",
        "tests/stale.test.js",
    ] {
        head.inventory.push(path.into());
        head.files.insert(path.into(), String::new());
    }

    let valid = result(
        facts(
            vec![
                suite(
                    "tests/unit.test.js",
                    "passed",
                    8.25,
                    4,
                    4,
                    0,
                    vec!["src/a.rs".into()],
                ),
                suite(
                    "tests/second.test.js",
                    "passed",
                    2.0,
                    3,
                    3,
                    0,
                    vec!["src/a.rs".into()],
                ),
                suite("tests/unmapped.test.js", "failed", 3.0, 2, 1, 1, Vec::new()),
            ],
            IndexMap::from([
                ("tests/unit.test.js".into(), vec!["src/a.rs".into()]),
                ("tests/second.test.js".into(), vec!["src/a.rs".into()]),
            ]),
        ),
        "matched",
        "current",
        "current",
    );
    let stale = result(
        facts(
            vec![suite(
                "tests/stale.test.js",
                "failed",
                999.0,
                1,
                0,
                1,
                vec!["src/b.rs".into()],
            )],
            IndexMap::from([("tests/stale.test.js".into(), vec!["src/b.rs".into()])]),
        ),
        "mismatch",
        "previous",
        "stale",
    );
    let measured = MeasuredInputs {
        test_results: Some(Sides {
            base: None,
            head: Some(MeasuredSideResult::Many(vec![valid, stale])),
        }),
        ..MeasuredInputs::default()
    };
    links::check_exercised_links(&head, &measured);
    let output = collect_results(&head, &[], &measured);

    assert_matching_rows(&output);
    assert_attached_summaries(&head, output);
}

#[test]
fn parsed_timings_distinguish_incomplete_suites_and_file_totals_from_zero() {
    let mut head = to_engine_snapshot(&Default::default(), &Default::default());
    head.revision = Some("abc123".into());
    for path in [
        "missing.test.js",
        "mixed.test.js",
        "zero.test.js",
        "large.test.js",
        "other.test.js",
        "missing.rs",
        "mixed.rs",
        "zero.rs",
        "shared.rs",
        "overflow.rs",
    ] {
        head.files.insert(path.into(), String::new());
    }
    let context = CaptureContext {
        head_revision: head.revision.clone(),
        captured_paths: Some(head.files.keys().cloned().collect()),
        ..Default::default()
    };
    let jest = json!({"testResults": [
        {"name": "missing.test.js", "assertionResults": [{"status": "passed"}]},
        {"name": "mixed.test.js", "assertionResults": [{"status": "passed", "duration": 4}, {"status": "passed"}]},
        {"name": "zero.test.js", "assertionResults": [{"status": "passed", "duration": 0}]},
        {"name": "large.test.js", "assertionResults": [{"status": "passed", "duration": 1e308}]},
        {"name": "other.test.js", "assertionResults": [{"status": "passed", "duration": 1e308}]}
    ]});
    let playwright = json!({"config": {}, "suites": [{"specs": [
        {"file": "missing.test.js", "tests": [{"results": [{}]}]},
        {"file": "mixed.test.js", "tests": [{"results": [{}, {"duration": 4}]}, {"results": [{"duration": 1}]}]},
        {"file": "zero.test.js", "tests": [{"results": [{"duration": 0}]}]},
        {"file": "large.test.js", "tests": [{"results": [{"duration": 1e308}]}]},
        {"file": "other.test.js", "tests": [{"results": [{"duration": 1e308}]}]}
    ]}]});
    for report in [jest, playwright] {
        let input = TestResultsRawInput {
            raw: serde_json::to_vec(&report).unwrap(),
            revision: head.revision.clone(),
            per_test_files: Some(
                [
                    ("missing.test.js".into(), json!(["missing.rs", "shared.rs"])),
                    ("mixed.test.js".into(), json!(["mixed.rs"])),
                    ("zero.test.js".into(), json!(["zero.rs"])),
                    ("large.test.js".into(), json!(["shared.rs", "overflow.rs"])),
                    ("other.test.js".into(), json!(["overflow.rs"])),
                ]
                .into_iter()
                .collect(),
            ),
            ..Default::default()
        };
        let result = parse_test_results(input, Some(&context)).unwrap();
        assert_eq!(result.checks.content.status, "matched");
        let measured = MeasuredInputs {
            test_results: Some(Sides {
                base: None,
                head: Some(MeasuredSideResult::Many(vec![result])),
            }),
            ..Default::default()
        };
        let engine = super::super::engine(&head, vec![collect_results(&head, &[], &measured)]);
        for (kind, suffix) in [("test-suite", ".test.js"), ("test-results-by-file", ".rs")] {
            let answer = engine
                .query_all(&json!([["extensions", {"kind": kind}]]))
                .unwrap();
            let check =
                |path: &str, count: u64, duration: Option<Value>| {
                    let row = answer
                        .items
                        .iter()
                        .find(|row| row.location.file == path)
                        .unwrap();
                    let attrs = row.attrs.as_ref().unwrap();
                    assert_eq!(attrs["totalTests"], count);
                    assert_eq!(attrs.get("durationMs"), duration.as_ref(), "{path}");
                    assert_eq!(
                        answer.limits.iter().any(|limit| limit.detail.contains(path)
                            && limit.detail.contains("durationMs")),
                        duration.is_none(),
                        "{path}"
                    );
                };
            check(&format!("missing{suffix}"), 1, None);
            check(&format!("mixed{suffix}"), 2, None);
            check(&format!("zero{suffix}"), 1, Some(json!(0.0)));
            if kind == "test-results-by-file" {
                check("shared.rs", 2, None);
                check("overflow.rs", 2, None);
            } else {
                check("large.test.js", 1, Some(json!(1e308)));
                check("other.test.js", 1, Some(json!(1e308)));
            }
        }
    }
}
