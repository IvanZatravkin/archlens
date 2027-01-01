use serde_json::Value;

use super::*;
use crate::elk::ElkLayout;

/// Crate pictures and the SVGs produced by `crate-picture.ts`.
const RECORDED: &str = include_str!("recorded.json");

fn recorded() -> Vec<(CrateGraph, String, String, String)> {
    let cases: Vec<Value> = serde_json::from_str(RECORDED).unwrap();
    assert!(!cases.is_empty());
    cases
        .into_iter()
        .map(|case| {
            let text = |key: &str| case[key].as_str().unwrap().to_string();
            (
                serde_json::from_value(case["graph"].clone()).unwrap(),
                text("label"),
                text("prefix"),
                text("svg"),
            )
        })
        .collect()
}

#[test]
fn draws_recorded_typescript_svgs_byte_for_byte() {
    let mut elk = ElkLayout::embedded();
    for (graph, label, prefix, expected) in recorded() {
        let layout = elk.layout(&label, &layout_input(&graph)).expect("lays out");
        let svg = svg_from_layout(&graph, &layout, &label, &prefix);
        assert_eq!(svg, expected, "{label}");
    }
}
