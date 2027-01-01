use serde_json::{Value, json};

use super::{TestResultsRawInput, parse_test_results};
use crate::formats::sample_capture_context;

fn partial_retry_input() -> TestResultsRawInput {
    TestResultsRawInput {
        raw: json!({
            "config": { "rootDir": "/w" },
            "suites": [{
                "file": "/w/a.ts",
                "specs": [{ "tests": [{ "results": [{"duration": 2}, {}] }] }],
                "suites": [{ "specs": [
                    { "file": "./a.ts", "tests": [{ "results": [{"duration": 3}] }] },
                    { "file": "b.ts", "tests": [{ "results": [{"duration": 4}] }] }
                ] }]
            }]
        })
        .to_string()
        .into_bytes(),
        ..Default::default()
    }
}

#[test]
fn playwright_keeps_partial_retry_sums_across_nested_specs() {
    let facts = parse_test_results(partial_retry_input(), None)
        .unwrap()
        .facts
        .unwrap();
    assert_eq!(facts.total_duration_ms, 9.0);
    let suites: Vec<_> = facts
        .suites
        .iter()
        .map(|s| (s.file.as_str(), s.duration_ms, s.duration_complete))
        .collect();
    assert_eq!(suites, [("a.ts", 5.0, false), ("b.ts", 4.0, true)]);
}

fn grouped_suites_input() -> TestResultsRawInput {
    TestResultsRawInput {
        raw: json!({
            "config": { "rootDir": "/w/" },
            "suites": [
                {
                    "title": "z.spec.ts",
                    "file": "z.spec.ts",
                    "specs": [
                        {
                            "title": "s",
                            "line": 4,
                            "tests": [
                                {
                                    "projectName": "web",
                                    "status": "unexpected",
                                    "results": [
                                        {
                                            "duration": 3,
                                            "error": { "message": "m", "location": { "line": 6 } },
                                            "errors": [ { "message": "m" }, { "message": "n" } ]
                                        }
                                    ]
                                }
                            ]
                        }
                    ],
                    "suites": [
                        {
                            "title": "group",
                            "specs": [
                                {
                                    "title": "k",
                                    "file": "B.spec.ts",
                                    "tests": [
                                        { "status": "skipped" },
                                        {
                                            "status": "expected",
                                            "results": [
                                                {
                                                    "duration": 1,
                                                    "error": { "message": "hidden" }
                                                }
                                            ]
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        })
        .to_string()
        .into_bytes(),
        revision: Some("abc".to_string()),
        per_test_files: json!({ "/w/z.spec.ts": [ "/w/a.ts", "./b.ts", "node_modules/x.js" ] })
            .as_object()
            .cloned(),
        per_test_istanbul: json!({
            "B.spec.ts": { "k1": { "path": "/w/a.ts", "s": { "0": 1 } }, "k2": { "s": { "0": 0 } } }
        })
        .as_object()
        .cloned(),
        per_test_v8: json!({
            "B.spec.ts": [
                {
                    "url": "file:///x/b.ts",
                    "functions": [ { "ranges": [ { "count": 1 } ] } ]
                },
                { "url": "node:fs" }
            ]
        })
        .as_object()
        .cloned(),
        ..Default::default()
    }
}

fn grouped_suites_expected_result() -> Value {
    json!({
        "schemaVersion": 1,
        "connectorId": "test-results",
        "facts": {
            "schemaVersion": 1,
            "framework": "playwright",
            "totalDurationMs": 4,
            "totalSuites": 2,
            "totalTests": 3,
            "passedTests": 1,
            "failedTests": 1,
            "skippedTests": 1,
            "mappingAvailable": true,
            "suites": [
                {
                    "file": "B.spec.ts",
                    "status": "passed",
                    "durationMs": 1,
                    "totalTests": 2,
                    "passedTests": 1,
                    "failedTests": 0,
                    "skippedTests": 1,
                    "tests": [
                        {
                            "name": "group > k",
                            "file": "B.spec.ts",
                            "status": "skipped",
                            "durationMs": 0,
                            "failureMessages": []
                        },
                        {
                            "name": "group > k",
                            "file": "B.spec.ts",
                            "status": "passed",
                            "durationMs": 1,
                            "failureMessages": []
                        }
                    ],
                    "exercisedFiles": [ "a.ts", "b.ts" ]
                },
                {
                    "file": "z.spec.ts",
                    "status": "failed",
                    "durationMs": 3,
                    "totalTests": 1,
                    "passedTests": 0,
                    "failedTests": 1,
                    "skippedTests": 0,
                    "tests": [
                        {
                            "name": "s [web]",
                            "file": "z.spec.ts",
                            "line": 6,
                            "status": "failed",
                            "durationMs": 3,
                            "failureMessages": [ "m", "n" ]
                        }
                    ],
                    "exercisedFiles": [ "a.ts", "b.ts" ]
                }
            ],
            "failures": [
                {
                    "name": "s [web]",
                    "file": "z.spec.ts",
                    "line": 6,
                    "status": "failed",
                    "durationMs": 3,
                    "failureMessages": [ "m", "n" ]
                }
            ],
            "testToFiles": { "B.spec.ts": [ "a.ts", "b.ts" ], "z.spec.ts": [ "a.ts", "b.ts" ] }
        },
        "checks": {
            "revision": {
                "status": "matched",
                "expectedRevision": "abc123",
                "actualRevision": "abc"
            },
            "content": {
                "status": "mismatch",
                "kind": "path-and-line-bounds",
                "matchedFiles": 2,
                "mappedFiles": 4,
                "missingFromCapture": [ "B.spec.ts", "z.spec.ts" ]
            },
            "presence": "present",
            "schema": "accepted",
            "inputs": [
                {
                    "kind": "playwright-json",
                    "presence": "present",
                    "schema": "accepted",
                    "bytes": 464
                }
            ],
            "missingInputs": []
        },
        "statusLines": [
            "Revision: matched (abc).",
            "Content check: 2 of 4 mapped files match captured paths and line bounds (0 out of bounds, 2 missing from capture)."
        ]
    })
}

#[test]
fn playwright_suites_group_by_file_and_map_the_files_they_ran() {
    let result =
        parse_test_results(grouped_suites_input(), Some(&sample_capture_context())).unwrap();
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        grouped_suites_expected_result()
    );
}
