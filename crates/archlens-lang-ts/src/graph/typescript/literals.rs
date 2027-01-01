use std::collections::HashMap;

use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use serde_json::{Map, Value};

use super::ProviderOutput;
use super::names::{Names, Span, Syntax, at_span, span_of};
use super::sites::{site, site_id};
use super::symbols::contain;

/// The expression under parentheses, casts and assertions.
fn operand(session: &mut TsSession<'_>, mut node: NodeId) -> NodeId {
    while matches!(
        session.read().node_kind(node),
        SyntaxKind::ParenthesizedExpression
            | SyntaxKind::AsExpression
            | SyntaxKind::TypeAssertionExpression
            | SyntaxKind::NonNullExpression
            | SyntaxKind::SatisfiesExpression
    ) {
        let Some(inner) = session.ast().node_expression(node) else {
            break;
        };
        node = inner;
    }
    node
}

fn property_name(session: &mut TsSession<'_>, property: NodeId) -> Option<String> {
    let name = session.ast().node_declaration_name(property)?;
    matches!(
        session.read().node_kind(name),
        SyntaxKind::Identifier | SyntaxKind::StringLiteral
    )
    .then(|| session.read().node_literal_text(name))
    .flatten()
}

/// The literal arguments of a call, direct or one object property deep, with their names.
fn literal_arguments(
    session: &mut TsSession<'_>,
    call: NodeId,
) -> Vec<(NodeId, usize, Option<String>)> {
    let mut found = Vec::new();
    for (index, argument) in session
        .ast()
        .node_call_arguments(call)
        .into_iter()
        .enumerate()
    {
        match session.read().node_kind(argument) {
            SyntaxKind::SpreadElement => break,
            SyntaxKind::ObjectLiteralExpression => {
                let properties = session.ast().node_object_literal_properties(argument);
                for (position, &property) in properties.iter().enumerate() {
                    if session.read().node_kind(property) != SyntaxKind::PropertyAssignment {
                        continue;
                    }
                    let Some(name) = property_name(session, property) else {
                        continue;
                    };
                    // A later spread, computed key or same name may replace the value.
                    let replaced = properties[position + 1..].iter().any(|&later| {
                        session.read().node_kind(later) == SyntaxKind::SpreadAssignment
                            || session.ast().node_declaration_name(later).is_some_and(|n| {
                                session.read().node_kind(n) == SyntaxKind::ComputedPropertyName
                            })
                            || property_name(session, later).as_deref() == Some(name.as_str())
                    });
                    if let Some(value) = session.ast().node_variable_initializer(property)
                        && !replaced
                    {
                        found.push((value, index, Some(name)));
                    }
                }
            }
            _ => found.push((argument, index, None)),
        }
    }
    found.retain(|&(node, _, _)| {
        matches!(
            session.read().node_kind(node),
            SyntaxKind::StringLiteral | SyntaxKind::NoSubstitutionTemplateLiteral
        )
    });
    found
}

/// `callLiteralsOf` and `normaliseSourceTreeLiterals`.
pub(super) fn literals(
    session: &mut TsSession<'_>,
    syntax: &Syntax,
    names: &Names,
    output: &mut ProviderOutput,
) {
    let declared: HashMap<Span, String> = output
        .entities
        .iter()
        .filter(|e| e.kind == "declaration" || e.kind == "member")
        .filter_map(|e| {
            let at = &e.location;
            let span = (
                at.file.clone(),
                at.line,
                at.column,
                at.end_line?,
                at.end_column?,
            );
            Some((span, e.id.clone()))
        })
        .collect();
    for &call in syntax.calls() {
        let Some(expression) = session.ast().node_expression(call) else {
            continue;
        };
        if session.read().node_kind(expression) == SyntaxKind::ImportKeyword {
            continue;
        }
        let found = literal_arguments(session, call);
        if found.is_empty() {
            continue;
        }
        let call_span = span_of(session, call);
        let mut owner = None;
        let mut scope = session.ast().node_parent(call);
        while let Some(node) = scope {
            if session.read().node_kind(node) == SyntaxKind::SourceFile {
                break;
            }
            if let Some(id) = declared.get(&span_of(session, node)) {
                owner = Some(id.clone());
                break;
            }
            scope = session.ast().node_parent(node);
        }
        let owner = owner.or_else(|| names.module(&call_span.0));
        let call_kind = if session.read().node_kind(call) == SyntaxKind::NewExpression {
            "construct"
        } else {
            "call"
        };
        let call_id = site_id(call_kind, &at_span(&call_span));
        let callee = operand(session, expression);
        let callee = session.read().node_text(callee);
        for (literal, argument, property) in found {
            let at = at_span(&span_of(session, literal));
            let mut attrs = Map::new();
            attrs.insert("call".into(), call_id.clone().into());
            attrs.insert("callee".into(), callee.clone().into());
            attrs.insert("argument".into(), argument.into());
            if let Some(property) = property {
                attrs.insert("property".into(), property.into());
            }
            let value = session.read().node_literal_text(literal);
            let entity = site("literal", at.clone(), value, Value::Object(attrs));
            let id = entity.id.clone();
            output.entities.push(entity);
            if let Some(owner) = &owner {
                contain(output, owner.clone(), &id, &at);
            }
        }
    }
}
