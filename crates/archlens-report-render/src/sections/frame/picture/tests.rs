use serde_json::Value;

use super::*;
use archlens_report_model::js_raw::js_string;

/// Frame pictures and the SVGs produced by `frame-picture.ts`.
const RECORDED: &str = include_str!("recorded.json");

fn recorded() -> Vec<(ReportFrame, String)> {
    let cases: Vec<Value> = serde_json::from_str(RECORDED).unwrap();
    assert!(!cases.is_empty());
    cases
        .into_iter()
        .map(|case| {
            (
                serde_json::from_value(case["frame"].clone()).unwrap(),
                case["svg"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

#[test]
fn draws_recorded_typescript_svgs_byte_for_byte() {
    let mut elk = ElkLayout::embedded();
    for (frame, expected) in recorded() {
        let svg = frame_svg(&frame, &mut elk).expect("lays out");
        assert_eq!(svg, expected, "{}", js_string(Some(&frame.title)));
    }
}
