use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::super::index::CompilerIndex;
use super::super::invocation::Invocation;
use super::super::round::Round;
use super::super::values::{ValueState, function_values_of};

pub(super) fn evaluate_function(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
) -> IndexSet<String> {
    let function_values = function_values_of(index, values, round, session, expression);
    if session.read().node_kind(expression) == SyntaxKind::ArrowFunction {
        let lexical_this = values.this_values(&invocation.context, &invocation.procedure);
        let procedures: Vec<String> = function_values
            .iter()
            .filter_map(|value| values.value_procedure(value))
            .collect();
        for procedure in procedures {
            values.add_environment(
                format!("{}|lexical-this:{procedure}", invocation.context),
                &lexical_this,
                round,
            );
        }
    }
    function_values
}

pub(super) fn evaluate_identifier(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    expression: NodeId,
    invocation: &Invocation,
) -> IndexSet<String> {
    let key = index.env_key(session, expression, &invocation.context);
    let mut found = values.environment(&key);
    if let Some(symbol) = session.symbols().symbol_at_location(expression)
        && let Some(aliased) = session.symbols().resolve_alias(symbol)
    {
        let symbol_key = index.symbol_key(session, aliased);
        found.extend(values.environment(&format!("{}|{symbol_key}", invocation.context)));
    }
    found.extend(function_values_of(
        index, values, round, session, expression,
    ));
    found
}
