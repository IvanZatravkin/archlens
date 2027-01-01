//! A review written by the TypeScript command, read into `ReviewViewsData` and written back,
//! equals the original as parsed JSON.

use std::path::Path;

use archlens_core::model::ReviewViewsData;
use archlens_core::{ReviewComposer, StoredRecord};
use serde_json::{Value, json};

/// Objects whose key order carries meaning: TypeScript iterates them.
const ORDERED: [&str; 9] = [
    "exports",
    "functions",
    "fields",
    "testToFiles",
    "scenario",
    "toolVersions",
    "entries",
    "args",
    "families",
];

fn order_matters(path: &[String]) -> bool {
    let from_end = |i: usize| path.len().checked_sub(i).map_or("", |at| path[at].as_str());
    let (last, parent) = (from_end(1), from_end(2));
    // Under `fields` a key is a source property name, whatever it spells.
    (parent == "sources" && path.first().is_some_and(|p| p == "review"))
        || (parent != "fields" && ORDERED.contains(&last))
        || (path.first().is_some_and(|p| p == "coverage") && ["s", "f", "b"].contains(&last))
}

fn first_difference(original: &Value, written: &Value, path: &mut Vec<String>) -> Option<String> {
    let at = |path: &[String], what: &str| Some(format!("{}: {what}", path.join(".")));
    match (original, written) {
        (Value::Object(a), Value::Object(b)) => {
            for key in a.keys().chain(b.keys().filter(|k| !a.contains_key(*k))) {
                path.push(key.clone());
                let found = match (a.get(key), b.get(key)) {
                    (Some(x), Some(y)) => first_difference(x, y, path),
                    (Some(_), None) => at(path, "lost"),
                    _ => at(path, "added"),
                };
                path.pop();
                if found.is_some() {
                    return found;
                }
            }
            if order_matters(path) && !a.keys().eq(b.keys()) {
                return at(path, "key order changed");
            }
            None
        }
        (Value::Array(a), Value::Array(b)) => {
            for (i, (x, y)) in a.iter().zip(b).enumerate() {
                path.push(i.to_string());
                let found = first_difference(x, y, path);
                path.pop();
                if found.is_some() {
                    return found;
                }
            }
            (a.len() != b.len()).then(|| format!("{}: length changed", path.join(".")))
        }
        _ if original == written => None,
        _ => at(path, &format!("{original} became {written}")),
    }
}

fn assert_round_trips(original: &Value) {
    let data: ReviewViewsData =
        serde_json::from_value(original.clone()).expect("a saved review is a ReviewViewsData");
    let written = serde_json::to_value(&data).expect("serializes");
    if let Some(difference) = first_difference(original, &written, &mut Vec::new()) {
        panic!("first difference at {difference}");
    }
}

