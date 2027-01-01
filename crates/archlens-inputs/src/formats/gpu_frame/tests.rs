//! Expected values are what `dist/connectors` gives for the same inputs.
use serde_json::json;

use super::*;
use crate::formats::sample_capture_context;

#[test]
fn anchors_are_checked_against_the_captured_paths_and_lines() {
    let input = GpuFrameRawInput {
        raw: json!({
            "schemaVersion": 1,
            "revision": "abc",
            "backend": "wgpu",
            "scope": "partial",
            "scenario": { "1": "one", "n": 2, "on": true },
            "measured": { "passCounts": true, "timestamps": true, "resourceAccesses": true },
            "passes": [
                {
                    "id": "p",
                    "kind": "render-pass",
                    "anchor": { "file": "./a.ts", "line": 1, "endLine": 9 },
                    "recordedOps": 3,
                    "durationUs": 1.5,
                    "loadOp": "clear",
                    "targets": [ "t" ],
                    "accesses": [ { "resource": "r", "mode": "sample", "slot": "0" } ]
                },
                { "id": "q", "kind": "copy", "anchor": { "file": "gone.ts", "line": 1 } },
                { "id": "r", "kind": "present", "anchor": { "file": "b.ts", "line": 1 } }
            ]
        })
        .to_string()
        .into_bytes(),
        source_path: Some("f.json".to_string()),
        ..Default::default()
    };
    let result = parse_gpu_frame(input, Some(&sample_capture_context()));
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        json!({
            "schemaVersion": 1,
            "connectorId": "gpu-frame",
            "facts": {
                "schemaVersion": 1,
                "sourcePath": "f.json",
                "revision": "abc",
                "backend": "wgpu",
                "scope": "partial",
                "scenario": { "1": "one", "n": 2, "on": true },
                "measured": { "passCounts": true, "timestamps": true, "resourceAccesses": true },
                "passes": [
                    {
                        "id": "p",
                        "kind": "render-pass",
                        "recordedOps": 3,
                        "targets": [ "t" ],
                        "loadOp": "clear",
                        "durationUs": 1.5,
                        "accesses": [ { "resource": "r", "mode": "sample", "slot": "0" } ],
                        "anchor": { "file": "./a.ts", "line": 1, "endLine": 9 }
                    },
                    {
                        "id": "q",
                        "kind": "copy",
                        "anchor": { "file": "gone.ts", "line": 1 }
                    },
                    {
                        "id": "r",
                        "kind": "present",
                        "anchor": { "file": "b.ts", "line": 1 }
                    }
                ]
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
                    "matchedFiles": 1,
                    "mappedFiles": 3,
                    "mismatchedFiles": [ "a.ts" ],
                    "missingFromCapture": [ "gone.ts" ]
                },
                "presence": "present",
                "schema": "accepted",
                "inputs": [
                    {
                        "kind": "gpu-frame",
                        "path": "f.json",
                        "presence": "present",
                        "schema": "accepted",
                        "bytes": 521
                    }
                ],
                "missingInputs": []
            },
            "statusLines": [
                "Revision: matched (abc).",
                "Content check: 1 of 3 mapped files match captured paths and line bounds (1 out of bounds, 1 missing from capture)."
            ]
        })
    );
}

#[test]
fn a_malformed_file_is_refused_with_the_typescript_message() {
    for (raw, message) in [
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"all","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]},{"id":"q","kind":"copy","anchor":{"file":"gone.ts","line":1}},{"id":"r","kind":"present","anchor":{"file":"b.ts","line":1}}]}"#,
            "gpuFrameDocument.scope must be one of partial, full-frame",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"a":null},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]},{"id":"q","kind":"copy","anchor":{"file":"gone.ts","line":1}},{"id":"r","kind":"present","anchor":{"file":"b.ts","line":1}}]}"#,
            "gpuFrameDocument.scenario.a must be a string, finite number or boolean",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"":1},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]},{"id":"q","kind":"copy","anchor":{"file":"gone.ts","line":1}},{"id":"r","kind":"present","anchor":{"file":"b.ts","line":1}}]}"#,
            "gpuFrameDocument.scenario key must be a nonempty string",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":false,"timestamps":false,"resourceAccesses":false},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0]: recordedOps/encodedPasses cannot be supplied when measured.passCounts is false",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":false,"resourceAccesses":false},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0].durationUs cannot be supplied when measured.timestamps is false",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":false},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0].accesses cannot be supplied when measured.resourceAccesses is false",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"x","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0].kind must be one of render-pass, compute-pass, upload, copy, present",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":[],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0].targets must be a nonempty array",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":-1,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0].recordedOps must be a non-negative integer",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"a","line":0},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0].anchor.line must be a positive integer",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"a","line":3,"endLine":2},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}]}]}"#,
            "gpuFrameDocument.passes[0].anchor.endLine (2) precedes line (3)",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":{}}]}"#,
            "gpuFrameDocument.passes[0].accesses must be an array",
        ),
        (
            r#"{"schemaVersion":1,"revision":"abc","backend":"wgpu","scope":"partial","scenario":{"1":"one","n":2,"on":true},"measured":{"passCounts":true,"timestamps":true,"resourceAccesses":true},"passes":[{"id":"p","kind":"render-pass","anchor":{"file":"./a.ts","line":1,"endLine":9},"recordedOps":3,"durationUs":1.5,"loadOp":"clear","targets":["t"],"accesses":[{"resource":"r","mode":"sample","slot":"0"}],"extra":1}]}"#,
            "Unknown gpuFrameDocument.passes[0] key: extra",
        ),
    ] {
        let input = GpuFrameRawInput {
            raw: raw.as_bytes().to_vec(),
            ..Default::default()
        };
        let result = parse_gpu_frame(input, None);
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
    let input = GpuFrameRawInput {
        raw: b"{}".to_vec(),
        ..Default::default()
    };
    let result = parse_gpu_frame(input, Some(&capped));
    assert_eq!(result.checks.schema, "too-large");
    assert_eq!(
        result.checks.inputs[0].detail.as_deref(),
        Some("GPU frame file (2 bytes) exceeds 1 byte cap.")
    );
}
