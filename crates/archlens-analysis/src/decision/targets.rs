use std::collections::HashMap;

use archlens_tsrs::TsSession;
use archlens_types::ts_types::{DeclRef, DeclarationEvidence, SymbolObservation};
use archlens_types::{NodeId, SymbolId, SyntaxKind};
use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};

use super::syntax::{is_const_decl_list, unwrap_expr};

pub(super) struct DeclIndex<'a> {
    by_start: HashMap<(String, u32), Vec<&'a DeclarationEvidence>>,
}

impl<'a> DeclIndex<'a> {
    pub(super) fn new(declarations: &'a [DeclarationEvidence]) -> Self {
        let mut by_start: HashMap<(String, u32), Vec<&'a DeclarationEvidence>> = HashMap::new();
        for decl in declarations {
            by_start
                .entry((decl.decl_ref.file.clone(), decl.decl_ref.start))
                .or_default()
                .push(decl);
        }
        Self { by_start }
    }

    pub(super) fn declaration_at(
        &self,
        session: &mut TsSession<'_>,
        node: NodeId,
    ) -> Option<&'a DeclarationEvidence> {
        let span = session.node_span(node);
        let candidates = self.by_start.get(&(span.file, span.start))?;
        let kind = session.read().node_kind(node);
        candidates
            .iter()
            .copied()
            .find(|d| d.location.end == span.end && decl_kind_matches(&d.decl_ref.kind, kind))
            .or_else(|| {
                candidates
                    .iter()
                    .copied()
                    .find(|d| decl_kind_matches(&d.decl_ref.kind, kind))
            })
    }

    fn matches_target(&self, session: &mut TsSession<'_>, node: NodeId, target: &DeclRef) -> bool {
        let Some(decl) = self.declaration_at(session, node) else {
            return false;
        };
        decl.decl_ref.file == target.file
            && decl.decl_ref.kind == target.kind
            && decl.decl_ref.start == target.start
    }
}

fn decl_kind_matches(decl_kind: &str, syntax_kind: SyntaxKind) -> bool {
    match syntax_kind {
        SyntaxKind::FunctionDeclaration | SyntaxKind::FunctionExpression => decl_kind == "function",
        SyntaxKind::MethodDeclaration | SyntaxKind::MethodSignature => decl_kind == "method",
        SyntaxKind::Constructor => decl_kind == "constructor",
        SyntaxKind::GetAccessor => {
            matches!(decl_kind, "getter" | "accessor" | "method" | "property")
        }
        SyntaxKind::SetAccessor => {
            matches!(decl_kind, "setter" | "accessor" | "method" | "property")
        }
        SyntaxKind::PropertyDeclaration | SyntaxKind::PropertySignature => decl_kind == "property",
        SyntaxKind::VariableDeclaration => matches!(decl_kind, "variable" | "const" | "function"),
        SyntaxKind::ClassDeclaration | SyntaxKind::ClassExpression => decl_kind == "class",
        SyntaxKind::InterfaceDeclaration => decl_kind == "interface",
        SyntaxKind::TypeAliasDeclaration | SyntaxKind::JSTypeAliasDeclaration => {
            decl_kind == "type"
        }
        SyntaxKind::EnumDeclaration => decl_kind == "enum",
        SyntaxKind::EnumMember => decl_kind == "enum-member",
        SyntaxKind::ModuleDeclaration => matches!(decl_kind, "namespace" | "module"),
        SyntaxKind::Parameter => decl_kind == "parameter",
        _ => false,
    }
}

pub(super) fn value_symbol_of(session: &mut TsSession<'_>, node: NodeId) -> Option<SymbolId> {
    if let Some(parent) = session.ast().node_parent(node)
        && session.read().node_kind(parent) == SyntaxKind::ShorthandPropertyAssignment
        && session.ast().node_declaration_name(parent) == Some(node)
    {
        return session.symbols().shorthand_value_symbol(parent);
    }
    session.symbols().symbol_at_location(node)
}

pub(super) fn source_rel_path(session: &mut TsSession<'_>, node: NodeId) -> Option<String> {
    let file = session.ast().node_file(node)?;
    if session.is_library_file(file) {
        None
    } else {
        session.file_relative_path(file)
    }
}

pub(super) fn is_external_decl_source(session: &mut TsSession<'_>, decl: NodeId) -> bool {
    let Some(file) = session.ast().node_file(decl) else {
        return false;
    };
    session.is_library_file(file)
        || session.is_external_library_file(file)
        || session.file_relative_path(file).is_none()
}

