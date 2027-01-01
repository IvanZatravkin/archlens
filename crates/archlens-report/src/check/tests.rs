//! Expected findings were recorded from `checkReport` of the TypeScript on the same review and
//! documents.

use archlens_core::ReviewViewsData;
use archlens_engine::graph::Engine;
use archlens_types::graph::{ProviderOutput, SnapshotFacts};
use archlens_types::ts_types::EngineEntity;
use archlens_types::{Family, JoinKey};
use serde_json::json;
use std::rc::Rc;

use super::check_report;
use crate::engine_anchor::{ReportCheckOptions, SideEngines};
use crate::facts::report_facts;
use crate::resolve::resolve_report;
use archlens_report_model::doc::parse_report_file;

const REVIEW: &str = r##"{"schemaVersion":3,"title":"","note":"","inventoryComplete":false,
"artifacts":[
{"path":"a.ts","status":"modified","category":"code"},
{"path":"new.ts","status":"added","category":"code"},
{"path":"same.ts","status":"unchanged","category":"code"}],
"testResults":{
"base":{"schemaVersion":1,"connectorId":"test-results","statusLines":[],
"checks":{"revision":{"status":"ok"},"content":{"status":"ok","kind":"none","matchedFiles":0,"mappedFiles":0},"presence":"present","schema":"ok","inputs":[{"kind":"test-results","path":"out/r.json","presence":"present"}],"missingInputs":[]},
"facts":{"schemaVersion":1,"framework":"jest","totalDurationMs":1,"totalSuites":1,"totalTests":2,"passedTests":1,"failedTests":1,"skippedTests":0,"mappingAvailable":false,
"suites":[{"file":"s.test","status":"failed","durationMs":1,"totalTests":2,"passedTests":1,"failedTests":1,"skippedTests":0,"tests":[]}],"failures":[],"testToFiles":{}}}},
"review":{"schemaVersion":1,"toolVersion":"","title":"","fingerprint":"fp",
"base":{"label":"","diagnostics":[],"scope":"","inventory":["a.ts","same.ts"],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},
"head":{"label":"","diagnostics":[],"scope":"","inventory":["a.ts","new.ts","same.ts"],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},
"nodes":[],"edges":[],"files":[],"findings":[],"unknowns":{"base":[],"head":[]},
"sources":{"base":{"a.ts":"one\ntwo\nthree\n","same.ts":"x\n"},"head":{"a.ts":"one\nTWO\nthree\n","new.ts":"fresh\n","same.ts":"x\n"}},
"summary":{"changedFiles":0,"formattingOnly":0,"changedSymbols":0,"addedEdges":0,"removedEdges":0,"impactedUnchanged":0},
"limitations":[]}}"##;

const BOUND: &str = "format: archlens-report/1\nbaseRevision: directory\nheadRevision: directory\nfingerprint: fp\n";

/// Findings as `level what: message`, or the error.
fn check(body: &str, strict: bool) -> Vec<String> {
    let data: ReviewViewsData = serde_json::from_str(REVIEW).expect("review");
    let doc = parse_report_file(body).expect("parses");
    let options = ReportCheckOptions {
        include_type_script: Some(false),
        strict: Some(strict),
        ..ReportCheckOptions::default()
    };
    match check_report(&doc, &report_facts(&data), Some(&options)) {
        Ok(state) => state
            .findings
            .iter()
            .map(|f| format!("{} {}: {}", f.level.as_str(), f.what, f.message))
            .collect(),
        Err(error) => vec![format!("throws {}", error.0)],
    }
}

#[test]
fn findings_are_those_of_typescript() {
    let expected: serde_json::Value =
        serde_json::from_str(include_str!("tests/expected.json")).expect("expected");
    let cases = expected.as_array().expect("cases");
    assert!(cases.len() > 10);
    for case in cases {
        let [name, body, strict, bound, findings] = &case.as_array().expect("case")[..] else {
            panic!("case shape");
        };
        let body = body.as_str().expect("body");
        let body = if bound == true {
            format!("{BOUND}{body}")
        } else {
            body.to_string()
        };
        let findings: Vec<&str> = findings
            .as_array()
            .expect("findings")
            .iter()
            .filter_map(|f| f.as_str())
            .collect();
        assert_eq!(check(&body, strict == true), findings, "{name}");
    }
}

