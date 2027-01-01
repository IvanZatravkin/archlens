//! Expected values recorded from `dist/report/resolve.js`.

use archlens_core::{ReviewViewsData, js};
use serde_json::{Value, json};

use super::resolve_report;
use archlens_report_model::doc::parse_report_file;

fn data() -> ReviewViewsData {
    serde_json::from_str(include_str!("../testdata/resolve/data.json")).expect("bundle")
}

/// Lanes, boxes, an arrow, timings, outcomes and crates in one report.
#[test]
fn a_whole_report_resolves_to_typescripts_model() {
    let yaml = include_str!("../testdata/resolve/report.yaml");
    let document = parse_report_file(yaml).expect("parses");
    let result = resolve_report(&document, &data(), None).expect("resolves");
    let expected: Value =
        serde_json::from_str(include_str!("../testdata/resolve/result.json")).expect("result");
    let actual = json!(result);
    for key in expected["model"].as_object().expect("model").keys() {
        assert_eq!(
            js::json_stringify(&actual["model"][key]),
            js::json_stringify(&expected["model"][key]),
            "model.{key}"
        );
    }
    assert_eq!(js::json_stringify(&actual), js::json_stringify(&expected));
}
