use archlens_inputs::runtime::RuntimeBundleRawInput;
use archlens_types::EngineEntity;
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::tests::{bundle_input, run_v8, ts_entity};

fn mapped(name: &str, js: &str, src: &str, content: &str, mappings: &str) -> RuntimeBundleRawInput {
    let map = json!({
        "version": 3,
        "sources": [src],
        "sourcesContent": [content],
        "mappings": mappings
    });
    bundle_input(
        &format!("bundle/{name}.js"),
        js,
        Some((format!("bundle/{name}.js.map"), map)),
    )
}

fn decl(id: &str, name: &str, span: (&str, u32, u32, u32, u32)) -> EngineEntity {
    ts_entity(id, "declaration", "function", name, None, span)
}

fn member(
    id: &str,
    subkind: &str,
    name: &str,
    qname: &str,
    span: (&str, u32, u32, u32, u32),
) -> EngineEntity {
    ts_entity(id, "member", subkind, name, Some(qname), span)
}

#[test]
fn v8_coverage_maps_source_mapped_functions_sums_scripts_and_reports_map_gaps() {
    let ts_a = "class Box {\n  constructor(ok: boolean) {\n    if (ok) { return; }\n    const dead = 1;\n  }\n  get val() { return 1; }\n}\nfunction cold() { return 0; }\n";
    let js_a = "class Box {\n  constructor(ok) {\n    if (ok) { return; }\n    const dead = 1;\n  }\n  get val() { return 1; }\n}\nfunction cold() { return 0; }\n";
    let js_nomap = "function unmapped() {}\n";
    let ts_bad = "function stale() {}\n";
    let (ctor_off, ctor_end) = (
        js_a.find("constructor").unwrap(),
        js_a.find("\n  get val").unwrap(),
    );
    let (dead_off, dead_end) = (
        js_a.find("const dead").unwrap(),
        js_a.find("\n  }\n  get val").unwrap(),
    );
    let (getter_off, cold_off) = (
        js_a.find("get val").unwrap(),
        js_a.find("function cold").unwrap(),
    );
    let coverage = json!({"result": [
        {"scriptId": "1", "url": "file:///repo/dist/a.js", "functions": [
            {"functionName": "", "ranges": [{"startOffset": 0, "endOffset": js_a.len(), "count": 1}], "isBlockCoverage": true},
            {"functionName": "Box", "ranges": [{"startOffset": ctor_off, "endOffset": ctor_end, "count": 2}, {"startOffset": dead_off, "endOffset": dead_end, "count": 0}], "isBlockCoverage": true},
            {"functionName": "get val", "ranges": [{"startOffset": getter_off, "endOffset": getter_off + 23, "count": 3}], "isBlockCoverage": true},
            {"functionName": "cold", "ranges": [{"startOffset": cold_off, "endOffset": cold_off + 29, "count": 0}], "isBlockCoverage": false}
        ]},
        {"scriptId": "2", "url": "file:///repo/dist/a.js", "functions": [
            {"functionName": "Box", "ranges": [{"startOffset": ctor_off, "endOffset": ctor_end, "count": 4}, {"startOffset": dead_off, "endOffset": dead_end, "count": 0}], "isBlockCoverage": true}
        ]},
        {"scriptId": "3", "url": "file:///repo/dist/nomap.js", "functions": [
            {"functionName": "unmapped", "ranges": [{"startOffset": 0, "endOffset": js_nomap.len(), "count": 5}], "isBlockCoverage": true}
        ]},
        {"scriptId": "4", "url": "file:///repo/dist/bad.js", "functions": [
            {"functionName": "stale", "ranges": [{"startOffset": 0, "endOffset": ts_bad.len(), "count": 7}], "isBlockCoverage": true}
        ]}
    ]});
    let entities = vec![
        member(
            "ts:Box.ctor",
            "constructor",
            "constructor",
            "Box.constructor",
            ("src/a.ts", 2, 3, 5, 4),
        ),
        member(
            "ts:Box.val",
            "getter",
            "val",
            "Box.val",
            ("src/a.ts", 6, 3, 6, 26),
        ),
        decl("ts:cold", "cold", ("src/a.ts", 8, 1, 8, 30)),
        decl("ts:stale", "stale", ("src/bad.ts", 1, 1, 1, 20)),
    ];
    let bundles = vec![
        mapped(
            "a",
            js_a,
            "../src/a.ts",
            ts_a,
            "AAAA;EACE;IACE;IACA;EACF;EACA;AACF;AACA",
        ),
        bundle_input("bundle/nomap.js", js_nomap, None),
        mapped(
            "bad",
            ts_bad,
            "../src/bad.ts",
            "function stale() { return 999; }\n",
            "AAAA",
        ),
    ];
    let result = run_v8(
        &[("src/a.ts", ts_a), ("src/bad.ts", ts_bad)],
        entities,
        coverage,
        bundles,
    );
    let rows: Vec<(&str, u64, Option<u64>, Option<u64>)> = result
        .items
        .iter()
        .map(|row| {
            let a = row.attrs.as_ref().unwrap();
            (
                a["joinKey"].as_str().unwrap(),
                a["hits"].as_u64().unwrap(),
                a.get("coveredLines").and_then(Value::as_u64),
                a.get("executableLines").and_then(Value::as_u64),
            )
        })
        .collect();
    assert_eq!(
        rows,
        [
            ("ts:Box.ctor", 6, Some(2), Some(3)),
            ("ts:Box.val", 3, Some(1), Some(1)),
            ("ts:cold", 0, Some(0), Some(1))
        ]
    );
    let details: Vec<&str> = result.limits.iter().map(|l| l.detail.as_str()).collect();
    assert!(
        details
            .iter()
            .any(|d| d.contains("Missing or unusable source map for bundle/nomap.js")),
        "{details:?}"
    );
    assert!(
        details
            .iter()
            .any(|d| d.contains("Source map for src/bad.ts does not match captured head")),
        "{details:?}"
    );
}

