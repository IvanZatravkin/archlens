//! `cases.json` holds bundles, authored documents and what `dist/report/port-check.js` answered for
//! them, one text line per finding, type, port, arrow and resolved slot.

use std::fmt::Write as _;

use archlens_core::ReviewViewsData;
use serde_json::{Value, json};

use super::*;
use crate::check::CheckHost;
use crate::engine_anchor::{EnabledParsers, ReportCheckOptions, open_report_engine};
use crate::facts::{Message, report_facts};
use crate::ts_assignability::{TsAssignabilityCheck, TsAssignabilityOutcome};
use archlens_report_model::doc::{Raw, parse_report_file};
use archlens_report_model::js_raw::js_string;

const CASES: &str = include_str!("cases.json");

/// Answers TypeScript pairs as the recording did, by the arrow's id.
struct Host;

impl CheckHost for Host {
    fn fail(&mut self, _: &str, _: &str) {}
    fn warn(&mut self, _: &str, _: &str) {}
    fn pass(&mut self, _: &str, _: &str) {}
    fn fault(&mut self, _: &str, _: &str) {}
    fn caption_refs(&mut self, _: Option<&Raw>, _: FlowSide, _: &str) {}

    fn resolve_anchor(&mut self, anchor: Option<&Raw>, _: &str) -> Option<ResolvedAnchor> {
        let map = anchor?.as_map()?;
        let file = map.get("file")?.as_str()?;
        let name = map.get("symbol")?.as_str()?;
        let line = if name == "mix" { 2 } else { 1 };
        Some(ResolvedAnchor {
            side: FlowSide::Head,
            file: file.to_string(),
            line,
            end_line: line,
            symbol: Some(format!("{file}#{name}")),
            quote: None,
        })
    }

    fn check_ts_pairs(
        &mut self,
        _: FlowSide,
        checks: &[TsAssignabilityCheck],
    ) -> Option<Vec<TsAssignabilityOutcome>> {
        let outcomes = checks.iter().filter_map(|check| {
            let (_, arrow) = check.key.rsplit_once(':')?;
            let key = check.key.clone();
            let (source_type, target_type) = ("S".to_string(), "T".to_string());
            Some(match arrow {
                "silent" => return None,
                "unchecked" => TsAssignabilityOutcome::NotChecked {
                    key,
                    reason: "declaration-not-found".into(),
                    detail: "why".into(),
                },
                "no" => TsAssignabilityOutcome::NotAssignable {
                    key,
                    source_type,
                    target_type,
                    identical: false,
                },
                _ => TsAssignabilityOutcome::Assignable {
                    key,
                    source_type,
                    target_type,
                    identical: arrow == "identical",
                },
            })
        });
        Some(outcomes.collect())
    }
}

fn show(value: Option<&str>) -> &str {
    value.unwrap_or("-")
}

fn raw(value: Option<&Raw>) -> String {
    value.map_or_else(|| "-".to_string(), |value| js_string(Some(value)))
}

fn render(out: &PortCheckOutput) -> String {
    let mut text = String::new();
    for f in &out.findings {
        let _ = writeln!(text, "{} {}: {}", f.level.as_str(), f.what, f.message);
    }
    for t in &out.types {
        let _ = writeln!(
            text,
            "type {} {} {} [{}] authored={} | {} {}",
            t.id,
            js_string(Some(&t.kind)),
            t.proof.as_str(),
            js_string(Some(&t.definition)),
            raw(t.authored_definition.as_ref()),
            t.proof_detail,
            t.panel_id
        );
    }
    for ports in out.box_ports.values() {
        for p in ports.inputs.iter().chain(&ports.outputs) {
            let definitions: Vec<String> = p
                .resolved_definitions
                .iter()
                .map(|d| js_string(Some(&d.name)))
                .collect();
            let _ = writeln!(
                text,
                "port {} {} {} {} display={} derived={} defs={} | {}",
                p.direction.as_str(),
                p.id,
                p.proof.as_str(),
                p.wiring.map_or("-", |wiring| wiring.as_str()),
                raw(p.display_type.as_ref()),
                raw(p.derived_type.as_ref()),
                definitions.join(","),
                p.proof_detail
            );
        }
    }
    for a in out.arrow_wiring.values() {
        let _ = write!(
            text,
            "arrow {} message={} | {}",
            a.proof.as_str(),
            show(a.message_id.as_deref()),
            a.proof_detail
        );
        if let Some(c) = &a.type_check {
            let _ = write!(
                text,
                " | {} > {} convert={}",
                raw(c.out_type.as_ref()),
                raw(c.in_type.as_ref()),
                show(c.convert.as_deref())
            );
        }
        text.push('\n');
    }
    for slot in out.resolved_slots.values() {
        let number = |n: Option<f64>| n.map_or_else(|| "undefined".to_string(), |n| n.to_string());
        let _ = writeln!(text, "slot {} {}", number(slot.group), number(slot.binding));
    }
    text.trim_end().to_string()
}

