//! Replays `testdata/cases.json`: synthetic graphs with the answers `dist/report` gave for them.

use std::cell::RefCell;

use archlens_core::model::MessageLink;
use archlens_engine::graph::Engine;
use archlens_types::graph::{ClassFact, ProviderOutput, SnapshotFacts, SourceTreeFacts};
use archlens_types::snapshot::ChannelConfig;
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineRelation};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};

use super::*;
use crate::channel_check::check_picture_arrow_channel;
use crate::facts::{Message, SideFacts};
use crate::ts_receipt::TsReturnReceiptChecker;
use archlens_report_model::doc::parse_report_file;
use archlens_report_model::js_raw::js_string;

fn from<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).expect("fixture value")
}

/// JSON is YAML, so an authored map comes from the report parser.
fn authored(value: &Value) -> RawMap {
    parse_report_file(&value.to_string())
        .expect("fixture map")
        .root
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().expect("fixture text")
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().expect("fixture list")
}

fn engine(graph: &Value, scenario: &Value) -> Engine {
    let classes = list(scenario, "abstract")
        .iter()
        .map(|class| ClassFact {
            file_path: text(class, "file").to_string(),
            name: String::new(),
            qualified_name: None,
            exported: false,
            is_abstract: true,
            line: from(&class["line"]),
            column: from(&class["column"]),
        })
        .collect();
    let output = ProviderOutput {
        provider: "fixture".to_string(),
        entities: from::<Vec<EngineEntity>>(&graph["entities"]),
        relations: from::<Vec<EngineRelation>>(&graph["relations"]),
        limits: from::<Vec<EngineLimit>>(&scenario["limits"]),
        source_tree: Some(SourceTreeFacts { classes }),
        ..ProviderOutput::default()
    };
    Engine::new(vec![output], SnapshotFacts::default())
}

fn scopes_json(scopes: &BoxScopeResult) -> Value {
    let ranges = |ranges: &[LineRange]| {
        ranges
            .iter()
            .map(|r| json!({"file": r.file, "line": r.line, "endLine": r.end_line}))
            .collect::<Vec<_>>()
    };
    json!({
        "boxes": scopes.boxes.values().map(|b| json!({
            "id": b.box_id,
            "entities": b.entity_ids.iter().collect::<Vec<_>>(),
            "ranges": ranges(&b.ranges),
            "subtracted": b.subtracted_entity_ids.iter().collect::<Vec<_>>(),
            "subtractedRanges": ranges(&b.subtracted_ranges),
            "files": b.files.iter().collect::<Vec<_>>(),
            "moduleLevel": b.is_module_level,
            "overlapping": b.overlapping,
        })).collect::<Vec<_>>(),
        "overlaps": scopes.overlaps.iter()
            .map(|o| json!({"boxes": o.boxes, "file": o.file, "detail": o.detail}))
            .collect::<Vec<_>>(),
        "findings": scopes.findings,
        "overlapping": scopes.overlapping_boxes.iter().collect::<Vec<_>>(),
    })
}

fn side_facts(messages: &Value) -> Option<SideFacts> {
    let messages = messages.as_array()?;
    Some(SideFacts {
        aliases: IndexSet::new(),
        reach: IndexMap::new(),
        reachable_procedures: IndexMap::new(),
        procedures: Vec::new(),
        callers: IndexMap::new(),
        messages: messages
            .iter()
            .map(|message| Message {
                link: from::<MessageLink>(&json!({
                    "id": "", "sendId": "", "receiveId": "", "sourceContext": "",
                    "targetContext": "", "channelId": "", "movement": message[1], "evidence": "",
                })),
                alias: from(&message[0]),
                from: None,
                to: None,
                send: None,
                receive: None,
                payload: None,
                transfer: None,
            })
            .collect(),
    })
}

fn result_json(result: ArrowCallCheckResult) -> Value {
    json!({
        "proof": result.proof,
        "findingLevel": result.finding_level,
        "findingMessage": result.finding_message,
    })
}

