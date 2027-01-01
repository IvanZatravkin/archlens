use archlens_core::model::{GuardRef, Location, OperationCallback};
use archlens_tsrs::TsSession;
use archlens_types::{BinaryOpKind, NodeId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use super::regions::{
    DecisionRegion, DecisionSink, GateSpec, OperationSpec, branch_path, terminal_kind,
};
use super::syntax::{decl_list_keyword, truncate_utf16, unwrap_expr};

fn is_local_variable_declaration(session: &mut TsSession<'_>, decl: NodeId) -> bool {
    if session.read().node_kind(decl) != SyntaxKind::VariableDeclaration {
        return false;
    }
    let Some(list) = session.ast().node_parent(decl) else {
        return true;
    };
    let Some(stmt) = session.ast().node_parent(list) else {
        return true;
    };
    if session.read().node_kind(stmt) != SyntaxKind::VariableStatement {
        return true;
    }
    let Some(scope) = session.ast().node_parent(stmt) else {
        return true;
    };
    !matches!(
        session.read().node_kind(scope),
        SyntaxKind::SourceFile | SyntaxKind::ModuleBlock
    )
}

pub(super) fn written_declaration_id(
    session: &mut TsSession<'_>,
    node: NodeId,
    definitions: &FxHashMap<NodeId, String>,
) -> Option<String> {
    let assigned = if session.read().node_kind(node) == SyntaxKind::ExpressionStatement {
        session.ast().node_expression(node)?
    } else {
        node
    };
    if session.read().node_kind(assigned) != SyntaxKind::BinaryExpression {
        return None;
    }
    let (left, op_kind, _) = session.ast().node_binary_parts(assigned)?;
    if op_kind != BinaryOpKind::Equals {
        return None;
    }
    let target = if session.read().node_kind(left) == SyntaxKind::PropertyAccessExpression {
        session.ast().node_property_access_name(left)?
    } else {
        left
    };
    let sym = session.symbols().symbol_at_location(target)?;
    let decls = session.symbols().symbol_declarations(sym);
    if decls.iter().any(Option::is_none) {
        return None;
    }
    let mut unique: FxHashSet<&str> = FxHashSet::default();
    for decl in decls.into_iter().flatten() {
        if !is_local_variable_declaration(session, decl)
            && let Some(id) = definitions.get(&decl)
        {
            unique.insert(id.as_str());
        }
    }
    if unique.len() == 1 {
        unique.into_iter().next().map(ToString::to_string)
    } else {
        None
    }
}

pub(super) fn operation_display_text(
    session: &mut TsSession<'_>,
    node: NodeId,
    source_text: &str,
) -> String {
    if session.read().node_kind(node) != SyntaxKind::VariableDeclaration {
        return source_text.to_string();
    }
    let Some(parent) = session.ast().node_parent(node) else {
        return source_text.to_string();
    };
    if session.read().node_kind(parent) != SyntaxKind::VariableDeclarationList {
        return source_text.to_string();
    }
    format!("{}{}", decl_list_keyword(session, parent), source_text)
}

pub(super) fn deferred_callbacks(
    session: &mut TsSession<'_>,
    root: NodeId,
    current: NodeId,
    out: &mut Vec<OperationCallback>,
) {
    if current != root && session.read().node_kind(current).is_function_like() {
        out.push(OperationCallback {
            text: session.read().node_text(current),
            location: Location::from(&session.node_span(current)),
        });
        return;
    }
    for child in session.ast().node_children(current) {
        deferred_callbacks(session, root, child, out);
    }
}

pub(super) struct ExpressionOperation<'a> {
    pub(super) raw_e: NodeId,
    pub(super) whole: NodeId,
    pub(super) guards: &'a [GuardRef],
    pub(super) region_state: &'a DecisionRegion,
    pub(super) target: Option<&'a str>,
    pub(super) is_return: bool,
}

pub(super) fn emit_expression_operations<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    operation: ExpressionOperation<'_>,
) {
    let expression = unwrap_expr(session, operation.raw_e);
    let kind = session.read().node_kind(expression);
    if kind == SyntaxKind::ConditionalExpression
        && let Some((condition, when_true, when_false)) =
            session.ast().node_conditional_parts(expression)
    {
        emit_conditional(
            emitter, session, condition, when_true, when_false, &operation,
        );
        return;
    }
    if kind == SyntaxKind::BinaryExpression
        && let Some((left, op_kind, right)) = session.ast().node_binary_parts(expression)
    {
        if matches!(
            op_kind,
            BinaryOpKind::AmpersandAmpersand
                | BinaryOpKind::BarBar
                | BinaryOpKind::QuestionQuestion
        ) {
            emit_short_circuit(emitter, session, expression, left, right, &operation);
            return;
        }
        if op_kind == BinaryOpKind::Equals {
            let target = session.read().node_text(left);
            emit_expression_operations(
                emitter,
                session,
                ExpressionOperation {
                    raw_e: right,
                    whole: operation.whole,
                    guards: operation.guards,
                    region_state: operation.region_state,
                    target: Some(&target),
                    is_return: false,
                },
            );
            return;
        }
    }
    emit_plain_expression(emitter, session, expression, kind, &operation);
}

