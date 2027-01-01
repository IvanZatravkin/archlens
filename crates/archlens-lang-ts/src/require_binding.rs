//! Which `require` calls reach Node's loader, mirroring arch-engine's `require-binding.js`.

use archlens_tsrs::TsSession;
use archlens_types::{DeclListKind, NodeId, SymbolId, SyntaxKind};
use rustc_hash::FxHashSet;

use crate::ts_syntax::{find_ancestor, import_literal};

/// The `require` callees the file binds itself. Refuses a callee whose binding only the runtime
/// decides.
pub(crate) fn shadowed_loaders(
    session: &mut TsSession<'_>,
    nodes: &[NodeId],
) -> Result<FxHashSet<NodeId>, String> {
    let loaders: Vec<NodeId> = nodes
        .iter()
        .copied()
        .filter(|&node| is_loader_callee(session, node))
        .collect();
    let mut shadowed = FxHashSet::default();
    if loaders.is_empty() {
        return Ok(shadowed);
    }

    // Scopes where a `function require` below a block may or may not be the callee (Annex B).
    let mut conditional = FxHashSet::default();
    let mut block = FxHashSet::default();
    for &node in nodes {
        if session.read().node_kind(node) != SyntaxKind::FunctionDeclaration
            || session
                .ast()
                .node_declaration_name(node)
                .is_none_or(|name| session.read().node_text(name) != "require")
        {
            continue;
        }
        let Some(parent) = session.ast().node_parent(node) else {
            continue;
        };
        if is_body(session, parent) {
            continue;
        }
        let Some(scope) = function_scope(session, node) else {
            continue;
        };
        if !matches!(
            session.read().node_kind(parent),
            SyntaxKind::Block | SyntaxKind::CaseClause | SyntaxKind::DefaultClause
        ) {
            conditional.insert(scope);
        } else if session.read().node_kind(scope) != SyntaxKind::SourceFile
            && !strict_context(session, node)
        {
            block.insert(scope);
        }
    }

    for name in loaders {
        let refuse = |session: &TsSession<'_>, why: &str| {
            Err(format!(
                "Cannot analyze require binding in {}: {why}",
                session.read().node_file_name(name)
            ))
        };
        if in_with_statement(session, name) {
            return refuse(session, "with statement has runtime-dependent scope.");
        }
        if find_ancestor(session, name, |_, n| conditional.contains(&n)).is_some() {
            return refuse(
                session,
                "conditional function declaration require has Annex B scope.",
            );
        }
        let local = local_bindings(session, name)?;
        if !local.is_empty() {
            let mut node_loader = false;
            for binding in local {
                if is_node_loader(session, binding)? {
                    node_loader = true;
                    break;
                }
            }
            if !node_loader {
                shadowed.insert(name);
            }
        } else if find_ancestor(session, name, |_, n| block.contains(&n)).is_some() {
            return refuse(
                session,
                "non-strict block-level function require has Annex B scope.",
            );
        }
    }
    Ok(shadowed)
}

pub(crate) fn is_loader_callee(session: &mut TsSession<'_>, node: NodeId) -> bool {
    session.read().node_kind(node) == SyntaxKind::Identifier
        && session.read().node_literal_text(node).as_deref() == Some("require")
        && session.ast().node_parent(node).is_some_and(|parent| {
            session.read().node_kind(parent) == SyntaxKind::CallExpression
                && session.ast().node_expression(parent) == Some(node)
        })
}

pub(crate) fn value_symbol(session: &mut TsSession<'_>, node: NodeId) -> Option<SymbolId> {
    match session.read().node_kind(node) {
        SyntaxKind::ShorthandPropertyAssignment => session.symbols().shorthand_value_symbol(node),
        SyntaxKind::ExportSpecifier => session.symbols().export_local_target(node),
        _ => session.symbols().symbol_at_location(node),
    }
}

/// The declarations of the name that its own file makes at run time.
pub(crate) fn local_bindings(
    session: &mut TsSession<'_>,
    name: NodeId,
) -> Result<Vec<NodeId>, String> {
    let Some(symbol) = value_symbol(session, name) else {
        return Ok(Vec::new());
    };
    let file = session.ast().node_file(name);
    let mut local = Vec::new();
    for declaration in session.symbols().symbol_declarations(symbol) {
        let Some(declaration) = declaration else {
            return Err(format!(
                "Cannot analyze require binding in {}: missing declaration.",
                session.read().node_file_name(name)
            ));
        };
        if session.ast().node_file(declaration) == file
            && !session.read().node_is_ambient(declaration)
            && !is_wrapper_redeclaration(session, declaration)
        {
            local.push(declaration);
        }
    }
    Ok(local)
}

