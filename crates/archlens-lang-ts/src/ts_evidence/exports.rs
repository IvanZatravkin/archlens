use std::collections::HashSet;

use archlens_tsrs::TsSession;
use archlens_types::{BinaryOpKind, FileId, NodeId, SyntaxKind};
use indexmap::IndexMap;

use super::answers::Answers;
use super::paths::is_js_file;

struct ExportSite {
    node: NodeId,
    type_only: bool,
}

pub(super) struct ExportRow {
    pub(super) name: String,
    pub(super) node: NodeId,
    pub(super) type_only: bool,
    pub(super) declaration: Option<NodeId>,
    pub(super) module_namespace: bool,
    pub(super) incomplete: bool,
}

fn export_sites(
    session: &mut TsSession<'_>,
    source: FileId,
    answers: &Answers,
) -> (IndexMap<String, ExportSite>, IndexMap<String, ExportSite>) {
    let mut explicit: IndexMap<String, ExportSite> = IndexMap::new();
    let mut stars: IndexMap<String, ExportSite> = IndexMap::new();

    for stmt in session.ast().file_statements(source) {
        let sk = session.read().node_kind(stmt);
        if sk == SyntaxKind::ExportAssignment {
            let key = if session.read().node_is_export_equals(stmt) {
                "export="
            } else {
                "default"
            };
            explicit.insert(
                key.to_string(),
                ExportSite {
                    node: stmt,
                    type_only: false,
                },
            );
            continue;
        }
        if sk != SyntaxKind::ExportDeclaration {
            continue;
        }
        if let Some(clause) = session.ast().node_export_clause(stmt) {
            let ck = session.read().node_kind(clause);
            if ck == SyntaxKind::NamedExports {
                for item in session.ast().node_named_exports_or_imports(clause) {
                    if let Some(nm) = session.ast().node_declaration_name(item) {
                        let name = session
                            .read()
                            .node_literal_text(nm)
                            .unwrap_or_else(|| session.read().node_text(nm));
                        let type_only = session.read().node_is_type_only(stmt)
                            || session.read().node_is_type_only(item);
                        explicit.insert(
                            name,
                            ExportSite {
                                node: item,
                                type_only,
                            },
                        );
                    }
                }
            } else if ck == SyntaxKind::NamespaceExport
                && let Some(nm) = session.ast().node_declaration_name(clause)
            {
                let name = session
                    .read()
                    .node_literal_text(nm)
                    .unwrap_or_else(|| session.read().node_text(nm));
                explicit.insert(
                    name,
                    ExportSite {
                        node: clause,
                        type_only: session.read().node_is_type_only(stmt),
                    },
                );
            }
        } else if let Some(spec) = session.ast().node_import_export_specifier(stmt) {
            let target = session.resolution_of(spec);
            if let Some(rel) = target.file
                && let Some(imported) = session.file_for_path(&rel)
                && let Some(exps) = answers.exports_cached(imported)
            {
                let stmt_type_only = session.read().node_is_type_only(stmt);
                for &exp_sym in exps {
                    let name = session.read().symbol_info(exp_sym).name;
                    if name == "default" || stars.get(&name).is_some_and(|s| !s.type_only) {
                        continue;
                    }
                    stars.insert(
                        name,
                        ExportSite {
                            node: stmt,
                            type_only: stmt_type_only,
                        },
                    );
                }
            }
        }
    }
    (explicit, stars)
}

fn is_cjs_wrapper_name(session: &mut TsSession<'_>, name: NodeId) -> bool {
    let nk = session.read().node_kind(name);
    if nk == SyntaxKind::Identifier {
        return matches!(
            session.read().node_literal_text(name).as_deref(),
            Some("module" | "exports")
        );
    }
    if matches!(
        nk,
        SyntaxKind::ObjectBindingPattern | SyntaxKind::ArrayBindingPattern
    ) {
        for elem in session.ast().node_children(name) {
            if session.read().node_kind(elem) == SyntaxKind::BindingElement
                && let Some((_, Some(inner), _)) = session.ast().node_binding_element_parts(elem)
                && is_cjs_wrapper_name(session, inner)
            {
                return true;
            }
        }
    }
    false
}

