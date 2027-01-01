mod object_members;
mod operators;

use std::collections::HashSet;

use archlens_core::model::{DecisionExpression, Location};
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexMap;
use serde_json::{Number as JsonNumber, Value as JsonValue};

use super::parameters::{FnContext, ParamAccess};
use super::syntax::unwrap_expr;
use super::targets::{is_external_decl_source, source_rel_path, value_symbol_of};

const MAX_EXPRESSION_DEPTH: usize = 18;

struct ExpressionFrame {
    text: String,
    refs: Vec<String>,
    location: Location,
}

impl ExpressionFrame {
    fn new(context: &FnContext, session: &mut TsSession<'_>, raw: NodeId) -> Self {
        Self {
            text: session.read().node_text(raw),
            refs: context.refs(session, raw),
            location: Location::from(&session.node_span(raw)),
        }
    }

    fn unknown(&self, reason: &str) -> DecisionExpression {
        DecisionExpression {
            kind: "unknown".to_string(),
            text: self.text.clone(),
            refs: self.refs.clone(),
            location: self.location.clone(),
            value: None,
            parameter: None,
            path: None,
            optional_access: None,
            op: None,
            operands: None,
            fields: None,
            reason: Some(reason.to_string()),
        }
    }

    fn literal(&self, value: JsonValue) -> DecisionExpression {
        DecisionExpression {
            kind: "literal".to_string(),
            text: self.text.clone(),
            refs: self.refs.clone(),
            location: self.location.clone(),
            value: Some(value),
            parameter: None,
            path: None,
            optional_access: None,
            op: None,
            operands: None,
            fields: None,
            reason: None,
        }
    }
}

pub(super) fn read_expression(
    context: &FnContext,
    session: &mut TsSession<'_>,
    parse_errors: &HashSet<String>,
    raw: NodeId,
    depth: usize,
) -> DecisionExpression {
    let expression = unwrap_expr(session, raw);
    let frame = ExpressionFrame::new(context, session, raw);
    if let Some(relative_path) = source_rel_path(session, raw)
        && parse_errors.contains(&relative_path)
    {
        return frame.unknown(
            "Syntactic diagnostics in this source file; expression interpretation disabled.",
        );
    }
    if depth > MAX_EXPRESSION_DEPTH {
        return frame.unknown("Expression depth exceeds the bounded evaluator.");
    }

    let raw_start = session.node_span(raw).start;
    if let Some(access) = context.access(session, expression) {
        return read_access(context, session, frame, access, raw_start);
    }

    let kind = session.read().node_kind(expression);
    if let Some(literal) = read_literal(context, session, &frame, expression) {
        return literal;
    }
    if let Some(operator) = read_operator(context, session, parse_errors, &frame, expression, depth)
    {
        return operator;
    }
    if kind == SyntaxKind::ObjectLiteralExpression {
        return read_object(context, session, parse_errors, frame, expression, depth);
    }
    if kind == SyntaxKind::ArrayLiteralExpression {
        return DecisionExpression {
            kind: "array".to_string(),
            text: frame.text,
            refs: frame.refs,
            location: frame.location,
            value: None,
            parameter: None,
            path: None,
            optional_access: None,
            op: None,
            operands: None,
            fields: None,
            reason: Some("Only array presence is modeled, not its members.".to_string()),
        };
    }
    read_fallback(frame, kind)
}

