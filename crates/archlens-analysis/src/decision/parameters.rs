use archlens_core::model::{DecisionInput, Location};
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SymbolId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use super::syntax::{binding_element_initializer, is_expression_kind, unique_sorted, unwrap_expr};
use super::targets::value_symbol_of;

#[derive(Clone)]
pub(super) struct ParamBinding {
    pub(super) position: u32,
    path: Vec<String>,
}

pub(super) struct ParamAccess {
    pub(super) position: u32,
    pub(super) path: Vec<String>,
    pub(super) optional: bool,
}

pub(super) struct FnContext {
    fn_body: Option<NodeId>,
    bindings: FxHashMap<SymbolId, ParamBinding>,
    by_declaration: FxHashMap<NodeId, ParamBinding>,
    binding_defaults: FxHashSet<u32>,
    written: FxHashSet<u32>,
}

pub(super) fn binding_for_symbol<'a>(
    session: &mut TsSession<'_>,
    bindings: &'a FxHashMap<SymbolId, ParamBinding>,
    by_declaration: &'a FxHashMap<NodeId, ParamBinding>,
    symbol: Option<SymbolId>,
) -> Option<&'a ParamBinding> {
    let sym = symbol?;
    if let Some(direct) = bindings.get(&sym) {
        return Some(direct);
    }
    let decls = session.symbols().symbol_declarations(sym);
    if decls.iter().any(Option::is_none) {
        return None;
    }
    for decl in decls.into_iter().flatten() {
        if let Some(match_binding) = by_declaration.get(&decl) {
            return Some(match_binding);
        }
    }
    None
}

impl FnContext {
    pub(super) fn build(
        session: &mut TsSession<'_>,
        fn_node: Option<NodeId>,
    ) -> (Self, Vec<DecisionInput>, Vec<Option<NodeId>>) {
        let mut bindings: FxHashMap<SymbolId, ParamBinding> = FxHashMap::default();
        let mut by_declaration: FxHashMap<NodeId, ParamBinding> = FxHashMap::default();
        let mut binding_defaults: FxHashSet<u32> = FxHashSet::default();
        let mut inputs: Vec<DecisionInput> = Vec::new();
        let mut param_inits: Vec<Option<NodeId>> = Vec::new();

        let params = fn_node
            .map(|f| session.ast().node_parameters(f))
            .unwrap_or_default();

        for (i, &p) in params.iter().enumerate() {
            let pos = i as u32;
            let p_name = session.ast().node_declaration_name(p);
            let root_name = p_name
                .filter(|&nm| session.read().node_kind(nm) == SyntaxKind::Identifier)
                .and_then(|nm| session.read().node_literal_text(nm))
                .unwrap_or_else(|| format!("argument{}", i + 1));

            if let Some(nm) = p_name {
                bind_param_pattern(
                    session,
                    nm,
                    pos,
                    &mut Vec::new(),
                    &mut bindings,
                    &mut by_declaration,
                );
                if session.read().node_kind(nm) != SyntaxKind::Identifier {
                    collect_binding_defaults(session, nm, pos, &mut binding_defaults);
                }
            }

            let type_node = session.ast().node_type_annotation(p);
            let type_text = type_node
                .map(|t| session.read().node_text(t))
                .unwrap_or_else(|| "(inferred)".to_string());
            let init = session.ast().node_variable_initializer(p);
            let optional = session.read().node_has_question_token(p) || init.is_some();
            let rest = session.read().node_has_dot_dot_dot(p);
            let loc = Location::from(&session.node_span(p));

            inputs.push(DecisionInput {
                origin: "parameter".to_string(),
                key: pos.to_string(),
                name: root_name.clone(),
                position: pos,
                path: Vec::new(),
                type_text,
                optional,
                rest,
                default_value: None,
                location: loc,
            });
            param_inits.push(init);

            if let Some(t) = type_node
                && session.read().node_kind(t) == SyntaxKind::TypeLiteral
            {
                collect_declared_properties(
                    session,
                    t,
                    pos,
                    &root_name,
                    &mut Vec::new(),
                    0,
                    &mut inputs,
                );
            }
        }

        let fn_body = fn_node.and_then(|f| session.ast().node_body(f));
        (
            Self {
                fn_body,
                bindings,
                by_declaration,
                binding_defaults,
                written: FxHashSet::default(),
            },
            inputs,
            param_inits,
        )
    }

