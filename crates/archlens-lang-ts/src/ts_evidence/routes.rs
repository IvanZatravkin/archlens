use archlens_tsrs::{TsSession, is_node_builtin};
use archlens_types::{EngineSnapshot, FileId, NodeId, SyntaxKind};
use rustc_hash::FxHashSet;

use crate::ts_syntax::import_literal;
use archlens_types::ts_types::{SymbolRoute, WorkerEntryRef};

use super::answers::Answers;
use super::paths::{installed_path, package_name_of};
use super::references::access_root;
use super::syntax::is_valid_worker_specifier;

fn literal_for(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    operand: NodeId,
) -> Option<NodeId> {
    let sym = answers.symbol_of(session, operand)?;
    let decls = answers.declarations(session, Some(sym));
    for decl in decls {
        if let Some(lit) = import_literal(session, decl) {
            return Some(lit);
        }
    }
    None
}

pub(super) fn package_of(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    answers: &mut Answers,
    operand: NodeId,
    target: Option<NodeId>,
) -> Option<String> {
    if let Some(tgt) = target {
        let source = session.ast().node_file(tgt)?;
        if session.is_library_file(source) {
            return None;
        }
        let raw_path = session.file_path(source);
        let logical = snapshot
            .links
            .get(&raw_path)
            .map(|s| s.as_str())
            .unwrap_or(&raw_path);
        let inst = installed_path(logical)?;
        return Some(package_name_of(inst));
    }
    let lit = literal_for(session, answers, operand)?;
    let spec = session.read().node_literal_text(lit)?;
    if spec.starts_with('.')
        || spec.starts_with('/')
        || spec.starts_with('#')
        || is_node_builtin(&spec)
    {
        return None;
    }
    Some(package_name_of(&spec))
}

pub(super) fn route_for(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    sources: &FxHashSet<FileId>,
    operand: NodeId,
    target: Option<NodeId>,
) -> Option<SymbolRoute> {
    let tgt = target?;
    let tgt_file = session.ast().node_file(tgt)?;
    if !sources.contains(&tgt_file) {
        return None;
    }
    let implementation_file = session.file_path(tgt_file);
    let op_file = session.ast().node_file(operand);
    if op_file == Some(tgt_file) {
        return Some(SymbolRoute {
            specifier: String::new(),
            entry_file: None,
            implementation_file,
            via: "local".to_string(),
        });
    }
    let root = access_root(session, operand);
    let Some(lit) = literal_for(session, answers, root) else {
        return Some(SymbolRoute {
            specifier: String::new(),
            entry_file: None,
            implementation_file,
            via: "unknown".to_string(),
        });
    };
    let spec = session.read().node_literal_text(lit).unwrap_or_default();
    let entry_file = session.resolution_of(lit).file;
    let via = match entry_file.as_deref() {
        None => "unknown",
        Some(ef) if ef == implementation_file => "direct",
        Some(_) => "reexport",
    };
    Some(SymbolRoute {
        specifier: spec,
        entry_file,
        implementation_file,
        via: via.to_string(),
    })
}

pub(super) fn worker_entry(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    node: NodeId,
    sources: &FxHashSet<FileId>,
) -> Option<WorkerEntryRef> {
    if session.read().node_kind(node) != SyntaxKind::NewExpression {
        return None;
    }
    let expr = session.ast().node_expression(node)?;
    if session.read().node_kind(expr) != SyntaxKind::Identifier {
        return None;
    }
    let (url_expr, lit) = worker_url(session, node)?;
    let captured = |sess: &mut TsSession<'_>, ans: &mut Answers, ident: NodeId| -> bool {
        let Some(sym) = ans.symbol_of(sess, ident) else {
            return false;
        };
        ans.declarations(sess, Some(sym)).into_iter().any(|d| {
            sess.ast()
                .node_file(d)
                .is_some_and(|f| sources.contains(&f))
        })
    };
    if captured(session, answers, expr) || captured(session, answers, url_expr) {
        return None;
    }
    Some(WorkerEntryRef {
        specifier: session.read().node_literal_text(lit)?,
    })
}

fn worker_url(session: &mut TsSession<'_>, node: NodeId) -> Option<(NodeId, NodeId)> {
    let url = *session.ast().node_call_arguments(node).first()?;
    let (expr, lit) = url_arguments(session, url)?;
    if !session.read().node_kind(lit).is_string_literal_like() {
        return None;
    }
    let spec = session.read().node_literal_text(lit)?;
    is_valid_worker_specifier(&spec).then_some((expr, lit))
}

pub(super) fn url_arguments(session: &mut TsSession<'_>, url: NodeId) -> Option<(NodeId, NodeId)> {
    if session.read().node_kind(url) != SyntaxKind::NewExpression {
        return None;
    }
    let expr = session.ast().node_expression(url)?;
    let args = session.ast().node_call_arguments(url);
    let &[lit, base] = args.as_slice() else {
        return None;
    };
    if session.read().node_kind(expr) != SyntaxKind::Identifier
        || session.read().node_literal_text(expr).as_deref() != Some("URL")
        || !import_meta_url(session, base)
    {
        return None;
    }
    Some((expr, lit))
}

pub(super) fn import_meta_url(session: &mut TsSession<'_>, base: NodeId) -> bool {
    session
        .ast()
        .node_property_access_name(base)
        .is_some_and(|name| session.read().node_text(name) == "url")
        && session
            .ast()
            .node_expression(base)
            .is_some_and(|expr| session.read().node_meta_property_is_import(expr))
}