fn emit_conditional<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    condition: NodeId,
    when_true: NodeId,
    when_false: NodeId,
    operation: &ExpressionOperation<'_>,
) {
    let Some(gate_id) = emitter.emit_gate(
        session,
        GateSpec {
            kind: "conditional",
            condition,
            guards: operation.guards,
            region_state: operation.region_state,
            purpose: "value",
            op: None,
            statement_loc: None,
        },
    ) else {
        return;
    };
    let arm_target = operation.target.unwrap_or(if operation.is_return {
        "return value"
    } else {
        "value"
    });
    for (arm, expression) in [("true", when_true), ("false", when_false)] {
        emit_expression_operations(
            emitter,
            session,
            ExpressionOperation {
                raw_e: expression,
                whole: expression,
                guards: &branch_path(operation.guards, &gate_id, arm),
                region_state: operation.region_state,
                target: Some(arm_target),
                is_return: operation.is_return,
            },
        );
    }
}

fn emit_short_circuit<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    expression: NodeId,
    left: NodeId,
    right: NodeId,
    operation: &ExpressionOperation<'_>,
) {
    let op = session
        .read()
        .node_binary_operator_text(expression)
        .unwrap_or_default()
        .to_string();
    let Some(gate_id) = emitter.emit_gate(
        session,
        GateSpec {
            kind: "short-circuit",
            condition: left,
            guards: operation.guards,
            region_state: operation.region_state,
            purpose: "value",
            op: Some(&op),
            statement_loc: None,
        },
    ) else {
        return;
    };
    let arm = if op == "||" { "false" } else { "true" };
    emit_expression_operations(
        emitter,
        session,
        ExpressionOperation {
            raw_e: right,
            whole: right,
            guards: &branch_path(operation.guards, &gate_id, arm),
            region_state: operation.region_state,
            target: operation.target,
            is_return: operation.is_return,
        },
    );
    let left_arm = if arm == "true" { "false" } else { "true" };
    let left_guards = branch_path(operation.guards, &gate_id, left_arm);
    let left_label = format!(
        "{}{}",
        if operation.is_return {
            "Return "
        } else {
            "Retain "
        },
        session.read().node_text(left)
    );
    emitter.emit_operation(
        session,
        OperationSpec {
            node: left,
            kind: if operation.is_return {
                "return"
            } else {
                "value"
            },
            label: left_label,
            guards: &left_guards,
            region_state: operation.region_state,
            expr: None,
            terminal: terminal_kind(operation.is_return, false),
        },
    );
}

fn emit_plain_expression<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    expression: NodeId,
    kind: SyntaxKind,
    operation: &ExpressionOperation<'_>,
) {
    // broken code can assign to nothing, which TypeScript reads as no target
    let target = operation.target.filter(|text| !text.is_empty());
    let prefix = if operation.is_return {
        "Return ".to_string()
    } else if let Some(target) = target {
        format!("{target} ← ")
    } else {
        String::new()
    };
    let terminal = terminal_kind(operation.is_return, false);
    match kind {
        SyntaxKind::NewExpression | SyntaxKind::CallExpression => {
            let callee_node = session.ast().node_expression(expression);
            let callee = callee_node
                .map(|node| session.read().node_text(node))
                .unwrap_or_default();
            let (kind, label) = if kind == SyntaxKind::NewExpression {
                ("construct", format!("{prefix}new {callee}"))
            } else {
                ("call", format!("{prefix}{callee}(…)"))
            };
            emitter.emit_operation(
                session,
                OperationSpec {
                    node: operation.whole,
                    kind,
                    label,
                    guards: operation.guards,
                    region_state: operation.region_state,
                    expr: Some(expression),
                    terminal,
                },
            );
        }
        _ => {
            let expr_text = session.read().node_text(expression);
            let op_kind = if operation.is_return {
                "return"
            } else if target.is_some() {
                "write"
            } else {
                "value"
            };
            emitter.emit_operation(
                session,
                OperationSpec {
                    node: operation.whole,
                    kind: op_kind,
                    label: format!("{prefix}{}", truncate_utf16(&expr_text, 90, 87)),
                    guards: operation.guards,
                    region_state: operation.region_state,
                    expr: Some(expression),
                    terminal,
                },
            );
        }
    }
    emit_nested_conditionals(
        emitter,
        session,
        expression,
        expression,
        operation.guards,
        operation.region_state,
    );
}

fn emit_nested_conditionals<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    root: NodeId,
    current: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    let kind = session.read().node_kind(current);
    if current != root && kind.is_function_like() {
        return;
    }
    if current != root && kind == SyntaxKind::ConditionalExpression {
        let argument_target = session.ast().node_parent(current).and_then(|parent| {
            let parent_kind = session.read().node_kind(parent);
            if matches!(
                parent_kind,
                SyntaxKind::CallExpression | SyntaxKind::NewExpression
            ) {
                let args = session.ast().node_call_arguments(parent);
                let position = args.iter().position(|&arg| arg == current).map(|i| i + 1)?;
                let callee_node = session.ast().node_expression(parent);
                let callee = callee_node
                    .map(|node| session.read().node_text(node))
                    .unwrap_or_default();
                Some(format!("argument {position} of {callee}"))
            } else {
                None
            }
        });
        let target = argument_target.as_deref().unwrap_or("selected value");
        emit_expression_operations(
            emitter,
            session,
            ExpressionOperation {
                raw_e: current,
                whole: current,
                guards,
                region_state,
                target: Some(target),
                is_return: false,
            },
        );
        return;
    }
    for child in session.ast().node_children(current) {
        emit_nested_conditionals(emitter, session, root, child, guards, region_state);
    }
}
