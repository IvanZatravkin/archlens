use tsrs_ast::{Kind, Node};
use tsrs_core::P;

pub(super) fn type_annotation_of(node: P<Node>) -> Option<P<Node>> {
    match node.kind() {
        Kind::VariableDeclaration => node.as_variable_declaration().type_(),
        Kind::PropertyDeclaration => node.as_property_declaration().type_(),
        Kind::PropertySignature => node.as_property_signature_declaration().type_(),
        Kind::Parameter => node.as_parameter_declaration().type_(),
        _ => None,
    }
}

pub(super) fn parameters_of(node: P<Node>) -> Vec<P<Node>> {
    let list = match node.kind() {
        Kind::FunctionDeclaration => node.as_function_declaration().parameters(),
        Kind::FunctionExpression => node.as_function_expression().parameters(),
        Kind::ArrowFunction => node.as_arrow_function().parameters(),
        Kind::MethodDeclaration => node.as_method_declaration().parameters(),
        Kind::MethodSignature => node.as_method_signature_declaration().parameters(),
        Kind::Constructor => node.as_constructor_declaration().parameters(),
        Kind::CallSignature => node.as_call_signature_declaration().parameters(),
        Kind::ConstructSignature => node.as_construct_signature_declaration().parameters(),
        Kind::GetAccessor => node.as_get_accessor_declaration().parameters(),
        Kind::SetAccessor => node.as_set_accessor_declaration().parameters(),
        _ => None,
    };
    match list {
        Some(parameters) => parameters.nodes().to_vec(),
        None => Vec::new(),
    }
}
