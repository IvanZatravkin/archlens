use archlens_types::ts_types::{EngineLocation, EngineRelation};
use serde_json::{Map, Value as JsonValue};

use crate::extension_normaliser::{ExecutionDomain, ExtensionNormaliser, PROVIDER};

pub(super) fn link(
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
    from_id: &str,
    from_subkind: &str,
    to_id: Option<&str>,
    role: &str,
    loc: &EngineLocation,
    certainty: &str,
) {
    let Some(target) = to_id else {
        let fams = vec![
            format!("extension:{from_subkind}"),
            "relation:extension-link".to_string(),
        ];
        normaliser.add_limit(
            format!("Execution {role} target is not registered for this captured snapshot."),
            &fams,
            Some(loc),
            &[from_id.to_string()],
            std::slice::from_ref(&loc.file),
        );
        return;
    };
    let mut attrs = Map::new();
    attrs.insert("role".to_string(), JsonValue::String(role.to_string()));
    normaliser.push_relation(EngineRelation {
        to_text: None,
        external: None,
        site: None,
        kind: "extension-link".to_string(),
        from: from_id.to_string(),
        to: Some(target.to_string()),
        provider: PROVIDER.to_string(),
        location: loc.clone(),
        certainty: certainty.to_string(),
        resolved: true,
        attrs: Some(JsonValue::Object(attrs)),
    });
}
