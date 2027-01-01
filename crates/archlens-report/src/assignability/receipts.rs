use std::collections::HashMap;

use archlens_tsrs::TsSession;
use archlens_types::{BinaryOpKind, FileId, NodeId, SyntaxKind, TypeId};

use crate::ts_type_walk::{TypeRoot, type_uncertainty};

use super::assignment::{TsReturnReceiptOutcome, TsReturnReceiptTarget};

fn is_wrapper(kind: SyntaxKind) -> bool {
    matches!(
        kind,
        SyntaxKind::ParenthesizedExpression
            | SyntaxKind::AsExpression
            | SyntaxKind::TypeAssertionExpression
            | SyntaxKind::NonNullExpression
            | SyntaxKind::SatisfiesExpression
    )
}

fn is_received(session: &mut TsSession<'_>, call: NodeId) -> bool {
    let mut node = call;
    while let Some(parent) = session.ast().node_parent(node) {
        let pk = session.read().node_kind(parent);
        if is_wrapper(pk) || pk == SyntaxKind::AwaitExpression {
            node = parent;
            continue;
        }
        if matches!(
            pk,
            SyntaxKind::ExpressionStatement | SyntaxKind::VoidExpression
        ) {
            return false;
        }
        if pk == SyntaxKind::ConditionalExpression {
            let Some((cond, when_true, when_false)) = session.ast().node_conditional_parts(parent)
            else {
                return false;
            };
            if cond == node {
                return true;
            }
            if when_true == node || when_false == node {
                node = parent;
                continue;
            }
            return false;
        }
        if pk == SyntaxKind::ForStatement {
            return session.ast().node_for_condition(parent) == Some(node);
        }
        if pk == SyntaxKind::BinaryExpression {
            let Some((_left, op, right)) = session.ast().node_binary_parts(parent) else {
                return false;
            };
            if op == BinaryOpKind::Comma {
                if right == node {
                    node = parent;
                    continue;
                }
                return false;
            }
            if matches!(
                op,
                BinaryOpKind::AmpersandAmpersand
                    | BinaryOpKind::BarBar
                    | BinaryOpKind::QuestionQuestion
            ) {
                node = parent;
                continue;
            }
            return !matches!(op, BinaryOpKind::Equals | BinaryOpKind::Assignment) || right == node;
        }
        if pk == SyntaxKind::VariableDeclaration {
            return session.ast().node_variable_initializer(parent) == Some(node);
        }
        if pk == SyntaxKind::ArrowFunction {
            return session.ast().node_body(parent) == Some(node);
        }
        if pk == SyntaxKind::PropertyAccessExpression {
            return session.ast().node_expression(parent) == Some(node);
        }
        if pk == SyntaxKind::ElementAccessExpression {
            let expression = session.ast().node_expression(parent);
            return expression == Some(node)
                || session.ast().node_element_access_arg(parent) == Some(node);
        }
        return matches!(
            pk,
            SyntaxKind::ReturnStatement
                | SyntaxKind::ThrowStatement
                | SyntaxKind::YieldExpression
                | SyntaxKind::PropertyAssignment
                | SyntaxKind::ShorthandPropertyAssignment
                | SyntaxKind::ArrayLiteralExpression
                | SyntaxKind::SpreadElement
                | SyntaxKind::SpreadAssignment
                | SyntaxKind::CallExpression
                | SyntaxKind::NewExpression
                | SyntaxKind::TaggedTemplateExpression
                | SyntaxKind::Decorator
                | SyntaxKind::TemplateSpan
                | SyntaxKind::PrefixUnaryExpression
                | SyntaxKind::PostfixUnaryExpression
                | SyntaxKind::TypeOfExpression
                | SyntaxKind::IfStatement
                | SyntaxKind::WhileStatement
                | SyntaxKind::DoStatement
                | SyntaxKind::SwitchStatement
                | SyntaxKind::CaseClause
                | SyntaxKind::ForOfStatement
                | SyntaxKind::ForInStatement
                | SyntaxKind::JsxExpression
                | SyntaxKind::JsxAttribute
                | SyntaxKind::JsxSpreadAttribute
                | SyntaxKind::Parameter
                | SyntaxKind::PropertyDeclaration
                | SyntaxKind::BindingElement
                | SyntaxKind::EnumMember
                | SyntaxKind::ComputedPropertyName
                | SyntaxKind::ExportAssignment
        );
    }
    false
}

fn index_calls(
    session: &mut TsSession<'_>,
    file: FileId,
) -> HashMap<(bool, u32, u32), Vec<NodeId>> {
    let mut calls: HashMap<(bool, u32, u32), Vec<NodeId>> = HashMap::new();
    let nodes = session.ast().collect_preorder(file);
    for node in nodes {
        let is_new = match session.read().node_kind(node) {
            SyntaxKind::CallExpression => false,
            SyntaxKind::NewExpression => true,
            _ => continue,
        };
        let span = session.node_span(node);
        calls
            .entry((is_new, span.line, span.column))
            .or_default()
            .push(node);
    }
    calls
}

