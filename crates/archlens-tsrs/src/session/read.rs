use super::{
    handles::Handles,
    kinds::map_kind,
    source::{node_start_byte, raw_end},
};
use archlens_types::ts::{
    DeclListKind, FileId, ImportAttribute, NodeId, SignatureId, SymbolId, SymbolInfo, SyntaxKind,
    TypeId, VIRTUAL_ROOT,
};
use tsrs_ast::{self as ast, Kind, NodeFlags, SymbolFlags};
use tsrs_scanner::token_to_string;

// @topic ts-compiler-adapter
pub struct Read<'s> {
    pub(super) handles: &'s Handles,
}

impl Read<'_> {
    pub fn file_ambient_module_names(&self, file: FileId) -> Vec<String> {
        let handles = self.handles;

        handles
            .sf(file)
            .ambient_module_names()
            .iter()
            .map(|s| s.to_string())
            .collect()
    }

    pub fn is_declaration_file(&self, file: FileId) -> bool {
        let handles = self.handles;

        handles.sf(file).is_declaration_file()
    }

    pub fn node_kind(&self, id: NodeId) -> SyntaxKind {
        let handles = self.handles;

        map_kind(handles.node(id).kind())
    }

    pub fn node_text(&self, id: NodeId) -> String {
        let handles = self.handles;

        let n = handles.node(id);
        let Some(sf) = ast::get_source_file_of_node(n) else {
            return String::new();
        };
        let start = node_start_byte(sf, n) as usize;
        let end = (raw_end(n) as usize).min(sf.text().len());
        if start <= end {
            sf.text()[start..end].to_string()
        } else {
            String::new()
        }
    }

    pub fn node_literal_text(&self, id: NodeId) -> Option<String> {
        let handles = self.handles;

        let n = handles.node(id);
        if ast::is_identifier(n)
            || ast::is_private_identifier(n)
            || ast::is_string_literal_like(n)
            || ast::is_numeric_literal(n)
            || ast::is_big_int_literal(n)
        {
            Some(n.text().to_string())
        } else {
            None
        }
    }

    pub fn node_is_part_of_type(&self, id: NodeId) -> bool {
        let handles = self.handles;

        ast::is_part_of_type_node(handles.node(id))
    }

    pub fn node_is_signature_declaration(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let k = handles.node(id).kind();
        ast::is_function_like_declaration(handles.node(id))
            || matches!(
                k,
                Kind::CallSignature
                    | Kind::ConstructSignature
                    | Kind::IndexSignature
                    | Kind::MethodSignature
                    | Kind::FunctionType
                    | Kind::ConstructorType
            )
    }

    pub fn node_is_statement(&self, id: NodeId) -> bool {
        let handles = self.handles;

        ast::is_statement(handles.node(id))
    }

    pub fn node_has_question_token(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let n = handles.node(id);
        match n.kind() {
            Kind::PropertyDeclaration => n
                .as_property_declaration()
                .postfix_token()
                .is_some_and(|t| t.kind() == Kind::QuestionToken),
            Kind::MethodDeclaration => n
                .as_method_declaration()
                .postfix_token()
                .is_some_and(|t| t.kind() == Kind::QuestionToken),
            Kind::PropertySignature => n
                .as_property_signature_declaration()
                .postfix_token()
                .is_some_and(|t| t.kind() == Kind::QuestionToken),
            Kind::MethodSignature => n
                .as_method_signature_declaration()
                .postfix_token()
                .is_some_and(|t| t.kind() == Kind::QuestionToken),
            Kind::Parameter => n.as_parameter_declaration().question_token().is_some(),
            _ => false,
        }
    }

    pub fn node_meta_property_is_import(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let n = handles.node(id);
        ast::is_meta_property(n) && n.as_meta_property().keyword_token == Kind::ImportKeyword
    }

    pub fn node_declared_source(&self, id: NodeId) -> String {
        let handles = self.handles;

        let n = handles.node(id);
        let Some(sf) = ast::get_source_file_of_node(n) else {
            return String::new();
        };
        let text = sf.text();
        let start = node_start_byte(sf, n) as usize;
        let end = if ast::is_function_like_declaration(n) {
            let body = match n.kind() {
                Kind::FunctionDeclaration => n.as_function_declaration().body(),
                Kind::FunctionExpression => n.as_function_expression().body(),
                Kind::ArrowFunction => n.as_arrow_function().body(),
                Kind::MethodDeclaration => n.as_method_declaration().body(),
                Kind::Constructor => n.as_constructor_declaration().body(),
                Kind::GetAccessor => n.as_get_accessor_declaration().body(),
                Kind::SetAccessor => n.as_set_accessor_declaration().body(),
                _ => None,
            };
            body.map(|b| node_start_byte(sf, b) as usize)
                .unwrap_or(raw_end(n) as usize)
        } else {
            raw_end(n) as usize
        }
        .min(text.len());
        if start <= end {
            text[start..end].trim().to_string()
        } else {
            String::new()
        }
    }

    pub fn node_class_header(&self, id: NodeId) -> String {
        let handles = self.handles;

        let n = handles.node(id);
        let Some(sf) = ast::get_source_file_of_node(n) else {
            return String::new();
        };
        let start = node_start_byte(sf, n) as usize;
        let end = match n.kind() {
            Kind::ClassDeclaration => match n.as_class_declaration().members().loc.get().pos() {
                tsrs_core::TextPos::Source(p) => p.get() as usize,
                tsrs_core::TextPos::Synthetic => raw_end(n) as usize,
            },
            Kind::ClassExpression => match n.as_class_expression().members().loc.get().pos() {
                tsrs_core::TextPos::Source(p) => p.get() as usize,
                tsrs_core::TextPos::Synthetic => raw_end(n) as usize,
            },
            _ => raw_end(n) as usize,
        }
        .min(sf.text().len());
        if start <= end {
            let slice = &sf.text()[start..end];
            slice.trim_end().trim_end_matches('{').trim().to_string()
        } else {
            String::new()
        }
    }

    pub fn node_is_function_like(&self, id: NodeId) -> bool {
        let handles = self.handles;

        ast::is_function_like_declaration(handles.node(id))
    }

    pub fn node_modifiers(&self, id: NodeId) -> Vec<SyntaxKind> {
        let handles = self.handles;

        let n = handles.node(id);
        let mut out = Vec::new();
        if let Some(mods) = n.modifiers() {
            for &m in mods.nodes() {
                out.push(map_kind(m.kind()));
            }
        }
        out
    }

    pub fn node_is_ambient(&self, id: NodeId) -> bool {
        let handles = self.handles;

        handles.node(id).flags().intersects(NodeFlags::Ambient)
    }

    pub fn node_file_name(&self, id: NodeId) -> String {
        let handles = self.handles;

        ast::get_source_file_of_node(handles.node(id))
            .map(|sf| {
                sf.file_name()
                    .replace(&format!("{VIRTUAL_ROOT}/"), "/__snapshot__/")
            })
            .unwrap_or_default()
    }

    pub fn node_has_modifier(&self, id: NodeId, target: SyntaxKind) -> bool {
        let handles = self.handles;

        handles.node(id).modifiers().is_some_and(|mods| {
            mods.nodes()
                .iter()
                .any(|modifier| map_kind(modifier.kind()) == target)
        })
    }

    pub fn node_has_body(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let n = handles.node(id);
        match n.kind() {
            Kind::FunctionDeclaration => n.as_function_declaration().body().is_some(),
            Kind::FunctionExpression => true,
            Kind::ArrowFunction => true,
            Kind::MethodDeclaration => n.as_method_declaration().body().is_some(),
            Kind::Constructor => n.as_constructor_declaration().body().is_some(),
            Kind::GetAccessor => n.as_get_accessor_declaration().body().is_some(),
            Kind::SetAccessor => n.as_set_accessor_declaration().body().is_some(),
            _ => false,
        }
    }

    pub fn node_decl_list_kind(&self, id: NodeId) -> Option<DeclListKind> {
        let handles = self.handles;

        let n = handles.node(id);
        if n.kind() != Kind::VariableDeclarationList {
            return None;
        }
        Some(if ast::is_var_await_using(n) {
            DeclListKind::AwaitUsing
        } else if ast::is_var_using(n) {
            DeclListKind::Using
        } else if ast::is_var_const(n) {
            DeclListKind::Const
        } else if ast::is_var_let(n) {
            DeclListKind::Let
        } else {
            DeclListKind::Var
        })
    }

    pub fn node_has_dot_dot_dot(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let n = handles.node(id);
        if ast::is_parameter_declaration(n) {
            n.as_parameter_declaration().dot_dot_dot_token().is_some()
        } else {
            false
        }
    }

    pub fn node_is_type_only(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let n = handles.node(id);
        match n.kind() {
            Kind::ImportClause => n.is_type_only(),
            Kind::ImportSpecifier => n.as_import_specifier().is_type_only,
            Kind::ExportDeclaration => n.as_export_declaration().is_type_only,
            Kind::ExportSpecifier => n.as_export_specifier().is_type_only,
            Kind::ImportEqualsDeclaration => n.as_import_equals_declaration().is_type_only,
            _ => false,
        }
    }

    pub fn node_is_export_equals(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let n = handles.node(id);
        ast::is_export_assignment(n) && n.as_export_assignment().is_export_equals
    }

    pub fn node_import_attributes(&self, id: NodeId) -> Vec<ImportAttribute> {
        let handles = self.handles;

        let n = handles.node(id);
        let attrs = match n.kind() {
            Kind::ImportDeclaration => n.as_import_declaration().attributes(),
            Kind::ExportDeclaration => n.as_export_declaration().attributes,
            Kind::ImportType => n.as_import_type_node().attributes,
            _ => None,
        };
        let Some(attrs) = attrs else {
            return Vec::new();
        };
        attrs
            .as_import_attributes()
            .attributes
            .nodes()
            .iter()
            .map(|&a| {
                let ia = a.as_import_attribute();
                let name = ia.name.map(|n| n.text().to_string()).unwrap_or_default();
                let value = if ast::is_string_literal_like(ia.value) {
                    Some(ia.value.text().to_string())
                } else {
                    None
                };
                ImportAttribute { name, value }
            })
            .collect()
    }

    pub fn node_binary_operator_text(&self, id: NodeId) -> Option<&'static str> {
        let handles = self.handles;

        let n = handles.node(id);
        ast::is_binary_expression(n)
            .then(|| token_to_string(n.as_binary_expression().operator_token.kind()))
    }

    pub fn node_unary_operator_text(&self, id: NodeId) -> Option<&'static str> {
        let handles = self.handles;

        let n = handles.node(id);
        match n.kind() {
            Kind::PrefixUnaryExpression => {
                Some(token_to_string(n.as_prefix_unary_expression().operator()))
            }
            Kind::PostfixUnaryExpression => {
                Some(token_to_string(n.as_postfix_unary_expression().operator()))
            }
            _ => None,
        }
    }

    pub fn node_has_question_dot(&self, id: NodeId) -> bool {
        let handles = self.handles;

        let n = handles.node(id);
        match n.kind() {
            Kind::PropertyAccessExpression => n
                .as_property_access_expression()
                .question_dot_token()
                .is_some(),
            Kind::ElementAccessExpression => n
                .as_element_access_expression()
                .question_dot_token()
                .is_some(),
            Kind::CallExpression => n.as_call_expression().question_dot_token().is_some(),
            _ => false,
        }
    }

    pub fn symbol_info(&self, sym: SymbolId) -> SymbolInfo {
        let handles = self.handles;

        let s = handles.sym(sym);
        SymbolInfo {
            id: sym,
            name: s.name().to_string(),
            is_alias: s.flags().intersects(SymbolFlags::Alias),
            flags_bits: s.flags().bits(),
            declaration_count: s.declarations().len(),
            has_value_declaration: s.value_declaration().is_some(),
        }
    }

    pub fn signature_has_declaration(&self, sig: SignatureId) -> bool {
        let handles = self.handles;

        handles.sig(sig).declaration().is_some()
    }

    pub fn type_is_union(&self, ty: TypeId) -> bool {
        let handles = self.handles;

        handles.ty(ty).is_union()
    }

    pub fn type_literal_value(&self, ty: TypeId) -> Option<String> {
        let handles = self.handles;

        let t = handles.ty(ty);
        if !t.is_string_literal() && !t.is_number_literal() {
            return None;
        }
        let lit = t.as_literal_type();
        match lit.value()? {
            tsrs_checker::LiteralValue::String(s) => Some(s.to_string()),
            tsrs_checker::LiteralValue::Number(n) => Some(format!("{}", n.0)),
            _ => None,
        }
    }
}