fn run_case(case: &Value, index: &CallSideIndex<'_>, scopes: &BoxScopeResult) -> Value {
    if text(case, "fn") == "omitted" {
        let drawn: IndexSet<String> = list(case, "drawn")
            .iter()
            .map(|pair| {
                let (from_box, to_box): (String, String) = from(pair);
                format!("{from_box}\0{to_box}")
            })
            .collect();
        let changed: Option<IndexSet<String>> = from(&case["changed"]);
        let picture = authored(&json!({"id": "p"}));
        let changed = changed.as_ref().map(ChangedScope::Files);
        return json!(collect_omitted_call_links(
            &picture, &drawn, index, scopes, changed
        ));
    }

    let arrow = authored(&case["arrow"]);
    let (from_box, to_box) = (text(case, "from"), text(case, "to"));
    let anchors: Vec<ResolvedAnchor> = from(&case["anchors"]);
    result_json(match text(case, "fn") {
        "call" => check_picture_arrow_call(
            &arrow,
            from_box,
            to_box,
            &anchors,
            index,
            scopes,
            side_facts(&case["messages"]).as_ref(),
        ),
        "render" => check_picture_arrow_render(&arrow, from_box, to_box, &anchors, index, scopes),
        "channel" => {
            let channel: ChannelConfig = from(&case["channel"]);
            check_picture_arrow_channel(&channel, from_box, to_box, &anchors, index, scopes)
        }
        _ => {
            let outcomes: Option<Vec<TsReturnReceiptOutcome>> = from(&case["outcomes"]);
            let asked = RefCell::new(Value::Null);
            let checker = outcomes.map(|outcomes| {
                let asked = &asked;
                move |targets: &[TsReturnReceiptTarget]| {
                    *asked.borrow_mut() = json!(targets);
                    outcomes.clone()
                }
            });
            let result = check_picture_arrow_return(
                &arrow,
                from_box,
                to_box,
                &anchors,
                index,
                scopes,
                checker
                    .as_ref()
                    .map(|checker| checker as &TsReturnReceiptChecker<'_>),
            );
            assert_eq!(*asked.borrow(), case["targets"], "{}", case["name"]);
            result
        }
    })
}

/// Runs the cases of the functions `wanted` picks, and every scenario's box scopes.
pub(crate) fn replay(wanted: impl Fn(&str) -> bool) {
    let fixtures: Value =
        serde_json::from_str(include_str!("testdata/cases.json")).expect("fixtures");
    let mut differences = Vec::new();
    let mut compared = 0;
    for scenario in list(&fixtures, "scenarios") {
        let name = text(scenario, "name");
        let graph: usize = from(&scenario["graph"]);
        let engine = engine(&fixtures["graphs"][graph], scenario);
        let index = build_call_side_index(&engine, FlowSide::Head);
        let boxes = list(scenario, "boxes");
        let picture = authored(&json!({
            "id": "p",
            "boxes": boxes.iter().map(|b| json!({"id": b["id"]})).collect::<Vec<_>>(),
        }));
        let anchors: IndexMap<String, Vec<ResolvedAnchor>> = boxes
            .iter()
            .map(|b| (text(b, "id").to_string(), from(&b["anchors"])))
            .collect();
        let scopes = build_box_scopes(&picture, &anchors, &index);
        let actual = scopes_json(&scopes);
        if actual != scenario["scopes"] {
            differences.push(format!(
                "{name}: scopes\n  want {}\n  got  {actual}",
                scenario["scopes"]
            ));
        }
        for case in list(scenario, "cases") {
            if !wanted(text(case, "fn")) {
                continue;
            }
            compared += 1;
            let actual = run_case(case, &index, &scopes);
            if actual != case["expected"] {
                differences.push(format!(
                    "{name}: {}\n  want {}\n  got  {actual}",
                    case["name"], case["expected"]
                ));
            }
        }
    }
    assert!(compared > 0, "no case was compared");
    assert!(
        differences.is_empty(),
        "{} of {compared} cases differ:\n{}",
        differences.len(),
        differences.join("\n")
    );
}

#[test]
fn call_render_return_and_omitted_links_match_typescript() {
    replay(|function| function != "channel");
}

/// The warnings on two boxes, the second called `y`, that both claim lines 1 to 3 of `src/b.ts`.
fn overlap_warnings(first: &Value) -> Vec<String> {
    let fixtures: Value =
        serde_json::from_str(include_str!("testdata/cases.json")).expect("fixtures");
    let scenario = list(&fixtures, "scenarios")
        .iter()
        .find(|s| text(s, "name").starts_with("scopes: same root"))
        .expect("scenario");
    let graph: usize = from(&scenario["graph"]);
    let engine = engine(&fixtures["graphs"][graph], scenario);
    let index = build_call_side_index(&engine, FlowSide::Head);
    let picture = authored(&json!({"id": "p", "boxes": [first, {"id": "y"}]}));
    let claim = &list(scenario, "boxes")[0]["anchors"];
    let key = js_string(authored(first).get("id"));
    let anchors: IndexMap<String, Vec<ResolvedAnchor>> = [key, "y".into()]
        .into_iter()
        .map(|id| (id, from(claim)))
        .collect();
    let scopes = build_box_scopes(&picture, &anchors, &index);
    scopes.findings.into_iter().map(|f| f.message).collect()
}

#[test]
fn an_overlap_names_nothing_for_a_missing_id_and_lists_it_last() {
    assert_eq!(
        overlap_warnings(&json!({})),
        ["overlapping box claim (y, ) at src/b.ts:1-3"]
    );
}

#[test]
fn an_overlap_names_nothing_for_a_null_id() {
    assert_eq!(
        overlap_warnings(&json!({"id": null})),
        ["overlapping box claim (, y) at src/b.ts:1-3"]
    );
}

#[test]
fn a_box_without_an_id_is_named_in_no_omitted_link() {
    let fixtures: Value =
        serde_json::from_str(include_str!("testdata/cases.json")).expect("fixtures");
    let scenario = list(&fixtures, "scenarios")
        .iter()
        .find(|s| text(s, "name") == "omitted links")
        .expect("scenario");
    let graph: usize = from(&scenario["graph"]);
    let engine = engine(&fixtures["graphs"][graph], scenario);
    let index = build_call_side_index(&engine, FlowSide::Head);
    // the box `compute`, which links lead to, loses its id
    let ids = |b: &Value| (text(b, "id") != "compute").then(|| text(b, "id").to_string());
    let boxes = list(scenario, "boxes");
    let picture = authored(&json!({
        "id": "p",
        "boxes": boxes.iter().map(|b| json!({"id": ids(b)})).collect::<Vec<_>>(),
    }));
    let anchors: IndexMap<String, Vec<ResolvedAnchor>> = boxes
        .iter()
        .map(|b| {
            let id = ids(b).unwrap_or_else(|| "null".into());
            (id, from(&b["anchors"]))
        })
        .collect();
    let scopes = build_box_scopes(&picture, &anchors, &index);
    let links = collect_omitted_call_links(&picture, &IndexSet::new(), &index, &scopes, None);
    assert!(links.iter().any(|l| l.from == "caller" && l.to == "helper"));
    assert!(links.iter().all(|l| l.from != "null" && l.to != "null"));
}
