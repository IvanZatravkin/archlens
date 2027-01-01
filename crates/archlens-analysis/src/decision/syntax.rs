use archlens_core::js::js_cmp;
use archlens_tsrs::TsSession;
use archlens_types::{DeclListKind, NodeId, SyntaxKind};

pub(super) fn unique_sorted(xs: Vec<String>) -> Vec<String> {
    let mut out = xs;
    // `[...new Set(xs)].sort()`: UTF-16 order.
    out.sort_by(|a, b| js_cmp(a, b));
    out.dedup();
    out
}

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
            | SyntaxKind::JsxFragment
    )
}

pub(super) fn body_function(session: &mut TsSession<'_>, node: NodeId) -> Option<NodeId> {
    let kind = session.read().node_kind(node);
    if kind.is_function_like() {
        return if session.read().node_has_body(node) {
            Some(node)
        } else {
            None
        };
    }
    if matches!(
        kind,
        SyntaxKind::VariableDeclaration | SyntaxKind::PropertyDeclaration
    ) {
        let init = session.ast().node_variable_initializer(node)?;
        let init_kind = session.read().node_kind(init);
        if matches!(
            init_kind,
            SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
        ) && session.read().node_has_body(init)
        {
            return Some(init);
        }
    }
    None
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
            continue;
        }
        return node;
    }
}

pub(super) fn decl_list_keyword(session: &TsSession<'_>, decl_list: NodeId) -> &'static str {
    match session.read().node_decl_list_kind(decl_list) {
        Some(DeclListKind::AwaitUsing) => "await using ",
        Some(DeclListKind::Using) => "using ",
        Some(DeclListKind::Const) => "const ",
        Some(DeclListKind::Let) => "let ",
        Some(DeclListKind::Var) | None => "var ",
    }
}

pub(crate) fn is_const_decl_list(session: &mut TsSession<'_>, decl_list: NodeId) -> bool {
    // as TypeScript's `NodeFlags.Const`, which `await using` sets too
    matches!(
        session.read().node_decl_list_kind(decl_list),
        Some(DeclListKind::Const | DeclListKind::AwaitUsing)
    )
}

pub(super) fn is_block_scoped_decl_list(session: &TsSession<'_>, decl_list: NodeId) -> bool {
    !matches!(
        session.read().node_decl_list_kind(decl_list),
        Some(DeclListKind::Var) | None
    )
}

pub(super) fn truncate_utf16(text: &str, max_u16: usize, slice_u16: usize) -> String {
    let total: usize = text.chars().map(char::len_utf16).sum();
    if total <= max_u16 {
        return text.to_string();
    }
    let mut u16_len = 0usize;
    let mut byte_end = 0usize;
    for ch in text.chars() {
        let cw = ch.len_utf16();
        if u16_len + cw > slice_u16 {
            break;
        }
        u16_len += cw;
        byte_end += ch.len_utf8();
    }
    format!("{}…", &text[..byte_end])
}

pub(super) fn syntax_kind_name(kind: SyntaxKind) -> &'static str {
    match kind {
        SyntaxKind::ForStatement => "ForStatement",
        SyntaxKind::ForInStatement => "ForInStatement",
        SyntaxKind::ForOfStatement => "ForOfStatement",
        SyntaxKind::WhileStatement => "WhileStatement",
        SyntaxKind::DoStatement => "DoStatement",
        SyntaxKind::WithStatement => "WithStatement",
        SyntaxKind::DebuggerStatement => "DebuggerStatement",
        SyntaxKind::SwitchStatement => "SwitchStatement",
        SyntaxKind::LabeledStatement => "LabeledStatement",
        SyntaxKind::BreakStatement => "BreakStatement",
        SyntaxKind::ContinueStatement => "ContinueStatement",
        SyntaxKind::TryStatement => "TryStatement",
        SyntaxKind::Block => "Block",
        SyntaxKind::IfStatement => "IfStatement",
        SyntaxKind::ReturnStatement => "ReturnStatement",
        SyntaxKind::ThrowStatement => "ThrowStatement",
        SyntaxKind::VariableStatement => "VariableStatement",
        SyntaxKind::ExpressionStatement => "ExpressionStatement",
        SyntaxKind::InterfaceDeclaration => "InterfaceDeclaration",
        SyntaxKind::TypeAliasDeclaration => "TypeAliasDeclaration",
        SyntaxKind::EnumDeclaration => "EnumDeclaration",
        SyntaxKind::ModuleDeclaration => "ModuleDeclaration",
        SyntaxKind::ImportDeclaration => "ImportDeclaration",
        SyntaxKind::ExportDeclaration => "ExportDeclaration",
        SyntaxKind::ExportAssignment => "ExportAssignment",
        SyntaxKind::ImportEqualsDeclaration => "ImportEqualsDeclaration",
        _ => "Statement",
    }
}

pub(super) fn is_empty_statement(session: &mut TsSession<'_>, node: NodeId) -> bool {
    matches!(session.read().node_kind(node), SyntaxKind::Other(_))
        && session.ast().node_children(node).is_empty()
        && session.read().node_text(node).trim() == ";"
}

pub(super) fn is_omitted_expression(session: &mut TsSession<'_>, node: NodeId) -> bool {
    matches!(session.read().node_kind(node), SyntaxKind::Other(_))
        && session.ast().node_children(node).is_empty()
        && session.read().node_text(node).trim().is_empty()
}

pub(super) fn binding_element_initializer(
    session: &mut TsSession<'_>,
    elem: NodeId,
) -> Option<NodeId> {
    let (prop, name, _) = session.ast().node_binding_element_parts(elem)?;
    let children = session.ast().node_children(elem);
    children.into_iter().find(|&c| {
        Some(c) != prop && Some(c) != name && is_expression_kind(session.read().node_kind(c))
    })
}

pub(super) fn if_statement_parts(
    session: &mut TsSession<'_>,
    stmt: NodeId,
) -> Option<(NodeId, NodeId, Option<NodeId>)> {
    let children = session.ast().node_children(stmt);
    if children.len() < 2 {
        return None;
    }
    Some((children[0], children[1], children.get(2).copied()))
}

pub(super) fn try_statement_parts(
    session: &mut TsSession<'_>,
    stmt: NodeId,
) -> (Option<NodeId>, Option<NodeId>, Option<NodeId>) {
    let mut try_block = None;
    let mut catch_block = None;
    let mut finally_block = None;
    for child in session.ast().node_children(stmt) {
        match session.read().node_kind(child) {
            SyntaxKind::Block => {
                if try_block.is_none() {
                    try_block = Some(child);
                } else {
                    finally_block = Some(child);
                }
            }
            SyntaxKind::CatchClause => {
                let children = session.ast().node_children(child);
                catch_block = children
                    .into_iter()
                    .find(|&c| session.read().node_kind(c) == SyntaxKind::Block);
            }
            _ => {}
        }
    }
    (try_block, catch_block, finally_block)
}
