use archlens_core::model::{FlowSide, NodeDelta};
use serde_json::json;

#[test]
fn before_m13_side_node_selects_base_and_head() {
    let source = |id: &str, file: &str| {
        json!({
            "id": id, "file": file, "name": id, "qualifiedName": id, "kind": "function",
            "location": {"file": file, "line": 1, "endLine": 1, "column": 1},
            "fingerprint": "", "signature": "", "exported": false, "test": false,
            "generated": false
        })
    };
    let mut delta = source("base", "base.ts");
    delta["before"] = source("base", "base.ts");
    delta["after"] = source("head", "head.ts");
    delta["status"] = json!("modified");
    delta["impact"] = json!(false);
    let node: NodeDelta = serde_json::from_value(delta).unwrap();

    assert_eq!(
        super::side_node(&node, FlowSide::Base).map(|node| node.id.as_str()),
        Some("base")
    );
    assert_eq!(
        super::side_node(&node, FlowSide::Head).map(|node| node.id.as_str()),
        Some("head")
    );
}