    pub(super) fn access(&self, session: &mut TsSession<'_>, raw: NodeId) -> Option<ParamAccess> {
        let e = unwrap_expr(session, raw);
        match session.read().node_kind(e) {
            SyntaxKind::Identifier => {
                let sym = value_symbol_of(session, e);
                let b = binding_for_symbol(session, &self.bindings, &self.by_declaration, sym)?;
                Some(ParamAccess {
                    position: b.position,
                    path: b.path.clone(),
                    optional: false,
                })
            }
            SyntaxKind::PropertyAccessExpression => {
                let base_expr = session.ast().node_expression(e)?;
                let name_node = session.ast().node_property_access_name(e)?;
                let prop_name = session.read().node_literal_text(name_node)?;
                let mut base = self.access(session, base_expr)?;
                base.path.push(prop_name);
                if session.read().node_has_question_dot(e) {
                    base.optional = true;
                }
                Some(base)
            }
            SyntaxKind::ElementAccessExpression => {
                let base_expr = session.ast().node_expression(e)?;
                let arg = session.ast().node_element_access_arg(e)?;
                let arg_kind = session.read().node_kind(arg);
                if !arg_kind.is_string_literal_like() && arg_kind != SyntaxKind::NumericLiteral {
                    return None;
                }
                let key = session.read().node_literal_text(arg)?;
                let mut base = self.access(session, base_expr)?;
                base.path.push(key);
                if session.read().node_has_question_dot(e) {
                    base.optional = true;
                }
                Some(base)
            }
            _ => None,
        }
    }

    pub(super) fn refs(&self, session: &mut TsSession<'_>, root: NodeId) -> Vec<String> {
        let mut found = Vec::new();
        self.visit_refs(session, root, root, &mut found);
        unique_sorted(found)
    }

    fn visit_refs(
        &self,
        session: &mut TsSession<'_>,
        root: NodeId,
        start: NodeId,
        found: &mut Vec<String>,
    ) {
        let mut stack = vec![start];
        while let Some(current) = stack.pop() {
            let kind = session.read().node_kind(current);
            if current != root && (kind.is_function_like() || kind.is_class_like()) {
                continue;
            }
            if is_expression_kind(kind)
                && let Some(a) = self.access(session, current)
            {
                let mut key = a.position.to_string();
                for segment in &a.path {
                    key.push('.');
                    key.push_str(segment);
                }
                found.push(key);
                continue;
            }
            for child in session.ast().node_children(current).into_iter().rev() {
                stack.push(child);
            }
        }
    }

    pub(super) fn binding_maps(
        &self,
    ) -> (
        &FxHashMap<SymbolId, ParamBinding>,
        &FxHashMap<NodeId, ParamBinding>,
    ) {
        (&self.bindings, &self.by_declaration)
    }

    pub(super) fn fn_body(&self) -> Option<NodeId> {
        self.fn_body
    }

    pub(super) fn has_binding_default(&self, position: u32) -> bool {
        self.binding_defaults.contains(&position)
    }

    pub(super) fn is_written(&self, position: u32) -> bool {
        self.written.contains(&position)
    }

    pub(super) fn with_written(mut self, written: FxHashSet<u32>) -> Self {
        self.written = written;
        self
    }
}