fn inspect_return_type(
    session: &mut TsSession<'_>,
    ty: TypeId,
    node: NodeId,
) -> Result<String, TsReturnReceiptOutcome> {
    let group = session.types().type_group(ty);
    if group.is_any || group.is_error {
        return Err(TsReturnReceiptOutcome::NotChecked {
            reason: "unresolved-type".to_string(),
            detail: "TypeScript resolved call return type to any".to_string(),
        });
    }
    let text = session.types().format_type_at(ty, node);
    if group.is_void || group.is_never {
        return Err(TsReturnReceiptOutcome::VoidReturn {
            detail: format!("anchored call returns {text}, not a data value"),
            return_type: Some(text),
        });
    }
    Ok(text)
}

fn receipt(session: &mut TsSession<'_>, call: NodeId) -> TsReturnReceiptOutcome {
    let mut ty = session.types().type_at_location(call);
    let mut text = match inspect_return_type(session, ty, call) {
        Ok(t) => t,
        Err(outcome) => return outcome,
    };

    // Carry the raw type through casts so assertions cannot disguise Promise<void> or Promise<any>.
    let mut cast = false;
    let mut current = call;
    while let Some(parent) = session.ast().node_parent(current) {
        let pk = session.read().node_kind(parent);
        if is_wrapper(pk) {
            if pk == SyntaxKind::NonNullExpression {
                ty = session.types().non_nullable_type(ty);
            }
            if matches!(
                pk,
                SyntaxKind::AsExpression | SyntaxKind::TypeAssertionExpression
            ) {
                cast = true;
            }
            current = parent;
            continue;
        }
        if pk != SyntaxKind::AwaitExpression {
            break;
        }
        let awaited = session.types().awaited_type(ty);
        if awaited.is_none() && cast {
            return TsReturnReceiptOutcome::NotChecked {
                reason: "unresolved-type".to_string(),
                detail: "TypeScript could not resolve awaited return type across cast".to_string(),
            };
        }
        ty = awaited.unwrap_or_else(|| session.types().type_at_location(parent));
        text = match inspect_return_type(session, ty, parent) {
            Ok(t) => t,
            Err(outcome) => return outcome,
        };
        current = parent;
    }

    if !is_received(session, call) {
        return TsReturnReceiptOutcome::NotReceived {
            detail: "anchored call return value is not received at call site".to_string(),
            return_type: Some(text),
        };
    }

    let Some(sig) = session.symbols().resolved_signature(call) else {
        return TsReturnReceiptOutcome::NotChecked {
            reason: "unresolved-type".to_string(),
            detail: "TypeScript could not resolve the call signature declaration".to_string(),
        };
    };
    let Some(decl) = session.symbols().signature_declaration(sig) else {
        return TsReturnReceiptOutcome::NotChecked {
            reason: "unresolved-type".to_string(),
            detail: "TypeScript could not resolve the call signature declaration".to_string(),
        };
    };
    let Some(call_file) = session.ast().node_file(call) else {
        return TsReturnReceiptOutcome::NotChecked {
            reason: "call-not-found".to_string(),
            detail: "call source file unavailable".to_string(),
        };
    };
    let Some(decl_file) = session.ast().node_file(decl) else {
        return TsReturnReceiptOutcome::NotChecked {
            reason: "unresolved-type".to_string(),
            detail: "call signature declaration source file unavailable".to_string(),
        };
    };
    if let Some(u) = type_uncertainty(
        session,
        &[
            TypeRoot {
                ty,
                declaration: decl,
                file: call_file,
            },
            TypeRoot {
                ty,
                declaration: decl,
                file: decl_file,
            },
        ],
    ) {
        return TsReturnReceiptOutcome::NotChecked {
            reason: u.reason.as_str().to_string(),
            detail: u.detail,
        };
    }
    TsReturnReceiptOutcome::Received { return_type: text }
}

/// The declarations of one file, by the span a target names.
type SpanIndex = HashMap<(bool, u32, u32), Vec<NodeId>>;

// @topic ts-compiler-adapter
pub fn check_ts_return_receipts_with_session(
    session: &mut TsSession<'_>,
    targets: &[TsReturnReceiptTarget],
) -> Vec<TsReturnReceiptOutcome> {
    if targets.is_empty() {
        return Vec::new();
    }
    let mut indexes: HashMap<FileId, SpanIndex> = HashMap::new();
    targets
        .iter()
        .map(|target| {
            let Some(file) = session.file_for_path(&target.file) else {
                return TsReturnReceiptOutcome::NotChecked {
                    reason: "call-not-found".to_string(),
                    detail: format!(
                        "source file {} unavailable in TypeScript project",
                        target.file
                    ),
                };
            };
            let calls = indexes
                .entry(file)
                .or_insert_with(|| index_calls(session, file));
            let is_new = target.kind.as_deref() == Some("constructs");
            let matches: Vec<NodeId> = calls
                .get(&(is_new, target.line, target.column))
                .into_iter()
                .flatten()
                .copied()
                .filter(|&node| {
                    let span = session.node_span(node);
                    target.end_line.is_none_or(|el| el == span.end_line)
                        && target.end_column.is_none_or(|ec| ec == span.end_column)
                })
                .collect();
            let at = format!("{}:{}:{}", target.file, target.line, target.column);
            if matches.is_empty() {
                return TsReturnReceiptOutcome::NotChecked {
                    reason: "call-not-found".to_string(),
                    detail: format!("call expression not found at {at}"),
                };
            }
            if matches.len() > 1 {
                return TsReturnReceiptOutcome::NotChecked {
                    reason: "ambiguous-call".to_string(),
                    detail: format!("multiple call expressions match {at}"),
                };
            }
            receipt(session, matches[0])
        })
        .collect()
}
