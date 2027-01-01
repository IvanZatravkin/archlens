use archlens_core::model::{GuardRef, Location};
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};

use super::operations::{ExpressionOperation, emit_expression_operations};
use super::regions::{
    DecisionRegion, DecisionSink, GateSpec, OperationSpec, branch_path, continuation_after_if,
    statement_exits, terminal_kind,
};
use super::syntax::{
    if_statement_parts, is_empty_statement, syntax_kind_name, try_statement_parts,
};

pub(super) fn emit_statement<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    if !emitter.can_emit_statement() {
        return;
    }
    match session.read().node_kind(statement) {
        SyntaxKind::Block => emit_block(emitter, session, statement, guards, region_state),
        SyntaxKind::IfStatement => emit_if(emitter, session, statement, guards, region_state),
        SyntaxKind::VariableStatement => {
            emit_variable_statement(emitter, session, statement, guards, region_state)
        }
        SyntaxKind::ExpressionStatement => {
            emit_expression_statement(emitter, session, statement, guards, region_state)
        }
        SyntaxKind::ReturnStatement => {
            emit_return(emitter, session, statement, guards, region_state)
        }
        SyntaxKind::ThrowStatement => emit_throw(emitter, session, statement, guards, region_state),
        SyntaxKind::TryStatement => emit_try(emitter, session, statement, guards, region_state),
        SyntaxKind::FunctionDeclaration | SyntaxKind::ClassDeclaration => emitter.record_limit(
            "Nested declarations are not executed as body operations; separately indexed when supported.",
        ),
        kind => emit_opaque(emitter, session, statement, kind, guards, region_state),
    }
}

fn emit_block<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    let mut current = guards.to_vec();
    for child in session.ast().node_children(statement) {
        let before = emitter.gate_count();
        emit_statement(emitter, session, child, &current, region_state);
        if session.read().node_kind(child) == SyntaxKind::IfStatement {
            let (then_exits, else_exits) = if let Some((_, then_statement, else_statement)) =
                if_statement_parts(session, child)
            {
                (
                    statement_exits(session, then_statement),
                    else_statement.is_some_and(|other| statement_exits(session, other)),
                )
            } else {
                (false, false)
            };
            let gate_id = emitter.gate_id(before);
            if let Some(next) =
                continuation_after_if(gate_id.as_deref(), then_exits, else_exits, &current)
            {
                current = next;
            }
            if gate_id.is_some() && then_exits && else_exits {
                emitter.record_limit("Statements after an unconditional exit are not expanded.");
                break;
            }
        } else if statement_exits(session, child) {
            break;
        }
    }
}

fn emit_if<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    let Some((condition, then_statement, else_statement)) = if_statement_parts(session, statement)
    else {
        return;
    };
    let statement_location = Location::from(&session.node_span(statement));
    let Some(gate_id) = emitter.emit_gate(
        session,
        GateSpec {
            kind: "if",
            condition,
            guards,
            region_state,
            purpose: "operations",
            op: None,
            statement_loc: Some(statement_location),
        },
    ) else {
        return;
    };
    let true_guards = branch_path(guards, &gate_id, "true");
    emit_statement(emitter, session, then_statement, &true_guards, region_state);
    if let Some(else_statement) = else_statement {
        let false_guards = branch_path(guards, &gate_id, "false");
        emit_statement(
            emitter,
            session,
            else_statement,
            &false_guards,
            region_state,
        );
    }
}

fn emit_variable_statement<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    for declaration in session.ast().node_variable_declarations(statement) {
        if let Some(initializer) = session.ast().node_variable_initializer(declaration) {
            let name_node = session.ast().node_declaration_name(declaration);
            let name = name_node
                .map(|node| session.read().node_text(node))
                .unwrap_or_default();
            emit_expression_operations(
                emitter,
                session,
                ExpressionOperation {
                    raw_e: initializer,
                    whole: declaration,
                    guards,
                    region_state,
                    target: Some(&name),
                    is_return: false,
                },
            );
        }
    }
}

fn emit_expression_statement<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    if let Some(expression) = session.ast().node_expression(statement) {
        emit_expression_operations(
            emitter,
            session,
            ExpressionOperation {
                raw_e: expression,
                whole: statement,
                guards,
                region_state,
                target: None,
                is_return: false,
            },
        );
    }
}

fn emit_return<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    if let Some(expression) = session.ast().node_expression(statement) {
        emit_expression_operations(
            emitter,
            session,
            ExpressionOperation {
                raw_e: expression,
                whole: statement,
                guards,
                region_state,
                target: None,
                is_return: true,
            },
        );
    } else {
        emitter.emit_operation(
            session,
            OperationSpec {
                node: statement,
                kind: "return",
                label: "Return".to_string(),
                guards,
                region_state,
                expr: None,
                terminal: terminal_kind(true, false),
            },
        );
    }
}

fn emit_throw<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    let expression = session.ast().node_children(statement).into_iter().next();
    let expr_text = expression
        .map(|node| session.read().node_text(node))
        .unwrap_or_default();
    emitter.emit_operation(
        session,
        OperationSpec {
            node: statement,
            kind: "throw",
            label: format!("Throw {expr_text}"),
            guards,
            region_state,
            expr: expression,
            terminal: terminal_kind(false, true),
        },
    );
}

fn emit_try<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    let (try_block, catch_block, finally_block) = try_statement_parts(session, statement);
    let (try_region, catch_region, finally_region) = emitter.next_try_regions(region_state);
    emitter.record_limit(
        "Exception/catch/finally paths are lexical regions, not a solved control-flow graph.",
    );
    if let Some(block) = try_block {
        emit_statement(emitter, session, block, guards, &try_region);
    }
    if let Some(block) = catch_block {
        emit_statement(emitter, session, block, guards, &catch_region);
    }
    if let Some(block) = finally_block {
        emit_statement(emitter, session, block, guards, &finally_region);
    }
}

fn emit_opaque<S: DecisionSink>(
    emitter: &mut S,
    session: &mut TsSession<'_>,
    statement: NodeId,
    kind: SyntaxKind,
    guards: &[GuardRef],
    region_state: &DecisionRegion,
) {
    if is_empty_statement(session, statement) {
        return;
    }
    emitter.emit_operation(
        session,
        OperationSpec {
            node: statement,
            kind: "opaque",
            label: format!("{} · inspect source", syntax_kind_name(kind)),
            guards,
            region_state,
            expr: None,
            terminal: None,
        },
    );
    emitter.record_limit(
        "Loops, switches and other opaque statement blocks are not expanded in this view.",
    );
}
