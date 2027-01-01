use serde_json::{Value, json};

use super::{TestResultsRawInput, parse_test_results};

fn input_with_mapping(key: &str, map: Value) -> TestResultsRawInput {
    let map = map.as_object().cloned();
    let mut input = TestResultsRawInput {
        raw: br#"{"testResults":[]}"#.to_vec(),
        ..Default::default()
    };
    match key {
        "per_test_files" => input.per_test_files = map,
        "per_test_istanbul" => input.per_test_istanbul = map,
        _ => input.per_test_v8 = map,
    }
    input
}

#[test]
fn a_per_test_map_of_the_wrong_shape_stops_with_the_node_message() {
    for (key, map, message) in [
        (
            "per_test_files",
            json!({ "t": 5 }),
            "targets is not iterable",
        ),
        (
            "per_test_files",
            json!({ "t": [ null ] }),
            "Cannot read properties of null (reading 'replace')",
        ),
        (
            "per_test_istanbul",
            json!({ "t": null }),
            "Cannot convert undefined or null to object",
        ),
        ("per_test_v8", json!({ "t": {} }), "scripts is not iterable"),
        (
            "per_test_v8",
            json!({ "t": [ { "url": 5 } ] }),
            "s.url.startsWith is not a function",
        ),
        (
            "per_test_v8",
            json!({ "t": [ { "url": "a" } ] }),
            "Cannot read properties of undefined (reading 'some')",
        ),
        (
            "per_test_v8",
            json!({ "t": [ { "url": "a", "functions": [ { "ranges": 5 } ] } ] }),
            "fn.ranges.some is not a function",
        ),
    ] {
        let input = input_with_mapping(key, map);
        let error = parse_test_results(input, None).unwrap_err();
        assert_eq!(error, message);
    }
}
