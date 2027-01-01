//! Whole review assembled with Jest, Playwright, trace and GPU-frame inputs.
//! Expected connector results were recorded from `dist/connectors/*.js`.

use std::collections::BTreeMap;

use archlens_analysis::review_bundle::{ReviewBundleInputs, assemble_review_bundle};
use archlens_core::review_bundle::MeasuredInputs;
use archlens_core::{MeasuredSideResult, Sides, UserConfig};
use archlens_inputs::gpu_frame::{GpuFrameRawInput, parse_gpu_frame};
use archlens_inputs::test_results::{TestResultsRawInput, parse_test_results};
use archlens_inputs::trace_spans::{TraceSpansRawInput, parse_trace_spans};
use archlens_types::Snapshot;
use serde_json::Value;

fn raw_bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).expect("json bytes")
}

fn as_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("serialize")
}

fn files_from(value: &Value) -> BTreeMap<String, String> {
    value
        .as_object()
        .expect("files object")
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().expect("file text").to_string()))
        .collect()
}

#[test]
fn whole_review_carries_jest_playwright_trace_and_gpu_frame_inputs() {
    let fixture: Value = serde_json::from_str(include_str!("testdata/measured_review.json"))
        .expect("measured_review.json");
    let base_files = files_from(&fixture["baseFiles"]);
    let head_files = files_from(&fixture["headFiles"]);
    let raw = &fixture["raw"];
    let exp = &fixture["expected"];

    let test_input = |value: &Value| TestResultsRawInput {
        raw: raw_bytes(value),
        source_path: None,
        suite: None,
        revision: None,
        root_dir: None,
        per_test_files: None,
        per_test_istanbul: None,
        per_test_v8: None,
    };
    let jest_base = parse_test_results(test_input(&raw["jestBase"]), None).expect("jest base");
    let jest_head = parse_test_results(test_input(&raw["jestHead"]), None).expect("jest head");
    let pw_base = parse_test_results(test_input(&raw["pwBase"]), None).expect("pw base");
    let pw_head = parse_test_results(test_input(&raw["pwHead"]), None).expect("pw head");
    let trace_base = parse_trace_spans(
        TraceSpansRawInput {
            raw: raw_bytes(&raw["traceBase"]),
            source_path: None,
            revision: None,
        },
        None,
    );
    let trace_head = parse_trace_spans(
        TraceSpansRawInput {
            raw: raw_bytes(&raw["traceHead"]),
            source_path: None,
            revision: None,
        },
        None,
    );
    let gpu_head = parse_gpu_frame(
        GpuFrameRawInput {
            raw: raw_bytes(&raw["gpuHead"]),
            source_path: None,
            revision: None,
        },
        None,
    );

    assert_eq!(as_json(&jest_base), exp["jestBase"]);
    assert_eq!(as_json(&jest_head), exp["jestHead"]);
    assert_eq!(as_json(&pw_base), exp["pwBase"]);
    assert_eq!(as_json(&pw_head), exp["pwHead"]);
    assert_eq!(as_json(&trace_base), exp["traceBase"]);
    assert_eq!(as_json(&trace_head), exp["traceHead"]);
    assert_eq!(as_json(&gpu_head), exp["gpuHead"]);

    let base_snap = Snapshot {
        label: "base".to_string(),
        revision: Some("111111111111".to_string()),
        files: base_files,
        ..Snapshot::default()
    };
    let head_snap = Snapshot {
        label: "head".to_string(),
        revision: Some("222222222222".to_string()),
        files: head_files,
        ..Snapshot::default()
    };
    let bundle = assemble_review_bundle(
        &base_snap,
        &head_snap,
        ReviewBundleInputs {
            config: UserConfig::default(),
            renames: BTreeMap::new(),
            title: "measured".to_string(),
            measured: MeasuredInputs {
                test_results: Some(Sides {
                    base: Some(MeasuredSideResult::Many(vec![jest_base, pw_base])),
                    head: Some(MeasuredSideResult::Many(vec![jest_head, pw_head])),
                }),
                spans: Some(Sides {
                    base: Some(MeasuredSideResult::One(Box::new(trace_base))),
                    head: Some(MeasuredSideResult::One(Box::new(trace_head))),
                }),
                gpu_frame: Some(Sides {
                    base: None,
                    head: Some(MeasuredSideResult::One(Box::new(gpu_head))),
                }),
                ..MeasuredInputs::default()
            },
            history: None,
            on_phase: &mut |_, _| {},
            analysis_in_workers: false,
        },
    )
    .expect("assemble review");

    let bundled = as_json(&bundle);
    assert_eq!(
        bundled["testResults"]["base"],
        serde_json::json!([exp["jestBase"], exp["pwBase"]])
    );
    assert_eq!(
        bundled["testResults"]["head"],
        serde_json::json!([exp["jestHead"], exp["pwHead"]])
    );
    assert_eq!(bundled["spans"]["base"], exp["traceBase"]);
    assert_eq!(bundled["spans"]["head"], exp["traceHead"]);
    assert_eq!(bundled["gpuFrame"]["head"], exp["gpuHead"]);
    assert!(bundled["gpuFrame"]["base"].is_null());
}
