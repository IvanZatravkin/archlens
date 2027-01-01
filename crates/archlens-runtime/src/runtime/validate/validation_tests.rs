//! Expected error strings are what `dist/runtime/validate.js` throws for the same objects.

use super::*;
use serde_json::json;

#[test]
fn invalid_runtime_and_delta_shapes_are_rejected() {
    let profile = json!({
        "schemaVersion": 1, "view": "runtime-routes", "folderDepth": 2,
        "coverageMissing": true, "unmappedScripts": 0, "ambiguousSources": 0,
        "breakdown": {
            "totalMs": 100, "capturedMs": 80, "externalMs": 10, "unmappedMs": 10,
            "capturedShare": 0.8, "externalShare": 0.1, "unmappedShare": 0.1
        },
        "routes": [{
            "callerFolder": "src/a", "calleeFolder": "src/b",
            "unionMs": 10, "share": 0.1, "calls": 1, "noImport": false
        }],
        "folders": [], "statusLines": []
    });
    assert_eq!(
        validate_runtime_facts(&profile).unwrap_err(),
        "runtimeFacts.routes[0].calls must be null when coverageMissing is true"
    );

    let summary = json!({
        "coverageMissing": false, "capturedShare": 0.8, "externalShare": 0.1,
        "unmappedShare": 0.1, "totalMs": 100, "statusLines": []
    });
    let base_delta = json!({
        "schemaVersion": 1, "view": "runtime-delta", "mode": "comparison", "folderDepth": 2,
        "ancestry": "unchecked", "scenario": "unchecked",
        "headProfile": summary, "baseProfile": summary,
        "threshold": { "absFloor": 0.015, "relativeFactor": 0.2, "minShareFloor": 0.01, "source": "s" },
        "claimNote": "note", "warnings": [],
        "routes": [{
            "callerFolder": "src/a", "calleeFolder": "src/b", "presence": "both",
            "verdict": "hotter", "baseShare": 0.05, "headShare": 0.25, "shareDelta": 0.2,
            "baseUnionMs": 5, "headUnionMs": 25, "baseCalls": 1, "headCalls": 1, "noImport": false
        }],
        "folders": [], "statusLines": []
    });

    let mut no_base = base_delta.clone();
    no_base.as_object_mut().unwrap().remove("baseProfile");
    assert_eq!(
        validate_runtime_delta_facts(&no_base).unwrap_err(),
        "runtimeDelta.baseProfile is required in comparison mode"
    );

    let mut snap_with_base = base_delta.clone();
    snap_with_base["mode"] = json!("snapshot");
    assert_eq!(
        validate_runtime_delta_facts(&snap_with_base).unwrap_err(),
        "runtimeDelta.baseProfile must be omitted in snapshot mode"
    );

    let mut bad_verdict = base_delta;
    bad_verdict["routes"][0]["verdict"] = json!("warm");
    assert_eq!(
        validate_runtime_delta_facts(&bad_verdict).unwrap_err(),
        "runtimeDelta.routes[0].verdict must be one of hotter, cooler, within-noise, snapshot"
    );
}
