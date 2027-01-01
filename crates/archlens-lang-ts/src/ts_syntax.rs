//! Syntax shared by the TypeScript evidence collector and Node loader binding analysis.

use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};

pub(crate) fn find_ancestor<F>(
    session: &mut TsSession<'_>,
    node: NodeId,
    mut pred: F,
) -> Option<NodeId>
where
    F: FnMut(&mut TsSession<'_>, NodeId) -> bool,
{
    let mut current = Some(node);
    while let Some(n) = current {
        if pred(session, n) {
            return Some(n);
        }
        current = session.ast().node_parent(n);
    }
    None
}

pub(crate) fn import_literal(session: &mut TsSession<'_>, node: NodeId) -> Option<NodeId> {
    let decl = find_ancestor(session, node, |s, n| {
        matches!(
            s.read().node_kind(n),
            SyntaxKind::ImportDeclaration | SyntaxKind::ImportEqualsDeclaration
        )
    })?;
    let lit = session.ast().node_import_export_specifier(decl)?;
    session
        .read()
        .node_kind(lit)
        .is_string_literal_like()
        .then_some(lit)
}
