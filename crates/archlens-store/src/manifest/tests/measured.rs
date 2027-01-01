use std::fs;
use std::path::PathBuf;

use archlens_core::util::hash;
use archlens_inputs::registry::find_connector_for_kind;
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::CaptureContext;

pub(super) fn setup_all_kinds() -> (tempfile::TempDir, PathBuf, CaptureContext) {
    let dir = tempfile::tempdir().unwrap();
    let gates_connector = find_connector_for_kind("gates").unwrap();
    let inputs: Vec<_> = [
        (
            "test-file-coverage",
            "map.json",
            json!({ "revision": "ffff", "perTestFiles": { "t.ts": [ "a.ts" ] } }),
        ),
        (
            "test-results",
            "jest.json",
            json!({
                "testResults": [
                    {
                        "name": "t.ts",
                        "assertionResults": [ { "title": "ok", "status": "passed" } ]
                    }
                ]
            }),
        ),
        (
            "trace-events",
            "trace.json",
            json!({
                "traceEvents": [ { "ph": "X", "pid": 1, "tid": 2, "name": "n", "ts": 1, "dur": 2 } ]
            }),
        ),
        (
            "gates",
            "gates.json",
            json!({ "schemaVersion": 1, "gates": [ { "id": "lint", "passed": true } ] }),
        ),
        (
            "gpu-frame",
            "frame.json",
            json!({
                "schemaVersion": 1,
                "backend": "wgpu",
                "scope": "partial",
                "scenario": {},
                "measured": { "passCounts": false, "timestamps": false, "resourceAccesses": false },
                "passes": [ { "id": "p", "kind": "copy", "anchor": { "file": "a.ts", "line": 1 } } ]
            }),
        ),
    ]
    .into_iter()
    .map(|(kind, name, value)| {
        let text = value.to_string();
        fs::write(dir.path().join(name), &text).unwrap();
        let mut entry = json!({"kind": kind, "path": name, "sha256": hash(&text)});
        if find_connector_for_kind(kind) == Some(gates_connector) {
            entry["suite"] = json!("ci");
        }
        entry
    })
    .collect();
    let manifest = json!({"schemaVersion": 1, "revision": "abc123", "inputs": inputs});
    let path = dir.path().join("m.json");
    fs::write(&path, manifest.to_string()).unwrap();
    let context = CaptureContext {
        head_revision: Some("abc123".to_string()),
        captured_files: Some(IndexMap::from([
            ("a.ts".to_string(), "x".to_string()),
            ("t.ts".to_string(), "y".to_string()),
        ])),
        ..CaptureContext::default()
    };
    (dir, path, context)
}

pub(super) fn expected_results() -> Value {
    json!([
        expected_test_results(),
        expected_trace_spans(),
        expected_gates(),
        expected_gpu_frame()
    ])
}

fn expected_test_results() -> Value {
    json!({
        "schemaVersion": 1,
        "connectorId": "test-results",
        "facts": {
            "schemaVersion": 1,
            "framework": "jest",
            "totalDurationMs": 0,
            "totalSuites": 1,
            "totalTests": 1,
            "passedTests": 1,
            "failedTests": 0,
            "skippedTests": 0,
            "mappingAvailable": true,
            "suites": [
                {
                    "file": "t.ts",
                    "status": "passed",
                    "durationMs": 0,
                    "totalTests": 1,
                    "passedTests": 1,
                    "failedTests": 0,
                    "skippedTests": 0,
                    "tests": [
                        {
                            "name": "ok",
                            "file": "t.ts",
                            "status": "passed",
                            "durationMs": 0,
                            "failureMessages": []
                        }
                    ],
                    "exercisedFiles": [ "a.ts" ]
                }
            ],
            "failures": [],
            "testToFiles": { "t.ts": [ "a.ts" ] }
        },
        "checks": {
            "revision": {
                "status": "mismatch",
                "expectedRevision": "abc123",
                "actualRevision": "ffff",
                "detail": "companion test-file-coverage (map.json) revision ffff does not match capture head abc123 (embedded revision ffff conflicts with declared revision abc123)"
            },
            "content": {
                "status": "matched",
                "kind": "path-and-line-bounds",
                "matchedFiles": 2,
                "mappedFiles": 2
            },
            "presence": "present",
            "schema": "accepted",
            "inputs": [
                {
                    "kind": "jest-json",
                    "path": "jest.json",
                    "presence": "present",
                    "schema": "accepted",
                    "bytes": 87
                },
                {
                    "kind": "test-file-coverage",
                    "path": "map.json",
                    "presence": "present",
                    "schema": "accepted",
                    "bytes": 52,
                    "detail": "companion test-file-coverage (map.json): Revision: mismatch (ffff does not match capture head abc123). embedded revision ffff conflicts with declared revision abc123."
                }
            ],
            "missingInputs": []
        },
        "statusLines": [
            "Revision: mismatch (ffff does not match capture head abc123). companion test-file-coverage (map.json) revision ffff does not match capture head abc123 (embedded revision ffff conflicts with declared revision abc123).",
            "Content check: 2 of 2 mapped files match captured paths and line bounds."
        ]
    })
}

