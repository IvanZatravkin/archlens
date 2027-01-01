use tsrs_ast::{self as ast, Kind, Node};
use tsrs_core::P;

pub(super) fn import_export_specifier_of(node: P<Node>) -> Option<P<Node>> {
    match node.kind() {
        Kind::ImportDeclaration => Some(node.as_import_declaration().module_specifier),
        Kind::ExportDeclaration => node.as_export_declaration().module_specifier,
        Kind::ImportType => {
            let arg = node.as_import_type_node().argument;
            if ast::is_literal_type_node(arg) {
                Some(arg.as_literal_type_node().literal)
            } else {
                None
            }
        }
        Kind::ImportEqualsDeclaration => {
            let mr = node.as_import_equals_declaration().module_reference;
            if ast::is_external_module_reference(mr) {
                Some(mr.as_external_module_reference().expression())
            } else {
                None
            }
        }
        _ => None,
    }
}

pub(super) fn expression_of(node: P<Node>) -> Option<P<Node>> {
    match node.kind() {
        Kind::ParenthesizedExpression => Some(node.as_parenthesized_expression().expression.get()),
        Kind::SpreadAssignment => Some(node.as_spread_assignment().expression),
        Kind::AsExpression => Some(node.as_as_expression().expression),
        Kind::TypeAssertionExpression => Some(node.as_type_assertion().expression),
        Kind::NonNullExpression => Some(node.as_non_null_expression().expression()),
        Kind::SatisfiesExpression => Some(node.as_satisfies_expression().expression),
        Kind::CallExpression => Some(node.as_call_expression().expression),
        Kind::NewExpression => Some(node.as_new_expression().expression),
        Kind::PropertyAccessExpression => Some(node.as_property_access_expression().expression),
        Kind::ElementAccessExpression => Some(node.as_element_access_expression().expression),
        Kind::ExpressionWithTypeArguments => {
            Some(node.as_expression_with_type_arguments().expression)
        }
        Kind::ExpressionStatement => Some(node.as_expression_statement().expression),
        Kind::ExportAssignment => Some(node.as_export_assignment().expression()),
        Kind::ExternalModuleReference => Some(node.as_external_module_reference().expression()),
        Kind::AwaitExpression => Some(node.as_await_expression().expression),
        Kind::ReturnStatement => node.as_return_statement().expression(),
        Kind::TypeQuery => Some(node.as_type_query_node().expr_name),
        _ => None,
    }
}

pub(super) fn body_of(node: P<Node>) -> Option<P<Node>> {
    match node.kind() {
        Kind::FunctionDeclaration => node.as_function_declaration().body(),
        Kind::FunctionExpression => node.as_function_expression().body(),
        Kind::ArrowFunction => node.as_arrow_function().body(),
        Kind::MethodDeclaration => node.as_method_declaration().body(),
        Kind::Constructor => node.as_constructor_declaration().body(),
        Kind::GetAccessor => node.as_get_accessor_declaration().body(),
        Kind::SetAccessor => node.as_set_accessor_declaration().body(),
        _ => None,
    }
}
