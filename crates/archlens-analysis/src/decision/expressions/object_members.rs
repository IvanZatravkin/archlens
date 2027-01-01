use archlens_core::js::array_index;
use archlens_core::model::{DecisionExpression, Location};
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexMap;

const MAX_OBJECT_LITERAL_PROPS: usize = 64;

pub(super) fn supported_properties(
    session: &mut TsSession<'_>,
    expression: NodeId,
) -> Option<Vec<NodeId>> {
    let props = session.ast().node_object_literal_properties(expression);
    let mut unsupported = props.len() > MAX_OBJECT_LITERAL_PROPS;
    if !unsupported {
        for &prop in &props {
            let kind = session.read().node_kind(prop);
            if !matches!(
                kind,
                SyntaxKind::PropertyAssignment | SyntaxKind::ShorthandPropertyAssignment
            ) {
                unsupported = true;
                break;
            }
            if let Some(name) = session.ast().node_declaration_name(prop) {
                let name_kind = session.read().node_kind(name);
                if name_kind == SyntaxKind::ComputedPropertyName
                    || (kind == SyntaxKind::PropertyAssignment
                        && (name_kind == SyntaxKind::Identifier
                            || name_kind.is_string_literal_like())
                        && session.read().node_literal_text(name).as_deref() == Some("__proto__"))
                {
                    unsupported = true;
                    break;
                }
            }
        }
    }
    if unsupported { None } else { Some(props) }
}

pub(super) fn decode_member(session: &mut TsSession<'_>, prop: NodeId) -> Option<(String, NodeId)> {
    let kind = session.read().node_kind(prop);
    if kind == SyntaxKind::PropertyAssignment {
        if let (Some(name), Some(initializer)) = (
            session.ast().node_declaration_name(prop),
            session.ast().node_variable_initializer(prop),
        ) {
            // a bigint key keeps its written form, `0b10n` and not `2n`
            let key = session
                .read()
                .node_literal_text(name)
                .filter(|_| session.read().node_kind(name) != SyntaxKind::BigIntLiteral)
                .unwrap_or_else(|| session.read().node_text(name));
            return Some((key, initializer));
        }
    } else if kind == SyntaxKind::ShorthandPropertyAssignment
        && let Some(name) = session.ast().node_declaration_name(prop)
        && session.read().node_kind(name) == SyntaxKind::Identifier
    {
        let key = session.read().node_literal_text(name).unwrap_or_default();
        return Some((key, name));
    }
    None
}

pub(super) fn unsupported_object(
    text: String,
    refs: Vec<String>,
    location: Location,
) -> DecisionExpression {
    DecisionExpression {
        kind: "object".to_string(),
        text,
        refs,
        location,
        value: None,
        parameter: None,
        path: None,
        optional_access: None,
        op: None,
        operands: None,
        fields: None,
        reason: Some(
            "Object presence known; spread/accessor/computed members not evaluated.".to_string(),
        ),
    }
}

pub(super) fn object_with_fields(
    text: String,
    refs: Vec<String>,
    location: Location,
    mut fields: IndexMap<String, DecisionExpression>,
) -> DecisionExpression {
    // A JavaScript object lists array-index keys first, ascending.
    fields
        .sort_by_cached_key(|key, _| array_index(key).map_or((true, 0), |number| (false, number)));
    DecisionExpression {
        kind: "object".to_string(),
        text,
        refs,
        location,
        value: None,
        parameter: None,
        path: None,
        optional_access: None,
        op: None,
        operands: None,
        fields: Some(fields),
        reason: None,
    }
}