fn message(value: &Value) -> Message {
    let text = |key: &str| value[key].as_str().map(str::to_string);
    Message {
        link: serde_json::from_value(value["link"].clone()).expect("a message link"),
        alias: text("alias").expect("an alias"),
        from: text("from"),
        to: text("to"),
        send: None,
        receive: None,
        payload: text("payload"),
        transfer: serde_json::from_value(value["transfer"].clone()).expect("a transfer list"),
    }
}

/// Runs every recorded case of one set and reports all that differ.
fn replay(set: &str) {
    let fixture: Value = serde_json::from_str(CASES).expect("the fixture");
    let recorded = &fixture[set];
    let data: ReviewViewsData = serde_json::from_value(recorded["data"].clone()).expect("a bundle");
    let mut facts = report_facts(&data);
    if let Some(messages) = recorded["messages"].as_array() {
        facts.head.messages = messages.iter().map(message).collect();
    }
    let parsers = ReportCheckOptions {
        parsers: EnabledParsers {
            rust: true,
            wgsl: true,
            ..EnabledParsers::default()
        },
        ..ReportCheckOptions::default()
    };
    let engines = matches!(set, "WGSL" | "RUST")
        .then(|| open_report_engine(&data, FlowSide::Head, Some(&parsers)))
        .flatten();
    let cases = recorded["cases"].as_object().expect("cases");
    assert!(!cases.is_empty());
    let mut differing = String::new();
    for (name, case) in cases {
        let doc = parse_report_file(&case["doc"].to_string()).expect("a document");
        let mut host = Host;
        let options = PortCheckOptions {
            engines: SideEngines {
                base: None,
                head: engines.clone(),
            },
            anchors: IndexMap::new(),
            host: (set == "PAIRS").then_some(&mut host as &mut dyn CheckHost),
        };
        let out = check_report_contracts(&doc, &facts, options).expect("no TypeError");
        let actual = render(&out);
        let expected = case["expected"].as_str().expect("expected text");
        if actual != expected {
            let _ = writeln!(
                differing,
                "== {set}.{name}\n{actual}\n-- TypeScript\n{expected}"
            );
        }
    }
    assert!(differing.is_empty(), "{differing}");
}

#[test]
fn types_exports_anchors_and_arrows_answer_as_typescript_does() {
    replay("TS");
}

#[test]
fn worker_message_ports_answer_as_typescript_does() {
    replay("MESSAGES");
}

#[test]
fn compiler_answers_become_arrow_verdicts() {
    replay("PAIRS");
}

#[test]
fn wgsl_ports_and_pairs_answer_as_typescript_does() {
    replay("WGSL");
}

#[test]
fn rust_ports_answer_as_typescript_does() {
    replay("RUST");
}

#[test]
fn authored_shapes_typescript_throws_on_are_errors() {
    let data: ReviewViewsData = serde_json::from_value(
        serde_json::from_str::<Value>(CASES).expect("the fixture")["TS"]["data"].clone(),
    )
    .expect("a bundle");
    let facts = report_facts(&data);
    let typed = |spec: Value| json!({ "types": { "T": spec } });
    let port = |port: Value| {
        json!({ "pictures": [{ "id": "p", "side": "head",
            "boxes": [{ "id": "b", "outputs": [port] }] }] })
    };
    let at = json!({ "at": "head", "file": "a.ts", "lines": "1" });
    let null = "Cannot read properties of null (reading";
    for (doc, message) in [
        (
            typed(json!({ "anchors": null })),
            "spec.anchors is not iterable (cannot read property null)".to_string(),
        ),
        (
            typed(json!({ "anchors": 5 })),
            "Spread syntax requires ...iterable[Symbol.iterator] to be a function".to_string(),
        ),
        (
            typed(json!({ "definition": null, "anchor": at })),
            format!("{null} 'length')"),
        ),
        (
            typed(json!({ "definition": false, "anchor": at })),
            "sig.trim is not a function".to_string(),
        ),
        (
            typed(json!({ "definition": 5, "anchor": at })),
            "sig.slice is not a function".to_string(),
        ),
        (
            typed(json!({ "definition": [], "anchor": at })),
            "sig.slice(...).trim is not a function".to_string(),
        ),
        (
            port(json!({ "name": "o", "sourceTag": 5 })),
            "spec.sourceTag?.trim is not a function".to_string(),
        ),
        (
            port(json!({ "name": "o", "message": 5 })),
            "spec.message?.trim is not a function".to_string(),
        ),
        (json!({ "lanes": [null] }), format!("{null} 'id')")),
        (
            json!({ "pictures": [{ "id": "p", "side": "head",
                "boxes": [{ "id": "b", "inputs": [{ "name": "a" }], "outputs": 5 }] }] }),
            "(specs ?? []) is not iterable".to_string(),
        ),
    ] {
        let parsed = parse_report_file(&doc.to_string()).expect("a document");
        let options = PortCheckOptions {
            engines: SideEngines {
                base: None,
                head: None,
            },
            anchors: IndexMap::new(),
            host: None,
        };
        let error = check_report_contracts(&parsed, &facts, options)
            .err()
            .map(|error| error.0);
        assert_eq!(error, Some(message), "{doc}");
    }
}