fn read_access(
    context: &FnContext,
    session: &mut TsSession<'_>,
    frame: ExpressionFrame,
    access: ParamAccess,
    start: u32,
) -> DecisionExpression {
    if context.has_binding_default(access.position) {
        return frame.unknown("Destructuring defaults/rest are not evaluated.");
    }
    if context.is_written(access.position) {
        return frame.unknown(
            "This parameter or one of its properties is assigned in the body; value propagation is disabled.",
        );
    }
    if access.optional && access.path.len() > 1 {
        return frame.unknown("Multi-step optional access is not evaluated.");
    }
    if !access.path.is_empty()
        && let Some(body) = context.fn_body()
        && has_prior_call(session, body, body, start)
    {
        return frame
            .unknown("Property read follows a call; alias/getter effects are not modeled.");
    }
    DecisionExpression {
        kind: "input".to_string(),
        text: frame.text,
        refs: frame.refs,
        location: frame.location,
        value: None,
        parameter: Some(access.position),
        path: Some(access.path),
        optional_access: Some(access.optional),
        op: None,
        operands: None,
        fields: None,
        reason: None,
    }
}

fn read_literal(
    context: &FnContext,
    session: &mut TsSession<'_>,
    frame: &ExpressionFrame,
    expression: NodeId,
) -> Option<DecisionExpression> {
    let kind = session.read().node_kind(expression);
    match kind {
        SyntaxKind::TrueKeyword | SyntaxKind::FalseKeyword => {
            Some(frame.literal(JsonValue::Bool(kind == SyntaxKind::TrueKeyword)))
        }
        SyntaxKind::NullKeyword => Some(frame.literal(JsonValue::Null)),
        SyntaxKind::StringLiteral | SyntaxKind::NoSubstitutionTemplateLiteral => {
            let value = session
                .read()
                .node_literal_text(expression)
                .unwrap_or_default();
            Some(frame.literal(JsonValue::String(value)))
        }
        SyntaxKind::NumericLiteral => {
            let text = session
                .read()
                .node_literal_text(expression)
                .unwrap_or_default();
            if let Some(number) = parse_js_number_json(&text) {
                Some(frame.literal(JsonValue::Number(number)))
            } else {
                Some(
                    frame.unknown(
                        "Non-finite numeric literal is outside the serializable evaluator.",
                    ),
                )
            }
        }
        SyntaxKind::Identifier => read_identifier(context, session, frame, expression),
        _ => None,
    }
}

fn read_identifier(
    context: &FnContext,
    session: &mut TsSession<'_>,
    frame: &ExpressionFrame,
    expression: NodeId,
) -> Option<DecisionExpression> {
    let identifier_text = session
        .read()
        .node_literal_text(expression)
        .unwrap_or_default();
    if identifier_text == "undefined" {
        let symbol = value_symbol_of(session, expression);
        let declarations = symbol
            .map(|value| session.symbols().symbol_declarations(value))
            .unwrap_or_default();
        let all_external = declarations.iter().all(|declaration| match declaration {
            Some(node) => is_external_decl_source(session, *node),
            None => false,
        });
        if all_external {
            return Some(DecisionExpression {
                kind: "undefined".to_string(),
                text: frame.text.clone(),
                refs: frame.refs.clone(),
                location: frame.location.clone(),
                value: None,
                parameter: None,
                path: None,
                optional_access: None,
                op: None,
                operands: None,
                fields: None,
                reason: None,
            });
        }
    }
    if let Some(symbol) = value_symbol_of(session, expression)
        && let Some(declaration) = session.symbols().value_declaration(symbol)
        && session.read().node_kind(declaration) == SyntaxKind::VariableDeclaration
        && let Some(initializer) = session.ast().node_variable_initializer(declaration)
        && let Some(list) = session.ast().node_parent(declaration)
        && session.read().node_kind(list) == SyntaxKind::VariableDeclarationList
        && super::syntax::is_const_decl_list(session, list)
    {
        let mut combined = frame.refs.clone();
        combined.extend(context.refs(session, initializer));
        return Some(
            ExpressionFrame {
                text: frame.text.clone(),
                refs: super::syntax::unique_sorted(combined),
                location: frame.location.clone(),
            }
            .unknown("Local alias is not value-propagated; inspect its declaration."),
        );
    }
    None
}

