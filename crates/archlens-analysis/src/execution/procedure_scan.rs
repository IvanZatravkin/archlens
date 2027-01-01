use std::collections::HashMap;

use archlens_core::model::ExecutionProcedure;
use archlens_core::model::Location;
use archlens_core::projection::id_of;
use archlens_tsrs::TsSession;
use archlens_types::ts_types::DeclRef;
use archlens_types::{FileId, NodeId, SyntaxKind};
use indexmap::IndexMap;

use super::index_keys::{self, ProcedureKey};
use super::targets;

pub(super) struct IndexedProcedure {
    pub(super) fact: ExecutionProcedure,
    pub(super) node: NodeId,
    pub(super) body: NodeId,
    pub(super) is_fn: bool,
    pub(super) is_class_init: bool,
}

pub(super) struct ModuleImportTarget {
    pub(super) target: String,
    pub(super) location: Location,
}

pub(super) enum ProcedureCandidate {
    Module(NodeId),
    ClassInitializer(NodeId),
    Function { node: NodeId, body: NodeId },
}

pub(super) fn scan_module(
    session: &mut TsSession<'_>,
    file_id: FileId,
    mut discover: impl FnMut(&mut TsSession<'_>, ProcedureCandidate),
) {
    let root = session.ast().file_root_node(file_id);
    discover(session, ProcedureCandidate::Module(root));
    for node in session.ast().collect_preorder(file_id) {
        let kind = session.read().node_kind(node);
        if kind.is_class_like() {
            discover(session, ProcedureCandidate::ClassInitializer(node));
        }
        if kind.is_function_like()
            && let Some(body) = session.ast().node_body(node)
        {
            discover(session, ProcedureCandidate::Function { node, body });
        }
    }
}

pub(super) fn declaration_at<'a>(
    decl_by_pos: &'a HashMap<(String, u32), DeclRef>,
    session: &mut TsSession<'_>,
    node: NodeId,
) -> Option<&'a DeclRef> {
    if matches!(
        session.read().node_kind(node),
        SyntaxKind::PropertyAccessExpression
            | SyntaxKind::ElementAccessExpression
            | SyntaxKind::CallExpression
            | SyntaxKind::TaggedTemplateExpression
            | SyntaxKind::BinaryExpression
            | SyntaxKind::ConditionalExpression
            | SyntaxKind::AsExpression
            | SyntaxKind::SatisfiesExpression
            | SyntaxKind::NonNullExpression
            | SyntaxKind::PostfixUnaryExpression
            | SyntaxKind::ExpressionWithTypeArguments
    ) {
        return None;
    }
    let span = session.node_span(node);
    decl_by_pos.get(&(span.file, span.start))
}

pub(super) fn class_initializer(
    decl_by_pos: &HashMap<(String, u32), DeclRef>,
    session: &mut TsSession<'_>,
    node: NodeId,
) -> (String, IndexedProcedure) {
    let span = session.node_span(node);
    let class_ref = declaration_at(decl_by_pos, session, node).cloned();
    let class_id = class_ref.as_ref().map(id_of).unwrap_or_else(|| {
        index_keys::procedure_key(ProcedureKey::ClassFallback {
            file: &span.file,
            start: span.start,
        })
    });
    let id = index_keys::procedure_key(ProcedureKey::Initializer(&class_id));
    let name_node = session.ast().node_declaration_name(node);
    let name = name_node
        .and_then(|declaration| session.read().node_literal_text(declaration))
        .unwrap_or_else(|| "class".to_string());
    let fact = ExecutionProcedure {
        id: id.clone(),
        symbol_id: None,
        name: format!("{name} fields"),
        file: span.file.clone(),
        kind: "initializer".to_string(),
        location: Location::from(&span),
    };
    (
        id,
        IndexedProcedure {
            fact,
            node,
            body: node,
            is_fn: false,
            is_class_init: true,
        },
    )
}

