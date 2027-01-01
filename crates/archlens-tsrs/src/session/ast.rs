use super::{expressions as expression_algorithms, handles::Handles, nodes as node_algorithms};
use archlens_types::ts::{BinaryOpKind, FileId, NodeId};
use tsrs_ast::{self as ast, Kind, Node};
use tsrs_core::P;

// @topic ts-compiler-adapter
pub struct Ast<'s> {
    pub(super) handles: &'s mut Handles,
}

impl Ast<'_> {
    /// Collect all AST nodes in preorder for one source file.
    pub fn collect_preorder(&mut self, file: FileId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let sf = handles.sf(file);
        let mut stack = vec![sf.as_node()];
        let mut raw = Vec::new();
        let mut children = Vec::new();
        while let Some(node) = stack.pop() {
            raw.push(node);
            children.clear();
            node.for_each_child(&mut |child| {
                children.push(child);
                false
            });
            stack.extend(children.drain(..).rev());
        }
        raw.into_iter().map(|n| handles.intern_node(n)).collect()
    }

    pub fn file_statements(&mut self, file: FileId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let sf = handles.sf(file);
        let stmts: Vec<P<Node>> = sf.statements().nodes().to_vec();
        stmts.into_iter().map(|n| handles.intern_node(n)).collect()
    }

    pub fn file_root_node(&mut self, file: FileId) -> NodeId {
        let handles = &mut self.handles;

        let sf = handles.sf(file);
        handles.intern_node(sf.as_node())
    }

    pub fn node_children(&mut self, id: NodeId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let mut raw = Vec::new();
        n.for_each_child(&mut |child| {
            raw.push(child);
            false
        });
        raw.into_iter().map(|c| handles.intern_node(c)).collect()
    }

    pub fn node_type_annotation(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let t = node_algorithms::type_annotation_of(n)?;
        Some(handles.intern_node(t))
    }

    pub fn node_parameters(&mut self, id: NodeId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        node_algorithms::parameters_of(handles.node(id))
            .into_iter()
            .map(|p| handles.intern_node(p))
            .collect()
    }

    pub fn node_class_members(&mut self, id: NodeId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if matches!(
            n.kind(),
            Kind::ClassDeclaration
                | Kind::ClassExpression
                | Kind::InterfaceDeclaration
                | Kind::EnumDeclaration
                | Kind::TypeLiteral
        ) {
            n.members()
                .iter()
                .copied()
                .map(|m| handles.intern_node(m))
                .collect()
        } else {
            Vec::new()
        }
    }

    pub fn node_file(&mut self, id: NodeId) -> Option<FileId> {
        let handles = &mut self.handles;

        let sf = ast::get_source_file_of_node(handles.node(id))?;
        Some(handles.intern_file(sf))
    }

    pub fn node_parent(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let p = handles.node(id).parent()?;
        Some(handles.intern_node(p))
    }

    pub fn node_import_clause(
        &mut self,
        id: NodeId,
    ) -> Option<(Option<NodeId>, Option<NodeId>, bool)> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let clause = if ast::is_import_declaration(n) {
            n.as_import_declaration().import_clause?
        } else if ast::is_import_clause(n) {
            n
        } else {
            return None;
        };
        let ic = clause.as_import_clause();
        let name = ic.name().map(|nm| handles.intern_node(nm));
        let named = ic.named_bindings.map(|nb| handles.intern_node(nb));
        let is_type_only = clause.is_type_only();
        Some((name, named, is_type_only))
    }

    pub fn node_element_access_arg(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_element_access_expression(n) {
            Some(handles.intern_node(n.as_element_access_expression().argument_expression))
        } else {
            None
        }
    }

    pub fn node_conditional_parts(&mut self, id: NodeId) -> Option<(NodeId, NodeId, NodeId)> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if !ast::is_conditional_expression(n) {
            return None;
        }
        let c = n.as_conditional_expression();
        Some((
            handles.intern_node(c.condition),
            handles.intern_node(c.when_true),
            handles.intern_node(c.when_false),
        ))
    }

    pub fn node_declaration_name(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        // Mirror JS `"name" in node ? node.name : undefined` — direct AST `.name` field only,
        // NOT `get_name_of_declaration` (which walks up to assigned PropertyAssignment/BinaryExpression).
        let name = handles.node(id).name()?;
        Some(handles.intern_node(name))
    }

    pub fn node_import_export_specifier(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let specifier = expression_algorithms::import_export_specifier_of(n)?;
        Some(handles.intern_node(specifier))
    }

    pub fn node_expression(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let expression = expression_algorithms::expression_of(n)?;
        Some(handles.intern_node(expression))
    }

    pub fn node_property_access_name(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_property_access_expression(n) {
            Some(handles.intern_node(n.as_property_access_expression().name))
        } else {
            None
        }
    }

    pub fn node_qualified_name_parts(&mut self, id: NodeId) -> Option<(NodeId, NodeId)> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_qualified_name(n) {
            let qn = n.as_qualified_name();
            Some((handles.intern_node(qn.left), handles.intern_node(qn.right)))
        } else {
            None
        }
    }

    pub fn node_for_condition(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_for_statement(n) {
            n.as_for_statement()
                .condition
                .map(|c| handles.intern_node(c))
        } else {
            None
        }
    }

    pub fn node_jsx_tag_name(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        match n.kind() {
            Kind::JsxOpeningElement => {
                Some(handles.intern_node(n.as_jsx_opening_element().tag_name))
            }
            Kind::JsxSelfClosingElement => {
                Some(handles.intern_node(n.as_jsx_self_closing_element().tag_name))
            }
            Kind::JsxClosingElement => {
                Some(handles.intern_node(n.as_jsx_closing_element().tag_name()))
            }
            _ => None,
        }
    }

    pub fn node_body(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let body = expression_algorithms::body_of(n)?;
        Some(handles.intern_node(body))
    }

    pub fn node_call_arguments(&mut self, id: NodeId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let nodes: Vec<P<Node>> = match n.kind() {
            Kind::CallExpression => n.as_call_expression().arguments.nodes().to_vec(),
            Kind::NewExpression => n
                .as_new_expression()
                .arguments
                .map(|a| a.nodes().to_vec())
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        nodes.into_iter().map(|a| handles.intern_node(a)).collect()
    }

    pub fn node_type_reference_name(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_type_reference_node(n) {
            Some(handles.intern_node(n.as_type_reference_node().type_name))
        } else {
            None
        }
    }

    pub fn node_binding_element_parts(
        &mut self,
        id: NodeId,
    ) -> Option<(Option<NodeId>, Option<NodeId>, bool)> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if !ast::is_binding_element(n) {
            return None;
        }
        let be = n.as_binding_element();
        let prop = be.property_name().map(|p| handles.intern_node(p));
        let name = be.name.map(|nm| handles.intern_node(nm));
        let has_rest = be.dot_dot_dot_token().is_some();
        Some((prop, name, has_rest))
    }

    pub fn node_variable_declarations(&mut self, id: NodeId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        let list = match n.kind() {
            Kind::VariableStatement => Some(n.as_variable_statement().declaration_list),
            Kind::VariableDeclarationList => Some(n),
            _ => None,
        };
        let Some(dl) = list else {
            return Vec::new();
        };
        dl.as_variable_declaration_list()
            .declarations
            .nodes()
            .iter()
            .copied()
            .map(|d| handles.intern_node(d))
            .collect()
    }

    pub fn node_variable_initializer(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_variable_declaration(n) {
            n.as_variable_declaration()
                .initializer()
                .map(|i| handles.intern_node(i))
        } else if ast::is_property_declaration(n) {
            n.as_property_declaration()
                .initializer()
                .map(|i| handles.intern_node(i))
        } else if ast::is_property_assignment(n) {
            Some(handles.intern_node(n.as_property_assignment().initializer.get()))
        } else if ast::is_parameter_declaration(n) {
            n.as_parameter_declaration()
                .initializer()
                .map(|i| handles.intern_node(i))
        } else {
            None
        }
    }

    pub fn node_export_clause(&mut self, id: NodeId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_export_declaration(n) {
            n.as_export_declaration()
                .export_clause
                .map(|c| handles.intern_node(c))
        } else {
            None
        }
    }

    pub fn node_named_exports_or_imports(&mut self, id: NodeId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        match n.kind() {
            Kind::NamedExports => n
                .as_named_exports()
                .elements
                .nodes()
                .iter()
                .copied()
                .map(|e| handles.intern_node(e))
                .collect(),
            Kind::NamedImports => n
                .as_named_imports()
                .elements
                .nodes()
                .iter()
                .copied()
                .map(|e| handles.intern_node(e))
                .collect(),
            _ => Vec::new(),
        }
    }

    pub fn node_object_literal_properties(&mut self, id: NodeId) -> Vec<NodeId> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if ast::is_object_literal_expression(n) {
            n.as_object_literal_expression()
                .properties
                .nodes()
                .iter()
                .copied()
                .map(|p| handles.intern_node(p))
                .collect()
        } else {
            Vec::new()
        }
    }

    pub fn node_binary_parts(&mut self, id: NodeId) -> Option<(NodeId, BinaryOpKind, NodeId)> {
        let handles = &mut self.handles;

        let n = handles.node(id);
        if !ast::is_binary_expression(n) {
            return None;
        }
        let b = n.as_binary_expression();
        let left = handles.intern_node(b.left);
        let right = handles.intern_node(b.right.get());
        let op = super::kinds::map_binary_op(b.operator_token.kind());
        Some((left, op, right))
    }
}
