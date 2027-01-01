use std::collections::HashMap;
use std::rc::Rc;

use archlens_core::ReviewViewsData;
use archlens_engine::graph::Engine;
use archlens_query::QueryResult;
use archlens_report_model::doc::parse_report_file;
use archlens_report_model::model::{
    BarCompare, BarCompareKind, BarCompareValue, BarHighlight, BarPicture,
};
use archlens_report_model::records::{FindingLevel, FlowSide};
use archlens_report_render::{render_bar_html, render_bar_ledger, render_bar_text};
use archlens_types::graph::{ProviderOutput, SnapshotFacts};
use archlens_types::ts_types::EngineEntity;
use serde_json::{Value, json};

use super::check::check;
use super::resolve::{BarPictureSpec, resolve_bar_picture};
use crate::checker::Checker;
use crate::engine_access::ReportEngines;
use crate::facts::report_facts;
use crate::ts_scope::ReportQuery;

const REVIEW: &str = r##"{"schemaVersion":3,"title":"","note":"","inventoryComplete":false,
"artifacts":[],
"review":{"schemaVersion":1,"toolVersion":"","title":"","fingerprint":"fp",
"base":{"label":"","diagnostics":[],"scope":"","inventory":[],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},
"head":{"label":"","diagnostics":[],"scope":"","inventory":["src/short.ts"],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},
"nodes":[],"edges":[],"files":[],"findings":[],"unknowns":{"base":[],"head":[]},
"sources":{"base":{},"head":{"src/short.ts":"line1\n"}},
"summary":{"changedFiles":0,"formattingOnly":0,"changedSymbols":0,"addedEdges":0,"removedEdges":0,"impactedUnchanged":0},
"limitations":[]}}"##;

struct HeadEngine(Rc<Engine>);

impl ReportEngines for HeadEngine {
    fn engine_for(&self, side: FlowSide) -> Option<Rc<Engine>> {
        (side == FlowSide::Head).then(|| Rc::clone(&self.0))
    }

    fn query_for(&self, _: FlowSide) -> ReportQuery<'_> {
        unreachable!("barPicture only queries the head engine")
    }
}

fn fn_item(
    id: &str,
    file: &str,
    name: &str,
    qname: Option<&str>,
    line: u32,
    attrs: Value,
) -> EngineEntity {
    serde_json::from_value(json!({
        "id": id,
        "kind": "declaration",
        "subkind": "function",
        "provider": "typescript",
        "name": name,
        "qualifiedName": qname,
        "location": {"file": file, "line": line, "column": 1},
        "certainty": "observed",
        "attrs": attrs
    }))
    .expect("fn item")
}

fn resolve_items(
    compare: BarCompare,
    highlight: Option<BarHighlight>,
    items: Vec<EngineEntity>,
) -> BarPicture {
    resolve_bar_picture(
        BarPictureSpec {
            title: None,
            lead: Some("Measured CPU time beside comparison.".into()),
            label: Some("CPU self time".into()),
            row_label: Some("Changed function".into()),
            query: json!({"v":1,"steps":[["declarations"]]}),
            value: "cpu.selfUs".into(),
            unit: "ms".into(),
            compare: Some(compare),
            highlight,
        },
        QueryResult {
            items,
            limits: vec![],
            unmeasured: vec![],
        },
        &HashMap::new(),
        &[],
    )
}

fn assert_check_fails(items: Vec<EngineEntity>, bar_yaml: &str, expected_msg: &str) {
    let data: ReviewViewsData = serde_json::from_str(REVIEW).expect("review");
    let engine = Rc::new(Engine::new(
        vec![ProviderOutput {
            provider: "cpu-profile".to_string(),
            entities: items,
            collected: ["changed-function".to_string()].into(),
            ..ProviderOutput::default()
        }],
        SnapshotFacts::default(),
    ));
    let full = format!(
        "format: archlens-report/1\nbaseRevision: directory\nheadRevision: directory\nfingerprint: fp\nbarPicture:\n{bar_yaml}"
    );
    let doc = parse_report_file(&full).expect("report");
    let facts = report_facts(&data);
    let engines = HeadEngine(engine);
    let mut checker = Checker::new(&doc, &facts, None, &engines);
    assert!(
        check(&mut checker, doc.root.get("barPicture").unwrap())
            .unwrap()
            .is_none()
    );
    assert!(
        checker
            .findings
            .iter()
            .any(|f| f.level == FindingLevel::Fail && f.message.contains(expected_msg)),
        "missing {expected_msg:?} in {:?}",
        checker.findings
    );
}

