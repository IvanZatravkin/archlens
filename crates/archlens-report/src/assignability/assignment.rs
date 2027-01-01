use archlens_tsrs::TsSession;
use archlens_types::{FileId, NodeId, SyntaxKind};
use serde::{Deserialize, Serialize};

use crate::ts_type_walk::{TypeRoot, type_uncertainty};

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsTypeTarget {
    pub file: String,
    pub line: u32,
    pub end_line: u32,
    pub name: String,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsAssignabilityCheck {
    pub key: String,
    pub source: TsTypeTarget,
    pub target: TsTypeTarget,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status")]
pub enum TsAssignabilityOutcome {
    #[serde(rename = "assignable", rename_all = "camelCase")]
    Assignable {
        key: String,
        source_type: String,
        target_type: String,
        identical: bool,
    },
    #[serde(rename = "not-assignable", rename_all = "camelCase")]
    NotAssignable {
        key: String,
        source_type: String,
        target_type: String,
        identical: bool,
    },
    #[serde(rename = "not-checked")]
    NotChecked {
        key: String,
        reason: String,
        detail: String,
    },
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsReturnReceiptTarget {
    pub file: String,
    pub line: u32,
    pub column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_column: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status")]
pub enum TsReturnReceiptOutcome {
    #[serde(rename = "received", rename_all = "camelCase")]
    Received { return_type: String },
    #[serde(rename = "not-received", rename_all = "camelCase")]
    NotReceived {
        detail: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        return_type: Option<String>,
    },
    #[serde(rename = "void-return", rename_all = "camelCase")]
    VoidReturn {
        detail: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        return_type: Option<String>,
    },
    #[serde(rename = "not-checked")]
    NotChecked { reason: String, detail: String },
}

fn find_declaration(
    session: &mut TsSession<'_>,
    file: FileId,
    target: &TsTypeTarget,
) -> Option<NodeId> {
    let in_range = |sess: &mut TsSession<'_>, node: NodeId| {
        let line = sess.node_span(node).line;
        line >= target.line && line <= target.end_line
    };
    let is_decl_file = session.read().is_declaration_file(file);
    let statements = session.ast().file_statements(file);

    let mut interfaces = Vec::new();
    let mut type_aliases = Vec::new();
    let mut classes = Vec::new();
    let mut enums = Vec::new();
    let mut functions = Vec::new();
    let mut variables = Vec::new();

    for stmt in statements {
        match session.read().node_kind(stmt) {
            SyntaxKind::InterfaceDeclaration => interfaces.push(stmt),
            SyntaxKind::TypeAliasDeclaration => type_aliases.push(stmt),
            SyntaxKind::ClassDeclaration => classes.push(stmt),
            SyntaxKind::EnumDeclaration => enums.push(stmt),
            SyntaxKind::FunctionDeclaration => {
                if session.read().node_has_body(stmt)
                    || is_decl_file
                    || session
                        .read()
                        .node_has_modifier(stmt, SyntaxKind::DeclareKeyword)
                {
                    functions.push(stmt);
                }
            }
            SyntaxKind::VariableStatement => {
                variables.extend(session.ast().node_variable_declarations(stmt));
            }
            _ => {}
        }
    }

    for decl in interfaces
        .into_iter()
        .chain(type_aliases)
        .chain(classes)
        .chain(enums)
        .chain(functions)
        .chain(variables)
    {
        let name_node = session.ast().node_declaration_name(decl);
        if let Some(name_node) = name_node {
            let name_kind = session.read().node_kind(name_node);
            let name = if name_kind == SyntaxKind::Identifier {
                session
                    .read()
                    .node_literal_text(name_node)
                    .unwrap_or_default()
            } else {
                session.read().node_text(name_node)
            };
            if name == target.name && in_range(session, decl) {
                return Some(decl);
            }
        }
    }

    // Match the public name before following aliases, including renamed and default re-exports.
    let module_sym = session.symbols().module_symbol(file)?;
    let exports = session.symbols().exports_of_module(module_sym);
    let exported = exports
        .into_iter()
        .find(|&sym| session.read().symbol_info(sym).name == target.name)?;
    let resolved = session.symbols().resolve_alias(exported)?;
    let resolved_decls = session.symbols().symbol_declarations(resolved);
    let exported_decls = session.symbols().symbol_declarations(exported);
    if resolved_decls.iter().any(Option::is_none) || exported_decls.iter().any(Option::is_none) {
        return None;
    }
    let nodes: Vec<NodeId> = resolved_decls
        .into_iter()
        .flatten()
        .map(|node| {
            let kind = session.read().node_kind(node);
            if kind == SyntaxKind::ExportAssignment {
                session.ast().node_expression(node).unwrap_or(node)
            } else {
                node
            }
        })
        .collect();
    nodes
        .iter()
        .copied()
        .find(|&node| {
            let node_file = session.ast().node_file(node);
            node_file == Some(file) && in_range(session, node)
        })
        .or_else(|| nodes.first().copied())
}

/// A declaration and the file that holds it, when the session has both.
type Found = Option<(FileId, NodeId)>;

// @topic ts-compiler-adapter
pub fn check_ts_assignability_with_session(
    session: &mut TsSession<'_>,
    checks: &[TsAssignabilityCheck],
) -> Vec<TsAssignabilityOutcome> {
    if checks.is_empty() {
        return Vec::new();
    }
    let pairs: Vec<(Found, Found)> = checks
        .iter()
        .map(|check| {
            let from = session
                .file_for_path(&check.source.file)
                .and_then(|f| find_declaration(session, f, &check.source).map(|d| (f, d)));
            let to = session
                .file_for_path(&check.target.file)
                .and_then(|f| find_declaration(session, f, &check.target).map(|d| (f, d)));
            (from, to)
        })
        .collect();

    checks
        .iter()
        .zip(pairs)
        .map(|(check, (from, to))| {
            let (Some((from_file, from_decl)), Some((to_file, to_decl))) = (from, to) else {
                let missing = if from.is_none() {
                    &check.source
                } else {
                    &check.target
                };
                return TsAssignabilityOutcome::NotChecked {
                    key: check.key.clone(),
                    reason: "declaration-not-found".to_string(),
                    detail: format!(
                        "declaration \"{}\" not found in {}:{}-{}",
                        missing.name, missing.file, missing.line, missing.end_line
                    ),
                };
            };

            let left = session.types().type_at_location(from_decl);
            let right = session.types().type_at_location(to_decl);
            let g0 = session.types().type_group(left);
            let g1 = session.types().type_group(right);
            let mut invalid = Vec::new();
            if g0.is_any || g0.is_error {
                invalid.push(format!("\"{}\"", check.source.name));
            }
            if g1.is_any || g1.is_error {
                invalid.push(format!("\"{}\"", check.target.name));
            }
            if !invalid.is_empty() {
                return TsAssignabilityOutcome::NotChecked {
                    key: check.key.clone(),
                    reason: "unresolved-type".to_string(),
                    detail: format!("TypeScript resolved {} to any", invalid.join(" and ")),
                };
            }

            if let Some(u) = type_uncertainty(
                session,
                &[
                    TypeRoot {
                        ty: left,
                        declaration: from_decl,
                        file: from_file,
                    },
                    TypeRoot {
                        ty: right,
                        declaration: to_decl,
                        file: to_file,
                    },
                ],
            ) {
                return TsAssignabilityOutcome::NotChecked {
                    key: check.key.clone(),
                    reason: u.reason.as_str().to_string(),
                    detail: u.detail,
                };
            }

            let identical = left == right;
            let assignable = identical || session.types().is_type_assignable_to(left, right);
            let source_type = g0
                .alias_symbol
                .map(|s| session.read().symbol_info(s).name)
                .unwrap_or_else(|| session.types().format_type_at(left, from_decl));
            let target_type = g1
                .alias_symbol
                .map(|s| session.read().symbol_info(s).name)
                .unwrap_or_else(|| session.types().format_type_at(right, to_decl));

            if assignable {
                TsAssignabilityOutcome::Assignable {
                    key: check.key.clone(),
                    source_type,
                    target_type,
                    identical,
                }
            } else {
                TsAssignabilityOutcome::NotAssignable {
                    key: check.key.clone(),
                    source_type,
                    target_type,
                    identical,
                }
            }
        })
        .collect()
}