fn has_cjs_blocker(session: &mut TsSession<'_>, stmts: &[NodeId]) -> bool {
    for &stmt in stmts {
        let sk = session.read().node_kind(stmt);
        if matches!(
            sk,
            SyntaxKind::ImportDeclaration | SyntaxKind::ImportEqualsDeclaration
        ) {
            return true;
        }
        if sk == SyntaxKind::VariableStatement {
            for decl in session.ast().node_variable_declarations(stmt) {
                if let Some(nm) = session.ast().node_declaration_name(decl)
                    && is_cjs_wrapper_name(session, nm)
                {
                    return true;
                }
            }
        }
        if matches!(
            sk,
            SyntaxKind::FunctionDeclaration | SyntaxKind::ClassDeclaration
        ) && let Some(nm) = session.ast().node_declaration_name(stmt)
            && is_cjs_wrapper_name(session, nm)
        {
            return true;
        }
    }
    false
}

fn is_module_exports(session: &mut TsSession<'_>, node: NodeId) -> bool {
    if session.read().node_kind(node) != SyntaxKind::PropertyAccessExpression {
        return false;
    }
    let Some(expr) = session.ast().node_expression(node) else {
        return false;
    };
    let Some(nm) = session.ast().node_property_access_name(node) else {
        return false;
    };
    session.read().node_kind(expr) == SyntaxKind::Identifier
        && session.read().node_literal_text(expr).as_deref() == Some("module")
        && session.read().node_text(nm) == "exports"
}

fn commonjs_sites(
    session: &mut TsSession<'_>,
    source: FileId,
    detached: &mut HashSet<String>,
) -> IndexMap<String, ExportSite> {
    let mut names = IndexMap::new();
    let path = session.file_path(source);
    if !is_js_file(&path) {
        return names;
    }
    let stmts = session.ast().file_statements(source);
    if has_cjs_blocker(session, &stmts) {
        return names;
    }

    let mut attached = true;
    for stmt in stmts {
        if session.read().node_kind(stmt) != SyntaxKind::ExpressionStatement {
            continue;
        }
        let Some(expr) = session.ast().node_expression(stmt) else {
            continue;
        };
        let Some((left, op, right)) = session.ast().node_binary_parts(expr) else {
            continue;
        };
        if op != BinaryOpKind::Equals {
            continue;
        }
        let lk = session.read().node_kind(left);
        if lk == SyntaxKind::Identifier {
            let text = session.read().node_literal_text(left);
            if text.as_deref() == Some("module") {
                break;
            }
            if text.as_deref() == Some("exports") {
                attached = false;
            }
        }
        if is_module_exports(session, left) {
            for k in names.keys() {
                detached.insert(k.clone());
            }
            names.clear();
            attached = false;
            if session.read().node_kind(right) != SyntaxKind::ObjectLiteralExpression {
                continue;
            }
            for prop in session.ast().node_object_literal_properties(right) {
                let pk = session.read().node_kind(prop);
                if pk == SyntaxKind::SpreadAssignment {
                    continue;
                }
                let Some(nm) = session.ast().node_declaration_name(prop) else {
                    continue;
                };
                let nmk = session.read().node_kind(nm);
                if !matches!(nmk, SyntaxKind::Identifier | SyntaxKind::StringLiteral) {
                    continue;
                }
                let text = session
                    .read()
                    .node_literal_text(nm)
                    .unwrap_or_else(|| session.read().node_text(nm));
                if text == "__proto__" && pk == SyntaxKind::PropertyAssignment {
                    continue;
                }
                names.insert(
                    text,
                    ExportSite {
                        node: prop,
                        type_only: false,
                    },
                );
            }
        } else if lk == SyntaxKind::PropertyAccessExpression {
            let Some(nm) = session.ast().node_property_access_name(left) else {
                continue;
            };
            let Some(lexpr) = session.ast().node_expression(left) else {
                continue;
            };
            let name = session.read().node_text(nm);
            let via_exports = session.read().node_kind(lexpr) == SyntaxKind::Identifier
                && session.read().node_literal_text(lexpr).as_deref() == Some("exports");
            if via_exports && !attached {
                detached.insert(name);
            } else if via_exports || is_module_exports(session, lexpr) {
                names.insert(
                    name,
                    ExportSite {
                        node: left,
                        type_only: false,
                    },
                );
            }
        }
    }
    names
}

