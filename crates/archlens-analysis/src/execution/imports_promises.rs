use archlens_core::model::Location;
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::bindings::BindingState;
use super::entries;
use super::gaps;
use super::index::CompilerIndex;
use super::invocation::{CallSite, Invocation};
use super::keys::exec_key;
use super::pass_state::PassState;
use super::reach::ReachSpec;
use super::round::Round;
use super::syntax::{is_global_symbol, primary_declaration_of};
use super::values::{ValueLinks, ValueState};

pub(super) fn handle_call(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    values: &mut ValueState,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
) -> Option<IndexSet<String>> {
    let CallSite {
        expression,
        expression_kind,
        ..
    } = *call;
    if expression_kind == SyntaxKind::ImportKeyword {
        return Some(dynamic_import(state, round, index, values, session, call));
    }
    if expression_kind == SyntaxKind::PropertyAccessExpression
        && let Some(base) = session.ast().node_expression(expression)
        && is_global_symbol(session, base, "Promise")
        && let Some(result) = static_promise(index, values, round, session, call)
    {
        return Some(result);
    }
    reaction_promise(state, round, index, values, bindings, session, call)
}

fn dynamic_import(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    values: &mut ValueState,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
) -> IndexSet<String> {
    let node = call.node;
    let specifier = call.call_arguments.first().copied();
    let invocation = call.invocation;
    let target_file = specifier.and_then(|specifier| index.module_target_path(session, specifier));
    let Some(target_file) = target_file else {
        let ast_key = index.ast_key(session, node);
        let (gap, gap_round) = gaps::execution_gap(
            session,
            "dynamic-import",
            "Import target is dynamic, unresolved, or not captured.",
            &ast_key,
            Some(node),
            Some(invocation),
            round.number(),
        );
        state.record_gap(gap, gap_round);
        return create_promise_value(
            index,
            values,
            round,
            session,
            &IndexSet::new(),
            invocation,
            node,
        );
    };
    let target = format!("{target_file}#file");
    state.reach(
        ReachSpec {
            known_procedure: index.procedure(&target).is_some(),
            context: &invocation.context,
            procedure: &target,
            via: "module-load",
            location: Location::from(&session.node_span(node)),
            from: Some(&invocation.procedure),
            trigger: "literal dynamic import · same context",
            policy: false,
        },
        round,
    );
    let namespace_id = exec_key(&["namespace", &invocation.context, &target_file]);
    values.ensure_value(
        namespace_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        round,
    );
    if let Some(file_id) = index.source_file(&target_file)
        && let Some(module_symbol) = session.symbols().module_symbol(file_id)
    {
        for exported in session.symbols().exports_of_module(module_symbol) {
            let export_name = session.read().symbol_info(exported).name;
            let Some(symbol) = session.symbols().resolve_alias(exported) else {
                continue;
            };
            let declaration = primary_declaration_of(session, symbol);
            if let Some(procedure) = index.proc_for_declaration(session, declaration) {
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
                values.field(
                    &namespace_id,
                    &export_name,
                    &ValueState::one(function_id),
                    round,
                );
            }
            let symbol_key = index.symbol_key(session, symbol);
            let environment_key = format!("{}|{symbol_key}", invocation.context);
            let found = values.environment(&environment_key);
            values.field(&namespace_id, &export_name, &found, round);
        }
    }
    create_promise_value(
        index,
        values,
        round,
        session,
        &ValueState::one(namespace_id),
        invocation,
        node,
    )
}

fn static_promise(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
) -> Option<IndexSet<String>> {
    let node = call.node;
    let method = call.method;
    let args = call.args;
    let invocation = call.invocation;
    if matches!(method, Some("resolve" | "reject")) {
        let input = args.first().cloned().unwrap_or_default();
        return Some(create_promise_value(
            index, values, round, session, &input, invocation, node,
        ));
    }
    if method != Some("all") {
        return None;
    }
    let ast_key = index.ast_key(session, node);
    let array_id = exec_key(&["promise-array", &invocation.context, &ast_key]);
    values.ensure_value(
        array_id.clone(),
        "object",
        None,
        ValueLinks::default(),
        round,
    );
    let mut copied = Vec::new();
    if let Some(array_values) = args.first() {
        for id in array_values {
            for (field, field_values) in values.value_fields(id) {
                copied.push((field, values.resolved_values(&field_values, 0)));
            }
        }
    }
    for (field, incoming) in copied {
        values.field(&array_id, &field, &incoming, round);
    }
    Some(create_promise_value(
        index,
        values,
        round,
        session,
        &ValueState::one(array_id),
        invocation,
        node,
    ))
}

fn reaction_promise(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    values: &mut ValueState,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
) -> Option<IndexSet<String>> {
    let node = call.node;
    let method = call.method;
    let args = call.args;
    let receiver = call.receiver;
    let invocation = call.invocation;
    let method = method.filter(|method| matches!(*method, "then" | "catch" | "finally"))?;
    let known_promises: IndexSet<String> = receiver
        .iter()
        .filter(|id| values.value_kind(id).as_deref() == Some("promise"))
        .cloned()
        .collect();
    if known_promises.is_empty() {
        return None;
    }
    let resolved = values.resolved_values(&known_promises, 0);
    let mut merged = IndexSet::new();
    let empty = IndexSet::new();
    let callbacks: Vec<String> = args
        .first()
        .into_iter()
        .flatten()
        .filter_map(|id| values.value_procedure(id))
        .collect();
    for callback in callbacks {
        let passed = if method == "finally" {
            Vec::new()
        } else {
            vec![resolved.clone()]
        };
        entries::invoke(
            state,
            round,
            index,
            values,
            bindings,
            session,
            entries::InvokeRequest {
                target: &callback,
                args: &passed,
                invocation,
                node,
                via: "callback",
                this_arg: &empty,
                trigger: "Promise reaction · same context",
                policy: false,
            },
        );
        let return_key = exec_key(&[&invocation.context, &callback]);
        merged.extend(values.returns(&return_key));
    }
    if method == "finally" {
        merged.extend(resolved);
    }
    if method == "then" {
        let rejection_callbacks: Vec<String> = args
            .get(1)
            .into_iter()
            .flatten()
            .filter_map(|id| values.value_procedure(id))
            .collect();
        for callback in rejection_callbacks {
            entries::invoke(
                state,
                round,
                index,
                values,
                bindings,
                session,
                entries::InvokeRequest {
                    target: &callback,
                    args: &[],
                    invocation,
                    node,
                    via: "callback",
                    this_arg: &empty,
                    trigger: "Promise rejection reaction · same context",
                    policy: false,
                },
            );
        }
    }
    Some(create_promise_value(
        index, values, round, session, &merged, invocation, node,
    ))
}

pub(super) fn create_promise_value(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    input: &IndexSet<String>,
    invocation: &Invocation,
    node: NodeId,
) -> IndexSet<String> {
    let ast_key = index.ast_key(session, node);
    let promise_id = exec_key(&["promise", &invocation.context, &ast_key]);
    values.ensure_value(
        promise_id.clone(),
        "promise",
        None,
        ValueLinks::default(),
        round,
    );
    let resolved = values.resolved_values(input, 0);
    values.field(&promise_id, "value", &resolved, round);
    ValueState::one(promise_id)
}
