use archlens_report_model::doc::{NodeId, Raw, ReportDocument};
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::PortCheckOutput;

pub(super) fn add_transfer_execution(data_val: &mut Value) {
    data_val["execution"] = json!({
        "schemaVersion": 1,
        "base": {
            "contexts": [], "procedures": [], "reachable": [], "bindings": [],
            "events": [], "messages": [], "gaps": [], "complete": true, "converged": true, "passes": 1
        },
        "head": {
            "contexts": [
                {"id": "c1", "kind": "browser-main", "mode": "browser", "entryFile": "main.ts", "entrySource": "config", "label": "main", "family": false},
                {"id": "c2", "kind": "worker", "mode": "worker", "entryFile": "worker.ts", "entrySource": "config", "label": "worker", "family": false}
            ],
            "procedures": [], "reachable": [], "bindings": [],
            "events": [{
                "id": "e1", "contextId": "c1", "procedureId": "p1", "kind": "send",
                "location": {"file": "a.ts", "line": 1, "endLine": 1, "column": 1},
                "text": "postMessage", "payload": "Buf", "movement": "transfer-request"
            }],
            "messages": [{
                "id": "m1", "sendId": "e1", "receiveId": "e2",
                "sourceContext": "c1", "targetContext": "c2",
                "channelId": "ch", "movement": "transfer-request", "evidence": "direct"
            }],
            "gaps": [], "complete": true, "converged": true, "passes": 1
        }
    });
}

pub(super) fn assert_cross_language_details(doc: &ReportDocument, out: &PortCheckOutput) {
    let arrow_ids: IndexMap<NodeId, &str> = doc
        .root
        .get("pictures")
        .and_then(Raw::as_list)
        .into_iter()
        .flat_map(|list| list.items.iter())
        .filter_map(Raw::as_map)
        .filter_map(|p| p.get("arrows").and_then(Raw::as_list))
        .flat_map(|list| list.items.iter())
        .filter_map(Raw::as_map)
        .filter_map(|a| Some((a.id, a.get("id")?.as_str()?)))
        .collect();
    let details: Vec<(&str, &str)> = out
        .arrow_wiring
        .iter()
        .map(|(node_id, w)| {
            let check = w.type_check.as_ref().expect("type check");
            (arrow_ids[node_id], check.detail.as_str())
        })
        .collect();
    assert_eq!(
        details,
        [
            (
                "a_cross",
                "cross-language boundary (ts -> rust); types not checked"
            ),
            (
                "a_one",
                "only one endpoint has a verified ts type source; types not checked"
            ),
            (
                "a_msg",
                "endpoint port verification failed (both b1.o_msg and b2.i_msg)"
            ),
        ]
    );
}

pub(super) fn assert_transfer_message_failures(out: &PortCheckOutput) {
    let fails: Vec<String> = out
        .findings
        .iter()
        .filter(|f| f.level.as_str() == "fail")
        .map(|f| format!("{}: {}", f.what, f.message))
        .collect();
    assert_eq!(
        fails,
        [
            "p/box b1.outputs[o_msg]: message arrow contradicts transfer-request message m1",
            "p/box b2.inputs[i_msg]: message arrow contradicts transfer-request message m1",
            "p/arrow a_msg: endpoint port verification failed (both b1.o_msg and b2.i_msg)",
        ]
    );
}
