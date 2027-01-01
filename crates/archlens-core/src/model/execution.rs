//! @feature decision-and-execution-analysis

use serde::{Deserialize, Serialize};

use super::Location;

// ---- Execution snapshot model (mirrors src/execution/model.ts) ----

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionContext {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub mode: String,
    pub entry_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub entry_source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
    pub family: bool,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionProcedure {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol_id: Option<String>,
    pub name: String,
    pub file: String,
    pub kind: String,
    pub location: Location,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reachability {
    pub id: String,
    pub context_id: String,
    pub procedure_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_procedure: Option<String>,
    pub via: String,
    pub trigger: String,
    pub location: Location,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<bool>,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionBinding {
    pub id: String,
    pub context_id: String,
    pub target_id: String,
    pub caller_id: String,
    pub parameter: String,
    pub argument: String,
    pub location: Location,
    pub value_kinds: Vec<String>,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEvent {
    pub id: String,
    pub context_id: String,
    pub procedure_id: String,
    pub kind: String,
    pub location: Location,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_context_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub movement: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callback_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageLink {
    pub id: String,
    pub send_id: String,
    pub receive_id: String,
    pub source_context: String,
    pub target_context: String,
    pub channel_id: String,
    pub movement: String,
    pub evidence: String,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionGap {
    pub id: String,
    pub code: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub procedure_id: Option<String>,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionSnapshot {
    pub contexts: Vec<ExecutionContext>,
    pub procedures: Vec<ExecutionProcedure>,
    pub reachable: Vec<Reachability>,
    pub bindings: Vec<ExecutionBinding>,
    pub events: Vec<RuntimeEvent>,
    pub messages: Vec<MessageLink>,
    pub gaps: Vec<ExecutionGap>,
    pub complete: bool,
    pub converged: bool,
    pub passes: u32,
}