fn expected_trace_spans() -> Value {
    json!({
        "schemaVersion": 1,
        "connectorId": "trace-spans",
        "facts": {
            "schemaVersion": 1,
            "sourcePath": "trace.json",
            "minTsUs": 1,
            "maxTsUs": 3,
            "processes": [ { "pid": 1 } ],
            "threads": [ { "pid": 1, "tid": 2 } ],
            "spans": [ { "name": "n", "pid": 1, "tid": 2, "ts": 1, "dur": 2 } ],
            "instants": [],
            "revision": "abc123"
        },
        "checks": {
            "revision": {
                "status": "matched",
                "expectedRevision": "abc123",
                "actualRevision": "abc123"
            },
            "content": {
                "status": "not-available",
                "kind": "not-available",
                "matchedFiles": 0,
                "mappedFiles": 0
            },
            "presence": "present",
            "schema": "accepted",
            "inputs": [
                {
                    "kind": "trace-events",
                    "path": "trace.json",
                    "presence": "present",
                    "schema": "accepted",
                    "bytes": 70
                }
            ],
            "missingInputs": []
        },
        "statusLines": [ "Revision: matched (abc123).", "Content check: not available." ]
    })
}

fn expected_gates() -> Value {
    json!({
        "schemaVersion": 1,
        "connectorId": "gates",
        "facts": {
            "schemaVersion": 1,
            "sourcePath": "gates.json",
            "totalGates": 1,
            "passedGates": 1,
            "failedGates": 0,
            "gates": [ { "id": "lint", "passed": true } ],
            "revision": "abc123"
        },
        "checks": {
            "revision": {
                "status": "matched",
                "expectedRevision": "abc123",
                "actualRevision": "abc123"
            },
            "content": {
                "status": "not-available",
                "kind": "not-available",
                "matchedFiles": 0,
                "mappedFiles": 0
            },
            "presence": "present",
            "schema": "accepted",
            "inputs": [
                {
                    "kind": "gates",
                    "path": "gates.json",
                    "suite": "ci",
                    "presence": "present",
                    "schema": "accepted",
                    "bytes": 57
                }
            ],
            "missingInputs": []
        },
        "statusLines": [ "Revision: matched (abc123).", "Content check: not available." ]
    })
}

fn expected_gpu_frame() -> Value {
    json!({
        "schemaVersion": 1,
        "connectorId": "gpu-frame",
        "facts": {
            "schemaVersion": 1,
            "sourcePath": "frame.json",
            "backend": "wgpu",
            "scope": "partial",
            "scenario": {},
            "measured": { "passCounts": false, "timestamps": false, "resourceAccesses": false },
            "passes": [
                {
                    "id": "p",
                    "kind": "copy",
                    "anchor": { "file": "a.ts", "line": 1 }
                }
            ],
            "revision": "abc123"
        },
        "checks": {
            "revision": {
                "status": "matched",
                "expectedRevision": "abc123",
                "actualRevision": "abc123"
            },
            "content": {
                "status": "matched",
                "kind": "path-and-line-bounds",
                "matchedFiles": 1,
                "mappedFiles": 1
            },
            "presence": "present",
            "schema": "accepted",
            "inputs": [
                {
                    "kind": "gpu-frame",
                    "path": "frame.json",
                    "presence": "present",
                    "schema": "accepted",
                    "bytes": 214
                }
            ],
            "missingInputs": []
        },
        "statusLines": [
            "Revision: matched (abc123).",
            "Content check: 1 of 1 mapped files match captured paths and line bounds."
        ]
    })
}