#[test]
fn report_bar_picture_uses_the_checked_head_query_result() {
    let data: ReviewViewsData = serde_json::from_str(REVIEW).expect("review");
    let query_engine = Engine::new(
        vec![ProviderOutput {
            provider: "git-history".to_string(),
            entities: vec![
                serde_json::from_value::<EngineEntity>(json!({
                    "id": "git-history:src/hot.ts",
                    "kind": "extension",
                    "subkind": "git-history-by-file",
                    "provider": "git-history",
                    "name": "hot.ts",
                    "location": {"file": "src/hot.ts", "line": 0, "column": 0},
                    "certainty": "observed",
                    "attrs": {"churn": 3.0, "joinKey": "src/hot.ts"}
                }))
                .expect("history row"),
            ],
            collected: ["git-history-by-file".to_string()].into(),
            ..ProviderOutput::default()
        }],
        SnapshotFacts::default(),
    )
    .with_families([Family {
        kind: "git-history-by-file",
        provider: "git-history",
        key: JoinKey::File,
        link_roles: &[],
    }]);
    let options = ReportCheckOptions {
        engines: SideEngines {
            head: Some(Rc::new(query_engine)),
            ..SideEngines::default()
        },
        ..ReportCheckOptions::default()
    };
    let body = format!(
        "{BOUND}barPicture:\n  query: {{v: 1, steps: [[extensions, {{kind: git-history-by-file}}]]}}\n  value: churn\n  unit: lines\n"
    );
    let doc = parse_report_file(&body).expect("report");

    let state = check_report(&doc, &report_facts(&data), Some(&options)).expect("checks");
    let picture = state.sections.bar_picture.expect("query picture");
    assert_eq!(picture.rows.len(), 1);
    assert_eq!(picture.rows[0].label, "src/hot.ts");
    assert_eq!(picture.rows[0].value, 3.0);
    assert_eq!(picture.unit, "lines");

    let bad_doc = parse_report_file(&body.replace("value: churn", "value: chrun"))
        .expect("report with missing value");
    let bad_state = check_report(&bad_doc, &report_facts(&data), Some(&options)).expect("checks");
    assert!(bad_state.findings.iter().any(|finding| {
        finding.what == "barPicture" && finding.message.contains("No query item has a finite")
    }));
}

#[test]
fn only_structural_contract_failures_withhold_the_preview() {
    let preview = |inputs: &str| {
        let body = format!(
            "{BOUND}lanes: [{{id: l, label: L, anchor: {{at: head, file: same.ts, lines: 1}}}}]
types: {{Rich: {{kind: authored}}, Base: {{kind: authored}}}}
pictures:
  - id: p
    side: head
    title: P
    boxes:
      - {{id: from, title: from, lane: l, row: 0, anchors: [{{at: head, file: same.ts, lines: 1}}],
          outputs: [{{id: out, name: value, typeRef: Rich}}]}}
      - {{id: to, title: to, lane: l, row: 1, anchors: [{{at: head, file: same.ts, lines: 1}}],
          inputs: [{inputs}]}}
    arrows:
      - {{id: wire, from: from.out, to: to.in, kind: call, anchors: [{{at: head, file: same.ts, lines: 1}}]}}
"
        );
        let data: ReviewViewsData = serde_json::from_str(REVIEW).expect("review");
        let doc = parse_report_file(&body).expect("parses");
        let options = ReportCheckOptions {
            include_type_script: Some(false),
            preview_on_fault: Some(true),
            ..ReportCheckOptions::default()
        };
        let result = resolve_report(&doc, &data, Some(&options)).expect("resolves");
        let failures: Vec<String> = result
            .findings
            .iter()
            .filter(|f| f.level.as_str() == "fail")
            .map(|f| f.message.clone())
            .collect();
        (result.model.is_some(), failures.join("; "))
    };
    let port = "{id: in, name: value, typeRef: Base}";

    let (model, failures) = preview(port);
    assert!(failures.contains("port typeRef mismatch"), "{failures}");
    assert!(model, "{failures}");

    let (model, failures) = preview(&format!("{port}, {port}"));
    assert!(failures.contains("duplicate input port id"), "{failures}");
    assert!(!model, "{failures}");
}

