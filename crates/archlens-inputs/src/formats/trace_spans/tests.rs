//! Expected values are what `dist/connectors` gives for the same inputs.
use serde_json::json;

use super::*;
use crate::formats::sample_capture_context;

fn begin_and_end_events_input() -> TraceSpansRawInput {
    TraceSpansRawInput {
        raw: json!({
            "displayTimeUnit": "ms",
            "metadata": { "revision": "ffff", "command": "bench" },
            "traceEvents": [
                { "ph": "M", "pid": 1, "name": "process_name", "args": { "name": "app" } },
                {
                    "ph": "M",
                    "pid": 1,
                    "tid": "main",
                    "name": "thread_name",
                    "args": { "name": "ui" }
                },
                {
                    "pid": 1,
                    "tid": "main",
                    "ph": "B",
                    "name": "outer",
                    "ts": 10,
                    "cat": "c",
                    "args": { "file": "./a.ts", "line": 2, "a": 1, "b": 1 }
                },
                {
                    "pid": 1,
                    "tid": "main",
                    "ph": "X",
                    "name": "inner",
                    "ts": 11,
                    "dur": 2.5,
                    "args": { "file": "gone.ts", "resolutionUs": 0.5, "unmeasured": true }
                },
                {
                    "pid": 1,
                    "tid": "main",
                    "ph": "i",
                    "name": "mark",
                    "ts": 30,
                    "args": { "file": "b.ts", "line": 5 }
                },
                {
                    "pid": 1,
                    "tid": "main",
                    "ph": "E",
                    "ts": 20,
                    "args": { "7": "x", "b": 2 }
                }
            ]
        })
        .to_string()
        .into_bytes(),
        source_path: Some("t.json".to_string()),
        revision: Some("abc123".to_string()),
    }
}

#[test]
fn begin_and_end_events_pair_into_spans_with_merged_args() {
    let result = parse_trace_spans(
        begin_and_end_events_input(),
        Some(&sample_capture_context()),
    );
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        json!({
            "schemaVersion": 1,
            "connectorId": "trace-spans",
            "facts": {
                "schemaVersion": 1,
                "sourcePath": "t.json",
                "revision": "ffff",
                "displayTimeUnit": "ms",
                "command": "bench",
                "minTsUs": 10,
                "maxTsUs": 30,
                "processes": [ { "pid": 1, "name": "app" } ],
                "threads": [ { "pid": 1, "tid": "main", "name": "ui" } ],
                "spans": [
                    {
                        "name": "inner",
                        "pid": 1,
                        "tid": "main",
                        "ts": 11,
                        "dur": 2.5,
                        "unmeasured": true,
                        "resolutionUs": 0.5,
                        "file": "gone.ts",
                        "args": { "file": "gone.ts", "resolutionUs": 0.5, "unmeasured": true }
                    },
                    {
                        "name": "outer",
                        "cat": "c",
                        "pid": 1,
                        "tid": "main",
                        "ts": 10,
                        "dur": 10,
                        "file": "./a.ts",
                        "line": 2,
                        "args": { "7": "x", "file": "./a.ts", "line": 2, "a": 1, "b": 2 }
                    }
                ],
                "instants": [
                    {
                        "name": "mark",
                        "pid": 1,
                        "tid": "main",
                        "ts": 30,
                        "scope": "t",
                        "file": "b.ts",
                        "line": 5,
                        "args": { "file": "b.ts", "line": 5 }
                    }
                ]
            },
            "checks": {
                "revision": {
                    "status": "mismatch",
                    "expectedRevision": "abc123",
                    "actualRevision": "ffff",
                    "detail": "embedded revision ffff conflicts with declared revision abc123"
                },
                "content": {
                    "status": "mismatch",
                    "kind": "path-and-line-bounds",
                    "matchedFiles": 1,
                    "mappedFiles": 3,
                    "mismatchedFiles": [ "b.ts" ],
                    "missingFromCapture": [ "gone.ts" ]
                },
                "presence": "present",
                "schema": "accepted",
                "inputs": [
                    {
                        "kind": "trace-events",
                        "path": "t.json",
                        "presence": "present",
                        "schema": "accepted",
                        "bytes": 614
                    }
                ],
                "missingInputs": []
            },
            "statusLines": [
                "Revision: mismatch (ffff does not match capture head abc123). embedded revision ffff conflicts with declared revision abc123.",
                "Content check: 1 of 3 mapped files match captured paths and line bounds (1 out of bounds, 1 missing from capture)."
            ]
        })
    );
}

#[test]
fn a_malformed_file_is_refused_with_the_typescript_message() {
    for (raw, message) in [
        ("{}", "traceEvents.traceEvents must be an array"),
        (
            r#"{"traceEvents":[],"displayTimeUnit":"s"}"#,
            "traceEvents.displayTimeUnit must be one of ms, ns",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"Z"}]}"#,
            "traceEvents[0].ph must be one of M, X, B, E, i",
        ),
        (
            r#"{"traceEvents":[{"ph":"X","pid":""}]}"#,
            "traceEvents[0].pid must be a finite number or nonempty string",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"X","name":"a","ts":-1}]}"#,
            "traceEvents[0].ts must be a finite number in [0, Infinity]",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"X","name":"a","ts":1}]}"#,
            "traceEvents[0].dur must be a finite number in [0, Infinity]",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"B","name":"a","ts":1,"dur":1}]}"#,
            "traceEvents[0].dur is only valid on ph='X' events",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"E","ts":1}]}"#,
            "traceEvents[0]: unmatched 'E' event for pid=1, tid=main",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"B","name":"a","ts":2},{"pid":1,"tid":"main","ph":"E","name":"b","ts":3}]}"#,
            r#"traceEvents[1]: 'E' event name "b" does not match open 'B' "a""#,
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"B","name":"a","ts":2},{"pid":1,"tid":"main","ph":"E","ts":1.5}]}"#,
            "traceEvents[1]: 'E' timestamp 1.5 precedes 'B' timestamp 2",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"B","name":"a","ts":2}]}"#,
            r#"Unclosed 'B' event "a" for pid=1, tid=main"#,
        ),
        (
            r#"{"traceEvents":[{"ph":"M","pid":1,"name":"thread_name"}]}"#,
            "traceEvents[0].args.name must be a nonempty string for thread_name",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"X","name":"a","ts":1,"dur":1,"cat":1}]}"#,
            "traceEvents[0].cat must be a string",
        ),
        (
            r#"{"traceEvents":[{"pid":1,"tid":"main","ph":"X","name":"a","ts":1,"dur":1,"args":{"resolutionUs":0}}]}"#,
            "traceEvents[0].args.resolutionUs must be > 0",
        ),
    ] {
        let input = TraceSpansRawInput {
            raw: raw.as_bytes().to_vec(),
            ..Default::default()
        };
        let result = parse_trace_spans(input, None);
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
    let input = TraceSpansRawInput {
        raw: b"{}".to_vec(),
        ..Default::default()
    };
    let result = parse_trace_spans(input, Some(&capped));
    assert_eq!(result.checks.schema, "too-large");
    assert_eq!(
        result.checks.inputs[0].detail.as_deref(),
        Some("Trace events file (2 bytes) exceeds 1 byte cap.")
    );
}
