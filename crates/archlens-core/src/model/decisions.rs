//! @feature decision-and-execution-analysis

use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineRelation};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use super::Location;
use crate::js::deserialize_present;

// ---- Decision snapshot model (mirrors src/decision/model.ts) ----

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionExpression {
    pub text: String,
    pub refs: Vec<String>,
    pub location: Location,
    pub kind: String,
    /// A literal `null` is `Some(Value::Null)`.
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none"
    )]
    pub value: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optional_access: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub op: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operands: Option<Vec<DecisionExpression>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<IndexMap<String, DecisionExpression>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionInput {
    pub origin: String,
    pub key: String,
    pub name: String,
    pub position: u32,
    pub path: Vec<String>,
    #[serde(rename = "type")]
    pub type_text: String,
    pub optional: bool,
    pub rest: bool,
    pub location: Location,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<DecisionExpression>,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardRef {
    pub id: String,
    pub arm: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionGate {
    pub id: String,
    pub kind: String,
    pub purpose: String,
    pub condition: DecisionExpression,
    pub location: Location,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statement: Option<Location>,
    pub parents: Vec<GuardRef>,
    pub region: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lexical_region_id: Option<String>,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationCallback {
    pub text: String,
    pub location: Location,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionOperation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub written_symbol_id: Option<String>,
    pub kind: String,
    pub label: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_text: Option<String>,
    pub location: Location,
    pub guards: Vec<GuardRef>,
    pub region: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lexical_region_id: Option<String>,
    pub refs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub callbacks: Vec<OperationCallback>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    pub id: String,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowFunction {
    pub id: String,
    pub name: String,
    pub location: Location,
    pub inputs: Vec<DecisionInput>,
    pub gates: Vec<DecisionGate>,
    pub operations: Vec<DecisionOperation>,
    pub limits: Vec<String>,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallBinding {
    pub id: String,
    pub owner_id: String,
    pub target_id: String,
    pub location: Location,
    pub text: String,
    pub args: Vec<DecisionExpression>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spread_from: Option<u32>,
    pub deferred: bool,
}

// @topic decision-gate-extraction
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowSnapshot {
    pub functions: IndexMap<String, FlowFunction>,
    pub calls: Vec<CallBinding>,
}

#[derive(Clone, Debug, Default)]
pub struct ExtensionNormalised {
    pub families: Vec<String>,
    pub entities: Vec<EngineEntity>,
    pub relations: Vec<EngineRelation>,
    pub limits: Vec<EngineLimit>,
}
