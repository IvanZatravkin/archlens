use super::{HashSet, K, NodeId, SymbolId, TsSession, TypeId};
use crate::ts_evidence::references::access_root;
use archlens_types::{DeclListKind, ModuleTargetState};

#[derive(Clone, Copy)]
pub(super) enum Reference {
    Target,
    Missing { spec: NodeId, via_alias: bool },
    Unresolved(NodeId),
}

pub(super) fn type_declarations(
    session: &mut TsSession<'_>,
    symbol: SymbolId,
) -> Vec<Option<NodeId>> {
    let mut declarations = session.symbols().symbol_declarations(symbol);
    // A schema value can share its type alias's name.
    declarations.retain(|d| {
        !d.is_some_and(|n| {
            matches!(
                session.read().node_kind(n),
                K::VariableDeclaration | K::FunctionDeclaration
            )
        })
    });
    declarations
}

pub(super) fn reference(
    session: &mut TsSession<'_>,
    mut node: NodeId,
    target: SymbolId,
) -> Option<Reference> {
    let mut seen = HashSet::new();
    for _ in 0..64 {
        if session.read().node_kind(node) == K::ParenthesizedType {
            node = *session.ast().node_children(node).first()?;
            continue;
        }
        let name = session.ast().node_type_reference_name(node)?;
        let symbol = session
            .symbols()
            .symbol_at_location(name)
            .and_then(|sym| session.symbols().resolve_alias(sym));
        if symbol == Some(target) {
            return Some(Reference::Target);
        }
        if let Some(spec) = missing_import(session, name) {
            return Some(Reference::Missing {
                spec,
                via_alias: !seen.is_empty(),
            });
        }
        let Some(symbol) = symbol else {
            return Some(Reference::Unresolved(name));
        };
        let declarations = type_declarations(session, symbol);
        let [Some(decl)] = declarations.as_slice() else {
            return declarations
                .is_empty()
                .then_some(Reference::Unresolved(name));
        };
        if session.read().node_kind(*decl) != K::TypeAliasDeclaration || !seen.insert(symbol) {
            return None;
        }
        let children = session.ast().node_children(*decl);
        if children
            .iter()
            .any(|&c| session.read().node_kind(c) == K::TypeParameter)
        {
            return None;
        }
        node = *children.last()?;
    }
    None
}

fn missing_import(session: &mut TsSession<'_>, name: NodeId) -> Option<NodeId> {
    let root = access_root(session, name);
    if session.read().node_kind(root) != K::Identifier {
        return None;
    }
    let sym = session.symbols().symbol_at_location(root)?;
    let declarations = session.symbols().symbol_declarations(sym);
    let [Some(decl)] = declarations.as_slice() else {
        return None;
    };
    let mut node = *decl;
    while matches!(
        session.read().node_kind(node),
        K::ImportSpecifier | K::NamedImports | K::ImportClause | K::NamespaceImport
    ) {
        node = session.ast().node_parent(node)?;
    }
    let spec = session.ast().node_import_export_specifier(node)?;
    let target = session.resolution_of(spec);
    (target.file.is_none() || target.state == ModuleTargetState::Uncaptured).then_some(spec)
}

pub(super) fn initializer_input(session: &mut TsSession<'_>, decl: NodeId) -> Option<Reference> {
    let mut init = session.ast().node_variable_initializer(decl)?;
    if session.read().node_kind(init) == K::CallExpression {
        init = session.ast().node_expression(init)?;
    }
    Some(Reference::Missing {
        spec: missing_import(session, init)?,
        via_alias: false,
    })
}

// Only an unwrapped, closed literal and a directly declared required property
// prove an omission. A union or an assertion can conceal a matching value.
pub(super) fn omits_required_key(
    session: &mut TsSession<'_>,
    decl: NodeId,
    target: SymbolId,
    target_type: TypeId,
) -> bool {
    let Some(parent) = session.ast().node_parent(decl) else {
        return false;
    };
    if session.read().node_decl_list_kind(parent) != Some(DeclListKind::Const) {
        return false;
    }
    let Some(init) = session.ast().node_variable_initializer(decl) else {
        return false;
    };
    if session.read().node_kind(init) != K::ObjectLiteralExpression {
        return false;
    }
    for slot in session.ast().node_object_literal_properties(init) {
        let Some(key) = session
            .ast()
            .node_declaration_name(slot)
            .and_then(|n| session.read().node_literal_text(n))
        else {
            return false;
        };
        if key == "__proto__" {
            return false;
        }
    }
    let declarations = type_declarations(session, target);
    let [Some(owner)] = declarations.as_slice() else {
        return false;
    };
    let body = match session.read().node_kind(*owner) {
        K::InterfaceDeclaration => *owner,
        K::TypeAliasDeclaration => {
            let Some(&rhs) = session.ast().node_children(*owner).last() else {
                return false;
            };
            if session.read().node_kind(rhs) != K::TypeLiteral {
                return false;
            }
            rhs
        }
        _ => return false,
    };
    let ty = session.types().type_at_location(init);
    !session.types().is_indeterminate(ty)
        && !session.types().is_type_assignable_to(ty, target_type)
        && session.ast().node_children(body).into_iter().any(|p| {
            session.read().node_kind(p) == K::PropertySignature
                && !session.read().node_has_question_token(p)
                && session
                    .ast()
                    .node_declaration_name(p)
                    .filter(|&n| session.read().node_kind(n) == K::Identifier)
                    .and_then(|n| session.read().node_literal_text(n))
                    .is_some_and(|key| session.types().property_of_type(ty, &key).is_none())
        })
}
