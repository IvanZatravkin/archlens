use archlens_core::model::Location;
use archlens_types::ts_types::EngineEntity;
use serde_json::json;

use crate::extension_normaliser::{DecisionDomain, ExtensionNormaliser, PROVIDER, engine_location};

pub(super) fn make_entity(
    kind: &str,
    model_id: &str,
    name: Option<&str>,
    location: &Location,
    text: Option<&str>,
) -> EngineEntity {
    EngineEntity {
        exported: None,
        id: ExtensionNormaliser::<DecisionDomain>::extension_id(kind, model_id),
        kind: "extension".to_string(),
        subkind: Some(format!("archlens.decision.{kind}")),
        provider: PROVIDER.to_string(),
        name: name.map(ToString::to_string),
        qualified_name: None,
        location: engine_location(location),
        certainty: "syntax".to_string(),
        text: text.map(ToString::to_string),
        attrs: Some(json!({ "modelId": model_id })),
    }
}
