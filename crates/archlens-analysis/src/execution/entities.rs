use archlens_core::model::{ExecutionSnapshot, ExtensionNormalised};
use archlens_types::ts_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value as JsonValue};

use crate::extension_normaliser::{ExecutionDomain, ExtensionNormaliser, PROVIDER};

pub(super) const EXTENSION_KINDS: &[&str] = &[
    "context",
    "procedure",
    "reach",
    "binding",
    "event",
    "endpoint",
    "message",
    "gap",
];
pub(super) const MISSING_EVIDENCE_GAP_CODES: &[&str] = &[
    "analysis-limit",
    "context-limit",
    "entry-required",
    "missing-entry",
    "missing-entry-symbol",
    "worker-entry-unresolved",
    "message-endpoint-unresolved",
    "receiver-unresolved",
    "callback-contract-unknown",
    "noncloneable-payload",
    "invalid-transfer",
];

// @topic points-to-execution
pub struct ExecutionNormalisedOutput {
    pub snapshot: ExecutionSnapshot,
    pub normalised: ExtensionNormalised,
    pub limit_scopes: Vec<Option<String>>,
}

pub(super) fn execution_families() -> Vec<String> {
    let mut out = Vec::with_capacity(EXTENSION_KINDS.len() + 2);
    out.push("extension".to_string());
    for kind in EXTENSION_KINDS {
        out.push(format!("extension:archlens.execution.{kind}"));
    }
    out.push("relation:extension-link".to_string());
    out
}

pub(super) fn make_entity(
    kind: &str,
    model_id: &str,
    name: Option<String>,
    location: EngineLocation,
    certainty: &str,
    mut attrs: Map<String, JsonValue>,
    text: Option<String>,
) -> EngineEntity {
    attrs.insert(
        "modelId".to_string(),
        JsonValue::String(model_id.to_string()),
    );
    EngineEntity {
        exported: None,
        id: ExtensionNormaliser::<ExecutionDomain>::extension_id(kind, model_id),
        kind: "extension".to_string(),
        subkind: Some(format!("archlens.execution.{kind}")),
        provider: PROVIDER.to_string(),
        name,
        qualified_name: None,
        location,
        certainty: certainty.to_string(),
        text,
        attrs: Some(JsonValue::Object(attrs)),
    }
}
