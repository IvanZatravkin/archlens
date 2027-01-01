use std::collections::HashMap;

use archlens_core::model::{ExtensionNormalised, FlowSnapshot};
use archlens_types::ts_types::{EngineEntity, EngineRelation};
use serde_json::{Map as JsonMap, Value as JsonValue};

use super::entities::make_entity;
use super::relations::{self, LinkSpec};
use crate::extension_normaliser::{
    DecisionDomain, EntityFileIndex, EntityRef, ExtensionNormaliser, engine_location,
};

mod register;

use register::{RegistrationMaps, register_function_rows};

// @topic decision-gate-extraction
pub struct DecisionNormalisedOutput {
    pub snapshot: FlowSnapshot,
    pub normalised: ExtensionNormalised,
    pub limit_scopes: Vec<Option<String>>,
}

const EXTENSION_KINDS: [&str; 5] = ["function", "input", "gate", "operation", "call"];

fn link_gate_inputs(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    id: &str,
    gate: &archlens_core::model::DecisionGate,
    inputs: &HashMap<String, EntityRef>,
    item: &EntityRef,
) {
    for ref_key in &gate.condition.refs {
        if let Some(target) = inputs.get(&format!("{id}:{ref_key}")) {
            relations::link(
                norm,
                index,
                LinkSpec {
                    from: item,
                    to: Some(target),
                    role: "decision-input",
                    location: &gate.location,
                    certainty: "syntax",
                    extra_attrs: None,
                    missing_target_id: None,
                },
            );
        } else {
            norm.add_limit(
                "Decision guard input is not registered.".to_string(),
                &[
                    "extension:archlens.decision.gate".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&engine_location(&gate.location)),
                std::slice::from_ref(&item.id),
                std::slice::from_ref(&gate.location.file),
            );
        }
    }
}

fn link_operation_inputs(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    id: &str,
    operation: &archlens_core::model::DecisionOperation,
    inputs: &HashMap<String, EntityRef>,
    item: &EntityRef,
) {
    for ref_key in &operation.refs {
        if let Some(target) = inputs.get(&format!("{id}:{ref_key}")) {
            relations::link(
                norm,
                index,
                LinkSpec {
                    from: item,
                    to: Some(target),
                    role: "decision-input",
                    location: &operation.location,
                    certainty: "syntax",
                    extra_attrs: None,
                    missing_target_id: None,
                },
            );
        } else {
            norm.add_limit(
                "Decision operation input is not registered.".to_string(),
                &[
                    "extension:archlens.decision.operation".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&engine_location(&operation.location)),
                std::slice::from_ref(&item.id),
                std::slice::from_ref(&operation.location.file),
            );
        }
    }
}

fn link_operation_guards(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    id: &str,
    operation: &archlens_core::model::DecisionOperation,
    gates: &HashMap<String, EntityRef>,
    item: &EntityRef,
) {
    for guard in &operation.guards {
        if let Some(target) = gates.get(&format!("{id}:{}", guard.id)) {
            let mut extra = JsonMap::new();
            extra.insert("arm".to_string(), JsonValue::String(guard.arm.clone()));
            if let Some(origin) = &guard.origin {
                extra.insert("origin".to_string(), JsonValue::String(origin.clone()));
            }
            relations::link(
                norm,
                index,
                LinkSpec {
                    from: item,
                    to: Some(target),
                    role: "decision-guard",
                    location: &operation.location,
                    certainty: "syntax",
                    extra_attrs: Some(extra),
                    missing_target_id: None,
                },
            );
        } else {
            norm.add_limit(
                "Decision operation guard is not registered.".to_string(),
                &[
                    "extension:archlens.decision.operation".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&engine_location(&operation.location)),
                std::slice::from_ref(&item.id),
                std::slice::from_ref(&operation.location.file),
            );
        }
    }
}

fn link_operation_targets(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    operation: &archlens_core::model::DecisionOperation,
    functions: &HashMap<String, EntityRef>,
    item: &EntityRef,
) {
    if let Some(written_symbol_id) = operation.written_symbol_id.as_deref() {
        let target = index
            .declaration_for(written_symbol_id, None)
            .map(EntityRef::from_entity);
        relations::link(
            norm,
            index,
            LinkSpec {
                from: item,
                to: target.as_ref(),
                role: "decision-write-target",
                location: &operation.location,
                certainty: "compiler",
                extra_attrs: None,
                missing_target_id: Some(written_symbol_id),
            },
        );
    }
    if let Some(target_id) = operation.target_id.as_deref() {
        relations::link(
            norm,
            index,
            LinkSpec {
                from: item,
                to: functions.get(target_id),
                role: "decision-call-target",
                location: &operation.location,
                certainty: "compiler",
                extra_attrs: None,
                missing_target_id: Some(target_id),
            },
        );
    }
}

