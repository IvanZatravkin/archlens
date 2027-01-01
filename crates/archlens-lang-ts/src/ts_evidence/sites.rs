use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use rustc_hash::FxHashSet;

use super::paths::is_valid_ident_start_lower;
use super::references::{is_reference, literal_key, mark_access, operand_of};
use super::syntax::is_call_or_new;

// Phase 2: Site planning (`sites.js`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct PropertyLookup {
    source: NodeId,
    key: String,
}

#[derive(Clone, Debug)]
pub(super) struct Site {
    node: NodeId,
    operand: NodeId,
    kind: &'static str,
    review: bool,
    legacy: bool,
    property: Option<PropertyLookup>,
}

impl Site {
    pub(super) fn node(&self) -> NodeId {
        self.node
    }

    pub(super) fn operand(&self) -> NodeId {
        self.operand
    }

    pub(super) fn kind(&self) -> &'static str {
        self.kind
    }

    pub(super) fn review(&self) -> bool {
        self.review
    }

    pub(super) fn legacy(&self) -> bool {
        self.legacy
    }

    pub(super) fn intrinsic_jsx(&self) -> bool {
        self.kind == "jsx" && !self.legacy
    }

    pub(super) fn property_parts(&self) -> Option<(NodeId, &str)> {
        self.property
            .as_ref()
            .map(|property| (property.source, property.key.as_str()))
    }
}

fn property_lookup(session: &mut TsSession<'_>, operand: NodeId) -> Option<PropertyLookup> {
    if session.read().node_kind(operand) != SyntaxKind::ElementAccessExpression {
        return None;
    }
    literal_key(session, operand).and_then(|key_node| {
        let key = session
            .read()
            .node_literal_text(key_node)
            .unwrap_or_else(|| session.read().node_text(key_node));
        let source = session.ast().node_expression(operand)?;
        Some(PropertyLookup { source, key })
    })
}

fn plan_call_or_new(
    session: &mut TsSession<'_>,
    node: NodeId,
    nk: SyntaxKind,
    callees: &mut FxHashSet<NodeId>,
    handled: &mut FxHashSet<NodeId>,
) -> Option<Site> {
    let expr = session.ast().node_expression(node)?;
    let operand = operand_of(session, expr);
    callees.insert(operand);
    let opk = session.read().node_kind(operand);
    mark_access(session, operand, handled, opk == SyntaxKind::Identifier);
    if opk == SyntaxKind::ImportKeyword {
        return None;
    }
    let property = property_lookup(session, operand);
    Some(Site {
        node,
        operand,
        kind: if nk == SyntaxKind::NewExpression {
            "construct"
        } else {
            "call"
        },
        review: true,
        legacy: true,
        property,
    })
}

fn plan_heritage(
    session: &mut TsSession<'_>,
    node: NodeId,
    nk: SyntaxKind,
    handled: &mut FxHashSet<NodeId>,
) -> Option<Site> {
    let operand = if nk == SyntaxKind::TypeReference {
        session.ast().node_type_reference_name(node)
    } else {
        session.ast().node_expression(node)
    }?;
    if nk == SyntaxKind::ExpressionWithTypeArguments {
        mark_access(session, operand, handled, false);
    }
    Some(Site {
        node,
        operand,
        kind: "heritage",
        review: true,
        legacy: false,
        property: None,
    })
}

fn plan_binding_element(session: &mut TsSession<'_>, node: NodeId, parent: NodeId) -> Option<Site> {
    let (prop, name, has_rest) = session.ast().node_binding_element_parts(node)?;
    if has_rest {
        return None;
    }
    let operand = prop.or(name)?;
    let ok = session.read().node_kind(operand);
    if !matches!(
        ok,
        SyntaxKind::Identifier | SyntaxKind::StringLiteral | SyntaxKind::NumericLiteral
    ) {
        return None;
    }
    let key = session
        .read()
        .node_literal_text(operand)
        .unwrap_or_else(|| session.read().node_text(operand));
    Some(Site {
        node,
        operand,
        kind: "reference",
        review: true,
        legacy: false,
        property: Some(PropertyLookup {
            source: parent,
            key,
        }),
    })
}

pub(super) fn plan_sites(session: &mut TsSession<'_>, nodes: &[NodeId]) -> Vec<Site> {
    let mut result = Vec::new();
    let mut callees: FxHashSet<NodeId> = FxHashSet::default();
    let mut handled: FxHashSet<NodeId> = FxHashSet::default();
    let mut closing_end: Option<u32> = None;

    for &node in nodes {
        let nk = session.read().node_kind(node);
        if nk == SyntaxKind::SourceFile {
            closing_end = None;
            continue;
        }
        if nk == SyntaxKind::JsxClosingElement {
            closing_end = Some(session.node_span(node).end);
        }
        if let Some(end) = closing_end
            && session.node_span(node).end <= end
        {
            continue;
        }
        if is_call_or_new(nk) {
            if let Some(site) = plan_call_or_new(session, node, nk, &mut callees, &mut handled) {
                result.push(site);
            }
            continue;
        }
        if matches!(
            nk,
            SyntaxKind::ExpressionWithTypeArguments | SyntaxKind::TypeReference
        ) && session
            .ast()
            .node_parent(node)
            .is_some_and(|p| session.read().node_kind(p) == SyntaxKind::HeritageClause)
        {
            if let Some(site) = plan_heritage(session, node, nk, &mut handled) {
                result.push(site);
            }
            continue;
        }
        if matches!(
            nk,
            SyntaxKind::JsxOpeningElement | SyntaxKind::JsxSelfClosingElement
        ) {
            let Some(tag) = session.ast().node_jsx_tag_name(node) else {
                continue;
            };
            mark_access(session, tag, &mut handled, false);
            let intrinsic = session.read().node_kind(tag) == SyntaxKind::Identifier
                && is_valid_ident_start_lower(&session.read().node_text(tag));
            result.push(Site {
                node,
                operand: tag,
                kind: "jsx",
                review: true,
                legacy: !intrinsic,
                property: None,
            });
            continue;
        }
        if nk == SyntaxKind::BindingElement
            && let Some(parent) = session.ast().node_parent(node)
            && session.read().node_kind(parent) == SyntaxKind::ObjectBindingPattern
        {
            if let Some(site) = plan_binding_element(session, node, parent) {
                result.push(site);
            }
            continue;
        }
        if callees.contains(&node) || !is_reference(session, node) {
            continue;
        }
        let property = property_lookup(session, node);
        let in_type = session.read().node_is_part_of_type(node)
            || session.ast().node_parent(node).is_some_and(|p| {
                matches!(
                    session.read().node_kind(p),
                    SyntaxKind::TypeQuery | SyntaxKind::ImportType
                )
            });
        result.push(Site {
            node,
            operand: node,
            kind: if in_type {
                "type-reference"
            } else {
                "reference"
            },
            review: !handled.contains(&node),
            legacy: true,
            property,
        });
    }

    result
}

// ---------------------------------------------------------------------------
