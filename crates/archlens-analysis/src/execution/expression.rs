mod assignment;
mod leaf;

use archlens_tsrs::TsSession;
use archlens_types::{BinaryOpKind, NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::call;
use super::construct;
use super::effects::{Effects, EvalFn};
use super::entries;
use super::event_kind::EventKind;
use super::invocation::Invocation;
use super::ports;
use super::syntax::{
    is_expression_kind, is_global_symbol, is_node_worker_api, member_name, unwrap_expr,
};

const MAX_EXPR_DEPTH: usize = 40;

pub(super) fn evaluate_expression(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    raw: Option<NodeId>,
    invocation: &Invocation,
    depth: usize,
) -> IndexSet<String> {
    evaluate_with(
        effects,
        session,
        raw,
        invocation,
        depth,
        evaluate_expression,
    )
}

fn evaluate_with(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    raw: Option<NodeId>,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    if raw.is_none() || depth > MAX_EXPR_DEPTH {
        if depth > MAX_EXPR_DEPTH {
            let ast_key = raw
                .map(|node| effects.index.ast_key(session, node))
                .unwrap_or_default();
            let (gap, gap_round) = super::gaps::execution_gap(
                session,
                "expression-limit",
                "Expression nesting limit reached.",
                &ast_key,
                raw,
                Some(invocation),
                effects.round.number(),
            );
            effects.controller.record_gap(gap, gap_round);
        }
        return IndexSet::new();
    }
    let expression = unwrap_expr(session, raw.expect("checked above"));
    match session.read().node_kind(expression) {
        SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression => leaf::evaluate_function(
            effects.index,
            effects.values,
            effects.round,
            session,
            expression,
            invocation,
        ),
        SyntaxKind::Identifier => {
            if is_node_worker_api(session, expression, "parentPort") {
                return ports::local_worker_port(
                    effects.controller,
                    effects.messages,
                    effects.values,
                    effects.round,
                    invocation,
                );
            }
            if is_node_worker_api(session, expression, "workerData") {
                return effects
                    .values
                    .environment(&exec_key_worker_data(&invocation.context));
            }
            if is_global_symbol(session, expression, "self")
                || is_global_symbol(session, expression, "globalThis")
            {
                return ports::local_worker_port(
                    effects.controller,
                    effects.messages,
                    effects.values,
                    effects.round,
                    invocation,
                );
            }
            leaf::evaluate_identifier(
                effects.index,
                effects.values,
                effects.round,
                session,
                expression,
                invocation,
            )
        }
        SyntaxKind::ThisKeyword => effects
            .values
            .this_values(&invocation.context, &invocation.procedure),
        SyntaxKind::PropertyAccessExpression | SyntaxKind::ElementAccessExpression => {
            evaluate_property(effects, session, expression, invocation, depth, evaluate)
        }
        SyntaxKind::ObjectLiteralExpression => super::literals::evaluate_object(
            effects, session, expression, invocation, depth, evaluate,
        ),
        SyntaxKind::ArrayLiteralExpression => super::literals::evaluate_array(
            effects, session, expression, invocation, depth, evaluate,
        ),
        SyntaxKind::NewExpression => construct::evaluate_construction(
            effects, session, expression, invocation, depth, evaluate,
        ),
        SyntaxKind::AwaitExpression => {
            evaluate_await(effects, session, expression, invocation, depth, evaluate)
        }
        SyntaxKind::ConditionalExpression => {
            evaluate_conditional(effects, session, expression, invocation, depth, evaluate)
        }
        SyntaxKind::BinaryExpression => {
            evaluate_binary(effects, session, expression, invocation, depth, evaluate)
        }
        SyntaxKind::CallExpression => {
            call::evaluate_call(effects, session, expression, invocation, depth, evaluate)
        }
        SyntaxKind::JsxElement
        | SyntaxKind::JsxSelfClosingElement
        | SyntaxKind::JsxOpeningElement
        | SyntaxKind::JsxFragment => {
            super::jsx::evaluate_jsx(effects, session, expression, invocation, depth, evaluate)
        }
        _ => evaluate_children(effects, session, expression, invocation, depth, evaluate),
    }
}

fn exec_key_worker_data(context: &str) -> String {
    super::keys::exec_key(&[context, "node-worker-data"])
}

fn evaluate_property(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    if is_node_worker_api(session, expression, "parentPort") {
        return ports::local_worker_port(
            effects.controller,
            effects.messages,
            effects.values,
            effects.round,
            invocation,
        );
    }
    if is_node_worker_api(session, expression, "workerData") {
        return effects
            .values
            .environment(&exec_key_worker_data(&invocation.context));
    }
    let base_node = session.ast().node_expression(expression);
    let base = base_node
        .map(|base| evaluate(effects, session, Some(base), invocation, depth + 1))
        .unwrap_or_default();
    let Some(name) = member_name(session, expression) else {
        if !base.is_empty() {
            let ast_key = effects.index.ast_key(session, expression);
            let (gap, gap_round) = super::gaps::execution_gap(
                session,
                "dynamic-property",
                "Dynamic property access is not used to guess channel or handler identity.",
                &ast_key,
                Some(expression),
                Some(invocation),
                effects.round.number(),
            );
            effects.controller.record_gap(gap, gap_round);
        }
        return IndexSet::new();
    };
    let target_node =
        if session.read().node_kind(expression) == SyntaxKind::PropertyAccessExpression {
            session
                .ast()
                .node_property_access_name(expression)
                .unwrap_or(expression)
        } else {
            expression
        };
    if let Some(declaration) = super::syntax::local_declaration_of(session, target_node)
        && session.read().node_kind(declaration) == SyntaxKind::GetAccessor
        && let Some(target) = effects
            .index
            .proc_for_declaration(session, Some(declaration))
    {
        entries::invoke(
            effects.controller,
            effects.round,
            effects.index,
            effects.values,
            effects.bindings,
            session,
            entries::InvokeRequest {
                target: &target,
                args: &[],
                invocation,
                node: expression,
                via: "call",
                this_arg: &base,
                trigger: "getter access",
                policy: false,
            },
        );
        return effects
            .values
            .returns(&super::keys::exec_key(&[&invocation.context, &target]));
    }
    let mut values = effects.values.property(&base, &name);
    values.extend(super::values::function_values_of(
        effects.index,
        effects.values,
        effects.round,
        session,
        expression,
    ));
    values
}

fn evaluate_await(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let owner_start = effects
        .index
        .procedure(&invocation.procedure)
        .map(|procedure| session.node_span(procedure.node).start)
        .unwrap_or(0);
    effects.events.insert(
        session,
        invocation,
        owner_start,
        expression,
        EventKind::Await,
        effects.round,
    );
    let inner_node = session.ast().node_expression(expression);
    let values = inner_node
        .map(|inner| evaluate(effects, session, Some(inner), invocation, depth + 1))
        .unwrap_or_default();
    effects.values.resolved_values(&values, 0)
}

fn evaluate_conditional(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let Some((condition, when_true, when_false)) = session.ast().node_conditional_parts(expression)
    else {
        return IndexSet::new();
    };
    evaluate(effects, session, Some(condition), invocation, depth + 1);
    let mut values = evaluate(effects, session, Some(when_true), invocation, depth + 1);
    values.extend(evaluate(
        effects,
        session,
        Some(when_false),
        invocation,
        depth + 1,
    ));
    values
}

fn evaluate_binary(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let Some((left, operator, right)) = session.ast().node_binary_parts(expression) else {
        return IndexSet::new();
    };
    let mut values = evaluate(effects, session, Some(left), invocation, depth + 1);
    let right_values = evaluate(effects, session, Some(right), invocation, depth + 1);
    if matches!(operator, BinaryOpKind::Equals | BinaryOpKind::Assignment) {
        assignment::apply_assignments(
            effects,
            session,
            assignment::AssignmentInput {
                left_raw: left,
                right: &right_values,
                invocation,
                statement: expression,
                depth,
            },
            evaluate,
        );
    }
    values.extend(right_values);
    values
}

fn evaluate_children(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let mut values = IndexSet::new();
    for child in session.ast().node_children(expression) {
        if is_expression_kind(session.read().node_kind(child)) {
            values.extend(evaluate(
                effects,
                session,
                Some(child),
                invocation,
                depth + 1,
            ));
        }
    }
    values
}
