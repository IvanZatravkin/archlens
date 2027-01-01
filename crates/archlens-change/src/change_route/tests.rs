//! Expected values are what `routeNodeIds` of `dist/review/change-view.js` answered for the
//! reviews in `change_route_cases.json`, and what `new URL` of Node 24 answers for the paths.
use super::workers::worker_file;
use super::*;
use serde_json::{Value, json};

#[test]
fn routes_match_typescript() {
    let cases: Value = serde_json::from_str(include_str!("../change_route_cases.json")).unwrap();
    for case in cases["routes"].as_array().unwrap() {
        let data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
        let ids: Vec<String> = route_node_ids(&data).unwrap().into_iter().collect();
        assert_eq!(json!(ids), case["expected"], "{}", case["name"]);
    }
}

#[test]
fn worker_specifiers_resolve_as_urls_do() {
    let cases = [
        ("d/f.ts", "./\u{e9}.ts", Some("d/%C3%A9.ts")),
        (
            "d/f.ts",
            "./a \"<>^`{}|[]b",
            Some("d/a%20%22%3C%3E%5E%60%7B%7D|[]b"),
        ),
        ("src/a/f.ts", "../w.ts", Some("src/w.ts")),
        ("d/f.ts", "../../w.ts", None),
        ("d/f.ts", "../../files/w.ts", Some("w.ts")),
        ("a/b/f.ts", "./%2E%2e/w.ts", Some("a/w.ts")),
        ("d/f.ts", ".//w.ts", Some("d//w.ts")),
        ("d/f.ts", "./w\t.ts ", Some("d/w.ts")),
        ("c#/f.ts", "./w.ts", Some("w.ts")),
        ("a b/f.ts", "./w.ts", Some("a%20b/w.ts")),
        ("src/a.ts", "./w.ts?worker", Some("src/w.ts?worker")),
        ("a/b.ts", "/files/src/w.ts", Some("src/w.ts")),
        ("a/b.ts", "", Some("a/b.ts")),
    ];
    for (from, specifier, file) in cases {
        assert_eq!(
            worker_file(specifier, from).unwrap().as_deref(),
            file,
            "{specifier}"
        );
    }
}

#[test]
fn invalid_worker_url_returns_error() {
    let err = worker_file("http://[", "src/a.ts").expect_err("invalid URL must fail");
    assert!(err.contains("Invalid worker URL"), "{err}");

    let data: ReviewViewsData = serde_json::from_value(json!({
            "schemaVersion": 3,
            "title": "t",
            "inventoryComplete": true,
            "note": "",
            "artifacts": [{ "path": "src/w.ts", "category": "code", "status": "modified" }],
            "review": {
                "schemaVersion": 1,
                "toolVersion": "v",
                "title": "t",
                "fingerprint": "f",
                "base": { "label": "r", "diagnostics": [], "scope": "s", "inventory": [], "metrics": { "files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0 } },
                "head": { "label": "r", "diagnostics": [], "scope": "s", "inventory": [], "metrics": { "files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0 } },
                "nodes": [],
                "edges": [],
                "files": [],
                "unknowns": { "base": [], "head": [{ "kind": "dynamic-boundary", "file": "src/a.ts", "line": 1, "detail": "Worker — x", "workerEntry": { "owner": "f", "specifier": "http://[" } }] },
                "findings": [],
                "sources": { "base": {}, "head": {} },
                "summary": { "changedFiles": 0, "formattingOnly": 0, "changedSymbols": 0, "addedEdges": 0, "removedEdges": 0, "impactedUnchanged": 0 },
                "limitations": []
            }
        }))
        .unwrap();
    let err = route_node_ids(&data).expect_err("invalid worker URL must not be skipped");
    assert!(err.contains("Invalid worker URL"), "{err}");
}

#[test]
fn before_m13_node_on_selects_base_and_head() {
    let source = |id: &str, file: &str| {
        json!({
            "id": id, "file": file, "name": id, "qualifiedName": id, "kind": "function",
            "location": {"file": file, "line": 1, "endLine": 1, "column": 1},
            "fingerprint": "", "signature": "", "exported": false, "test": false,
            "generated": false
        })
    };
    let mut delta = source("base", "base.ts");
    delta["before"] = source("base", "base.ts");
    delta["after"] = source("head", "head.ts");
    delta["status"] = json!("modified");
    delta["impact"] = json!(false);
    let node: NodeDelta = serde_json::from_value(delta).unwrap();

    assert_eq!(
        crate::anchors::side_node(&node, FlowSide::Base).map(|node| node.id.as_str()),
        Some("base")
    );
    assert_eq!(
        crate::anchors::side_node(&node, FlowSide::Head).map(|node| node.id.as_str()),
        Some("head")
    );
}