fn bind_param_pattern(
    session: &mut TsSession<'_>,
    name: NodeId,
    position: u32,
    path: &mut Vec<String>,
    bindings: &mut FxHashMap<SymbolId, ParamBinding>,
    by_declaration: &mut FxHashMap<NodeId, ParamBinding>,
) {
    let kind = session.read().node_kind(name);
    if kind == SyntaxKind::Identifier {
        let binding = ParamBinding {
            position,
            path: path.clone(),
        };
        if let Some(sym) = session.symbols().symbol_at_location(name) {
            bindings.insert(sym, binding.clone());
        }
        if let Some(parent) = session.ast().node_parent(name) {
            by_declaration.insert(parent, binding);
        }
        return;
    }
    if !matches!(
        kind,
        SyntaxKind::ObjectBindingPattern | SyntaxKind::ArrayBindingPattern
    ) {
        return;
    }
    let is_object = kind == SyntaxKind::ObjectBindingPattern;
    for (j, elem) in session.ast().node_children(name).into_iter().enumerate() {
        if session.read().node_kind(elem) != SyntaxKind::BindingElement {
            continue;
        }
        let Some((prop_opt, elem_name_opt, has_rest)) =
            session.ast().node_binding_element_parts(elem)
        else {
            continue;
        };
        if has_rest {
            continue;
        }
        let Some(elem_name) = elem_name_opt else {
            continue;
        };
        let key = if let Some(prop) = prop_opt {
            let pk = session.read().node_kind(prop);
            if pk == SyntaxKind::Identifier
                || pk.is_string_literal_like()
                || pk == SyntaxKind::NumericLiteral
            {
                let Some(k) = session.read().node_literal_text(prop) else {
                    continue;
                };
                k
            } else if pk == SyntaxKind::ComputedPropertyName {
                let Some(&inner) = session.ast().node_children(prop).first() else {
                    continue;
                };
                let ik = session.read().node_kind(inner);
                if ik.is_string_literal_like() || ik == SyntaxKind::NumericLiteral {
                    let Some(k) = session.read().node_literal_text(inner) else {
                        continue;
                    };
                    k
                } else {
                    continue;
                }
            } else {
                continue;
            }
        } else if is_object && session.read().node_kind(elem_name) == SyntaxKind::Identifier {
            let Some(k) = session.read().node_literal_text(elem_name) else {
                continue;
            };
            k
        } else {
            j.to_string()
        };
        path.push(key);
        bind_param_pattern(session, elem_name, position, path, bindings, by_declaration);
        path.pop();
    }
}

fn collect_binding_defaults(
    session: &mut TsSession<'_>,
    node: NodeId,
    position: u32,
    defaults: &mut FxHashSet<u32>,
) {
    if session.read().node_kind(node) == SyntaxKind::BindingElement {
        let has_rest = session
            .ast()
            .node_binding_element_parts(node)
            .is_some_and(|(_, _, r)| r);
        if has_rest || binding_element_initializer(session, node).is_some() {
            defaults.insert(position);
        }
    }
    for child in session.ast().node_children(node) {
        collect_binding_defaults(session, child, position, defaults);
    }
}

fn collect_declared_properties(
    session: &mut TsSession<'_>,
    type_literal: NodeId,
    position: u32,
    root_name: &str,
    path: &mut Vec<String>,
    depth: usize,
    inputs: &mut Vec<DecisionInput>,
) {
    if depth > 2 || session.read().node_kind(type_literal) != SyntaxKind::TypeLiteral {
        return;
    }
    for member in session.ast().node_class_members(type_literal) {
        if session.read().node_kind(member) != SyntaxKind::PropertySignature {
            continue;
        }
        let Some(name_node) = session.ast().node_declaration_name(member) else {
            continue;
        };
        let nk = session.read().node_kind(name_node);
        if nk != SyntaxKind::Identifier
            && !nk.is_string_literal_like()
            && nk != SyntaxKind::NumericLiteral
        {
            continue;
        }
        let Some(prop_name) = session.read().node_literal_text(name_node) else {
            continue;
        };
        path.push(prop_name);
        let mut key = position.to_string();
        let mut display = root_name.to_string();
        for seg in path.iter() {
            key.push('.');
            key.push_str(seg);
            display.push('.');
            display.push_str(seg);
        }
        let type_node = session.ast().node_type_annotation(member);
        let type_text = type_node
            .map(|t| session.read().node_text(t))
            .unwrap_or_else(|| "(inferred)".to_string());
        let optional = session.read().node_has_question_token(member);
        let loc = Location::from(&session.node_span(member));
        inputs.push(DecisionInput {
            origin: "declared-property".to_string(),
            key,
            name: display,
            position,
            path: path.clone(),
            type_text,
            optional,
            rest: false,
            default_value: None,
            location: loc,
        });
        if let Some(t) = type_node
            && session.read().node_kind(t) == SyntaxKind::TypeLiteral
        {
            collect_declared_properties(session, t, position, root_name, path, depth + 1, inputs);
        }
        path.pop();
    }
}