#[test]
fn paired_share_scales_ms_keeps_not_measured_in_place_and_highlights_lowest_measured() {
    let picture = resolve_items(
        BarCompare {
            kind: BarCompareKind::Share,
            value: "cov.coveredLines".into(),
            total: Some("cov.executableLines".into()),
            unit: Some("lines".into()),
            label: Some("Code run in tests".into()),
            part_label: Some("Ran in tests".into()),
            rest_label: Some("Never ran".into()),
        },
        Some(BarHighlight::LowestShare),
        vec![
            fn_item(
                "ts:member:src/idx.ts#WorkspaceIndex.constructor@146:5",
                "src/idx.ts",
                "constructor",
                Some("WorkspaceIndex.constructor"),
                146,
                json!({"cpu.selfUs": 127325.0, "cov.coveredLines": 71.0, "cov.executableLines": 75.0}),
            ),
            fn_item(
                "ts:decl:src/a.ts#noCov@12:1",
                "src/a.ts",
                "noCov",
                None,
                12,
                json!({"cpu.selfUs": 40000.0}),
            ),
            fn_item(
                "ts:decl:src/b.ts#lowCov@99:1",
                "src/b.ts",
                "lowCov",
                None,
                99,
                json!({"cpu.selfUs": 1257.0, "cov.coveredLines": 37.0, "cov.executableLines": 69.0}),
            ),
        ],
    );
    assert_eq!(
        picture.rows[0].name.as_deref(),
        Some("WorkspaceIndex.constructor")
    );
    assert_eq!(picture.rows[0].line, Some(146));
    assert_eq!(picture.rows[0].value, 127.325);
    assert_eq!(picture.rows[1].compare, Some(BarCompareValue::NotMeasured));
    assert_eq!(picture.rows[2].value, 1.257);
    assert_eq!(
        picture.rows[2].highlight.as_deref(),
        Some("Lowest share: 54 %")
    );

    let html = render_bar_html(&picture).expect("html");
    assert!(html.contains("qb-board qb-paired") && html.contains("WorkspaceIndex.constructor"));
    assert!(html.contains("src/idx.ts:146") && html.contains("not measured"));
    assert!(html.contains("Lowest share: 54 %") && !html.contains("one file"));

    let text = render_bar_text(&picture);
    assert!(text.contains(
        "WorkspaceIndex.constructor (src/idx.ts:146)\t127.3 ms\t95 % (71/75, 4 lines never ran)"
    ));
    assert!(text.contains("noCov (src/a.ts:12)\t40.0 ms\tnot measured"));
    assert!(text.contains(
        "lowCov (src/b.ts:99)\t1.3 ms\t54 % (37/69, 32 lines never ran)\t[Lowest share: 54 %]"
    ));
    assert!(render_bar_ledger(&picture).drops.is_empty());

    let json_val = serde_json::to_value(&picture).expect("json");
    assert_eq!(json_val["rows"][0]["compare"]["kind"], "share");
    assert_eq!(json_val["rows"][0]["compare"]["value"], 71.0);
    assert_eq!(json_val["rows"][0]["compare"]["total"], 75.0);
    assert_eq!(json_val["rows"][1]["compare"]["kind"], "notMeasured");
}

