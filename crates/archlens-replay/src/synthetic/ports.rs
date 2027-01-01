use std::collections::HashMap;

use archlens_core::{Analysis, FileInfo, SourceNode};
use archlens_report::assignability::{TsReturnReceiptTarget, TsTypeTarget};
use archlens_types::EngineSnapshot;
use serde_json::{Value, json};

use super::anchors::CallableAnchor;

pub(super) type FileInfoByPath<'a> = HashMap<&'a str, &'a FileInfo>;
pub(super) type NodesById<'a> = HashMap<&'a str, &'a SourceNode>;
pub(super) type NodesByFile<'a> = HashMap<&'a str, Vec<&'a SourceNode>>;
pub(super) type ChildrenByOwner<'a> = HashMap<&'a str, Vec<&'a SourceNode>>;

pub(super) struct PortState<'a> {
    pub(super) nodes_by_id: NodesById<'a>,
    pub(super) nodes_by_file: NodesByFile<'a>,
    pub(super) children_by_owner: ChildrenByOwner<'a>,
    origin_model: Value,
    dest_model: Value,
    warn_model: Value,
    arity_model: Value,
    origin_name: String,
    dest_name: String,
    pub(super) origin_has_ts: bool,
    pub(super) dest_has_ts: bool,
    ports: Vec<(String, Value)>,
    callee_file: String,
    callee_line: u32,
}

impl<'a> PortState<'a> {
    pub(super) fn origin_proof(&self) -> &str {
        self.origin_model["proof"].as_str().unwrap_or("authored")
    }

    pub(super) fn origin_label(&self) -> &str {
        self.origin_model["label"]
            .as_str()
            .unwrap_or(&self.origin_name)
    }

    pub(super) fn dest_proof(&self) -> &str {
        self.dest_model["proof"].as_str().unwrap_or("authored")
    }

    pub(super) fn dest_label(&self) -> &str {
        self.dest_model["label"].as_str().unwrap_or(&self.dest_name)
    }

    pub(super) fn callee(&self) -> (&str, u32) {
        (&self.callee_file, self.callee_line)
    }

    pub(super) fn into_types_and_ports(self) -> (Vec<Value>, Vec<(String, Value)>) {
        (
            vec![
                self.origin_model,
                self.dest_model,
                self.warn_model,
                self.arity_model,
            ],
            self.ports,
        )
    }
}

fn build_indexes<'a>(
    analysis: &'a Analysis,
) -> (
    FileInfoByPath<'a>,
    NodesById<'a>,
    NodesByFile<'a>,
    ChildrenByOwner<'a>,
) {
    let file_info_by_path: HashMap<&str, &FileInfo> = analysis
        .files
        .iter()
        .map(|fi| (fi.path.as_str(), fi))
        .collect();
    let mut nodes_by_id: HashMap<&str, &SourceNode> = HashMap::new();
    let mut nodes_by_file: HashMap<&str, Vec<&SourceNode>> = HashMap::new();
    let mut children_by_owner: HashMap<&str, Vec<&SourceNode>> = HashMap::new();
    for node in &analysis.nodes {
        nodes_by_id.insert(node.id.as_str(), node);
        if node.kind != "file" {
            nodes_by_file
                .entry(node.file.as_str())
                .or_default()
                .push(node);
        }
        if let Some(ref owner) = node.owner_id {
            children_by_owner
                .entry(owner.as_str())
                .or_default()
                .push(node);
        }
    }
    (
        file_info_by_path,
        nodes_by_id,
        nodes_by_file,
        children_by_owner,
    )
}

fn build_type_models(
    file_info_by_path: &FileInfoByPath<'_>,
    nodes_by_file: &NodesByFile<'_>,
    a: &TsTypeTarget,
    b: &TsTypeTarget,
    callable: &CallableAnchor,
    findings: &mut Vec<Value>,
) -> (Value, Value, Value, Value, bool, bool) {
    let (origin_model, origin_has_ts) = super::proof::verify_type_entry(
        "Origin",
        &a.name,
        (&a.file, a.line),
        None,
        file_info_by_path,
        nodes_by_file,
        findings,
    );
    let (dest_model, dest_has_ts) = super::proof::verify_type_entry(
        "Destination",
        &b.name,
        (&b.file, b.line),
        None,
        file_info_by_path,
        nodes_by_file,
        findings,
    );
    let (warn_model, _) = super::proof::verify_type_entry(
        "WarningControl",
        &a.name,
        (&a.file, a.line),
        Some("never & { mismatch: true }"),
        file_info_by_path,
        nodes_by_file,
        findings,
    );
    let (arity_model, _) = super::proof::verify_type_entry(
        "ArityControl",
        callable.name(),
        (callable.file(), callable.line()),
        Some("() => void"),
        file_info_by_path,
        nodes_by_file,
        findings,
    );
    (
        origin_model,
        dest_model,
        warn_model,
        arity_model,
        origin_has_ts,
        dest_has_ts,
    )
}

