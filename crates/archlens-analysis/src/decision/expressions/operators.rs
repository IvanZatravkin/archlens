use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};

pub(super) enum OperatorParts {
    Conditional {
        condition: NodeId,
        when_true: NodeId,
        when_false: NodeId,
    },
    Binary {
        left: NodeId,
        right: NodeId,
        op: String,
    },
    Unary {
        operand: NodeId,
        op: String,
    },
}

pub(super) fn decode(session: &mut TsSession<'_>, expression: NodeId) -> Option<OperatorParts> {
    match session.read().node_kind(expression) {
        SyntaxKind::ConditionalExpression => {
            let (condition, when_true, when_false) =
                session.ast().node_conditional_parts(expression)?;
            Some(OperatorParts::Conditional {
                condition,
                when_true,
                when_false,
            })
        }
        SyntaxKind::BinaryExpression => {
            let (left, _, right) = session.ast().node_binary_parts(expression)?;
            let op = session
                .read()
                .node_binary_operator_text(expression)
                .unwrap_or_default();
            if !matches!(
                op,
                "&&" | "||" | "??" | "===" | "!==" | "<" | "<=" | ">" | ">="
            ) {
                return None;
            }
            Some(OperatorParts::Binary {
                left,
                right,
                op: op.to_owned(),
            })
        }
        SyntaxKind::PrefixUnaryExpression => {
            let &operand = session.ast().node_children(expression).first()?;
            let op = session
                .read()
                .node_unary_operator_text(expression)
                .unwrap_or_default();
            if !matches!(op, "!" | "-" | "+") {
                return None;
            }
            Some(OperatorParts::Unary {
                operand,
                op: op.to_owned(),
            })
        }
        _ => None,
    }
}
