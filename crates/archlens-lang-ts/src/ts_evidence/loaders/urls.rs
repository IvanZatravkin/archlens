use archlens_tsrs::TsSession;
use archlens_types::{DeclListKind, NodeId, SyntaxKind};

use super::super::references::operand_of;
use super::super::routes::url_arguments;
use super::super::syntax::is_valid_worker_specifier;
use crate::require_binding::local_bindings;

fn constant(session: &mut TsSession<'_>, name: NodeId) -> Result<Option<NodeId>, String> {
    if session.read().node_kind(name) == SyntaxKind::Identifier
        && let [decl] = local_bindings(session, name)?[..]
        && session.read().node_kind(decl) == SyntaxKind::VariableDeclaration
        && let Some(list) = session.ast().node_parent(decl)
        && session.read().node_decl_list_kind(list) == Some(DeclListKind::Const)
        && let Some(init) = session.ast().node_variable_initializer(decl)
    {
        return Ok(Some(operand_of(session, init)));
    }
    Ok(None)
}

pub(in super::super) fn served_literal(
    session: &mut TsSession<'_>,
    arg: NodeId,
) -> Result<Option<NodeId>, String> {
    let value = constant(session, arg)?.unwrap_or(arg);
    Ok((session.read().node_kind(value).is_string_literal_like()
        && session
            .read()
            .node_literal_text(value)
            .is_some_and(|s| s.starts_with('/') && !s.starts_with("//")))
    .then_some(value))
}

pub(super) fn worker_target(
    session: &mut TsSession<'_>,
    worker: NodeId,
    nodes: &[NodeId],
    browser: bool,
) -> Result<NodeId, String> {
    let Some(&arg) = session.ast().node_call_arguments(worker).first() else {
        return Ok(worker);
    };
    let arg = operand_of(session, arg);
    if browser && let Some(literal) = served_literal(session, arg)? {
        return Ok(literal);
    }
    let mut url = arg;
    let mut parameter = None;
    if let Some(init) = constant(session, arg)? {
        // A const URL object is mutable. Reject exports, mutations and escapes
        // by requiring this launch to be its only use.
        let [decl] = local_bindings(session, arg)?[..] else {
            return Ok(worker);
        };
        let name = session.ast().node_declaration_name(decl);
        let text = session.read().node_literal_text(arg);
        if session
            .ast()
            .node_parent(decl)
            .and_then(|list| session.ast().node_parent(list))
            .is_some_and(|stmt| {
                session
                    .read()
                    .node_has_modifier(stmt, SyntaxKind::ExportKeyword)
            })
            || nodes.iter().any(|&n| {
                n != arg
                    && Some(n) != name
                    && session.read().node_kind(n) == SyntaxKind::Identifier
                    && session.read().node_literal_text(n) == text
            })
        {
            return Ok(worker);
        }
        url = init;
    } else if session.read().node_kind(arg) == SyntaxKind::CallExpression {
        // Only the local, single-expression form p => new URL(p, import.meta.url).
        let Some(callee) = session.ast().node_expression(arg) else {
            return Ok(worker);
        };
        let Some(helper) = constant(session, callee)? else {
            return Ok(worker);
        };
        if session.read().node_kind(helper) != SyntaxKind::ArrowFunction
            || session
                .read()
                .node_has_modifier(helper, SyntaxKind::AsyncKeyword)
        {
            return Ok(worker);
        }
        let [param] = session.ast().node_parameters(helper)[..] else {
            return Ok(worker);
        };
        let [lit] = session.ast().node_call_arguments(arg)[..] else {
            return Ok(worker);
        };
        let Some(body) = session.ast().node_body(helper) else {
            return Ok(worker);
        };
        if session.read().node_text(param).starts_with("...") {
            return Ok(worker);
        }
        url = operand_of(session, body);
        parameter = Some((param, lit));
    }
    let Some((constructor, path)) = url_arguments(session, url) else {
        return Ok(worker);
    };
    let lit = match parameter {
        Some((param, lit))
            if session.read().node_kind(path) == SyntaxKind::Identifier
                && local_bindings(session, path)? == [param] =>
        {
            lit
        }
        Some(_) => return Ok(worker),
        None => constant(session, path)?.unwrap_or(path),
    };
    if local_bindings(session, constructor)?.is_empty()
        && session.read().node_kind(lit).is_string_literal_like()
        && session.read().node_literal_text(lit).is_some_and(|s| {
            (is_valid_worker_specifier(&s) && !s.contains('%'))
                || (browser && s.starts_with('/') && !s.starts_with("//"))
        })
    {
        return Ok(lit);
    }
    Ok(worker)
}
