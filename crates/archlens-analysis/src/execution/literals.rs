use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::effects::{Effects, EvalFn};
use super::index::CompilerIndex;
use super::invocation::Invocation;
use super::keys::exec_key;
use super::round::Round;
use super::syntax::{is_expression_kind, is_global_symbol, is_node_worker_api, property_name_text};
use super::values::{ValueLinks, ValueState};

pub(super) fn evaluate_object(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let ast_key = effects.index.ast_key(session, expression);
    let object_id = exec_key(&["object", &invocation.context, &ast_key]);
    effects.values.ensure_value(
        object_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        effects.round,
    );
    for property in session.ast().node_object_literal_properties(expression) {
        match session.read().node_kind(property) {
            SyntaxKind::PropertyAssignment => {
                evaluate_property_assignment(
                    effects, session, property, &object_id, invocation, depth, evaluate,
                );
            }
            SyntaxKind::ShorthandPropertyAssignment => {
                evaluate_shorthand_property(
                    effects, session, property, &object_id, invocation, depth, evaluate,
                );
            }
            SyntaxKind::MethodDeclaration => {
                evaluate_method(
                    effects.index,
                    effects.values,
                    effects.round,
                    session,
                    property,
                    &object_id,
                );
            }
            SyntaxKind::SpreadAssignment => {
                evaluate_spread(
                    effects, session, property, &object_id, invocation, depth, evaluate,
                );
            }
            _ => {}
        }
    }
    ValueState::one(object_id)
}

fn evaluate_property_assignment(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    property: NodeId,
    object_id: &str,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) {
    let Some(name_node) = session.ast().node_declaration_name(property) else {
        return;
    };
    let Some(name) = property_name_text(session, name_node) else {
        return;
    };
    let initializer = session.ast().node_variable_initializer(property);
    let values = initializer
        .map(|initializer| evaluate(effects, session, Some(initializer), invocation, depth + 1))
        .unwrap_or_default();
    effects
        .values
        .field(object_id, &name, &values, effects.round);
}

fn evaluate_shorthand_property(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    property: NodeId,
    object_id: &str,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) {
    let Some(name_node) = session.ast().node_declaration_name(property) else {
        return;
    };
    if session.read().node_kind(name_node) != SyntaxKind::Identifier {
        return;
    }
    let Some(name) = session.read().node_literal_text(name_node) else {
        return;
    };
    let incoming = if is_node_worker_api(session, name_node, "parentPort")
        || is_node_worker_api(session, name_node, "workerData")
        || is_global_symbol(session, name_node, "self")
        || is_global_symbol(session, name_node, "globalThis")
    {
        evaluate(effects, session, Some(name_node), invocation, depth + 1)
    } else if let Some(raw_symbol) = session.symbols().shorthand_value_symbol(property) {
        let resolved_symbol = session
            .symbols()
            .resolve_alias(raw_symbol)
            .unwrap_or(raw_symbol);
        let raw_key = effects.index.symbol_key(session, raw_symbol);
        let mut values = effects
            .values
            .environment(&format!("{}|{raw_key}", invocation.context));
        if resolved_symbol != raw_symbol {
            let resolved_key = effects.index.symbol_key(session, resolved_symbol);
            values.extend(
                effects
                    .values
                    .environment(&format!("{}|{resolved_key}", invocation.context)),
            );
        }
        values.extend(super::values::function_values_of(
            effects.index,
            effects.values,
            effects.round,
            session,
            name_node,
        ));
        values
    } else {
        evaluate(effects, session, Some(name_node), invocation, depth + 1)
    };
    effects
        .values
        .field(object_id, &name, &incoming, effects.round);
}

fn evaluate_method(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    method: NodeId,
    object_id: &str,
) {
    let Some(procedure) = index.proc_for_declaration(session, Some(method)) else {
        return;
    };
    let Some(name_node) = session.ast().node_declaration_name(method) else {
        return;
    };
    let name = property_name_text(session, name_node)
        .unwrap_or_else(|| session.read().node_text(name_node));
    let function_id = format!("function:{procedure}");
    values.ensure_value(
        function_id.clone(),
        "function",
        None,
        ValueLinks {
            procedure: Some(procedure),
            ..ValueLinks::default()
        },
        round,
    );
    values.field(object_id, &name, &ValueState::one(function_id), round);
}

fn evaluate_spread(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    property: NodeId,
    object_id: &str,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) {
    let Some(expression) = session.ast().node_children(property).first().copied() else {
        return;
    };
    let values = evaluate(effects, session, Some(expression), invocation, depth + 1);
    let mut copied: Vec<(String, IndexSet<String>)> = Vec::new();
    for source in &values {
        for (name, fields) in effects.values.value_fields(source) {
            copied.push((name, fields));
        }
    }
    for (name, values) in copied {
        effects
            .values
            .field(object_id, &name, &values, effects.round);
    }
}

pub(super) fn evaluate_array(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let ast_key = effects.index.ast_key(session, expression);
    let array_id = exec_key(&["array", &invocation.context, &ast_key]);
    effects.values.ensure_value(
        array_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        effects.round,
    );
    for (index, element) in session
        .ast()
        .node_children(expression)
        .into_iter()
        .enumerate()
    {
        if !is_expression_kind(session.read().node_kind(element)) {
            continue;
        }
        let values = evaluate(effects, session, Some(element), invocation, depth + 1);
        effects
            .values
            .field(&array_id, &index.to_string(), &values, effects.round);
    }
    ValueState::one(array_id)
}