fn declaration_target(
    session: &mut TsSession<'_>,
    decl: NodeId,
    definitions: &FxHashMap<NodeId, String>,
    functions: &IndexMap<String, NodeId>,
) -> Option<String> {
    if let Some(direct) = definitions.get(&decl)
        && functions.contains_key(direct)
    {
        return Some(direct.clone());
    }
    let kind = session.read().node_kind(decl);
    if matches!(
        kind,
        SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
    ) && let Some(parent) = session.ast().node_parent(decl)
        && let Some(parent_id) = definitions.get(&parent)
        && functions.contains_key(parent_id)
    {
        return Some(parent_id.clone());
    }
    None
}

fn matches_decision_target(
    session: &mut TsSession<'_>,
    decl_index: &DeclIndex<'_>,
    target: &DeclRef,
    call: NodeId,
    body: NodeId,
) -> bool {
    let body_kind = session.read().node_kind(body);
    let owner = if matches!(
        body_kind,
        SyntaxKind::Constructor | SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
    ) {
        session.ast().node_parent(body)
    } else {
        Some(body)
    };
    if decl_index.matches_target(session, body, target)
        || owner.is_some_and(|o| decl_index.matches_target(session, o, target))
    {
        return true;
    }
    let call_kind = session.read().node_kind(call);
    if target.kind != "variable"
        || !matches!(
            call_kind,
            SyntaxKind::CallExpression | SyntaxKind::NewExpression
        )
    {
        return false;
    }
    let Some(expr) = session.ast().node_expression(call) else {
        return false;
    };
    let mut seen: FxHashSet<NodeId> = FxHashSet::default();
    let mut operand = unwrap_expr(session, expr);
    while !seen.contains(&operand) {
        let op_kind = session.read().node_kind(operand);
        let sym_node = match op_kind {
            SyntaxKind::Identifier => operand,
            SyntaxKind::PropertyAccessExpression => {
                let Some(name) = session.ast().node_property_access_name(operand) else {
                    return false;
                };
                name
            }
            _ => return false,
        };
        let Some(raw) = session.symbols().symbol_at_location(sym_node) else {
            return false;
        };
        let Some(symbol) = session.symbols().resolve_alias(raw) else {
            return false;
        };
        let decls = session.symbols().symbol_declarations(symbol);
        if decls.is_empty() || decls.iter().any(Option::is_none) {
            return false;
        }
        let present: Vec<NodeId> = decls.into_iter().flatten().collect();
        if !seen.is_empty()
            && (present.contains(&body) || owner.is_some_and(|o| present.contains(&o)))
        {
            return present.into_iter().all(|node| {
                node == body
                    || owner == Some(node)
                    || (matches!(
                        session.read().node_kind(node),
                        SyntaxKind::FunctionDeclaration | SyntaxKind::MethodDeclaration
                    ) && !session.read().node_has_body(node))
            });
        }
        if present.len() != 1 {
            return false;
        }
        let alias = present[0];
        if seen.is_empty() && !decl_index.matches_target(session, alias, target) {
            return false;
        }
        if session.read().node_kind(alias) != SyntaxKind::VariableDeclaration {
            return false;
        }
        let Some(list) = session.ast().node_parent(alias) else {
            return false;
        };
        if session.read().node_kind(list) != SyntaxKind::VariableDeclarationList
            || !is_const_decl_list(session, list)
        {
            return false;
        }
        let Some(init) = session.ast().node_variable_initializer(alias) else {
            return false;
        };
        seen.insert(operand);
        operand = unwrap_expr(session, init);
    }
    false
}

pub(super) fn resolve_call<'a>(
    session: &mut TsSession<'_>,
    call_sites: &HashMap<(String, u32, u32, String), &'a SymbolObservation>,
    decl_index: &DeclIndex<'a>,
    definitions: &FxHashMap<NodeId, String>,
    functions: &IndexMap<String, NodeId>,
    node: NodeId,
) -> Option<String> {
    let span = session.node_span(node);
    let kind = if session.read().node_kind(node) == SyntaxKind::NewExpression {
        "construct"
    } else {
        "call"
    };
    let site = call_sites.get(&(span.file, span.start, span.end, kind.to_string()))?;
    let target = site.target.as_ref()?;
    if site.reason.is_some() || site.candidates.is_some() {
        return None;
    }
    let sig = session.symbols().resolved_signature(node)?;
    let decl = session.symbols().signature_declaration(sig)?;
    let candidate = declaration_target(session, decl, definitions, functions)?;
    let body = *functions.get(&candidate)?;
    if matches_decision_target(session, decl_index, target, node, body) {
        Some(candidate)
    } else {
        None
    }
}