/// Today's `check` passes `terms: ""`; only its drawing needs a list, and `render_text` refuses it.
#[test]
fn an_empty_text_for_terms_passes_the_check() {
    let data: ReviewViewsData = serde_json::from_str(REVIEW).expect("review");
    let doc = parse_report_file(&format!("{BOUND}terms: ''\n")).expect("parses");
    assert!(resolve_report(&doc, &data, None).is_ok());
}

#[test]
fn colliding_numeric_and_string_box_ids_fail_without_mixing_scopes() {
    let body = format!(
        "{BOUND}lanes: [{{id: l, label: L, anchor: {{at: head, file: a.ts, lines: 1}}}}]
pictures:
  - id: p
    side: head
    title: P
    boxes:
      - {{id: src, title: src, lane: l, anchors: [{{at: head, file: a.ts, lines: 1}}]}}
      - {{id: 1, title: num, lane: l, anchors: [{{at: head, file: a.ts, lines: 1}}]}}
      - {{id: \"1\", title: str, lane: l, anchors: [{{at: head, file: a.ts, lines: 2}}]}}
    arrows:
      - {{id: a1, from: src, to: 1, kind: call, anchors: [{{at: head, file: a.ts, lines: 1}}]}}
"
    );
    let data: ReviewViewsData = serde_json::from_str(REVIEW).expect("review");
    let doc = parse_report_file(&body).expect("parses");
    let options = ReportCheckOptions {
        include_type_script: Some(false),
        ..ReportCheckOptions::default()
    };
    let state = check_report(&doc, &report_facts(&data), Some(&options)).expect("checks");
    assert!(
        state.findings.iter().any(
            |f| f.level.as_str() == "fail" && f.message.contains("duplicate id 1 in picture p")
        ),
        "{:?}",
        state.findings
    );
    let proof = state
        .pictures
        .values()
        .next()
        .unwrap()
        .arrow_proofs
        .values()
        .next()
        .unwrap();
    assert_eq!(proof.reason.as_deref(), Some("colliding-box-id"));
}

#[test]
fn single_revision_loaded_review_does_not_share_head_compiler_onto_base() {
    let mut json: serde_json::Value = serde_json::from_str(REVIEW).expect("review");
    json["review"]["sources"]["base"] = serde_json::json!({
        "tsconfig.json": "{}",
        "src/b.ts": "export const x = 1;\n",
        "README.md": "line1\nline2\n"
    });
    json["review"]["sources"]["head"] = json["review"]["sources"]["base"].clone();
    json["review"]["base"]["revision"] = serde_json::json!("rev1");
    json["review"]["head"]["revision"] = serde_json::json!("rev1");
    let data: ReviewViewsData = serde_json::from_value(json).expect("review");
    assert!(!data.review.sources_shared);
    let body = "format: archlens-report/1\nrevision: rev1\nlanes:\n  - id: l1\n    anchor: {at: head, file: src/b.ts, lines: \"1\"}\npictures:\n  - id: p1\n    side: base\n    boxes:\n      - id: b1\n        lane: l1\n        anchors: [{at: base, file: README.md, lines: \"1\"}]\n      - id: b2\n        lane: l1\n        anchors: [{at: base, file: README.md, lines: \"2\"}]\n    arrows:\n      - id: a1\n        from: b1\n        to: b2\n        kind: call\n        anchors: [{at: base, file: README.md, lines: \"1\"}]\n";
    let doc = parse_report_file(body).expect("parses");
    let state = check_report(&doc, &report_facts(&data), None).expect("checks");
    assert!(
        state
            .findings
            .iter()
            .any(|f| f.message.contains("no code analysis engine at base")),
        "{:?}",
        state.findings
    );
    let info = state.pictures.values().next().unwrap();
    assert_eq!(
        info.omitted_notes,
        vec!["omitted links not checked: no code analysis engine available at base"]
    );
}

#[test]
fn message_port_with_null_type_keeps_derived_display_type() {
    let mut json: serde_json::Value = serde_json::from_str(REVIEW).expect("review");
    let loc = serde_json::json!({ "file": "a.ts", "line": 1, "endLine": 1, "column": 1 });
    json["execution"] = serde_json::json!({
        "schemaVersion": 1,
        "base": {
            "contexts": [], "procedures": [], "reachable": [], "bindings": [], "events": [], "messages": [], "gaps": [],
            "complete": true, "converged": true, "passes": 1
        },
        "head": {
            "contexts": [], "procedures": [], "reachable": [], "bindings": [], "gaps": [],
            "events": [{
                "id": "e1", "contextId": "c1", "procedureId": "p1", "kind": "send", "location": loc, "text": "postMessage",
                "payload": "Frame", "movement": "structured-clone-request"
            }],
            "messages": [{
                "id": "msg1", "sendId": "e1", "receiveId": "e2", "sourceContext": "c1", "targetContext": "c2",
                "channelId": "ch", "movement": "structured-clone-request", "evidence": "direct"
            }],
            "complete": true, "converged": true, "passes": 1
        }
    });
    let data: ReviewViewsData = serde_json::from_value(json).expect("review");
    let doc = parse_report_file(&format!(
        "{BOUND}pictures:\n  - id: p1\n    side: head\n    boxes:\n      - id: b1\n        outputs:\n          - {{ name: send, message: m1, type: null }}\n"
    ))
    .expect("parses");
    let state = check_report(&doc, &report_facts(&data), None).expect("checks");
    let ports = state.box_ports.values().next().expect("box ports");
    assert_eq!(
        ports.outputs[0]
            .display_type
            .as_ref()
            .and_then(|v| v.as_str()),
        Some("Frame (structured-clone-request)")
    );
}

/// Recorded from `checkReport` in `dist/report/check.js`: covers marker moved/modified checks,
/// message-kind vs movement mismatch, lane context reachability, and ambiguous suite pairing.
#[test]
fn marker_message_context_and_outcome_failures_match_typescript() {
    let mut json: serde_json::Value = serde_json::from_str(REVIEW).expect("review");
    let loc = |file: &str| serde_json::json!({"file": file, "line": 1, "endLine": 1, "column": 1});
    let procs = serde_json::json!([
        {"id": "a.ts#p1", "file": "a.ts", "name": "p1", "kind": "function", "location": loc("a.ts")},
        {"id": "same.ts#p2", "file": "same.ts", "name": "p2", "kind": "function", "location": loc("same.ts")},
    ]);
    let contexts = serde_json::json!([
        {"id": "c1", "kind": "browser-main", "mode": "browser", "entryFile": "main.ts", "entrySource": "config", "label": "main", "family": false},
        {"id": "c2", "kind": "worker", "mode": "worker", "entryFile": "worker.ts", "entrySource": "config", "label": "worker", "family": false},
    ]);
    json["execution"] = serde_json::json!({
        "schemaVersion": 1,
        "base": {
            "contexts": contexts, "procedures": procs,
            "reachable": [
                {"id": "r1", "contextId": "c1", "procedureId": "same.ts#p2", "via": "entry", "trigger": "load", "location": loc("same.ts")},
                {"id": "r2", "contextId": "c2", "procedureId": "same.ts#p2", "via": "entry", "trigger": "load", "location": loc("same.ts")},
            ],
            "bindings": [], "events": [], "messages": [], "gaps": [],
            "complete": true, "converged": true, "passes": 1
        },
        "head": {
            "contexts": contexts, "procedures": procs,
            "reachable": [
                {"id": "r1", "contextId": "c1", "procedureId": "a.ts#p1", "via": "entry", "trigger": "load", "location": loc("a.ts")},
                {"id": "r2", "contextId": "c2", "procedureId": "same.ts#p2", "via": "entry", "trigger": "load", "location": loc("same.ts")},
            ],
            "bindings": [], "events": [],
            "messages": [{"id": "m1", "sendId": "e1", "receiveId": "e2", "sourceContext": "c1", "targetContext": "c2", "channelId": "ch", "movement": "transfer-request", "evidence": "direct"}],
            "gaps": [], "complete": true, "converged": true, "passes": 1
        }
    });
    let tr_side = |path: &str, suite: &str| {
        serde_json::json!({
            "schemaVersion": 1, "connectorId": "test-results", "statusLines": [],
            "checks": {
                "revision": {"status": "ok"},
                "content": {"status": "ok", "kind": "none", "matchedFiles": 0, "mappedFiles": 0},
                "presence": "present", "schema": "ok",
                "inputs": [{"kind": "test-results", "path": path, "presence": "present"}],
                "missingInputs": []
            },
            "facts": {
                "schemaVersion": 1, "framework": "jest", "totalDurationMs": 1, "totalSuites": 1,
                "totalTests": 1, "passedTests": 1, "failedTests": 0, "skippedTests": 0,
                "mappingAvailable": false,
                "suites": [{"file": suite, "status": "passed", "durationMs": 1, "totalTests": 1, "passedTests": 1, "failedTests": 0, "skippedTests": 0, "tests": []}],
                "failures": [], "testToFiles": {}
            }
        })
    };
    json["testResults"] = serde_json::json!({
        "base": [tr_side("b1.json", "dup.test"), tr_side("b2.json", "dup.test")],
        "head": [tr_side("h1.json", "dup.test"), tr_side("h2.json", "dup.test")],
    });
    let data: ReviewViewsData = serde_json::from_value(json).expect("review");
    let body = format!(
        "{BOUND}lanes:\n  - {{id: l1, context: main, anchor: {{at: head, file: a.ts, lines: 1}}}}\n  - {{id: l2, context: worker, anchor: {{at: head, file: same.ts, lines: 1}}}}\noutcomes: {{sources: [test-results]}}\npictures:\n  - id: p\n    side: head\n    boxes:\n      - {{id: mod_new, lane: l1, marker: modified, anchors: [{{at: head, file: new.ts, lines: 1}}]}}\n      - {{id: mv_no_marker, lane: l1, moved: {{from: l1, to: l2}}, anchors: [{{at: head, file: a.ts, lines: 1}}]}}\n      - {{id: mv_no_base, lane: l1, marker: moved, moved: {{from: l1, to: l2}}, anchors: [{{at: head, file: a.ts, lines: 1}}]}}\n      - {{id: mv_no_head, lane: l1, marker: moved, moved: {{from: l1, to: l2}}, anchors: [{{at: base, file: same.ts, lines: 1}}]}}\n      - {{id: mv_same, lane: l2, marker: moved, moved: {{from: l1, to: l2}}, anchors: [{{at: base, file: same.ts, lines: 1}}, {{at: head, file: same.ts, lines: 1}}]}}\n      - {{id: unreached, lane: l1, anchors: [{{at: head, file: same.ts, lines: 1}}]}}\n    arrows:\n      - {{id: tr, from: mod_new, to: unreached, kind: message, message: m1, anchors: [{{at: head, file: a.ts, lines: 1}}]}}\n"
    );
    let doc = parse_report_file(&body).expect("parses");
    let options = ReportCheckOptions {
        include_type_script: Some(false),
        ..ReportCheckOptions::default()
    };
    let state = check_report(&doc, &report_facts(&data), Some(&options)).expect("checks");
    let fails: Vec<String> = state
        .findings
        .iter()
        .filter(|f| f.level.as_str() == "fail")
        .map(|f| format!("{}: {}", f.what, f.message))
        .collect();
    assert_eq!(
        fails,
        [
            "p/box mod_new: new.ts is not reached by context main at head",
            "p/box mod_new: modified, but new.ts did not exist at base: use added",
            "p/box mv_no_marker: moved: given without marker moved",
            "p/box mv_no_base: moved: no base anchor in code reached by main at base",
            "p/box mv_no_head: no anchor at the picture's revision (head)",
            "p/box mv_no_head: moved: no head anchor in code reached by worker at head",
            "p/box mv_same: moved: neither the code nor its context membership changed",
            "p/box unreached: same.ts is not reached by context main at head",
            "p/arrow tr: arrow kind message but the review's movement is transfer-request",
            "p/arrow tr: message m1 goes main -> worker, arrow goes main -> main",
            "outcomes: ambiguous test-results id \"dup.test\": cannot match suite keys across base (b1.json, b2.json) and head (h1.json, h2.json)",
        ]
    );
}
