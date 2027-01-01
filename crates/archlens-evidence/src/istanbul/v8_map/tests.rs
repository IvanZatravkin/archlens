use archlens_inputs::runtime::RuntimeBundleRawInput;
use serde_json::json;

use super::super::tests::{bundle_input, run_v8, ts_entity};
use super::is_compiled_output_mismatch;

#[test]
fn relative_compiled_directory_does_not_match_a_flat_captured_script() {
    assert!(is_compiled_output_mismatch(
        "dist/index.js",
        "index.js",
        None
    ));
    assert!(!is_compiled_output_mismatch(
        "dist/index.js",
        "dist/index.js",
        None
    ));
    assert!(!is_compiled_output_mismatch(
        "file:///build/repo/index.js",
        "index.js",
        Some("/build/repo")
    ));
}

#[test]
fn mapped_bundle_paths_do_not_credit_another_directory() {
    let source = "function f() { return 1; }\n";
    let map = json!({
        "version": 3,
        "sources": ["../src/a/index.ts"],
        "sourcesContent": [source],
        "mappings": "AAAA"
    });
    let coverage = json!({"result": [
        {"url":"file:///repo/dist/a/index.js","functions":[
            {"functionName":"f","ranges":[{"startOffset":0,"endOffset":source.len(),"count":2}],"isBlockCoverage":false}
        ]},
        {"url":"file:///repo/dist/b/index.js","functions":[
            {"functionName":"f","ranges":[{"startOffset":0,"endOffset":source.len(),"count":7}],"isBlockCoverage":false}
        ]}
    ]});
    let bundle: RuntimeBundleRawInput = bundle_input(
        "bundle/a/index.js",
        source,
        Some(("bundle/a/index.js.map".into(), map)),
    );
    let result = run_v8(
        &[("src/a/index.ts", source)],
        vec![ts_entity(
            "ts:a",
            "declaration",
            "function",
            "f",
            None,
            ("src/a/index.ts", 1, 1, 1, source.len() as u32 + 1),
        )],
        coverage,
        vec![bundle],
    );
    assert_eq!(result.items.len(), 1);
    let attrs = result.items[0].attrs.as_ref().unwrap();
    assert_eq!(attrs["joinKey"], "ts:a");
    assert_eq!(attrs["hits"], 2);
    assert!(
        result
            .limits
            .iter()
            .any(|limit| limit.detail.contains("dist/b/index.js"))
    );
}