pub(super) fn exports_of(
    session: &mut TsSession<'_>,
    source: FileId,
    answers: &Answers,
) -> Vec<ExportRow> {
    let (mut explicit, stars) = export_sites(session, source, answers);
    let mut detached = HashSet::new();
    let mut written = commonjs_sites(session, source, &mut detached);
    let mut rows = Vec::new();
    let src_root = session.ast().file_root_node(source);

    let export_syms = answers.export_symbols(source).to_vec();
    for sym in export_syms {
        let info = session.read().symbol_info(sym);
        let name = info.name;
        if detached.contains(&name)
            && !written.contains_key(&name)
            && !explicit.contains_key(&name)
            && !stars.contains_key(&name)
        {
            continue;
        }
        let raw_decls = answers.declarations_cached(Some(sym));
        let raw_count = answers.raw_declaration_count(sym);
        let raw_local = raw_decls
            .iter()
            .copied()
            .find(|&n| session.ast().node_file(n) == Some(source));
        let site_opt = explicit
            .get(&name)
            .or_else(|| written.get(&name))
            .map(|s| (s.node, s.type_only))
            .or_else(|| raw_local.map(|n| (n, false)))
            .or_else(|| stars.get(&name).map(|s| (s.node, s.type_only)));

        let resolved = answers.alias_cached(sym);
        let resolved_decls = answers.declarations_cached(resolved);
        let resolved_incomplete = if let Some(rsym) = resolved {
            let rinfo = session.read().symbol_info(rsym);
            let rraw_len = answers.raw_declaration_count(rsym);
            resolved_decls.len() != rraw_len
                || (rinfo.has_value_declaration && answers.value_cached(Some(rsym)).is_none())
        } else {
            false
        };
        let incomplete = raw_decls.len() != raw_count
            || (info.has_value_declaration && answers.value_cached(Some(sym)).is_none())
            || resolved_incomplete;

        let targets: Vec<NodeId> = if incomplete {
            Vec::new()
        } else {
            resolved_decls
                .into_iter()
                .filter(|&n| session.read().node_kind(n) != SyntaxKind::SourceFile)
                .collect()
        };

        written.shift_remove(&name);
        if targets.is_empty() {
            let (node, type_only) = site_opt.unwrap_or((src_root, false));
            rows.push(ExportRow {
                name: name.clone(),
                node,
                type_only,
                declaration: None,
                module_namespace: !incomplete
                    && resolved.is_some()
                    && !answers.declarations_cached(resolved).is_empty(),
                incomplete,
            });
        } else {
            let (node, site_type_only) = site_opt.unwrap_or((src_root, false));
            for decl in targets {
                let dk = session.read().node_kind(decl);
                let type_only = site_type_only
                    || matches!(
                        dk,
                        SyntaxKind::TypeAliasDeclaration | SyntaxKind::InterfaceDeclaration
                    );
                rows.push(ExportRow {
                    name: name.clone(),
                    node,
                    type_only,
                    declaration: Some(decl),
                    module_namespace: false,
                    incomplete: false,
                });
            }
        }
        explicit.shift_remove(&name);
    }

    for (name, site) in explicit {
        rows.push(ExportRow {
            name,
            node: site.node,
            type_only: site.type_only,
            declaration: None,
            module_namespace: false,
            incomplete: false,
        });
    }
    for (name, site) in written {
        rows.push(ExportRow {
            name,
            node: site.node,
            type_only: site.type_only,
            declaration: None,
            module_namespace: false,
            incomplete: false,
        });
    }

    rows
}