fn register_operation(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    id: &str,
    operation: &archlens_core::model::DecisionOperation,
    current: &EntityRef,
    maps: &RegistrationMaps,
) {
    let operation_model_id = format!("{id}:operation:{}", operation.id);
    let item = norm.register_entity(make_entity(
        "operation",
        &operation_model_id,
        Some(&operation.label),
        &operation.location,
        Some(&operation.text),
    ));
    norm.contains(
        &current.id,
        &item.id,
        &engine_location(&operation.location),
        "syntax",
    );
    link_operation_inputs(norm, index, id, operation, &maps.inputs, &item);
    link_operation_guards(norm, index, id, operation, &maps.gates, &item);
    link_operation_targets(norm, index, operation, &maps.functions, &item);
}

fn link_function_row(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    id: &str,
    row: &archlens_core::model::FlowFunction,
    maps: &RegistrationMaps,
) {
    let current = &maps.functions[id];
    for gate in &row.gates {
        let item = &maps.gates[&format!("{id}:{}", gate.id)];
        link_gate_inputs(norm, index, id, gate, &maps.inputs, item);
    }
    for operation in &row.operations {
        register_operation(norm, index, id, operation, current, maps);
    }
}

fn link_function_rows(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    snapshot: &FlowSnapshot,
    maps: &RegistrationMaps,
) {
    for (id, row) in &snapshot.functions {
        link_function_row(norm, index, id, row, maps);
    }
}

fn register_calls(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    snapshot: &FlowSnapshot,
    functions: &HashMap<String, EntityRef>,
) {
    for call in &snapshot.calls {
        let item = norm.register_entity(make_entity(
            "call",
            &call.id,
            Some(&call.text),
            &call.location,
            Some(&call.text),
        ));
        let owner_id = functions
            .get(&call.owner_id)
            .map(|entity| entity.id.clone())
            .or_else(|| {
                index
                    .declaration_for(&call.owner_id, None)
                    .map(|entity| entity.id.clone())
            })
            .or_else(|| {
                index
                    .module_for_file(&call.location.file)
                    .map(|entity| entity.id.clone())
            });
        if let Some(owner_id) = owner_id {
            norm.contains(
                &owner_id,
                &item.id,
                &engine_location(&call.location),
                "syntax",
            );
        } else {
            norm.add_limit(
                "Decision call has no canonical function or module owner.".to_string(),
                &[
                    "extension:archlens.decision.call".to_string(),
                    "relation:extension-link".to_string(),
                ],
                Some(&engine_location(&call.location)),
                std::slice::from_ref(&item.id),
                std::slice::from_ref(&call.location.file),
            );
        }
        relations::link(
            norm,
            index,
            LinkSpec {
                from: &item,
                to: functions.get(&call.target_id),
                role: "decision-call-target",
                location: &call.location,
                certainty: "compiler",
                extra_attrs: None,
                missing_target_id: Some(&call.target_id),
            },
        );
    }
}

// @topic decision-gate-extraction
pub fn normalise_decision(
    snapshot: &FlowSnapshot,
    base_entities: &[EngineEntity],
    base_relations: &[EngineRelation],
) -> DecisionNormalisedOutput {
    let mut families = Vec::with_capacity(EXTENSION_KINDS.len() + 2);
    families.push("extension".to_string());
    for kind in EXTENSION_KINDS {
        families.push(format!("extension:archlens.decision.{kind}"));
    }
    families.push("relation:extension-link".to_string());

    let index = EntityFileIndex::<DecisionDomain>::new(base_entities, base_relations);
    let mut norm = ExtensionNormaliser::<DecisionDomain>::new();
    let maps = register_function_rows(&mut norm, &index, snapshot);
    link_function_rows(&mut norm, &index, snapshot, &maps);
    register_calls(&mut norm, &index, snapshot, &maps.functions);

    let parts = norm.finish();
    DecisionNormalisedOutput {
        snapshot: snapshot.clone(),
        normalised: ExtensionNormalised {
            families,
            entities: parts.entities,
            relations: parts.relations,
            limits: parts.limits,
        },
        limit_scopes: parts.limit_scopes,
    }
}
