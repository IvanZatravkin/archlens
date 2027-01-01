use archlens_tsrs::TsSession;
use archlens_types::SyntaxKind;
use indexmap::IndexSet;

use super::effects::{Effects, EvalFn};
use super::event_kind::EventKind;
use super::gaps;
use super::invocation::CallSite;
use super::ports;
use super::syntax::{
    is_expression_kind, is_global_symbol, normalize_ws_truncated, property_name_text, unwrap_expr,
};

pub(super) fn handle_call(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
    evaluate: EvalFn,
) -> Option<IndexSet<String>> {
    let CallSite {
        node,
        method,
        receiver,
        invocation,
        ..
    } = *call;
    let ports: IndexSet<String> = receiver
        .iter()
        .filter(|id| effects.values.value_endpoint(id).is_some())
        .cloned()
        .collect();
    if method == Some("postMessage") || is_global_symbol(session, call.expression, "postMessage") {
        handle_post_message(effects, session, call, evaluate, &ports);
        return Some(IndexSet::new());
    }
    if let Some(result) = handle_event_listener(effects, session, call, &ports) {
        return Some(result);
    }
    if method == Some("terminate")
        && receiver
            .iter()
            .any(|id| effects.values.value_kind(id).as_deref() == Some("worker"))
    {
        let children: Vec<Option<String>> = receiver
            .iter()
            .filter(|id| effects.values.value_kind(id).as_deref() == Some("worker"))
            .map(|id| effects.values.value_child(id))
            .collect();
        let owner_start = effects
            .index
            .procedure(&invocation.procedure)
            .map(|owner| session.node_span(owner.node).start)
            .unwrap_or(0);
        for child in children {
            effects.events.insert(
                session,
                invocation,
                owner_start,
                node,
                EventKind::Terminate(child),
                effects.round,
            );
        }
        return Some(IndexSet::new());
    }
    if method == Some("close") && !ports.is_empty() {
        let endpoint = ports
            .iter()
            .next()
            .and_then(|id| effects.values.value_endpoint(id));
        let owner_start = effects
            .index
            .procedure(&invocation.procedure)
            .map(|owner| session.node_span(owner.node).start)
            .unwrap_or(0);
        effects.events.insert(
            session,
            invocation,
            owner_start,
            node,
            EventKind::Close(endpoint),
            effects.round,
        );
        return Some(IndexSet::new());
    }
    None
}

fn handle_post_message(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
    evaluate: EvalFn,
    ports: &IndexSet<String>,
) {
    let CallSite {
        node,
        call_arguments,
        args,
        invocation,
        depth,
        ..
    } = *call;
    let mut transfers = IndexSet::new();
    let mut transfer_text = Vec::new();
    if let Some(&second_argument) = call_arguments.get(1) {
        let raw_transfer = unwrap_expr(session, second_argument);
        let list = if session.read().node_kind(raw_transfer) == SyntaxKind::ObjectLiteralExpression
        {
            let properties = session.ast().node_object_literal_properties(raw_transfer);
            properties
                .into_iter()
                .find(|&property| {
                    if session.read().node_kind(property) != SyntaxKind::PropertyAssignment {
                        return false;
                    }
                    let name = session.ast().node_declaration_name(property);
                    name.and_then(|name| property_name_text(session, name))
                        .as_deref()
                        == Some("transfer")
                })
                .and_then(|property| session.ast().node_variable_initializer(property))
        } else {
            Some(raw_transfer)
        };
        if let Some(list) = list
            && session.read().node_kind(list) == SyntaxKind::ArrayLiteralExpression
        {
            for element in session.ast().node_children(list) {
                transfer_text.push(normalize_ws_truncated(
                    &session.read().node_text(element),
                    1200,
                ));
                if is_expression_kind(session.read().node_kind(element)) {
                    transfers.extend(evaluate(
                        effects,
                        session,
                        Some(element),
                        invocation,
                        depth + 1,
                    ));
                }
            }
        } else {
            transfer_text.push(
                list.map(|list| normalize_ws_truncated(&session.read().node_text(list), 1200))
                    .unwrap_or_else(|| "unknown transfer options".to_string()),
            );
            if let Some(values) = args.get(1) {
                transfers.extend(values.iter().cloned());
            }
            let ast_key = effects.index.ast_key(session, node);
            let (gap, gap_round) = gaps::execution_gap(
                session,
                "transfer-list-unresolved",
                "Non-literal transfer list; listed transfer semantics are a request, not proven ownership.",
                &ast_key,
                Some(node),
                Some(invocation),
                effects.round.number(),
            );
            effects.controller.record_gap(gap, gap_round);
        }
    }
    if ports.is_empty() {
        let ast_key = effects.index.ast_key(session, node);
        let (gap, gap_round) = gaps::execution_gap(
            session,
            "message-endpoint-unresolved",
            "postMessage receiver is not a resolved worker/MessagePort endpoint. No remote handler is guessed.",
            &ast_key,
            Some(node),
            Some(invocation),
            effects.round.number(),
        );
        effects.controller.record_gap(gap, gap_round);
        return;
    }
    let empty = IndexSet::new();
    ports::send_message(
        effects.round,
        effects.index,
        effects.values,
        effects.events,
        effects.messages,
        session,
        ports::MessageSend {
            invocation,
            node,
            ports,
            payload: args.first().unwrap_or(&empty),
            transfer: &transfers,
            transfer_text: &transfer_text,
        },
    );
}

fn handle_event_listener(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    call: &CallSite<'_>,
    ports: &IndexSet<String>,
) -> Option<IndexSet<String>> {
    let CallSite {
        node,
        expression,
        method,
        call_arguments,
        args,
        invocation,
        ..
    } = *call;
    let event_name = call_arguments
        .first()
        .filter(|&&argument| session.read().node_kind(argument).is_string_literal_like())
        .and_then(|&argument| session.read().node_literal_text(argument));
    if (method == Some("addEventListener")
        || is_global_symbol(session, expression, "addEventListener"))
        && event_name.as_deref() == Some("connect")
    {
        let empty = IndexSet::new();
        ports::register_connect(
            effects,
            session,
            invocation,
            node,
            args.get(1).unwrap_or(&empty),
        );
        return Some(IndexSet::new());
    }
    if (matches!(method, Some("addEventListener" | "on" | "once"))
        || is_global_symbol(session, expression, "addEventListener"))
        && event_name.as_deref() == Some("message")
        && !ports.is_empty()
    {
        let empty = IndexSet::new();
        ports::register_listener(
            effects,
            session,
            invocation,
            node,
            ports,
            args.get(1).unwrap_or(&empty),
            matches!(method, Some("on" | "once")),
        );
        return Some(IndexSet::new());
    }
    None
}
