use archlens_core::model::{ExecutionBinding, Location};
use archlens_core::projection::id_of;
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::super::bindings::BindingState;
use super::super::index::CompilerIndex;
use super::super::invocation::{CallSite, Invocation};
use super::super::keys::exec_key_idx;
use super::super::round::Round;
use super::super::syntax::{normalize_ws_truncated, property_name_text};
use super::super::values::ValueState;

pub(in crate::execution) fn bind_pattern(
    compiler_index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    name: NodeId,
    incoming: &IndexSet<String>,
    invocation: &Invocation,
) {
    let kind = session.read().node_kind(name);
    if kind == SyntaxKind::Identifier {
        let key = compiler_index.env_key(session, name, &invocation.context);
        values.add_environment(key, incoming, round);
        return;
    }
    if !matches!(
        kind,
        SyntaxKind::ObjectBindingPattern | SyntaxKind::ArrayBindingPattern
    ) {
        return;
    }
    for (index, element) in session.ast().node_children(name).into_iter().enumerate() {
        if let Some((property, element_name, _)) = session.ast().node_binding_element_parts(element)
            && let Some(element_name) = element_name
        {
            let property_name = property
                .and_then(|node| property_name_text(session, node))
                .or_else(|| {
                    (kind == SyntaxKind::ObjectBindingPattern
                        && session.read().node_kind(element_name) == SyntaxKind::Identifier)
                        .then(|| session.read().node_literal_text(element_name))
                        .flatten()
                })
                .unwrap_or_else(|| index.to_string());
            let extracted = values.property(incoming, &property_name);
            bind_pattern(
                compiler_index,
                values,
                round,
                session,
                element_name,
                &extracted,
                invocation,
            );
        }
    }
}

pub(in crate::execution) fn record_bindings(
    index: &mut CompilerIndex,
    values: &ValueState,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
    targets: &[String],
) {
    let node = call.node;
    let args = call.args;
    let invocation = call.invocation;
    let call_arguments = call.call_arguments;
    let ast_key = index.ast_key(session, node);
    let node_location = Location::from(&session.node_span(node));

    for target in targets {
        let Some((procedure_node, is_function, symbol_id)) = index
            .procedure(target)
            .map(|p| (p.node, p.is_fn, p.fact.symbol_id.clone()))
        else {
            continue;
        };
        if !is_function {
            continue;
        }
        let symbol_id = symbol_id.or_else(|| {
            index
                .declaration_at(session, procedure_node)
                .cloned()
                .map(|declaration| id_of(&declaration))
        });
        let Some(symbol_id) = symbol_id else {
            continue;
        };
        let parameters = session.ast().node_parameters(procedure_node);
        for (index, parameter) in parameters.into_iter().enumerate() {
            let id = exec_key_idx(
                &[&invocation.context, target, &invocation.procedure, &ast_key],
                index,
            );
            let name_node = session.ast().node_declaration_name(parameter);
            let parameter_name = name_node
                .map(|name| session.read().node_text(name))
                .unwrap_or_default();
            let (argument, location) = if let Some(&argument) = call_arguments.get(index) {
                (
                    normalize_ws_truncated(&session.read().node_text(argument), 1200),
                    Location::from(&session.node_span(argument)),
                )
            } else if let Some(initializer) = session.ast().node_variable_initializer(parameter) {
                (
                    format!(
                        "omitted → default {}",
                        normalize_ws_truncated(&session.read().node_text(initializer), 1200)
                    ),
                    node_location.clone(),
                )
            } else {
                ("omitted".to_string(), node_location.clone())
            };
            let mut value_kinds = IndexSet::new();
            if let Some(argument_values) = args.get(index) {
                for value_id in argument_values {
                    value_kinds.insert(
                        values
                            .value_kind(value_id)
                            .unwrap_or_else(|| "unknown".to_string()),
                    );
                }
            }
            bindings.insert(ExecutionBinding {
                id,
                context_id: invocation.context.clone(),
                target_id: symbol_id.clone(),
                caller_id: invocation.procedure.clone(),
                parameter: parameter_name,
                argument,
                location,
                value_kinds: value_kinds.into_iter().collect(),
            });
        }
    }
}
