use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};

use super::effects::Effects;
use super::entries;
use super::expression;
use super::invocation::Invocation;
use super::syntax::{is_expression_kind, unwrap_expr};

enum WalkStep {
    Visit(NodeId),
    EvalInit(NodeId),
    ReturnTrue,
    Seq {
        items: Vec<NodeId>,
        next: usize,
        stop_on_false: bool,
    },
    IfMerge {
        else_node: NodeId,
    },
    IfFinish {
        then_cont: bool,
    },
}

pub(super) fn walk_statement(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    start: NodeId,
    invocation: &Invocation,
) -> bool {
    let mut stack = vec![WalkStep::Visit(start)];
    let mut last = true;
    while let Some(step) = stack.pop() {
        match step {
            WalkStep::Seq {
                items,
                next,
                stop_on_false,
            } => {
                if !stop_on_false || last {
                    queue_next(&mut stack, items, next, stop_on_false, &mut last);
                }
            }
            WalkStep::IfMerge { else_node } => {
                stack.push(WalkStep::IfFinish { then_cont: last });
                stack.push(WalkStep::Visit(else_node));
            }
            WalkStep::IfFinish { then_cont } => {
                last = then_cont || last;
            }
            WalkStep::EvalInit(initializer) => {
                expression::evaluate_expression(effects, session, Some(initializer), invocation, 0);
            }
            WalkStep::ReturnTrue => last = true,
            WalkStep::Visit(node) => {
                last = visit_node(effects, session, node, invocation, &mut stack);
            }
        }
    }
    last
}

fn queue_next(
    stack: &mut Vec<WalkStep>,
    items: Vec<NodeId>,
    next: usize,
    stop_on_false: bool,
    last: &mut bool,
) {
    if next < items.len() {
        let node = items[next];
        stack.push(WalkStep::Seq {
            items,
            next: next + 1,
            stop_on_false,
        });
        stack.push(WalkStep::Visit(node));
    } else if !stop_on_false {
        *last = true;
    }
}

fn visit_node(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    node: NodeId,
    invocation: &Invocation,
    stack: &mut Vec<WalkStep>,
) -> bool {
    let kind = session.read().node_kind(node);
    if kind.is_function_like() || session.read().node_is_signature_declaration(node) {
        return true;
    }
    if kind.is_class_like() {
        queue_class_static_work(session, node, stack);
        return true;
    }
    if matches!(kind, SyntaxKind::Block | SyntaxKind::SourceFile) {
        let statements = if kind == SyntaxKind::SourceFile {
            let node_file = session.ast().node_file(node);
            node_file
                .map(|file| session.ast().file_statements(file))
                .unwrap_or_default()
        } else {
            session.ast().node_children(node)
        };
        if !statements.is_empty() {
            stack.push(WalkStep::Seq {
                items: statements,
                next: 0,
                stop_on_false: true,
            });
        }
        return true;
    }
    if kind == SyntaxKind::IfStatement {
        return visit_if(effects, session, node, invocation, stack);
    }
    if kind == SyntaxKind::VariableDeclaration {
        let initializer = session.ast().node_variable_initializer(node);
        let values = expression::evaluate_expression(effects, session, initializer, invocation, 0);
        if let Some(name) = session.ast().node_declaration_name(node) {
            entries::bind_pattern(
                effects.index,
                effects.values,
                effects.round,
                session,
                name,
                &values,
                invocation,
            );
        }
        return true;
    }
    if kind == SyntaxKind::ReturnStatement {
        let expression_node = session.ast().node_expression(node);
        let values =
            expression::evaluate_expression(effects, session, expression_node, invocation, 0);
        effects.values.add_return(
            super::keys::exec_key(&[&invocation.context, &invocation.procedure]),
            &values,
            effects.round,
        );
        return false;
    }
    if kind == SyntaxKind::ThrowStatement {
        if let Some(expression) = session.ast().node_children(node).first().copied() {
            expression::evaluate_expression(effects, session, Some(expression), invocation, 0);
        }
        return false;
    }
    if is_expression_kind(kind) {
        expression::evaluate_expression(effects, session, Some(node), invocation, 0);
        return true;
    }
    let children = session.ast().node_children(node);
    if !children.is_empty() {
        stack.push(WalkStep::Seq {
            items: children,
            next: 0,
            stop_on_false: false,
        });
    }
    true
}

fn queue_class_static_work(session: &mut TsSession<'_>, class: NodeId, stack: &mut Vec<WalkStep>) {
    stack.push(WalkStep::ReturnTrue);
    for member in session.ast().node_class_members(class).into_iter().rev() {
        let kind = session.read().node_kind(member);
        if kind == SyntaxKind::PropertyDeclaration
            && session
                .read()
                .node_has_modifier(member, SyntaxKind::StaticKeyword)
            && let Some(initializer) = session.ast().node_variable_initializer(member)
        {
            stack.push(WalkStep::EvalInit(initializer));
        } else if kind == SyntaxKind::ClassStaticBlockDeclaration {
            for child in session.ast().node_children(member).into_iter().rev() {
                stack.push(WalkStep::Visit(child));
            }
        }
    }
}

fn visit_if(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    node: NodeId,
    invocation: &Invocation,
    stack: &mut Vec<WalkStep>,
) -> bool {
    let children = session.ast().node_children(node);
    let Some(&raw_condition) = children.first() else {
        return true;
    };
    expression::evaluate_expression(effects, session, Some(raw_condition), invocation, 0);
    let condition = unwrap_expr(session, raw_condition);
    match session.read().node_kind(condition) {
        SyntaxKind::TrueKeyword => {
            if let Some(&then_node) = children.get(1) {
                stack.push(WalkStep::Visit(then_node));
            }
            true
        }
        SyntaxKind::FalseKeyword => {
            if let Some(&else_node) = children.get(2) {
                stack.push(WalkStep::Visit(else_node));
            }
            true
        }
        _ => {
            match (children.get(1).copied(), children.get(2).copied()) {
                (Some(then_node), Some(else_node)) => {
                    stack.push(WalkStep::IfMerge { else_node });
                    stack.push(WalkStep::Visit(then_node));
                }
                (Some(then_node), None) => {
                    stack.push(WalkStep::IfFinish { then_cont: true });
                    stack.push(WalkStep::Visit(then_node));
                }
                (None, Some(else_node)) => {
                    stack.push(WalkStep::IfFinish { then_cont: true });
                    stack.push(WalkStep::Visit(else_node));
                }
                (None, None) => {}
            }
            true
        }
    }
}
