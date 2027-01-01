use std::collections::HashMap;

use archlens_core::model::FlowSnapshot;

use super::super::entities::make_entity;
use crate::extension_normaliser::{
    DecisionDomain, EntityFileIndex, EntityRef, ExtensionNormaliser, engine_location,
};

pub(super) struct RegistrationMaps {
    pub(super) functions: HashMap<String, EntityRef>,
    pub(super) inputs: HashMap<String, EntityRef>,
    pub(super) gates: HashMap<String, EntityRef>,
}

fn register_function_row(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    id: &str,
    row: &archlens_core::model::FlowFunction,
    maps: &mut RegistrationMaps,
) {
    let current = norm.register_entity(make_entity(
        "function",
        id,
        Some(&row.name),
        &row.location,
        None,
    ));
    maps.functions.insert(id.to_string(), current.clone());
    if let Some(declaration) = index.declaration_for(id, Some(&row.location)) {
        norm.contains(
            &declaration.id,
            &current.id,
            &engine_location(&row.location),
            "compiler",
        );
    } else {
        if let Some(module) = index.module_for_file(&row.location.file) {
            norm.contains(
                &module.id,
                &current.id,
                &engine_location(&row.location),
                "syntax",
            );
        }
        norm.add_limit(
            "Decision function has no matching canonical declaration.".to_string(),
            &[
                "extension:archlens.decision.function".to_string(),
                "relation:extension-link".to_string(),
            ],
            Some(&engine_location(&row.location)),
            std::slice::from_ref(&current.id),
            std::slice::from_ref(&row.location.file),
        );
    }
    for input in &row.inputs {
        let input_id = format!("{id}:input:{}", input.key);
        let item = norm.register_entity(make_entity(
            "input",
            &input_id,
            Some(&input.name),
            &input.location,
            None,
        ));
        maps.inputs.insert(input_id, item.clone());
        maps.inputs
            .insert(format!("{id}:{}", input.key), item.clone());
        norm.contains(
            &current.id,
            &item.id,
            &engine_location(&input.location),
            "syntax",
        );
    }
    for gate in &row.gates {
        let gate_model_id = format!("{id}:gate:{}", gate.id);
        let item = norm.register_entity(make_entity(
            "gate",
            &gate_model_id,
            Some(&gate.kind),
            &gate.location,
            None,
        ));
        maps.gates.insert(format!("{id}:{}", gate.id), item.clone());
        norm.contains(
            &current.id,
            &item.id,
            &engine_location(&gate.location),
            "syntax",
        );
    }
}

pub(super) fn register_function_rows(
    norm: &mut ExtensionNormaliser<DecisionDomain>,
    index: &EntityFileIndex<'_, DecisionDomain>,
    snapshot: &FlowSnapshot,
) -> RegistrationMaps {
    let mut maps = RegistrationMaps {
        functions: HashMap::new(),
        inputs: HashMap::new(),
        gates: HashMap::new(),
    };
    for (id, row) in &snapshot.functions {
        register_function_row(norm, index, id, row, &mut maps);
    }
    maps
}