#[test]
fn v8_handles_minified_segments_midline_reentry_same_span_cold_and_oob_end() {
    let ts_min = "function f(x){if(x)a();\nreturn b();}\n";
    let js_min = "function f(x){if(x)a();return b();}\n";
    let ts_re = "function r() {\n  dead(); live();\n}\n";
    let ts_cold = "function cold() { return 0; }";
    let ts_oob = "function oob() { return 1; }\n";
    let (dead_s, live_s) = (
        ts_re.find("dead();").unwrap(),
        ts_re.find("live();").unwrap(),
    );
    let coverage = json!({"result": [
        {"scriptId": "1", "url": "file:///repo/dist/min.js", "functions": [
            {"functionName": "f", "ranges": [
                {"startOffset": 0, "endOffset": 35, "count": 1},
                {"startOffset": 23, "endOffset": 35, "count": 0}
            ], "isBlockCoverage": true}
        ]},
        {"scriptId": "2", "url": "file:///repo/dist/re.js", "functions": [
            {"functionName": "r", "ranges": [
                {"startOffset": 0, "endOffset": ts_re.len() - 1, "count": 2},
                {"startOffset": dead_s, "endOffset": live_s, "count": 0}
            ], "isBlockCoverage": true}
        ]},
        {"scriptId": "3", "url": "file:///repo/dist/cold.js", "functions": [
            {"functionName": "cold", "ranges": [{"startOffset": 0, "endOffset": ts_cold.len(), "count": 0}], "isBlockCoverage": true},
            {"functionName": "", "ranges": [{"startOffset": 0, "endOffset": ts_cold.len(), "count": 1}], "isBlockCoverage": true}
        ]},
        {"scriptId": "4", "url": "file:///repo/dist/oob.js", "functions": [
            {"functionName": "oob", "ranges": [{"startOffset": 0, "endOffset": ts_oob.len(), "count": 4}], "isBlockCoverage": true}
        ]},
        {"scriptId": "5", "url": "file:///repo/dist/oob.js", "functions": [
            {"functionName": "oob", "ranges": [
                {"startOffset": 0, "endOffset": ts_oob.len(), "count": 4},
                {"startOffset": ts_oob.find("return").unwrap(), "endOffset": ts_oob.len() + 1, "count": 0}
            ], "isBlockCoverage": true}
        ]}
    ]});
    let entities = vec![
        decl("ts:min.f", "f", ("src/min.ts", 1, 1, 2, 13)),
        decl("ts:re.r", "r", ("src/re.ts", 1, 1, 3, 2)),
        decl("ts:cold", "cold", ("src/cold.ts", 1, 1, 1, 30)),
        decl("ts:oob", "oob", ("src/oob.ts", 1, 1, 1, 29)),
    ];
    let bundles = vec![
        mapped("min", js_min, "../src/min.ts", ts_min, "AAAA,uBACA"),
        mapped("re", ts_re, "../src/re.ts", ts_re, "AAAA;EACE;AACF"),
        mapped("cold", ts_cold, "../src/cold.ts", ts_cold, "AAAA"),
        mapped("oob", ts_oob, "../src/oob.ts", ts_oob, "AAAA"),
    ];
    let result = run_v8(
        &[
            ("src/min.ts", ts_min),
            ("src/re.ts", ts_re),
            ("src/cold.ts", ts_cold),
            ("src/oob.ts", ts_oob),
        ],
        entities,
        coverage,
        bundles,
    );
    let by_key: IndexMap<&str, &Value> = result
        .items
        .iter()
        .map(|e| {
            let a = e.attrs.as_ref().unwrap();
            (a["joinKey"].as_str().unwrap(), a)
        })
        .collect();
    assert_eq!(by_key["ts:min.f"]["coveredLines"], 1);
    assert_eq!(by_key["ts:min.f"]["executableLines"], 2);
    assert_eq!(by_key["ts:re.r"]["coveredLines"], 2);
    assert_eq!(by_key["ts:re.r"]["executableLines"], 2);
    assert_eq!(by_key["ts:cold"]["hits"], 0);
    assert_eq!(by_key["ts:cold"]["coveredLines"], 0);
    assert_eq!(by_key["ts:cold"]["executableLines"], 1);
    assert!(!by_key.contains_key("ts:oob"));
    assert!(
        result
            .limits
            .iter()
            .any(|l| l.detail.contains("offset out of range"))
    );
}