#[test]
fn paired_plain_number_compare_and_rejection_guards() {
    let mut picture = resolve_items(
        BarCompare {
            kind: BarCompareKind::Number,
            value: "test.hits".into(),
            total: None,
            unit: Some("hits".into()),
            label: Some("Test hits".into()),
            part_label: None,
            rest_label: None,
        },
        Some(BarHighlight::LowestCompare),
        vec![
            fn_item(
                "a",
                "src/a.ts",
                "fast",
                None,
                4,
                json!({"cpu.selfUs": 35.0, "test.hits": 10.0}),
            ),
            fn_item(
                "b",
                "src/a.ts",
                "slow",
                None,
                8,
                json!({"cpu.selfUs": 5000.0, "test.hits": 2.0}),
            ),
            fn_item(
                "c",
                "src/a.ts",
                "missing",
                None,
                12,
                json!({"cpu.selfUs": 2000.0}),
            ),
        ],
    );
    picture.lead = None;
    assert_eq!(picture.rows[1].highlight.as_deref(), Some("Lowest: 2 hits"));
    assert_eq!(picture.rows[2].highlight, None);
    let text = render_bar_text(&picture);
    assert!(text.contains("fast (src/a.ts:4)\t0.035 ms\t10 hits"));
    assert!(text.contains("slow (src/a.ts:8)\t5.0 ms\t2 hits\t[Lowest: 2 hits]"));
    assert!(text.contains("missing (src/a.ts:12)\t2.0 ms\tnot measured"));
    let html = render_bar_html(&picture).expect("html");
    assert!(html.contains("Each row compares both selected values for one function."));
    assert!(!html.contains("one file"));

    let bad_share = fn_item(
        "ts:decl:src/short.ts#hot@1:1",
        "src/short.ts",
        "hot",
        None,
        1,
        json!({"cpu.selfUs": 12000.0, "cov.coveredLines": 15.0, "cov.executableLines": 10.0}),
    );
    assert_check_fails(
        vec![bad_share.clone()],
        "  query: {v: 1, steps: [[declarations]]}\n  value: cpu.selfUs\n  unit: ms\n  compare:\n    value: cov.coveredLines\n    total: cov.executableLines\n",
        "Invalid share",
    );
    assert_check_fails(
        vec![bad_share],
        "  query: {v: 1, steps: [[declarations]]}\n  value: cpu.selfUs\n  unit: ms\n  highlight: lowest-share\n",
        "requires a share",
    );
    assert_check_fails(
        vec![fn_item(
            "ts:neg",
            "src/short.ts",
            "neg",
            None,
            1,
            json!({"cpu.selfUs": -50.0}),
        )],
        "  query: {v: 1, steps: [[declarations]]}\n  value: cpu.selfUs\n  unit: ms\n",
        "Negative value",
    );
    assert_check_fails(
        vec![fn_item(
            "ts:m",
            "src/short.ts",
            "m",
            None,
            1,
            json!({"cpu.selfUs": 10.0, "cpu.totalMs": 20.0}),
        )],
        "  query: {v: 1, steps: [[declarations]]}\n  value: cpu.selfUs\n  unit: ms\n  compare:\n    value: cpu.selfUs\n    total: cpu.totalMs\n    unit: ms\n",
        "mismatched time units",
    );
}

#[test]
fn highlight_rounding_collisions_and_share_unit_scaling_stay_consistent() {
    let share_pic = resolve_items(
        BarCompare {
            kind: BarCompareKind::Share,
            value: "cpu.selfUs".into(),
            total: Some("cpu.totalUs".into()),
            unit: Some("ms".into()),
            label: Some("Self share".into()),
            part_label: None,
            rest_label: Some("in callees".into()),
        },
        Some(BarHighlight::LowestShare),
        vec![
            fn_item(
                "a",
                "src/a.ts",
                "rowA",
                None,
                1,
                json!({"cpu.selfUs": 37000.0, "cpu.totalUs": 69000.0}),
            ),
            fn_item(
                "b",
                "src/a.ts",
                "rowB",
                None,
                5,
                json!({"cpu.selfUs": 13000.0, "cpu.totalUs": 24000.0}),
            ),
        ],
    );
    assert_eq!(
        share_pic.rows[0].highlight.as_deref(),
        Some("Lowest share: 53.6 %")
    );
    let html = render_bar_html(&share_pic).expect("html");
    let text = render_bar_text(&share_pic);
    assert!(
        html.contains(">53.6 %</span>") && html.contains(">54.2 %</span>"),
        "{html}"
    );
    assert!(html.contains("32.0 ms in callees"), "{html}");
    assert!(
        text.contains("53.6 % (37/69, 32.0 ms in callees)\t[Lowest share: 53.6 %]"),
        "{text}"
    );

    let ms_pic = resolve_items(
        BarCompare {
            kind: BarCompareKind::Number,
            value: "cpu.otherUs".into(),
            total: None,
            unit: Some("ms".into()),
            label: Some("Other time".into()),
            part_label: None,
            rest_label: None,
        },
        Some(BarHighlight::LowestCompare),
        vec![
            fn_item(
                "a",
                "src/a.ts",
                "a",
                None,
                1,
                json!({"cpu.selfUs": 280.0, "cpu.otherUs": 1210.0}),
            ),
            fn_item(
                "b",
                "src/a.ts",
                "b",
                None,
                2,
                json!({"cpu.selfUs": 140.0, "cpu.otherUs": 1240.0}),
            ),
            fn_item(
                "c",
                "src/a.ts",
                "c",
                None,
                3,
                json!({"cpu.selfUs": 100.0, "cpu.otherUs": 5000.0}),
            ),
        ],
    );
    assert_eq!(ms_pic.rows[0].highlight.as_deref(), Some("Lowest: 1.21 ms"));
    let ms_html = render_bar_html(&ms_pic).expect("html");
    let ms_text = render_bar_text(&ms_pic);
    assert!(ms_html.contains(">1.21 ms</span>") && ms_html.contains(">1.24 ms</span>"));
    assert!(!ms_html.contains("0.30000000000000004"), "{ms_html}");
    assert!(ms_text.contains("1.21 ms\t[Lowest: 1.21 ms]") && ms_text.contains("1.24 ms"));
}
