use archlens_core::js::{is_js_space, utf16_slice};
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SymbolId, SyntaxKind};

const NODE_WORKER_MODULES: &[&str] = &["node:worker_threads", "worker_threads"];

pub(super) fn is_expression_kind(kind: SyntaxKind) -> bool {
    matches!(
        kind,
        SyntaxKind::Identifier
            | SyntaxKind::PrivateIdentifier
            | SyntaxKind::StringLiteral
            | SyntaxKind::NoSubstitutionTemplateLiteral
            | SyntaxKind::NumericLiteral
            | SyntaxKind::BigIntLiteral
            | SyntaxKind::TrueKeyword
            | SyntaxKind::FalseKeyword
            | SyntaxKind::NullKeyword
            | SyntaxKind::ThisKeyword
            | SyntaxKind::SuperKeyword
            | SyntaxKind::RegularExpressionLiteral
            | SyntaxKind::PropertyAccessExpression
            | SyntaxKind::ElementAccessExpression
            | SyntaxKind::CallExpression
            | SyntaxKind::NewExpression
            | SyntaxKind::TaggedTemplateExpression
            | SyntaxKind::TypeAssertionExpression
            | SyntaxKind::ParenthesizedExpression
            | SyntaxKind::FunctionExpression
            | SyntaxKind::ArrowFunction
            | SyntaxKind::DeleteExpression
            | SyntaxKind::TypeOfExpression
            | SyntaxKind::VoidExpression
            | SyntaxKind::AwaitExpression
            | SyntaxKind::PrefixUnaryExpression
            | SyntaxKind::PostfixUnaryExpression
            | SyntaxKind::BinaryExpression
            | SyntaxKind::ConditionalExpression
            | SyntaxKind::TemplateExpression
            | SyntaxKind::YieldExpression
            | SyntaxKind::SpreadElement
            | SyntaxKind::ClassExpression
            | SyntaxKind::AsExpression
            | SyntaxKind::NonNullExpression
            | SyntaxKind::SatisfiesExpression
            | SyntaxKind::ExpressionWithTypeArguments
            | SyntaxKind::MetaProperty
            | SyntaxKind::ArrayLiteralExpression
            | SyntaxKind::ObjectLiteralExpression
            | SyntaxKind::JsxElement
            | SyntaxKind::JsxSelfClosingElement
            | SyntaxKind::JsxOpeningElement
            | SyntaxKind::JsxFragment
            | SyntaxKind::JsxExpression
            | SyntaxKind::OmittedExpression
    )
}

/// `/^on[A-Z]\w*$/`
pub(super) fn is_dom_event_prop(name: &str) -> bool {
    name.strip_prefix("on").is_some_and(|rest| {
        rest.starts_with(|c: char| c.is_ascii_uppercase())
            && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    })
}

pub(super) fn is_lower_ascii_ident(text: &str) -> bool {
    text.as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_lowercase())
}

/// `.replace(/\s+/g, ' ').slice(0, max)`.
pub(super) fn normalize_ws_truncated(text: &str, max: usize) -> String {
    let mut out = String::new();
    let (mut units, mut space) = (0, false);
    for c in text.chars() {
        if units >= max {
            break;
        }
        if !is_js_space(c) {
            out.push(c);
            units += c.len_utf16();
        } else if !space {
            out.push(' ');
            units += 1;
        }
        space = is_js_space(c);
    }
    if units > max {
        return utf16_slice(&out, 0, Some(max as isize));
    }
    out
}

pub(super) fn unwrap_expr(session: &mut TsSession<'_>, mut node: NodeId) -> NodeId {
    loop {
        let kind = session.read().node_kind(node);
        if matches!(
            kind,
            SyntaxKind::ParenthesizedExpression
                | SyntaxKind::AsExpression
                | SyntaxKind::TypeAssertionExpression
                | SyntaxKind::NonNullExpression
                | SyntaxKind::SatisfiesExpression
        ) && let Some(inner) = session.ast().node_expression(node)
        {
            node = inner;
        } else {
            return node;
        }
    }
}

pub(super) fn property_name_text(session: &TsSession<'_>, name: NodeId) -> Option<String> {
    if matches!(
        session.read().node_kind(name),
        SyntaxKind::Identifier
            | SyntaxKind::StringLiteral
            | SyntaxKind::NoSubstitutionTemplateLiteral
            | SyntaxKind::NumericLiteral
    ) {
        session.read().node_literal_text(name)
    } else {
        None
    }
}

pub(super) fn member_name(session: &mut TsSession<'_>, node: NodeId) -> Option<String> {
    match session.read().node_kind(node) {
        SyntaxKind::PropertyAccessExpression => session
            .ast()
            .node_property_access_name(node)
            .and_then(|n| session.read().node_literal_text(n)),
        SyntaxKind::ElementAccessExpression => {
            let arg = session.ast().node_element_access_arg(node)?;
            let ak = session.read().node_kind(arg);
            if ak.is_string_literal_like() || ak == SyntaxKind::NumericLiteral {
                session.read().node_literal_text(arg)
            } else {
                None
            }
        }
        _ => None,
    }
}

