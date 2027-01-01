use super::super::invocation::CallSite;
use super::super::pass_state::PassState;
use super::super::syntax::{is_global_symbol, module_origin, normalize_ws_truncated};
use super::super::values::ValueState;
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};

const BUILTIN_TIMERS: &[&str] = &[
    "setTimeout",
    "setInterval",
    "requestAnimationFrame",
    "queueMicrotask",
];
const GLOBAL_RECEIVERS: &[&str] = &["window", "document", "self", "globalThis"];

pub(super) struct CallbackDispatch<'a> {
    pub(super) node: NodeId,
    pub(super) invocation: &'a super::super::invocation::Invocation,
    pub(super) callbacks: Vec<String>,
    pub(super) trigger: String,
    pub(super) policy: bool,
}

pub(super) fn callback_dispatch<'a>(
    state: &mut PassState,
    values: &mut ValueState,
    session: &mut TsSession<'_>,
    call: &CallSite<'a>,
) -> Option<CallbackDispatch<'a>> {
    let CallSite {
        node,
        expression,
        expression_kind,
        method,
        call_arguments,
        args,
        invocation,
        ..
    } = *call;
    let builtin = BUILTIN_TIMERS
        .iter()
        .copied()
        .find(|name| is_global_symbol(session, expression, name));
    let dom_event = (is_global_symbol(session, expression, "addEventListener")
        || (expression_kind == SyntaxKind::PropertyAccessExpression
            && session
                .ast()
                .node_expression(expression)
                .is_some_and(|base| {
                    GLOBAL_RECEIVERS
                        .iter()
                        .any(|name| is_global_symbol(session, base, name))
                })))
        && method != Some("postMessage")
        && (method == Some("addEventListener")
            || is_global_symbol(session, expression, "addEventListener"));
    let rule = if state.callback_rules().is_empty() {
        None
    } else {
        module_origin(session, expression).and_then(|(module, export)| {
            state
                .callback_rules()
                .iter()
                .find(|rule| rule.module == module && rule.export == export)
                .cloned()
        })
    };
    if builtin.is_none() && rule.is_none() && !dom_event {
        return None;
    }
    let argument_index = rule
        .as_ref()
        .map_or(usize::from(dom_event), |rule| rule.argument as usize);
    let trigger = callback_trigger(session, call_arguments, builtin, rule.as_ref(), dom_event);
    let callbacks: Vec<String> = args
        .get(argument_index)
        .into_iter()
        .flatten()
        .filter_map(|id| values.value_procedure(id))
        .collect();
    Some(CallbackDispatch {
        node,
        invocation,
        callbacks,
        trigger,
        policy: rule.is_some(),
    })
}

fn callback_trigger(
    session: &mut TsSession<'_>,
    call_arguments: &[NodeId],
    builtin: Option<&str>,
    rule: Option<&super::super::options::CallbackRule>,
    dom_event: bool,
) -> String {
    if let Some(rule) = rule {
        return rule.trigger.clone();
    }
    if dom_event {
        let event_name = call_arguments
            .first()
            .map(|&argument| normalize_ws_truncated(&session.read().node_text(argument), 1200))
            .unwrap_or_else(|| "unknown".to_string());
        return format!("event {event_name}");
    }
    builtin.unwrap_or_default().to_string()
}
