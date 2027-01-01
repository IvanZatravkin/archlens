use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::super::effects::{Effects, EvalFn};
use super::super::invocation::Invocation;
use super::super::ports;
use super::super::syntax::{is_global_symbol, member_name, unwrap_expr};

pub(super) struct AssignmentInput<'a> {
    pub(super) left_raw: NodeId,
    pub(super) right: &'a IndexSet<String>,
    pub(super) invocation: &'a Invocation,
    pub(super) statement: NodeId,
    pub(super) depth: usize,
}

pub(super) fn apply_assignments(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    request: AssignmentInput<'_>,
    evaluate: EvalFn,
) {
    let AssignmentInput {
        left_raw,
        right,
        invocation,
        statement,
        depth,
    } = request;
    let left = unwrap_expr(session, left_raw);
    let kind = session.read().node_kind(left);
    if kind == SyntaxKind::Identifier {
        if is_global_symbol(session, left, "onmessage") {
            let ports = ports::local_worker_port(
                effects.controller,
                effects.messages,
                effects.values,
                effects.round,
                invocation,
            );
            ports::register_listener(
                effects, session, invocation, statement, &ports, right, false,
            );
        }
        if is_global_symbol(session, left, "onconnect") {
            ports::register_connect(effects, session, invocation, statement, right);
        }
        let key = effects.index.env_key(session, left, &invocation.context);
        effects.values.add_environment(key, right, effects.round);
        return;
    }
    if !matches!(
        kind,
        SyntaxKind::PropertyAccessExpression | SyntaxKind::ElementAccessExpression
    ) {
        return;
    }
    let base_node = session.ast().node_expression(left);
    let base = base_node
        .map(|base| evaluate(effects, session, Some(base), invocation, depth + 1))
        .unwrap_or_default();
    let name = member_name(session, left);
    if name.as_deref() == Some("onmessage") {
        ports::register_listener(effects, session, invocation, statement, &base, right, false);
    }
    if name.as_deref() == Some("onconnect")
        && let Some(base_expr) = session.ast().node_expression(left)
        && (is_global_symbol(session, base_expr, "self")
            || is_global_symbol(session, base_expr, "globalThis"))
    {
        ports::register_connect(effects, session, invocation, statement, right);
    }
    if let Some(property) = name {
        for id in &base {
            effects.values.field(id, &property, right, effects.round);
        }
    }
}