pub(super) fn primary_declaration_of(session: &mut TsSession<'_>, sym: SymbolId) -> Option<NodeId> {
    if let Some(vd) = session.symbols().value_declaration(sym) {
        return Some(vd);
    }
    session
        .symbols()
        .symbol_declarations(sym)
        .into_iter()
        .flatten()
        .next()
}

pub(super) fn local_declaration_of(session: &mut TsSession<'_>, node: NodeId) -> Option<NodeId> {
    let sym = session.symbols().symbol_at_location(node)?;
    let target = session.symbols().resolve_alias(sym)?;
    primary_declaration_of(session, target)
}

pub(super) fn module_origin(session: &mut TsSession<'_>, raw: NodeId) -> Option<(String, String)> {
    let expr = unwrap_expr(session, raw);
    let (sym, member) = if session.read().node_kind(expr) == SyntaxKind::PropertyAccessExpression {
        let member_name = session
            .ast()
            .node_property_access_name(expr)
            .and_then(|n| session.read().node_literal_text(n))?;
        let base = session.ast().node_expression(expr)?;
        (
            session.symbols().symbol_at_location(base)?,
            Some(member_name),
        )
    } else {
        (session.symbols().symbol_at_location(expr)?, None)
    };
    let decls = session.symbols().symbol_declarations(sym);
    for decl_opt in decls {
        let Some(decl) = decl_opt else { continue };
        let dk = session.read().node_kind(decl);
        if dk == SyntaxKind::ImportSpecifier {
            if member.is_some() {
                return None;
            }
            let children = session.ast().node_children(decl);
            let export_name = match children.len() {
                2 => session.read().node_literal_text(children[0]),
                1 => session.read().node_literal_text(children[0]),
                _ => session
                    .ast()
                    .node_declaration_name(decl)
                    .and_then(|n| session.read().node_literal_text(n)),
            };
            let p1 = session.ast().node_parent(decl)?;
            let p2 = session.ast().node_parent(p1)?;
            let imp = session.ast().node_parent(p2)?;
            if session.read().node_kind(imp) == SyntaxKind::ImportDeclaration
                && let Some(spec) = session.ast().node_import_export_specifier(imp)
                && session.read().node_kind(spec).is_string_literal_like()
                && let Some(mod_name) = session.read().node_literal_text(spec)
            {
                return Some((mod_name, export_name.unwrap_or_default()));
            }
        }
        if matches!(dk, SyntaxKind::NamespaceImport | SyntaxKind::ImportClause) {
            let mut cur = Some(decl);
            while let Some(c) = cur {
                if session.read().node_kind(c) == SyntaxKind::ImportDeclaration {
                    break;
                }
                cur = session.ast().node_parent(c);
            }
            if let Some(imp) = cur
                && let Some(spec) = session.ast().node_import_export_specifier(imp)
                && session.read().node_kind(spec).is_string_literal_like()
                && let Some(mod_name) = session.read().node_literal_text(spec)
            {
                return Some((mod_name, member.unwrap_or_else(|| "default".to_string())));
            }
        }
    }
    None
}

pub(super) fn is_captured_declaration(session: &mut TsSession<'_>, decl: NodeId) -> bool {
    let Some(fid) = session.ast().node_file(decl) else {
        return false;
    };
    if session.file_relative_path(fid).is_none() {
        return false;
    }
    let dk = session.read().node_kind(decl);
    if matches!(
        dk,
        SyntaxKind::InterfaceDeclaration | SyntaxKind::TypeAliasDeclaration
    ) {
        return false;
    }
    if dk == SyntaxKind::VariableDeclaration
        && session.ast().node_variable_initializer(decl).is_none()
        && let Some(list) = session.ast().node_parent(decl)
        && session.read().node_kind(list) == SyntaxKind::VariableDeclarationList
        && let Some(stmt) = session.ast().node_parent(list)
        && session.read().node_kind(stmt) == SyntaxKind::VariableStatement
        && session
            .read()
            .node_has_modifier(stmt, SyntaxKind::DeclareKeyword)
    {
        return false;
    }
    true
}

pub(super) fn is_global_symbol(session: &mut TsSession<'_>, raw: NodeId, name: &str) -> bool {
    let expr = unwrap_expr(session, raw);
    if session.read().node_kind(expr) != SyntaxKind::Identifier {
        return false;
    }
    if session.read().node_literal_text(expr).as_deref() != Some(name) {
        return false;
    }
    let Some(sym) = session.symbols().symbol_at_location(expr) else {
        return true;
    };
    let decls = session.symbols().symbol_declarations(sym);
    !decls.into_iter().any(|decl| match decl {
        None => true,
        Some(d) => is_captured_declaration(session, d),
    })
}

pub(super) fn is_node_worker_api(session: &mut TsSession<'_>, expr: NodeId, name: &str) -> bool {
    matches!(
        module_origin(session, expr),
        Some((ref module, ref exp)) if NODE_WORKER_MODULES.contains(&module.as_str()) && exp == name
    )
}

pub(super) fn is_worker_api(session: &mut TsSession<'_>, expr: NodeId, name: &str) -> bool {
    is_global_symbol(session, expr, name) || is_node_worker_api(session, expr, name)
}

// ---- Propagation engine state ----
