mod callback;

use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::effects::{Effects, EvalFn};
use super::entries;
use super::event_kind::EventKind;
use super::imports_promises;
use super::index::CompilerIndex;
use super::invocation::{CallSite, Invocation};
use super::keys::exec_key;
use super::ports;
use super::syntax::{is_global_symbol, member_name};
use super::values::{ValueLinks, ValueState};
use super::worker_calls;

pub(super) fn evaluate_call(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    node: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let Some(raw_expression) = session.ast().node_expression(node) else {
        return IndexSet::new();
    };
    let expression = super::syntax::unwrap_expr(session, raw_expression);
    let expression_kind = session.read().node_kind(expression);
    let call_arguments = session.ast().node_call_arguments(node);
    let args = evaluate_arguments(
        effects,
        session,
        &call_arguments,
        invocation,
        depth,
        evaluate,
    );
    let method = member_name(session, expression);
    let receiver = evaluate_receiver(
        effects,
        session,
        expression,
        expression_kind,
        invocation,
        depth,
        evaluate,
    );
    let call = CallSite {
        node,
        expression,
        expression_kind,
        method: method.as_deref(),
        call_arguments: &call_arguments,
        args: &args,
        receiver: &receiver,
        invocation,
        depth,
    };
    if let Some(result) = imports_promises::handle_call(
        effects.controller,
        effects.round,
        effects.index,
        effects.values,
        effects.bindings,
        session,
        &call,
    ) {
        return result;
    }
    if let Some(result) = worker_calls::handle_call(effects, session, &call, evaluate) {
        return result;
    }
    if let Some(dispatch) =
        callback::callback_dispatch(effects.controller, effects.values, session, &call)
    {
        if dispatch.callbacks.is_empty() {
            let ast_key = effects.index.ast_key(session, dispatch.node);
            let (gap, gap_round) = super::gaps::execution_gap(
                session,
                "callback-unresolved",
                &format!(
                    "Callback target could not be resolved for {}",
                    dispatch.trigger
                ),
                &ast_key,
                Some(dispatch.node),
                Some(dispatch.invocation),
                effects.round.number(),
            );
            effects.controller.record_gap(gap, gap_round);
            return IndexSet::new();
        }
        let empty = IndexSet::new();
        for callback in dispatch.callbacks {
            entries::invoke(
                effects.controller,
                effects.round,
                effects.index,
                effects.values,
                effects.bindings,
                session,
                entries::InvokeRequest {
                    target: &callback,
                    args: &[],
                    invocation: dispatch.invocation,
                    node: dispatch.node,
                    via: "callback",
                    this_arg: &empty,
                    trigger: &dispatch.trigger,
                    policy: dispatch.policy,
                },
            );
            let owner_start = effects
                .index
                .procedure(&dispatch.invocation.procedure)
                .map(|procedure| session.node_span(procedure.node).start)
                .unwrap_or(0);
            effects.events.insert(
                session,
                dispatch.invocation,
                owner_start,
                dispatch.node,
                EventKind::Schedule(
                    callback,
                    if dispatch.policy {
                        format!("Configured callback contract: {}", dispatch.trigger)
                    } else {
                        dispatch.trigger.clone()
                    },
                ),
                effects.round,
            );
        }
        return IndexSet::new();
    }
    evaluate_local_call(effects, session, &call, evaluate)
}

