use archlens_core::review_bundle::MeasuredInputs;
use archlens_query::EngineQuery;
use archlens_types::EngineSnapshot;
use archlens_types::graph::ProviderOutput;
use serde_json::json;

use super::super::TEST_RESULTS_BY_FILE;
use super::collect_results;

pub(super) fn check_exercised_links(head: &EngineSnapshot, measured: &MeasuredInputs) {
    let module = |id: &str, file: &str| {
        serde_json::from_value(json!({
            "id": id, "kind": "module", "provider": "rust", "certainty": "syntax",
            "location": {"file": file, "line": 1, "column": 1}
        }))
        .unwrap()
    };
    let mut code = ProviderOutput {
        provider: "rust".into(),
        collected: ["module".into()].into(),
        entities: vec![module("rust:b", "src/b.rs")],
        ..Default::default()
    };
    let suites = json!(["extensions", {"kind": "test-suite"}]);
    let edge = json!({"kind": "extension-link", "role": "exercised"});
    let wrong = json!({"kind": "extension-link", "role": "other"});
    let targets = json!(["targets", edge]);
    let check = |code: &ProviderOutput, expected: &str| {
        let output = collect_results(head, std::slice::from_ref(code), measured);
        let engine = super::super::super::engine(head, vec![code.clone(), output]);
        let forward = engine.query_all(&json!([suites, targets])).unwrap();
        assert_eq!(forward.items.len(), 1);
        assert_eq!(forward.items[0].id, expected);
        let back = engine
            .query_all(&json!([suites, targets, ["sources", edge]]))
            .unwrap();
        assert_eq!(
            back.items
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            ["test-results:suite:0:1", "test-results:suite:0:0"]
        );
        assert!(
            !back
                .limits
                .iter()
                .any(|limit| limit.detail.contains("relation:extension-link"))
        );
        for query in [
            json!([suites, ["targets", wrong]]),
            json!([suites, targets, ["sources", wrong]]),
        ] {
            assert!(engine.query_all(&query).unwrap().items.is_empty());
        }
    };
    check(&code, "repository:file:src/a.rs");
    code.entities.push(module("rust:a", "src/a.rs"));
    check(&code, "rust:a");
    code.entities.push(module("rust:also-a", "src/a.rs"));
    let output = collect_results(head, std::slice::from_ref(&code), measured);
    assert!(output.relations.is_empty());
    let engine = super::super::super::engine(head, vec![code, output]);
    let forward = engine.query_all(&json!([suites, targets])).unwrap();
    assert!(forward.items.is_empty());
    let files = engine
        .query_all(&json!([["extensions", {"kind": TEST_RESULTS_BY_FILE.kind}]]))
        .unwrap();
    assert_eq!(files.items[0].attrs.as_ref().unwrap()["totalTests"], 7);
    for answer in [forward, files] {
        assert!(
            answer.limits.iter().any(
                |limit| limit.detail.contains("ambiguous") && limit.detail.contains("src/a.rs")
            )
        );
    }
}
