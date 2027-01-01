use indexmap::IndexSet;
use serde_json::Value;

use archlens_report_model::model::{ReportFinding, ReportModel, StrictArrowCounts};

use super::ReportTextLedger;
use super::format::{format_strict_arrow_summary, render_findings_text};
use super::render::{render_report_text, render_report_text_with_ledger};
use super::verify::verify_emitted_report_ledger;

fn cases() -> Value {
    serde_json::from_str(include_str!("testdata/cases.json")).expect("fixture")
}

fn model(case: &Value) -> ReportModel {
    serde_json::from_value(case["model"].clone()).expect("model")
}

fn assert_same_report(case: &Value) {
    match render_report_text(&model(case)) {
        Ok(text) => assert_eq!(Value::from(text), case["txt"]),
        Err(error) => assert_eq!(Value::from(error.to_string()), case["error"]),
    }
}

#[test]
fn report_text_and_its_refusal_of_unowned_ports() {
    for case in cases()["reports"].as_array().expect("reports") {
        assert_same_report(case);
    }
}

#[test]
fn frame_scenarios_and_timing_durations() {
    let case: Value =
        serde_json::from_str(include_str!("testdata/measured.json")).expect("fixture");
    assert_same_report(&case);
    let model = model(&case);
    let ledger = render_report_text_with_ledger(&model)
        .expect("renders")
        .ledger;
    for key in ["frame:gpu:0", "frame:gpu:1", "timings"] {
        let mut dropped = ledger.clone();
        assert!(
            dropped.entries.shift_remove(key).is_some(),
            "no {key} entry"
        );
        assert!(
            !verify_emitted_report_ledger(&model, &dropped).is_empty(),
            "dropping {key} went unnoticed"
        );
    }
}

#[test]
fn query_bar_picture_text_and_ledger_include_the_engine_result() {
    let mut model = model(&cases()["reports"][0]);
    model.sections.bar_picture = Some(archlens_report_model::model::BarPicture {
        title: Some("Recent churn".to_string()),
        lead: None,
        label: None,
        row_label: None,
        query: serde_json::json!({"v":1,"steps":[]}),
        value: "history.churnAfterAddLines".to_string(),
        unit: "lines".to_string(),
        compare: None,
        highlight: None,
        rows: vec![
            archlens_report_model::model::BarRow {
                file: "src/hot.ts".to_string(),
                name: None,
                line: None,
                label: "src/hot.ts".to_string(),
                value: 3.0,
                compare: None,
                highlight: None,
                later_commits: Some(4),
                current_lines: Some(1),
                entity_id: None,
            },
            archlens_report_model::model::BarRow {
                file: "src/no-head.ts".to_string(),
                name: None,
                line: None,
                label: "src/no-head.ts".to_string(),
                value: 5.0,
                compare: None,
                highlight: None,
                later_commits: None,
                current_lines: None,
                entity_id: None,
            },
        ],
        not_measured: vec!["src/image.bin".to_string()],
        gaps: vec![("git-history-by-file".to_string(), 1)],
        limits: vec!["git-history: binary file".to_string()],
        unmeasured_files: vec![],
    });
    let report = render_report_text_with_ledger(&model).expect("renders query bars");
    assert!(report.text.contains("Query: "));
    assert!(report.text.contains("\"steps\""));
    assert!(
        report
            .text
            .contains("Value: history.churnAfterAddLines (lines)")
    );
    assert!(
        report
            .text
            .contains("src/hot.ts\t3 lines · 4 later commits · 1 lines now")
    );
    assert!(report.text.contains("src/no-head.ts\t5 lines"));
    let emitted_bar = report
        .ledger
        .entries
        .get("barPicture")
        .expect("ledger entry");
    assert!(
        emitted_bar
            .iter()
            .any(|line| { line.contains("src/hot.ts\t3 lines · 4 later commits · 1 lines now") })
    );
    assert!(report.text.contains("src/image.bin\tnot measured"));
    assert!(
        report
            .text
            .contains("git-history-by-file: 1 items not measured")
    );
    let mut ledger = report.ledger;
    assert!(ledger.entries.shift_remove("barPicture").is_some());
    assert!(!verify_emitted_report_ledger(&model, &ledger).is_empty());
}

#[test]
fn a_claim_missing_from_the_ledger_is_refused_for_every_kind_of_entry() {
    let model = model(&cases()["reports"][0]);
    let ledger = render_report_text_with_ledger(&model)
        .expect("renders")
        .ledger;
    let refused =
        |ledger: &ReportTextLedger| !verify_emitted_report_ledger(&model, ledger).is_empty();
    assert!(!refused(&ledger));

    let kind = |key: &str| {
        let words: Vec<&str> = key.split(':').collect();
        match words[0] {
            "frame" => format!("frame:{}", words[1]),
            first if first.starts_with("pic[") => format!("pic:{}", words[1]),
            first => first.to_string(),
        }
    };
    let mut kinds: IndexSet<String> = IndexSet::new();
    for key in ledger.entries.keys() {
        // The strict per-language counts are extra lines; no claim rests on them.
        if key.starts_with("footer:syntactic-") {
            continue;
        }
        let mut dropped = ledger.clone();
        dropped.entries.shift_remove(key);
        assert!(refused(&dropped), "dropping {key} went unnoticed");
        kinds.insert(kind(key));
    }
    let expected = "header fingerprint lead note term lane type frame:header frame:gpus \
        frame:resources frame:res frame:step frame:access frame:hazards pic:header pic:elem \
        pic:endpoint pic:proof pic:port pic:omitted outcomes crates refType also footer";
    for name in expected.split_whitespace() {
        assert!(kinds.contains(name), "the fixture has no {name} entry");
    }

    for owner in ledger.snippets.keys() {
        let mut dropped = ledger.clone();
        dropped.snippets.shift_remove(owner);
        assert!(
            refused(&dropped),
            "dropping snippets of {owner} went unnoticed"
        );
    }
    for (key, quote) in &ledger.quotes {
        let mut unregistered = ledger.clone();
        unregistered.quotes.shift_remove(key);
        assert!(refused(&unregistered), "unregistered {}", quote.id);
        let mut unemitted = ledger.clone();
        unemitted.emitted_quote_ids.shift_remove(&quote.id);
        assert!(refused(&unemitted), "unemitted {}", quote.id);
    }
}

#[test]
fn findings_and_strict_counts() {
    let cases = cases();
    for case in cases["findings"].as_array().expect("findings") {
        let findings: Vec<ReportFinding> =
            serde_json::from_value(case["findings"].clone()).expect("findings");
        assert_eq!(Value::from(render_findings_text(&findings)), case["text"]);
    }
    for case in cases["strict"].as_array().expect("strict") {
        let counts: StrictArrowCounts =
            serde_json::from_value(case["counts"].clone()).expect("counts");
        assert_eq!(
            Value::from(format_strict_arrow_summary(&counts)),
            case["text"]
        );
    }
}
