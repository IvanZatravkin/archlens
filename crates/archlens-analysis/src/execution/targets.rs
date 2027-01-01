use std::collections::HashMap;

use archlens_tsrs::TsSession;
use archlens_types::{FileId, ModuleTargetState, NodeId, SyntaxKind};
use indexmap::IndexMap;

use archlens_engine::posix_path::{dirname, join_normalize};

use super::paths::replace_js_ext;
use super::syntax::{is_global_symbol, local_declaration_of, unwrap_expr};
pub(super) fn module_target_path(
    sources: &IndexMap<String, FileId>,
    session: &TsSession<'_>,
    spec: NodeId,
) -> Option<String> {
    if !session.read().node_kind(spec).is_string_literal_like() {
        return None;
    }
    let target = session.resolution_of(spec);
    if target.state == ModuleTargetState::Internal
        && let Some(ref file) = target.file
        && sources.contains_key(file)
    {
        return Some(file.clone());
    }
    None
}

pub(super) fn known_path(
    sources: &IndexMap<String, FileId>,
    specifier: &str,
    from: &str,
) -> Option<String> {
    let normalized = join_normalize(dirname(from), specifier)?;
    let mut candidates = vec![
        normalized.clone(),
        format!("{normalized}.ts"),
        format!("{normalized}.tsx"),
        format!("{normalized}.js"),
        format!("{normalized}/index.ts"),
    ];
    if let Some(mapped) = replace_js_ext(&normalized) {
        candidates.push(mapped);
    }
    candidates.into_iter().find(|c| sources.contains_key(c))
}

pub(super) struct WorkerPathInputs<'a> {
    pub(super) sources: &'a IndexMap<String, FileId>,
    pub(super) from: &'a str,
    pub(super) is_node: bool,
    pub(super) mode: Option<&'a str>,
    pub(super) html_origins: &'a HashMap<String, String>,
}

pub(super) fn worker_path(
    session: &mut TsSession<'_>,
    raw: Option<NodeId>,
    inputs: &WorkerPathInputs<'_>,
    depth: usize,
) -> Option<String> {
    if depth > 8 {
        return None;
    }
    let expr = unwrap_expr(session, raw?);
    let kind = session.read().node_kind(expr);
    if kind == SyntaxKind::Identifier
        && let Some(decl) = local_declaration_of(session, expr)
        && session.read().node_kind(decl) == SyntaxKind::VariableDeclaration
        && let Some(init) = session.ast().node_variable_initializer(decl)
        && let Some(list) = session.ast().node_parent(decl)
        && session.read().node_kind(list) == SyntaxKind::VariableDeclarationList
        && crate::decision::is_const_decl_list(session, list)
    {
        let decl_file = session.node_span(decl).file;
        let nested_inputs = WorkerPathInputs {
            sources: inputs.sources,
            from: &decl_file,
            is_node: inputs.is_node,
            mode: inputs.mode,
            html_origins: inputs.html_origins,
        };
        return worker_path(session, Some(init), &nested_inputs, depth + 1);
    }
    if kind == SyntaxKind::NewExpression
        && let Some(callee) = session.ast().node_expression(expr)
        && is_global_symbol(session, callee, "URL")
    {
        let args = session.ast().node_call_arguments(expr);
        if args.len() == 2 {
            let spec = args[0];
            let base = args[1];
            if session.read().node_kind(spec).is_string_literal_like()
                && session.read().node_kind(base) == SyntaxKind::PropertyAccessExpression
                && let Some(base_expr) = session.ast().node_expression(base)
                && session.read().node_meta_property_is_import(base_expr)
                && let Some(base_name) = session.ast().node_property_access_name(base)
                && session.read().node_literal_text(base_name).as_deref() == Some("url")
                && let Some(spec_text) = session.read().node_literal_text(spec)
            {
                return known_path(inputs.sources, &spec_text, inputs.from);
            }
        }
    }
    if kind.is_string_literal_like()
        && !inputs.is_node
        && let Some(m) = inputs.mode
        && let Some(root) = inputs.html_origins.get(m)
        && let Some(spec_text) = session.read().node_literal_text(expr)
    {
        return known_path(inputs.sources, &spec_text, root);
    }
    None
}