#[test]
fn a_port_checks_its_own_anchors_whatever_else_faults_it() {
    let fixture: Value = serde_json::from_str(CASES).expect("the fixture");
    let data: ReviewViewsData =
        serde_json::from_str(include_str!("../testdata/resolve/data.json")).expect("a bundle");
    let mut facts = report_facts(&data);
    facts.head.messages = vec![message(&fixture["MESSAGES"]["messages"][0])];
    let anchor = |file: &str| json!({ "at": "head", "file": file, "lines": "1" });
    for (field, value) in [("message", "m1"), ("typeRef", "Nope"), ("mode", "Nope")] {
        let mut port = json!({ "name": "o", "anchors": [anchor("main.ts"), anchor("no-such.ts")] });
        port[field] = json!(value);
        let doc = json!({ "pictures": [{ "id": "p", "side": "head",
        "boxes": [{ "id": "b", "outputs": [port] }] }] });
        let parsed = parse_report_file(&doc.to_string()).expect("a document");
        let options = PortCheckOptions {
            engines: SideEngines {
                base: None,
                head: None,
            },
            anchors: IndexMap::new(),
            host: None,
        };
        let out = check_report_contracts(&parsed, &facts, options).expect("no TypeError");
        let failed: Vec<&str> = out
            .findings
            .iter()
            .filter(|finding| finding.level.as_str() == "fail")
            .map(|finding| finding.what.as_str())
            .collect();
        assert!(
            failed.contains(&"p/box b.outputs[o] anchor 2"),
            "{field}: {failed:?}"
        );
        // coverage and the panel's code are both built from these
        let files: Vec<&str> = out
            .anchors
            .values()
            .flatten()
            .map(|anchor| anchor.file.as_str())
            .collect();
        assert_eq!(files, ["main.ts"], "{field}");
    }
}

#[test]
fn cross_language_one_sided_and_transfer_message_arrows() {
    let fixture: Value = serde_json::from_str(CASES).expect("the fixture");
    let mut data_val = fixture["TS"]["data"].clone();
    data_val["review"]["sources"]["head"]["Cargo.toml"] = json!("[package]\nname = \"demo\"\n");
    data_val["review"]["sources"]["head"]["src/lib.rs"] = json!("pub fn f(x: u32) -> u32 { x }\n");
    if let Some(inv) = data_val["review"]["head"]["inventory"].as_array_mut() {
        inv.push(json!("a.ts"));
        inv.push(json!("Cargo.toml"));
        inv.push(json!("src/lib.rs"));
    }
    transfers::add_transfer_execution(&mut data_val);
    let data: ReviewViewsData = serde_json::from_value(data_val).expect("bundle");
    let facts = report_facts(&data);
    let parsers = ReportCheckOptions {
        parsers: EnabledParsers {
            rust: true,
            ..EnabledParsers::default()
        },
        ..ReportCheckOptions::default()
    };
    let engine = open_report_engine(&data, FlowSide::Head, Some(&parsers));
    let doc = parse_report_file(
        r#"
pictures:
  - id: p
    side: head
    boxes:
      - id: b1
        outputs:
          - {id: o_ts, name: o_ts, anchor: {at: head, file: a.ts, lines: 1}}
          - {id: o_one, name: o_one, anchor: {at: head, file: a.ts, lines: 1}}
          - {id: o_msg, name: o_msg, message: m1}
      - id: b2
        inputs:
          - {id: i_rs, name: f, anchor: {at: head, file: src/lib.rs, lines: 1}}
          - {id: i_raw, name: i_raw, type: "number"}
          - {id: i_msg, name: i_msg, message: m1}
    arrows:
      - {id: a_cross, from: b1, to: b2, fromPort: o_ts, toPort: i_rs}
      - {id: a_one, from: b1, to: b2, fromPort: o_one, toPort: i_raw}
      - {id: a_msg, from: b1, to: b2, fromPort: o_msg, toPort: i_msg, kind: message}
"#,
    )
    .expect("parses");
    let out = check_report_contracts(
        &doc,
        &facts,
        PortCheckOptions {
            engines: SideEngines {
                base: None,
                head: engine,
            },
            anchors: IndexMap::new(),
            host: None,
        },
    )
    .expect("contracts");
    transfers::assert_cross_language_details(&doc, &out);
    transfers::assert_transfer_message_failures(&out);
}

mod transfers;