pub(super) fn discover_procedure(
    session: &mut TsSession<'_>,
    decl_by_pos: &HashMap<(String, u32), DeclRef>,
    procedure_at: &HashMap<NodeId, String>,
    callback_counts: &HashMap<String, usize>,
    candidate: ProcedureCandidate,
) -> (String, Option<IndexedProcedure>) {
    let (node, body, is_fn, is_class_init) = match candidate {
        ProcedureCandidate::Module(node) => (node, node, false, false),
        ProcedureCandidate::ClassInitializer(node) => (node, node, false, true),
        ProcedureCandidate::Function { node, body } => (node, body, true, false),
    };
    if let Some(existing) = procedure_at.get(&node) {
        return (existing.clone(), None);
    }
    let kind = session.read().node_kind(node);
    let is_module = kind == SyntaxKind::SourceFile;
    let span = session.node_span(node);
    let mut decl_ref = if is_module {
        None
    } else {
        declaration_at(decl_by_pos, session, node).cloned()
    };
    if decl_ref.is_none()
        && matches!(
            kind,
            SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
        )
        && let Some(parent) = session.ast().node_parent(node)
        && matches!(
            session.read().node_kind(parent),
            SyntaxKind::VariableDeclaration | SyntaxKind::PropertyDeclaration
        )
    {
        decl_ref = declaration_at(decl_by_pos, session, parent).cloned();
    }

    let id = if is_module {
        index_keys::procedure_key(ProcedureKey::Module(&span.file))
    } else if let Some(ref declaration) = decl_ref {
        id_of(declaration)
    } else {
        let mut owner = session.ast().node_parent(node);
        while let Some(current) = owner {
            if procedure_at.contains_key(&current) {
                break;
            }
            owner = session.ast().node_parent(current);
        }
        let parent_id = owner
            .and_then(|owner| procedure_at.get(&owner).cloned())
            .unwrap_or_else(|| index_keys::procedure_key(ProcedureKey::Module(&span.file)));
        let preceding = callback_counts.get(&parent_id).copied().unwrap_or(0);
        if is_class_init {
            let class_id = declaration_at(decl_by_pos, session, node)
                .map(id_of)
                .unwrap_or_else(|| span.file.clone());
            index_keys::procedure_key(ProcedureKey::Initializer(&class_id))
        } else {
            index_keys::procedure_key(ProcedureKey::Callback {
                parent: &parent_id,
                ordinal: preceding + 1,
            })
        }
    };

    let proc_kind = if is_module {
        "module"
    } else if is_class_init {
        "initializer"
    } else if decl_ref.is_some() {
        "callable"
    } else {
        "callback"
    };
    let name = if let Some(ref declaration) = decl_ref {
        declaration.qualified_name.clone()
    } else if is_module {
        span.file.clone()
    } else if is_class_init {
        "Instance initialization".to_string()
    } else {
        "Callback".to_string()
    };
    let fact = ExecutionProcedure {
        id: id.clone(),
        symbol_id: decl_ref.as_ref().map(id_of),
        name,
        file: span.file.clone(),
        kind: proc_kind.to_string(),
        location: Location::from(&span),
    };
    (
        id,
        Some(IndexedProcedure {
            fact,
            node,
            body,
            is_fn,
            is_class_init,
        }),
    )
}

pub(super) fn module_imports(
    source_map: &IndexMap<String, FileId>,
    session: &mut TsSession<'_>,
    file_id: FileId,
) -> Vec<ModuleImportTarget> {
    let mut imports = Vec::new();
    for stmt in session.ast().file_statements(file_id) {
        let kind = session.read().node_kind(stmt);
        if kind == SyntaxKind::ImportDeclaration {
            if let Some((name, named, is_type_only)) = session.ast().node_import_clause(stmt) {
                if is_type_only {
                    continue;
                }
                if name.is_none()
                    && let Some(named) = named
                    && session.read().node_kind(named) == SyntaxKind::NamedImports
                {
                    let elements = session.ast().node_named_exports_or_imports(named);
                    if !elements.is_empty()
                        && elements
                            .iter()
                            .all(|&element| session.read().node_is_type_only(element))
                    {
                        continue;
                    }
                }
            }
            if let Some(specifier) = session.ast().node_import_export_specifier(stmt)
                && let Some(target_path) =
                    targets::module_target_path(source_map, session, specifier)
            {
                let span = session.node_span(stmt);
                imports.push(ModuleImportTarget {
                    target: index_keys::procedure_key(ProcedureKey::Module(&target_path)),
                    location: Location::from(&span),
                });
            }
        } else if kind == SyntaxKind::ExportDeclaration
            && !session.read().node_is_type_only(stmt)
            && let Some(specifier) = session.ast().node_import_export_specifier(stmt)
        {
            if let Some(clause) = session.ast().node_export_clause(stmt)
                && session.read().node_kind(clause) == SyntaxKind::NamedExports
            {
                let elements = session.ast().node_named_exports_or_imports(clause);
                if !elements.is_empty()
                    && elements
                        .iter()
                        .all(|&element| session.read().node_is_type_only(element))
                {
                    continue;
                }
            }
            if let Some(target_path) = targets::module_target_path(source_map, session, specifier) {
                let span = session.node_span(stmt);
                imports.push(ModuleImportTarget {
                    target: index_keys::procedure_key(ProcedureKey::Module(&target_path)),
                    location: Location::from(&span),
                });
            }
        }
    }
    imports
}