fn read_operator(
    context: &FnContext,
    session: &mut TsSession<'_>,
    parse_errors: &HashSet<String>,
    frame: &ExpressionFrame,
    expression: NodeId,
    depth: usize,
) -> Option<DecisionExpression> {
    match operators::decode(session, expression)? {
        operators::OperatorParts::Conditional {
            condition,
            when_true,
            when_false,
        } => Some(DecisionExpression {
            kind: "conditional".to_string(),
            text: frame.text.clone(),
            refs: frame.refs.clone(),
            location: frame.location.clone(),
            value: None,
            parameter: None,
            path: None,
            optional_access: None,
            op: None,
            operands: Some(vec![
                read_expression(context, session, parse_errors, condition, depth + 1),
                read_expression(context, session, parse_errors, when_true, depth + 1),
                read_expression(context, session, parse_errors, when_false, depth + 1),
            ]),
            fields: None,
            reason: None,
        }),
        operators::OperatorParts::Binary { left, right, op } => Some(DecisionExpression {
            kind: "binary".to_string(),
            text: frame.text.clone(),
            refs: frame.refs.clone(),
            location: frame.location.clone(),
            value: None,
            parameter: None,
            path: None,
            optional_access: None,
            op: Some(op.to_string()),
            operands: Some(vec![
                read_expression(context, session, parse_errors, left, depth + 1),
                read_expression(context, session, parse_errors, right, depth + 1),
            ]),
            fields: None,
            reason: None,
        }),
        operators::OperatorParts::Unary { operand, op } => Some(DecisionExpression {
            kind: "unary".to_string(),
            text: frame.text.clone(),
            refs: frame.refs.clone(),
            location: frame.location.clone(),
            value: None,
            parameter: None,
            path: None,
            optional_access: None,
            op: Some(op.to_string()),
            operands: Some(vec![read_expression(
                context,
                session,
                parse_errors,
                operand,
                depth + 1,
            )]),
            fields: None,
            reason: None,
        }),
    }
}

fn read_object(
    context: &FnContext,
    session: &mut TsSession<'_>,
    parse_errors: &HashSet<String>,
    frame: ExpressionFrame,
    expression: NodeId,
    depth: usize,
) -> DecisionExpression {
    let Some(props) = object_members::supported_properties(session, expression) else {
        return object_members::unsupported_object(frame.text, frame.refs, frame.location);
    };

    let mut fields = IndexMap::new();
    for prop in props {
        if let Some((key, initializer)) = object_members::decode_member(session, prop) {
            fields.insert(
                key,
                read_expression(context, session, parse_errors, initializer, depth + 1),
            );
        }
    }
    object_members::object_with_fields(frame.text, frame.refs, frame.location, fields)
}

fn read_fallback(frame: ExpressionFrame, kind: SyntaxKind) -> DecisionExpression {
    if matches!(kind, SyntaxKind::CallExpression | SyntaxKind::NewExpression) {
        frame.unknown("Call/constructor results are not executed or inferred.")
    } else {
        frame.unknown("Expression is outside the bounded literal/input evaluator.")
    }
}

fn parse_js_number_json(text: &str) -> Option<JsonNumber> {
    let number = archlens_core::js::to_number(text);
    if !number.is_finite() {
        return None;
    }
    if number == 0.0 {
        return Some(JsonNumber::from(0));
    }
    if number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0 {
        return Some(JsonNumber::from(number as i64));
    }
    JsonNumber::from_f64(number)
}

fn has_prior_call(
    session: &mut TsSession<'_>,
    body: NodeId,
    current: NodeId,
    limit_start: u32,
) -> bool {
    let kind = session.read().node_kind(current);
    if current != body && kind.is_function_like() {
        return false;
    }
    if matches!(kind, SyntaxKind::CallExpression | SyntaxKind::NewExpression)
        && session.node_span(current).end <= limit_start
    {
        return true;
    }
    for child in session.ast().node_children(current) {
        if has_prior_call(session, body, child, limit_start) {
            return true;
        }
    }
    false
}