fn evaluate_arguments(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    call_arguments: &[NodeId],
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> Vec<IndexSet<String>> {
    call_arguments
        .iter()
        .map(|&argument| evaluate(effects, session, Some(argument), invocation, depth + 1))
        .collect()
}

fn evaluate_receiver(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    expression_kind: SyntaxKind,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    if matches!(
        expression_kind,
        SyntaxKind::PropertyAccessExpression | SyntaxKind::ElementAccessExpression
    ) {
        let base_node = session.ast().node_expression(expression);
        return base_node
            .map(|base| evaluate(effects, session, Some(base), invocation, depth + 1))
            .unwrap_or_default();
    }
    if is_global_symbol(session, expression, "postMessage")
        || is_global_symbol(session, expression, "addEventListener")
    {
        return ports::local_worker_port(
            effects.controller,
            effects.messages,
            effects.values,
            effects.round,
            invocation,
        );
    }
    IndexSet::new()
}

fn evaluate_local_call(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let CallSite {
        node,
        expression,
        method,
        args,
        receiver,
        invocation,
        depth,
        ..
    } = *call;
    let target_values = evaluate(effects, session, Some(expression), invocation, depth + 1);
    let mut target_set: IndexSet<String> = targets_of_call(effects.index, session, node)
        .into_iter()
        .collect();
    for value in &target_values {
        if let Some(procedure) = effects.values.value_procedure(value) {
            target_set.insert(procedure);
        }
    }
    let targets: Vec<String> = target_set.into_iter().collect();
    for target in &targets {
        entries::invoke(
            effects.controller,
            effects.round,
            effects.index,
            effects.values,
            effects.bindings,
            session,
            entries::InvokeRequest {
                target,
                args,
                invocation,
                node,
                via: "call",
                this_arg: receiver,
                trigger: "local call",
                policy: false,
            },
        );
    }
    entries::record_bindings(
        effects.index,
        effects.values,
        effects.bindings,
        session,
        call,
        &targets,
    );
    if targets.is_empty()
        && args.iter().any(|values| {
            values
                .iter()
                .any(|id| effects.values.value_kind(id).as_deref() == Some("function"))
        })
    {
        let ast_key = effects.index.ast_key(session, node);
        let (gap, gap_round) = super::gaps::execution_gap(
            session,
            "callback-contract-unknown",
            "Function passed to an unresolved API. Its body is not assigned execution context without a source call or configured callback contract.",
            &ast_key,
            Some(node),
            Some(invocation),
            effects.round.number(),
        );
        effects.controller.record_gap(gap, gap_round);
    }
    if method == Some("transferControlToOffscreen") {
        let ast_key = effects.index.ast_key(session, node);
        let id = exec_key(&["offscreen", &invocation.context, &ast_key]);
        effects.values.ensure_value(
            id.clone(),
            "offscreen",
            None,
            ValueLinks::default(),
            effects.round,
        );
        return ValueState::one(id);
    }
    let mut result = IndexSet::new();
    for target in &targets {
        result.extend(
            effects
                .values
                .returns(&exec_key(&[&invocation.context, target])),
        );
    }
    let async_target = targets.iter().any(|target| {
        effects.index.procedure(target).is_some_and(|procedure| {
            procedure.is_fn
                && session
                    .read()
                    .node_has_modifier(procedure.node, SyntaxKind::AsyncKeyword)
        })
    });
    if async_target {
        imports_promises::create_promise_value(
            effects.index,
            effects.values,
            effects.round,
            session,
            &result,
            invocation,
            node,
        )
    } else {
        result
    }
}

pub(super) fn targets_of_call(
    index: &mut CompilerIndex,
    session: &mut TsSession<'_>,
    node: NodeId,
) -> Vec<String> {
    let kind = if session.read().node_kind(node) == SyntaxKind::NewExpression {
        "construct"
    } else {
        "call"
    };
    if index
        .symbol_site(session, node, kind)
        .is_some_and(|site| site.target.is_none() && site.reason.is_some())
    {
        return Vec::new();
    }
    let signature = session.symbols().resolved_signature(node);
    let declaration =
        signature.and_then(|signature| session.symbols().signature_declaration(signature));
    let callee = session.ast().node_expression(node);
    index
        .proc_for_declaration(session, declaration)
        .or_else(|| {
            let local = callee
                .and_then(|expression| super::syntax::local_declaration_of(session, expression));
            index.proc_for_declaration(session, local)
        })
        .into_iter()
        .collect()
}