/// Whether the binding holds a loader that Node's own `createRequire` made.
fn is_node_loader(session: &mut TsSession<'_>, binding: NodeId) -> Result<bool, String> {
    let Some(factory) = variable_initializer(session, binding)
        .filter(|&call| session.read().node_kind(call) == SyntaxKind::CallExpression)
        .and_then(|call| session.ast().node_expression(call))
    else {
        return Ok(false);
    };
    if member_name(session, factory).as_deref() == Some("createRequire")
        && let Some(root) = session.ast().node_expression(factory)
    {
        return is_node_namespace(session, root, "module");
    }
    if session.read().node_kind(factory) == SyntaxKind::Identifier {
        for decl in local_bindings(session, factory)? {
            if binding_key(session, decl).as_deref() == Some("createRequire")
                && is_node_binding(session, decl, "module")?
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(crate) fn member_name(session: &mut TsSession<'_>, expr: NodeId) -> Option<String> {
    let key = session.ast().node_property_access_name(expr).or_else(|| {
        session
            .ast()
            .node_element_access_arg(expr)
            .filter(|&n| session.read().node_kind(n).is_string_literal_like())
    })?;
    session.read().node_literal_text(key)
}

/// The original name before an import rename or an object binding.
pub(crate) fn binding_key(session: &mut TsSession<'_>, decl: NodeId) -> Option<String> {
    let key = match session.read().node_kind(decl) {
        SyntaxKind::ImportSpecifier => *session.ast().node_children(decl).first()?,
        SyntaxKind::BindingElement => {
            let (property, name, false) = session.ast().node_binding_element_parts(decl)? else {
                return None;
            };
            property.or(name)?
        }
        _ => return None,
    };
    session.read().node_literal_text(key)
}

pub(crate) fn binding_initializer(session: &mut TsSession<'_>, decl: NodeId) -> Option<NodeId> {
    let mut variable = decl;
    if session.read().node_kind(decl) == SyntaxKind::BindingElement {
        let pattern = session.ast().node_parent(decl)?;
        if session.read().node_kind(pattern) != SyntaxKind::ObjectBindingPattern {
            return None;
        }
        variable = session.ast().node_parent(pattern)?;
    }
    variable_initializer(session, variable)
}

fn variable_initializer(session: &mut TsSession<'_>, variable: NodeId) -> Option<NodeId> {
    if session.read().node_kind(variable) != SyntaxKind::VariableDeclaration {
        return None;
    }
    session.ast().node_variable_initializer(variable)
}

pub(crate) fn is_node_binding(
    session: &mut TsSession<'_>,
    decl: NodeId,
    module: &str,
) -> Result<bool, String> {
    if session.read().node_kind(decl) == SyntaxKind::BindingElement {
        return match binding_initializer(session, decl) {
            Some(init) => is_node_namespace(session, init, module),
            None => Ok(false),
        };
    }
    Ok(imported_from(session, decl, module))
}

fn imported_from(session: &mut TsSession<'_>, decl: NodeId, module: &str) -> bool {
    import_literal(session, decl).is_some_and(|lit| is_node_module_name(session, lit, module))
        && find_ancestor(session, decl, |s, n| s.read().node_is_type_only(n)).is_none()
}

pub(crate) fn is_node_namespace(
    session: &mut TsSession<'_>,
    expr: NodeId,
    module: &str,
) -> Result<bool, String> {
    if session.read().node_kind(expr) != SyntaxKind::Identifier {
        return loads_builtin(session, expr, module);
    }
    for decl in local_bindings(session, expr)? {
        let kind = session.read().node_kind(decl);
        if matches!(
            kind,
            SyntaxKind::BindingElement | SyntaxKind::ImportSpecifier
        ) {
            match binding_key(session, decl).as_deref() {
                Some("Module") if module == "module" => {}
                Some("default") => {}
                _ => continue,
            }
        }
        if imported_from(session, decl, module) {
            return Ok(true);
        }
        if let Some(value) = binding_initializer(session, decl)
            && loads_builtin(session, value, module)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn loads_builtin(session: &mut TsSession<'_>, expr: NodeId, module: &str) -> Result<bool, String> {
    let awaited = session.read().node_kind(expr) == SyntaxKind::AwaitExpression;
    let call = if awaited {
        session.ast().node_expression(expr)
    } else {
        Some(expr)
    };
    let Some(call) = call.filter(|&c| session.read().node_kind(c) == SyntaxKind::CallExpression)
    else {
        return Ok(false);
    };
    let args = session.ast().node_call_arguments(call);
    if args
        .first()
        .is_none_or(|&lit| !is_node_module_name(session, lit, module))
    {
        return Ok(false);
    }
    let Some(loader) = session.ast().node_expression(call) else {
        return Ok(false);
    };
    if awaited {
        return Ok(session.read().node_kind(loader) == SyntaxKind::ImportKeyword);
    }
    let name = match member_name(session, loader).as_deref() {
        Some("getBuiltinModule") => "process",
        Some("require") => "module",
        _ => return global_name(session, loader, "require"),
    };
    let Some(root) = session.ast().node_expression(loader) else {
        return Ok(false);
    };
    global_name(session, root, name)
}

pub(crate) fn global_name(
    session: &mut TsSession<'_>,
    node: NodeId,
    name: &str,
) -> Result<bool, String> {
    Ok(session.read().node_kind(node) == SyntaxKind::Identifier
        && session.read().node_literal_text(node).as_deref() == Some(name)
        && local_bindings(session, node)?.is_empty())
}

fn is_node_module_name(session: &TsSession<'_>, literal: NodeId, module: &str) -> bool {
    session.read().node_kind(literal).is_string_literal_like()
        && session
            .read()
            .node_literal_text(literal)
            .is_some_and(|s| s.strip_prefix("node:").unwrap_or(&s) == module)
}

/// A `var require;` at the top of a CommonJS file leaves the wrapper's own `require` in place.
fn is_wrapper_redeclaration(session: &mut TsSession<'_>, node: NodeId) -> bool {
    if session.read().node_kind(node) != SyntaxKind::VariableDeclaration
        || session.ast().node_variable_initializer(node).is_some()
    {
        return false;
    }
    let Some(list) = session.ast().node_parent(node) else {
        return false;
    };
    if session.read().node_decl_list_kind(list) != Some(DeclListKind::Var)
        || session.ast().node_parent(list).is_some_and(|p| {
            matches!(
                session.read().node_kind(p),
                SyntaxKind::ForInStatement | SyntaxKind::ForOfStatement
            )
        })
    {
        return false;
    }
    let Some(scope) = function_scope(session, node) else {
        return false;
    };
    if session.read().node_kind(scope) != SyntaxKind::SourceFile {
        return false;
    }
    let Some(file) = session.ast().node_file(node) else {
        return false;
    };
    let context = session.script_context(file);
    context.common_js_format && (!runs_as_module(context) || context.common_js_module_option)
}

// Forced module detection isolates a JS script in the program without making it strict at run
// time, and CommonJS detection leaves the wrapper non-strict too.
fn runs_as_module(context: archlens_types::ScriptContext) -> bool {
    context.external_module && (!context.javascript || context.own_module_syntax)
}

/// A block that holds statements of a whole file, namespace or function.
fn is_body(session: &mut TsSession<'_>, node: NodeId) -> bool {
    match session.read().node_kind(node) {
        SyntaxKind::SourceFile | SyntaxKind::ModuleBlock => true,
        SyntaxKind::Block => session
            .ast()
            .node_parent(node)
            .is_some_and(|p| session.read().node_kind(p).is_function_like()),
        _ => false,
    }
}

fn function_scope(session: &mut TsSession<'_>, node: NodeId) -> Option<NodeId> {
    let parent = session.ast().node_parent(node)?;
    find_ancestor(session, parent, |s, n| {
        s.read().node_kind(n) == SyntaxKind::ClassStaticBlockDeclaration || is_body(s, n)
    })
}

fn strict_context(session: &mut TsSession<'_>, node: NodeId) -> bool {
    let Some(file) = session.ast().node_file(node) else {
        return false;
    };
    let context = session.script_context(file);
    if runs_as_module(context) || context.es_format || (context.strict_option && context.typescript)
    {
        return true;
    }
    let mut current = session.ast().node_parent(node);
    while let Some(scope) = current {
        if session.read().node_kind(scope).is_class_like()
            || (is_body(session, scope) && has_use_strict(session, scope))
        {
            return true;
        }
        current = session.ast().node_parent(scope);
    }
    false
}

fn has_use_strict(session: &mut TsSession<'_>, scope: NodeId) -> bool {
    for statement in session.ast().node_children(scope) {
        if session.read().node_kind(statement) != SyntaxKind::ExpressionStatement {
            return false;
        }
        let Some(expression) = session
            .ast()
            .node_expression(statement)
            .filter(|&e| session.read().node_kind(e) == SyntaxKind::StringLiteral)
        else {
            return false;
        };
        if matches!(
            session.read().node_text(expression).as_str(),
            "\"use strict\"" | "'use strict'"
        ) {
            return true;
        }
    }
    false
}

fn in_with_statement(session: &mut TsSession<'_>, node: NodeId) -> bool {
    find_ancestor(session, node, |s, n| {
        s.read().node_kind(n) != SyntaxKind::SourceFile
            && s.ast().node_parent(n).is_some_and(|parent| {
                s.read().node_kind(parent) == SyntaxKind::WithStatement
                    && s.ast().node_children(parent).last() == Some(&n)
            })
    })
    .is_some()
}
