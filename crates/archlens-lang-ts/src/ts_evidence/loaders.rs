use archlens_tsrs::TsSession;
use archlens_types::{DeclListKind, NodeId, SymbolId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use super::index::DeclIndex;
use super::references::{is_reference, operand_of};
use super::routes::{import_meta_url, url_arguments};
use crate::require_binding::{
    binding_initializer, binding_key, global_name, is_loader_callee, is_node_binding,
    is_node_namespace, local_bindings, member_name, value_symbol,
};
use crate::ts_syntax::find_ancestor;

mod urls;
pub(super) use urls::served_literal;
use urls::worker_target;

// An unresolved loader uses its own expression as the nonliteral site, so the gap
// names the value that escaped or the call whose base we cannot establish.
pub(super) type LoaderSites = FxHashMap<NodeId, (&'static str, NodeId, Option<NodeId>)>;

#[derive(Clone, Copy)]
enum Base {
    Local,
    Relative(NodeId),
    Unknown,
}

pub(super) fn loader_sites(
    session: &mut TsSession<'_>,
    index: &DeclIndex,
) -> Result<LoaderSites, String> {
    let mut sites = LoaderSites::default();
    let files: Vec<_> = index
        .nodes()
        .chunk_by(|_, &next| session.read().node_kind(next) != SyntaxKind::SourceFile)
        .collect();
    for (&file, nodes) in index.sources().iter().zip(files) {
        let text = session.file_text(file);
        // Skip unrelated files before asking for symbols. Escapes can spell API names.
        let register = text.contains("register") && text.contains("module");
        if !register
            && ![
                "\\u",
                "\\x",
                "createRequire",
                "require",
                "Worker",
                "importScripts",
            ]
            .iter()
            .any(|&needle| text.contains(needle))
        {
            continue;
        }
        let mut names = FxHashSet::default();
        for &node in nodes {
            let Some(key) = binding_key(session, node) else {
                continue;
            };
            if key == "require"
                && session.read().node_kind(node) == SyntaxKind::BindingElement
                && let Some(init) = binding_initializer(session, node)
                && global_name(session, init, "module")?
            {
                sites.insert(node, ("require", node, None));
            }
            if node_api(&key).is_some()
                && let Some(name) = session.ast().node_declaration_name(node)
                && let Some(text) = session.read().node_literal_text(name)
            {
                names.insert(text);
            }
        }

        let mut bindings = FxHashMap::default();
        let mut loader_names = FxHashSet::default();
        for &node in nodes {
            let Some(api) = loader_api(session, node, &names)? else {
                continue;
            };
            if matches!(api, Api::Require) {
                loader_use(session, node, Base::Local, &mut sites);
                continue;
            }
            let value = outer_expression(session, node);
            let Some(parent) = runtime_parent(session, value) else {
                continue;
            };
            let callee = session.ast().node_expression(parent) == Some(value);
            match (api, session.read().node_kind(parent)) {
                (Api::Factory, SyntaxKind::CallExpression) if callee => {
                    created_loader(
                        session,
                        parent,
                        &mut bindings,
                        &mut loader_names,
                        &mut sites,
                    )?;
                }
                (api @ (Api::Worker | Api::NodeWorker), SyntaxKind::NewExpression) if callee => {
                    let target = worker_target(session, parent, nodes, matches!(api, Api::Worker))?;
                    sites.insert(parent, ("dynamic-import", target, None));
                }
                (_, SyntaxKind::CallExpression) if callee => {
                    sites.insert(parent, ("dynamic-import", parent, None));
                }
                _ => {
                    sites.insert(value, ("dynamic-import", value, None));
                }
            }
        }
        if bindings.is_empty() {
            continue;
        }
        for &node in nodes {
            if let Some(name) = reference_name(session, node)
                && loader_names.contains(&name)
                && is_reference_or_export(session, node)
                && let Some(&base) = value_symbol(session, node).and_then(|s| bindings.get(&s))
            {
                loader_use(session, node, base, &mut sites);
            }
        }
    }
    Ok(sites)
}

enum Api {
    Require,
    Factory,
    Worker,
    NodeWorker,
    Host,
}

fn node_api(key: &str) -> Option<(&'static str, Api)> {
    match key {
        "createRequire" => Some(("module", Api::Factory)),
        "register" | "createRequireFromPath" => Some(("module", Api::Host)),
        "Worker" => Some(("worker_threads", Api::NodeWorker)),
        _ => None,
    }
}

fn reference_name(session: &mut TsSession<'_>, node: NodeId) -> Option<String> {
    let name = match session.read().node_kind(node) {
        SyntaxKind::Identifier => node,
        SyntaxKind::ShorthandPropertyAssignment => session.ast().node_declaration_name(node)?,
        SyntaxKind::ExportSpecifier => *session.ast().node_children(node).first()?,
        _ => return None,
    };
    session.read().node_literal_text(name)
}

fn is_reference_or_export(session: &mut TsSession<'_>, node: NodeId) -> bool {
    if session.read().node_kind(node) != SyntaxKind::ExportSpecifier {
        return is_reference(session, node);
    }
    !session.read().node_is_type_only(node)
        && find_ancestor(session, node, |s, n| {
            s.read().node_kind(n) == SyntaxKind::ExportDeclaration
        })
        .is_some_and(|decl| {
            !session.read().node_is_type_only(decl)
                && session.ast().node_import_export_specifier(decl).is_none()
        })
}

fn loader_api(
    session: &mut TsSession<'_>,
    node: NodeId,
    names: &FxHashSet<String>,
) -> Result<Option<Api>, String> {
    if let Some(name) = reference_name(session, node) {
        let global = match name.as_str() {
            "require" if !is_loader_callee(session, node) => Some(Api::Require),
            "Worker" | "SharedWorker" => Some(Api::Worker),
            "importScripts" => Some(Api::Host),
            _ => None,
        };
        if (global.is_none() && !names.contains(&name)) || !is_reference_or_export(session, node) {
            return Ok(None);
        }
        let local = local_bindings(session, node)?;
        if local.is_empty() {
            return Ok(global);
        }
        for decl in local {
            if let Some(key) = binding_key(session, decl)
                && let Some((module, api)) = node_api(&key)
                && is_node_binding(session, decl, module)?
            {
                return Ok(Some(api));
            }
        }
        return Ok(None);
    }
    let Some(key) = member_name(session, node) else {
        return Ok(None);
    };
    let builtin = node_api(&key);
    if builtin.is_none() && !matches!(key.as_str(), "require" | "SharedWorker" | "importScripts") {
        return Ok(None);
    }
    let Some(root) = session.ast().node_expression(node) else {
        return Ok(None);
    };
    let root = operand_of(session, root);
    if let Some((module, api)) = builtin
        && is_node_namespace(session, root, module)?
    {
        return Ok(Some(api));
    }
    Ok(match key.as_str() {
        "require" if global_name(session, root, "module")? => Some(Api::Require),
        "Worker" | "SharedWorker" if browser_global(session, root)? => Some(Api::Worker),
        "importScripts" if browser_global(session, root)? => Some(Api::Host),
        "register" if service_worker(session, root)? => Some(Api::Host),
        _ => None,
    })
}

fn browser_global(session: &mut TsSession<'_>, root: NodeId) -> Result<bool, String> {
    Ok(global_name(session, root, "window")?
        || global_name(session, root, "self")?
        || global_name(session, root, "globalThis")?)
}

fn service_worker(session: &mut TsSession<'_>, root: NodeId) -> Result<bool, String> {
    if member_name(session, root).as_deref() != Some("serviceWorker") {
        return Ok(false);
    }
    let Some(nav) = session.ast().node_expression(root) else {
        return Ok(false);
    };
    if global_name(session, nav, "navigator")? {
        return Ok(true);
    }
    if member_name(session, nav).as_deref() == Some("navigator")
        && let Some(host) = session.ast().node_expression(nav)
    {
        return browser_global(session, host);
    }
    Ok(false)
}

fn created_loader(
    session: &mut TsSession<'_>,
    call: NodeId,
    bindings: &mut FxHashMap<SymbolId, Base>,
    loader_names: &mut FxHashSet<String>,
    sites: &mut LoaderSites,
) -> Result<(), String> {
    let base = match *session.ast().node_call_arguments(call).as_slice() {
        [arg] if import_meta_url(session, arg) || global_name(session, arg, "__filename")? => {
            Base::Local
        }
        [arg] => match url_arguments(session, arg) {
            Some((url, literal))
                if session.read().node_kind(literal).is_string_literal_like()
                    && local_bindings(session, url)?.is_empty() =>
            {
                Base::Relative(literal)
            }
            _ => Base::Unknown,
        },
        _ => Base::Unknown,
    };
    let call = outer_expression(session, call);
    if let Some(decl) = session.ast().node_parent(call)
        && session.read().node_kind(decl) == SyntaxKind::VariableDeclaration
        && let Some(name) = session.ast().node_declaration_name(decl)
        && session.read().node_kind(name) == SyntaxKind::Identifier
        && let Some(text) = session.read().node_literal_text(name)
        && let Some(symbol) = session.symbols().symbol_at_location(name)
        && let Some(list) = session.ast().node_parent(decl)
    {
        let fixed = session.read().node_decl_list_kind(list) == Some(DeclListKind::Const);
        bindings.insert(symbol, if fixed { base } else { Base::Unknown });
        loader_names.insert(text);
        if session.ast().node_parent(list).is_some_and(|s| {
            session
                .read()
                .node_has_modifier(s, SyntaxKind::ExportKeyword)
        }) {
            sites.insert(call, ("require", call, None));
        }
    } else {
        loader_use(session, call, base, sites);
    }
    Ok(())
}

fn outer_expression(session: &mut TsSession<'_>, mut node: NodeId) -> NodeId {
    while let Some(parent) = session.ast().node_parent(node)
        && matches!(
            session.read().node_kind(parent),
            SyntaxKind::ParenthesizedExpression
                | SyntaxKind::NonNullExpression
                | SyntaxKind::AsExpression
                | SyntaxKind::TypeAssertionExpression
                | SyntaxKind::SatisfiesExpression
        )
    {
        node = parent;
    }
    node
}

fn runtime_parent(session: &mut TsSession<'_>, value: NodeId) -> Option<NodeId> {
    let parent = session.ast().node_parent(value)?;
    (!session.read().node_is_part_of_type(value)
        && !matches!(
            session.read().node_kind(parent),
            SyntaxKind::TypeQuery | SyntaxKind::TypeOfExpression
        ))
    .then_some(parent)
}

fn loader_use(session: &mut TsSession<'_>, value: NodeId, base: Base, sites: &mut LoaderSites) {
    let value = outer_expression(session, value);
    let Some(parent) = runtime_parent(session, value) else {
        return;
    };
    let kind = session.read().node_kind(parent);
    if session.ast().node_expression(parent) == Some(value) {
        if kind == SyntaxKind::CallExpression {
            let argument = session
                .ast()
                .node_call_arguments(parent)
                .first()
                .copied()
                .unwrap_or(parent);
            let (target, url) = match base {
                Base::Local => (argument, None),
                Base::Relative(url) => (argument, Some(url)),
                Base::Unknown => (parent, None),
            };
            sites.insert(parent, ("require", target, url));
            return;
        }
        match member_name(session, parent).as_deref() {
            Some("main") => {
                let main = outer_expression(session, parent);
                if let Some(access) = session.ast().node_parent(main)
                    && session.ast().node_expression(access) == Some(main)
                    && member_name(session, access).as_deref() == Some("require")
                {
                    sites.insert(access, ("require", access, None));
                }
                return;
            }
            Some("resolve" | "cache" | "extensions") => return,
            _ => {}
        }
    }
    sites.insert(value, ("require", value, None));
}