#[test]
fn a_review_value_survives_the_typed_model() {
    let location = json!({"file": "src/b.ts", "line": 1, "endLine": 2, "column": 1});
    let side = json!({"label": "x", "diagnostics": [], "scope": "repository", "inventory": [],
        "metrics": {"files": 1, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0, "elapsedMs": 3}});
    let literal =
        json!({"kind": "literal", "text": "null", "refs": [], "location": location, "value": null});
    let checks = json!({"revision": {"status": "unchecked"},
        "content": {"status": "not-available", "kind": "not-available", "matchedFiles": 0, "mappedFiles": 0},
        "presence": "present", "schema": "accepted", "inputs": [], "missingInputs": []});
    let gates = json!({"schemaVersion": 1, "connectorId": "gates", "facts": null, "checks": checks,
        "statusLines": []});
    assert_round_trips(&json!({
        "schemaVersion": 3, "title": "t", "inventoryComplete": true, "note": "n",
        "artifacts": [],
        "review": {
            "schemaVersion": 1, "toolVersion": "0", "title": "t", "fingerprint": "f",
            "base": side, "head": side, "nodes": [], "edges": [], "findings": [],
            "files": [{"path": "src/b.ts", "status": "added", "formattingOnly": false, "changedExports": [],
                "after": {"path": "src/b.ts", "hash": "h", "semanticHash": "s", "lines": 2,
                    "exports": {"z": null, "a": "(): void"}, "test": false, "generated": false}}],
            "unknowns": {"base": [], "head": [{"file": "src/b.ts", "line": 1, "kind": "dynamic-boundary",
                "detail": "worker", "workerEntry": null}]},
            "sources": {"base": {}, "head": {"z.ts": "1", "a.ts": "2"}},
            "summary": {"changedFiles": 1, "formattingOnly": 0, "changedSymbols": 0, "addedEdges": 0,
                "removedEdges": 0, "impactedUnchanged": 0},
            "limitations": []
        },
        "decisions": {"schemaVersion": 1, "base": {"functions": {}, "calls": []}, "head": {"functions": {},
            "calls": [{"id": "c", "ownerId": "o", "targetId": "t", "text": "f(null)", "location": location,
                "args": [literal], "deferred": false}]}},
        "gates": {"base": gates, "head": [gates]},
        "runtimeDelta": {"schemaVersion": 1, "view": "runtime-delta", "mode": "snapshot", "folderDepth": 2,
            "ancestry": "unchecked", "scenario": "unchecked", "claimNote": "c", "warnings": [], "routes": [],
            "headProfile": {"coverageMissing": true, "capturedShare": 1, "externalShare": 0,
                "unmappedShare": 0.25, "totalMs": 12, "statusLines": []},
            "threshold": {"absFloor": 0.01, "relativeFactor": 0.5, "minShareFloor": 0, "source": "s"},
            "folders": [{"folder": "src", "presence": "snapshot", "verdict": "snapshot",
                "baseSelfShare": null, "headSelfShare": 1, "selfShareDelta": null, "baseSelfMs": null,
                "headSelfMs": 12, "baseStackShare": null, "baseCalls": null, "headCalls": 3}],
            "statusLines": []},
        "changeFlows": {"schemaVersion": 1, "usable": false, "executionEntryRequired": false, "flows": [],
            "observations": {"executionEntryRequired": false,
                "callsAndOps": {"total": 0, "items": []}, "staticObservations": {"total": 0, "items": []},
                "collaboratorSignatures": {"total": 0, "items": []},
                "nonCodeArtifacts": {"total": 1, "items": [{"path": "a.md", "category": "markdown",
                    "kindLabel": "doc", "status": "added", "inspect": {"kind": "file", "path": "a.md"}}]}}}
    }));
}

/// The review under `<out>/report/`, composed without checking digests.
fn saved_review(out: &Path) -> Value {
    let read = |path: std::path::PathBuf| {
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
    };
    let parse = |text: &str| -> Value { serde_json::from_str(text).expect("JSON") };
    let root = out.join("report");
    let top = parse(&read(root.join("folder.json")));
    let mut composer = ReviewComposer::new(top["repository"].clone());
    let mut folders = vec![(root, top.clone())];
    while let Some((folder, manifest)) = folders.pop() {
        for line in read(folder.join("items.ndjson"))
            .lines()
            .filter(|l| !l.is_empty())
        {
            let record: StoredRecord = serde_json::from_str(line).expect("a record");
            composer.add(record).expect("a known record");
        }
        for child in manifest["children"].as_array().expect("children") {
            let sub = folder.join(child["name"].as_str().expect("name"));
            let manifest = parse(&read(sub.join("folder.json")));
            folders.push((sub, manifest));
        }
    }
    let mut review = composer.finish_value().expect("complete records");
    if top["history"].is_string() {
        review["history"] = parse(&read(out.join("history.json")));
    }
    review
}

#[test]
#[ignore = "set ARCHLENS_REVIEW_DIRS to ':'-separated directories that hold saved reviews"]
fn saved_reviews_survive_the_typed_model() {
    let dirs = std::env::var("ARCHLENS_REVIEW_DIRS").expect("ARCHLENS_REVIEW_DIRS");
    let mut failures = Vec::new();
    for dir in dirs.split(':') {
        println!("checking {dir}");
        let result = std::panic::catch_unwind(|| assert_round_trips(&saved_review(Path::new(dir))));
        if result.is_err() {
            failures.push(dir);
        }
    }
    assert!(failures.is_empty(), "failed: {failures:?}");
}
