//! Expected values are what `dist/connectors` gives for the same inputs.
use serde_json::json;

use super::input::TestResultsRawInput;
use super::results::parse_test_results;
use crate::formats::checks::CaptureContext;
use crate::formats::model::TestSuiteFact;
use crate::formats::sample_capture_context;

fn jest_input() -> TestResultsRawInput {
    TestResultsRawInput {
        raw: json!({
            "testResults": [
                {
                    "name": "/w/src/t.test.ts",
                    "startTime": 5,
                    "endTime": 12,
                    "status": "failed",
                    "assertionResults": [
                        {
                            "fullName": "a b",
                            "status": "passed",
                            "duration": 2,
                            "location": { "line": 1 }
                        },
                        {
                            "fullName": " ",
                            "title": "c",
                            "status": "failed",
                            "failureMessages": [ "boom", 3 ],
                            "location": { "line": 9 }
                        },
                        { "status": "todo" }
                    ]
                },
                { "name": "/w/other.test.ts", "status": "failed", "message": "no parse" }
            ]
        })
        .to_string()
        .into_bytes(),
        source_path: Some("j.json".to_string()),
        suite: Some("unit".to_string()),
        ..Default::default()
    }
}

fn jest_suites() -> serde_json::Value {
    json!([
        {
            "file": "src/t.test.ts",
            "status": "failed",
            "durationMs": 7,
            "totalTests": 3,
            "passedTests": 1,
            "failedTests": 1,
            "skippedTests": 1,
            "tests": [
                {
                    "name": "a b",
                    "file": "src/t.test.ts",
                    "line": 1,
                    "status": "passed",
                    "durationMs": 2,
                    "failureMessages": []
                },
                {
                    "name": "c",
                    "file": "src/t.test.ts",
                    "line": 9,
                    "status": "failed",
                    "durationMs": 0,
                    "failureMessages": [ "boom" ]
                },
                {
                    "name": "unnamed test",
                    "file": "src/t.test.ts",
                    "status": "skipped",
                    "durationMs": 0,
                    "failureMessages": []
                }
            ]
        },
        {
            "file": "/w/other.test.ts",
            "status": "failed",
            "durationMs": 0,
            "totalTests": 1,
            "passedTests": 0,
            "failedTests": 1,
            "skippedTests": 0,
            "tests": [
                {
                    "name": "/w/other.test.ts (suite error)",
                    "file": "/w/other.test.ts",
                    "status": "failed",
                    "durationMs": 0,
                    "failureMessages": [ "no parse" ]
                }
            ]
        }
    ])
}

fn jest_failures() -> serde_json::Value {
    json!([
        {
            "name": "c",
            "file": "src/t.test.ts",
            "line": 9,
            "status": "failed",
            "durationMs": 0,
            "failureMessages": [ "boom" ]
        },
        {
            "name": "/w/other.test.ts (suite error)",
            "file": "/w/other.test.ts",
            "status": "failed",
            "durationMs": 0,
            "failureMessages": [ "no parse" ]
        }
    ])
}

fn jest_expected_result() -> serde_json::Value {
    let suites = jest_suites();
    let failures = jest_failures();
    json!({
        "schemaVersion": 1,
        "connectorId": "test-results",
        "facts": {
            "schemaVersion": 1,
            "framework": "jest",
            "totalDurationMs": 7,
            "totalSuites": 2,
            "totalTests": 4,
            "passedTests": 1,
            "failedTests": 2,
            "skippedTests": 1,
            "mappingAvailable": false,
            "suites": suites,
            "failures": failures,
            "testToFiles": {}
        },
        "checks": {
            "revision": { "status": "missing", "expectedRevision": "abc123" },
            "content": {
                "status": "mismatch",
                "kind": "path-and-line-bounds",
                "matchedFiles": 0,
                "mappedFiles": 2,
                "mismatchedFiles": [ "src/t.test.ts" ],
                "missingFromCapture": [ "/w/other.test.ts" ]
            },
            "presence": "present",
            "schema": "accepted",
            "inputs": [
                {
                    "kind": "jest-json",
                    "path": "j.json",
                    "suite": "unit",
                    "presence": "present",
                    "schema": "accepted",
                    "bytes": 366
                }
            ],
            "missingInputs": [
                {
                    "kind": "test-file-coverage",
                    "reason": "missing",
                    "impact": "Per-test source file mapping is unavailable (testToFiles omitted)."
                }
            ]
        },
        "statusLines": [
            "Revision: missing (no revision recorded; capture head is abc123).",
            "Content check: 0 of 2 mapped files match captured paths and line bounds (1 out of bounds, 1 missing from capture).",
            "Missing input: test-file-coverage (Per-test source file mapping is unavailable (testToFiles omitted))."
        ]
    })
}

#[test]
fn jest_suites_keep_failures_and_check_their_lines() {
    let result = parse_test_results(jest_input(), Some(&sample_capture_context())).unwrap();
    let suites = &result.facts.as_ref().unwrap().suites;
    assert!(suites[0].duration_complete);
    assert!(!suites[1].duration_complete);
    let saved = serde_json::to_value(&suites[0]).unwrap();
    let reloaded: TestSuiteFact = serde_json::from_value(saved).unwrap();
    assert!(!reloaded.duration_complete);
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        jest_expected_result()
    );
}

mod playwright;

#[test]
fn a_malformed_file_is_refused_with_the_typescript_message() {
    for (raw, message) in [
        (
            "[]",
            "Test results JSON must be a Jest or Playwright report object.",
        ),
        (
            "{}",
            "Unrecognized test report shape (expected Jest testResults or Playwright suites).",
        ),
        (
            r#"{"suites":[]}"#,
            "Unrecognized test report shape (expected Jest testResults or Playwright suites).",
        ),
        (r#"{"testResults":[{}]}"#, "Invalid Jest testResult entry"),
        (
            r#"{"suites":[1],"stats":{}}"#,
            "Invalid Playwright suite entry",
        ),
    ] {
        let input = TestResultsRawInput {
            raw: raw.as_bytes().to_vec(),
            ..Default::default()
        };
        let result = parse_test_results(input, None).unwrap();
        assert_eq!(result.checks.schema, "unknown-format", "{raw}");
        assert!(result.facts.is_none(), "{raw}");
        assert_eq!(result.checks.inputs[0].detail.as_deref(), Some(message));
    }
}

#[test]
fn a_file_over_the_cap_is_not_read() {
    let capped = CaptureContext {
        max_file_bytes: Some(1),
        ..CaptureContext::default()
    };
    let input = TestResultsRawInput {
        raw: b"{}".to_vec(),
        ..Default::default()
    };
    let result = parse_test_results(input, Some(&capped)).unwrap();
    assert_eq!(result.checks.schema, "too-large");
    assert_eq!(
        result.checks.inputs[0].detail.as_deref(),
        Some("Test results file (2 bytes) exceeds 1 byte cap.")
    );
}

mod mappings;
