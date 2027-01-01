use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use rustc_hash::FxHashSet;

pub(super) fn operand_of(session: &mut TsSession<'_>, mut node: NodeId) -> NodeId {
    loop {
        match session.read().node_kind(node) {
            SyntaxKind::ParenthesizedExpression
            | SyntaxKind::AsExpression
            | SyntaxKind::TypeAssertionExpression
            | SyntaxKind::NonNullExpression
            | SyntaxKind::SatisfiesExpression => {
                let Some(inner) = session.ast().node_expression(node) else {
                    return node;
                };
                node = inner;
            }
            _ => return node,
        }
    }
}

pub(super) fn access_root(session: &mut TsSession<'_>, mut node: NodeId) -> NodeId {
    loop {
        match session.read().node_kind(node) {
            SyntaxKind::PropertyAccessExpression | SyntaxKind::ElementAccessExpression => {
                let Some(inner) = session.ast().node_expression(node) else {
                    return node;
                };
                node = inner;
            }
            SyntaxKind::QualifiedName => {
                let Some((left, _)) = session.ast().node_qualified_name_parts(node) else {
                    return node;
                };
                node = left;
            }
            _ => return node,
        }
    }
}

pub(super) fn literal_key(session: &mut TsSession<'_>, node: NodeId) -> Option<NodeId> {
    if session.read().node_kind(node) != SyntaxKind::ElementAccessExpression {
        return None;
    }
    let key = session.ast().node_element_access_arg(node)?;
    let kk = session.read().node_kind(key);
    (kk.is_string_literal_like() || kk == SyntaxKind::NumericLiteral).then_some(key)
}

pub(super) fn mark_access(
    session: &mut TsSession<'_>,
    mut node: NodeId,
    handled: &mut FxHashSet<NodeId>,
    mark_root: bool,
) {
    loop {
        match session.read().node_kind(node) {
            SyntaxKind::QualifiedName => {
                handled.insert(node);
                let Some((left, right)) = session.ast().node_qualified_name_parts(node) else {
                    return;
                };
                handled.insert(right);
                node = left;
            }
            SyntaxKind::PropertyAccessExpression => {
                handled.insert(node);
                if let Some(name) = session.ast().node_property_access_name(node) {
                    handled.insert(name);
                }
                let Some(expr) = session.ast().node_expression(node) else {
                    return;
                };
                node = expr;
            }
            SyntaxKind::ElementAccessExpression => {
                handled.insert(node);
                if let Some(key) = literal_key(session, node) {
                    handled.insert(key);
                }
                let Some(expr) = session.ast().node_expression(node) else {
                    return;
                };
                node = expr;
            }
            _ => break,
        }
    }
    if mark_root {
        handled.insert(node);
    }
}

pub(super) fn is_reference(session: &mut TsSession<'_>, node: NodeId) -> bool {
    match session.read().node_kind(node) {
        SyntaxKind::PropertyAccessExpression
        | SyntaxKind::QualifiedName
        | SyntaxKind::ShorthandPropertyAssignment => return true,
        SyntaxKind::ElementAccessExpression => return literal_key(session, node).is_some(),
        SyntaxKind::Identifier => {}
        _ => return false,
    }
    let Some(parent) = session.ast().node_parent(node) else {
        return false;
    };
    let pk = session.read().node_kind(parent);
    if matches!(
        pk,
        SyntaxKind::ImportSpecifier
            | SyntaxKind::ExportSpecifier
            | SyntaxKind::ImportClause
            | SyntaxKind::NamespaceImport
            | SyntaxKind::NamespaceExport
            | SyntaxKind::ImportEqualsDeclaration
            | SyntaxKind::JsxAttribute
            | SyntaxKind::JsxNamespacedName
            | SyntaxKind::MetaProperty
            | SyntaxKind::LabeledStatement
            | SyntaxKind::BreakStatement
            | SyntaxKind::ContinueStatement
    ) {
        return false;
    }
    if pk == SyntaxKind::BindingElement
        && let Some((prop, _, _)) = session.ast().node_binding_element_parts(parent)
        && prop == Some(node)
    {
        return false;
    }
    if pk == SyntaxKind::QualifiedName
        && let Some((_, right)) = session.ast().node_qualified_name_parts(parent)
        && right == node
    {
        return false;
    }
    if session.ast().node_property_access_name(parent) == Some(node) {
        return false;
    }
    session.ast().node_declaration_name(parent) != Some(node)
}

pub(super) fn is_hidden_member(session: &mut TsSession<'_>, node: NodeId) -> bool {
    if let Some(name) = session.ast().node_declaration_name(node)
        && session.read().node_kind(name) == SyntaxKind::PrivateIdentifier
    {
        return true;
    }
    session
        .read()
        .node_has_modifier(node, SyntaxKind::PrivateKeyword)
        || session
            .read()
            .node_has_modifier(node, SyntaxKind::ProtectedKeyword)
}

// ---------------------------------------------------------------------------
// Phase 1: Declaration index (`declarations.js`)
// ---------------------------------------------------------------------------