fn build_port_values(
    origin_model: &Value,
    dest_model: &Value,
    a: &TsTypeTarget,
    b: &TsTypeTarget,
) -> Vec<(String, Value)> {
    let origin_proof = origin_model["proof"].as_str().unwrap_or("authored");
    let origin_detail = origin_model["proofDetail"].as_str().unwrap_or("");
    let origin_label = origin_model["label"].as_str().unwrap_or(&a.name);
    let origin_def = origin_model["definition"].as_str().unwrap_or(origin_label);
    let dest_proof = dest_model["proof"].as_str().unwrap_or("authored");
    let dest_detail = dest_model["proofDetail"].as_str().unwrap_or("");
    let dest_label = dest_model["label"].as_str().unwrap_or(&b.name);
    let dest_def = dest_model["definition"].as_str().unwrap_or(dest_label);

    let send_port = json!({
        "id": "send",
        "direction": "output",
        "name": "Sent",
        "displayType": origin_label,
        "typeRef": "Origin",
        "proof": origin_proof,
        "proofDetail": origin_detail,
        "panelId": "captured-caller-out-send",
        "wiring": "wired",
        "resolvedDefinitions": [{
            "name": origin_label,
            "kind": "ts",
            "definition": origin_def,
            "panelId": "type-Origin",
        }],
    });
    let receive_port = json!({
        "id": "receive",
        "direction": "input",
        "name": "Received",
        "displayType": dest_label,
        "typeRef": "Destination",
        "proof": dest_proof,
        "proofDetail": dest_detail,
        "panelId": "captured-callee-in-receive",
        "wiring": "wired",
        "resolvedDefinitions": [{
            "name": dest_label,
            "kind": "ts",
            "definition": dest_def,
            "panelId": "type-Destination",
        }],
    });
    let ports = vec![
        (
            "caller".to_string(),
            json!({ "inputs": [], "outputs": [send_port] }),
        ),
        (
            "callee".to_string(),
            json!({ "inputs": [receive_port], "outputs": [] }),
        ),
    ];
    ports
}

pub(super) fn build_ports<'a>(
    snapshot: &EngineSnapshot,
    analysis: &'a Analysis,
    calls: &[TsReturnReceiptTarget],
    targets: &[TsTypeTarget],
    callable: &CallableAnchor,
    (callee_file, callee_line): (&str, u32),
) -> (PortState<'a>, Vec<Value>) {
    let (file_info_by_path, nodes_by_id, nodes_by_file, children_by_owner) =
        build_indexes(analysis);
    let mut findings = Vec::new();
    let rev_raw = snapshot.revision.as_deref().unwrap_or("directory");
    let short_rev = &rev_raw[..rev_raw.len().min(9)];
    super::proof::push_finding(
        &mut findings,
        "pass",
        "report",
        &format!("bound to revision {short_rev}"),
        false,
    );
    super::proof::push_finding(
        &mut findings,
        "pass",
        "lane ts",
        &format!(
            "anchored at {}:{}@head, no execution context (authored lane)",
            calls[0].file, calls[0].line
        ),
        false,
    );
    super::proof::push_finding(
        &mut findings,
        "pass",
        "captured/box caller",
        &format!(
            "unmarked; anchors unchanged ({}:{}@head)",
            calls[0].file, calls[0].line
        ),
        false,
    );
    super::proof::push_finding(
        &mut findings,
        "pass",
        "captured/box callee",
        &format!("unmarked; anchors unchanged ({callee_file}:{callee_line}@head)"),
        false,
    );
    super::proof::push_finding(
        &mut findings,
        "pass",
        "captured/arrow wire",
        &format!(
            "unmarked; anchors unchanged ({}:{}@head)",
            calls[0].file, calls[0].line
        ),
        false,
    );
    let a = &targets[0];
    let b = &targets[1];
    let (origin_model, dest_model, warn_model, arity_model, origin_has_ts, dest_has_ts) =
        build_type_models(
            &file_info_by_path,
            &nodes_by_file,
            a,
            b,
            callable,
            &mut findings,
        );
    let port_values = build_port_values(&origin_model, &dest_model, a, b);
    (
        PortState {
            nodes_by_id,
            nodes_by_file,
            children_by_owner,
            origin_model,
            dest_model,
            warn_model,
            arity_model,
            origin_name: a.name.clone(),
            dest_name: b.name.clone(),
            origin_has_ts,
            dest_has_ts,
            ports: port_values,
            callee_file: callee_file.to_string(),
            callee_line,
        },
        findings,
    )
}
