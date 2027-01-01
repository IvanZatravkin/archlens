use archlens_tsrs::TsSession;
use archlens_types::{BinaryOpKind, NodeId, SymbolId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use super::parameters::{FnContext, ParamBinding, binding_for_symbol};
use super::syntax::{
    is_block_scoped_decl_list, is_expression_kind, is_omitted_expression, unwrap_expr,
};
use super::targets::value_symbol_of;

fn is_assignment_operator_text(op: &str) -> bool {
    matches!(
        op,
        "=" | "+="
            | "-="
            | "*="
            | "/="
            | "%="
            | "**="
            | "<<="
            | ">>="
            | ">>>="
            | "&="
            | "|="
            | "^="
            | "&&="
            | "||="
            | "??="
    )
}

fn access_position_only(
    session: &mut TsSession<'_>,
    bindings: &FxHashMap<SymbolId, ParamBinding>,
    by_declaration: &FxHashMap<NodeId, ParamBinding>,
    raw: NodeId,
) -> Option<u32> {
    let e = unwrap_expr(session, raw);
    match session.read().node_kind(e) {
        SyntaxKind::Identifier => {
            let sym = value_symbol_of(session, e);
            binding_for_symbol(session, bindings, by_declaration, sym).map(|b| b.position)
        }
        SyntaxKind::PropertyAccessExpression => {
            let base = session.ast().node_expression(e)?;
            access_position_only(session, bindings, by_declaration, base)
        }
        SyntaxKind::ElementAccessExpression => {
            let base = session.ast().node_expression(e)?;
            let arg = session.ast().node_element_access_arg(e)?;
            let arg_kind = session.read().node_kind(arg);
            if !arg_kind.is_string_literal_like() && arg_kind != SyntaxKind::NumericLiteral {
                return None;
            }
            access_position_only(session, bindings, by_declaration, base)
        }
        _ => None,
    }
}

pub(super) fn collect_parameter_writes(
    session: &mut TsSession<'_>,
    body: NodeId,
    context: &FnContext,
) -> FxHashSet<u32> {
    let (bindings, by_declaration) = context.binding_maps();
    let mut written: FxHashSet<u32> = FxHashSet::default();
    visit_parameter_writes(
        session,
        body,
        body,
        false,
        bindings,
        by_declaration,
        &mut written,
    );
    written
}

fn record_write_binding_target(
    session: &mut TsSession<'_>,
    name: NodeId,
    bindings: &FxHashMap<SymbolId, ParamBinding>,
    by_declaration: &FxHashMap<NodeId, ParamBinding>,
    written: &mut FxHashSet<u32>,
) {
    let kind = session.read().node_kind(name);
    if kind == SyntaxKind::Identifier {
        if let Some(pos) = access_position_only(session, bindings, by_declaration, name) {
            written.insert(pos);
            return;
        }
        let sym = session.symbols().symbol_at_location(name);
        if let Some(b) = binding_for_symbol(session, bindings, by_declaration, sym) {
            written.insert(b.position);
        }
        return;
    }
    if matches!(
        kind,
        SyntaxKind::ObjectBindingPattern | SyntaxKind::ArrayBindingPattern
    ) {
        for elem in session.ast().node_children(name) {
            if session.read().node_kind(elem) == SyntaxKind::BindingElement
                && let Some((_, Some(elem_name), _)) =
                    session.ast().node_binding_element_parts(elem)
            {
                record_write_binding_target(session, elem_name, bindings, by_declaration, written);
            }
        }
    }
}

fn record_write_expr_target(
    session: &mut TsSession<'_>,
    raw: NodeId,
    bindings: &FxHashMap<SymbolId, ParamBinding>,
    by_declaration: &FxHashMap<NodeId, ParamBinding>,
    written: &mut FxHashSet<u32>,
) {
    let node = unwrap_expr(session, raw);
    match session.read().node_kind(node) {
        SyntaxKind::ObjectLiteralExpression => {
            for prop in session.ast().node_object_literal_properties(node) {
                match session.read().node_kind(prop) {
                    SyntaxKind::ShorthandPropertyAssignment => {
                        let sym = session.symbols().shorthand_value_symbol(prop);
                        if let Some(b) = binding_for_symbol(session, bindings, by_declaration, sym)
                        {
                            written.insert(b.position);
                        } else if let Some(nm) = session.ast().node_declaration_name(prop)
                            && let Some(pos) =
                                access_position_only(session, bindings, by_declaration, nm)
                        {
                            written.insert(pos);
                        }
                    }
                    SyntaxKind::PropertyAssignment => {
                        if let Some(init) = session.ast().node_variable_initializer(prop) {
                            record_write_expr_target(
                                session,
                                init,
                                bindings,
                                by_declaration,
                                written,
                            );
                        }
                    }
                    SyntaxKind::SpreadAssignment => {
                        if let Some(&expr) = session.ast().node_children(prop).first() {
                            record_write_expr_target(
                                session,
                                expr,
                                bindings,
                                by_declaration,
                                written,
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
        SyntaxKind::ArrayLiteralExpression => {
            for elem in session.ast().node_children(node) {
                if session.read().node_kind(elem) == SyntaxKind::SpreadElement {
                    if let Some(&expr) = session.ast().node_children(elem).first() {
                        record_write_expr_target(session, expr, bindings, by_declaration, written);
                    }
                } else if !is_omitted_expression(session, elem) {
                    record_write_expr_target(session, elem, bindings, by_declaration, written);
                }
            }
        }
        kind => {
            if let Some(pos) = access_position_only(session, bindings, by_declaration, node) {
                written.insert(pos);
            } else if matches!(
                kind,
                SyntaxKind::PropertyAccessExpression | SyntaxKind::ElementAccessExpression
            ) && let Some(base) = session.ast().node_expression(node)
            {
                record_write_expr_target(session, base, bindings, by_declaration, written);
            }
        }
    }
}

fn visit_parameter_writes(
    session: &mut TsSession<'_>,
    body: NodeId,
    start: NodeId,
    start_in_nested_scope: bool,
    bindings: &FxHashMap<SymbolId, ParamBinding>,
    by_declaration: &FxHashMap<NodeId, ParamBinding>,
    written: &mut FxHashSet<u32>,
) {
    let mut stack = vec![(start, start_in_nested_scope)];
    while let Some((node, in_nested_scope)) = stack.pop() {
        let kind = session.read().node_kind(node);
        let nested = in_nested_scope
            || (node != body
                && (kind.is_function_like() || kind == SyntaxKind::ClassStaticBlockDeclaration));
        match kind {
            SyntaxKind::BinaryExpression => {
                if let Some((left, op_kind, _right)) = session.ast().node_binary_parts(node) {
                    let is_assign =
                        matches!(op_kind, BinaryOpKind::Equals | BinaryOpKind::Assignment)
                            || session
                                .read()
                                .node_binary_operator_text(node)
                                .is_some_and(is_assignment_operator_text);
                    if is_assign {
                        record_write_expr_target(session, left, bindings, by_declaration, written);
                    }
                }
            }
            SyntaxKind::PrefixUnaryExpression => {
                if let Some(&operand) = session.ast().node_children(node).first()
                    && matches!(
                        session.read().node_unary_operator_text(node),
                        Some("++" | "--")
                    )
                {
                    record_write_expr_target(session, operand, bindings, by_declaration, written);
                }
            }
            SyntaxKind::PostfixUnaryExpression => {
                if let Some(&operand) = session.ast().node_children(node).first()
                    && matches!(
                        session.read().node_unary_operator_text(node),
                        Some("++" | "--")
                    )
                {
                    record_write_expr_target(session, operand, bindings, by_declaration, written);
                }
            }
            SyntaxKind::DeleteExpression => {
                if let Some(&expr) = session.ast().node_children(node).first() {
                    record_write_expr_target(session, expr, bindings, by_declaration, written);
                }
            }
            SyntaxKind::ForOfStatement | SyntaxKind::ForInStatement => {
                // `for await` lists the `await` token first
                let init = session
                    .ast()
                    .node_children(node)
                    .into_iter()
                    .find(|&child| {
                        let kind = session.read().node_kind(child);
                        is_expression_kind(kind) || kind == SyntaxKind::VariableDeclarationList
                    });
                if let Some(init) = init {
                    let init_kind = session.read().node_kind(init);
                    if is_expression_kind(init_kind) {
                        record_write_expr_target(session, init, bindings, by_declaration, written);
                    } else if !nested
                        && init_kind == SyntaxKind::VariableDeclarationList
                        && !is_block_scoped_decl_list(session, init)
                    {
                        for decl in session.ast().node_variable_declarations(init) {
                            if let Some(nm) = session.ast().node_declaration_name(decl) {
                                record_write_binding_target(
                                    session,
                                    nm,
                                    bindings,
                                    by_declaration,
                                    written,
                                );
                            }
                        }
                    }
                }
            }
            SyntaxKind::VariableDeclarationList
                if !nested && !is_block_scoped_decl_list(session, node) =>
            {
                let parent_is_for_in_of = session.ast().node_parent(node).is_some_and(|p| {
                    matches!(
                        session.read().node_kind(p),
                        SyntaxKind::ForOfStatement | SyntaxKind::ForInStatement
                    )
                });
                if !parent_is_for_in_of {
                    for decl in session.ast().node_variable_declarations(node) {
                        if session.ast().node_variable_initializer(decl).is_some()
                            && let Some(nm) = session.ast().node_declaration_name(decl)
                        {
                            record_write_binding_target(
                                session,
                                nm,
                                bindings,
                                by_declaration,
                                written,
                            );
                        }
                    }
                }
            }
            _ => {}
        }
        for child in session.ast().node_children(node).into_iter().rev() {
            stack.push((child, nested));
        }
    }
}