#[test]
fn v8_counts_outer_code_after_a_nested_function_on_the_same_line() {
    let js = "function outer() {\n  function inner() {\n    return 2;\n  } return 1;\n}\n";
    let inner_start = js.find("function inner").unwrap();
    let inner_end = js.find(" return 1;").unwrap();
    let outer_end = js.trim_end().len();
    let coverage = json!({"result": [{"url": "src/nested.js", "functions": [
        {"functionName": "outer", "ranges": [{"startOffset": 0, "endOffset": outer_end, "count": 1}], "isBlockCoverage": true},
        {"functionName": "inner", "ranges": [{"startOffset": inner_start, "endOffset": inner_end, "count": 0}], "isBlockCoverage": true}
    ]}]});
    let result = run_v8(
        &[("src/nested.js", js)],
        vec![
            decl("ts:outer", "outer", ("src/nested.js", 1, 1, 5, 2)),
            decl("ts:inner", "inner", ("src/nested.js", 2, 3, 4, 4)),
        ],
        coverage,
        vec![bundle_input("src/nested.js", js, None)],
    );
    let outer = result
        .items
        .iter()
        .find(|row| row.attrs.as_ref().unwrap()["joinKey"] == "ts:outer")
        .unwrap();
    let attrs = outer.attrs.as_ref().unwrap();
    assert_eq!(attrs["coveredLines"], 2);
    assert_eq!(attrs["executableLines"], 2);
}

#[test]
fn v8_line_totals_ignore_leading_and_trailing_comments() {
    let js = "function f() {\n  /* note */ return 1;\n  dead(); // skipped\n}\n";
    let dead_start = js.find("dead();").unwrap();
    let end = js.trim_end().len();
    let coverage = json!({"result": [{"url": "src/comments.js", "functions": [{
        "functionName": "f", "ranges": [
            {"startOffset": 0, "endOffset": end, "count": 1},
            {"startOffset": js.find("/* note */").unwrap(), "endOffset": js.find("return 1;").unwrap(), "count": 0},
            {"startOffset": dead_start, "endOffset": dead_start + "dead();".len(), "count": 0}
        ], "isBlockCoverage": true
    }]}]});
    let result = run_v8(
        &[("src/comments.js", js)],
        vec![decl("ts:f", "f", ("src/comments.js", 1, 1, 4, 2))],
        coverage,
        vec![bundle_input("src/comments.js", js, None)],
    );
    let attrs = result.items[0].attrs.as_ref().unwrap();
    assert_eq!(attrs["coveredLines"], 2);
    assert_eq!(attrs["executableLines"], 3);
}

#[test]
fn v8_rejects_impossible_and_empty_source_maps_without_line_totals() {
    let ts_bad = "function f(x){if(x)a();\nreturn b();}\n";
    let js_bad = "function f(x){if(x)a();return b();}\n";
    let ts_empty = "function g(){return 0;}\n";
    let coverage = json!({"result": [
        {"url": "file:///repo/dist/bad.js", "functions": [
            {"functionName": "f", "ranges": [{"startOffset": 0, "endOffset": 35, "count": 1}, {"startOffset": 23, "endOffset": 35, "count": 0}], "isBlockCoverage": true}
        ]},
        {"url": "file:///repo/dist/empty.js", "functions": [
            {"functionName": "g", "ranges": [{"startOffset": 0, "endOffset": ts_empty.len(), "count": 1}], "isBlockCoverage": true}
        ]}
    ]});
    let result = run_v8(
        &[("src/bad.ts", ts_bad), ("src/empty.ts", ts_empty)],
        vec![
            decl("ts:bad", "f", ("src/bad.ts", 1, 1, 2, 13)),
            decl("ts:empty", "g", ("src/empty.ts", 1, 1, 1, 24)),
        ],
        coverage,
        vec![
            mapped("bad", js_bad, "../src/bad.ts", ts_bad, "AAAA,uBAIA"),
            mapped("empty", ts_empty, "../src/empty.ts", ts_empty, ""),
        ],
    );
    assert!(result.items.is_empty());
    assert!(result.limits.iter().any(|l| {
        l.detail
            .contains("Source map position out of range for src/bad.ts")
    }));
    assert!(result.limits.iter().any(|l| {
        l.detail.contains("no usable mappings") && l.detail.contains("bundle/empty.js")
    }));
}
