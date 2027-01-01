use archlens_core::projection::id_of;
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::bindings::BindingState;
use super::effects::Effects;
use super::effects::EvalFn;
use super::entries;
use super::index::CompilerIndex;
use super::invocation::{CallSite, Invocation};
use super::keys::exec_key;
use super::messages::MessageState;
use super::pass_state::PassState;
use super::round::Round;
use super::syntax::{is_global_symbol, is_node_worker_api, is_worker_api};
use super::values::{ValueLinks, ValueState};
use super::workers;

pub(super) fn evaluate_construction(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    node: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let Some(callee) = session.ast().node_expression(node) else {
        return IndexSet::new();
    };
    let call_arguments = session.ast().node_call_arguments(node);
    let args: Vec<IndexSet<String>> = call_arguments
        .iter()
        .map(|&argument| evaluate(effects, session, Some(argument), invocation, depth + 1))
        .collect();
    let receiver = IndexSet::new();
    let site = CallSite {
        node,
        expression: callee,
        expression_kind: SyntaxKind::NewExpression,
        method: None,
        call_arguments: &call_arguments,
        args: &args,
        receiver: &receiver,
        invocation,
        depth,
    };
    let node_worker = is_node_worker_api(session, callee, "Worker");
    let browser_worker = is_global_symbol(session, callee, "Worker");
    let shared_worker = is_global_symbol(session, callee, "SharedWorker");
    if node_worker || browser_worker || shared_worker {
        let request = workers::WorkerConstruction {
            node,
            call_arguments: &call_arguments,
            args: &args,
            invocation,
            node_worker,
            shared_worker,
        };
        let Some(launch) = workers::spawn_worker(
            effects.controller,
            effects.round,
            effects.index,
            effects.values,
            effects.messages,
            session,
            &request,
        ) else {
            return IndexSet::new();
        };
        workers::record_worker_event(
            effects.index,
            effects.events,
            session,
            effects.round,
            &request,
            &launch,
        );
        return workers::finish_worker_handle(
            effects.controller,
            effects.round,
            effects.index,
            effects.values,
            session,
            &request,
            launch,
        );
    }
    if is_worker_api(session, callee, "MessageChannel") {
        return construct_message_channel(
            effects.index,
            effects.values,
            effects.messages,
            effects.round,
            session,
            node,
            invocation,
        );
    }
    if is_global_symbol(session, callee, "Promise") {
        return construct_promise(
            effects.controller,
            effects.round,
            effects.index,
            effects.values,
            effects.bindings,
            session,
            &site,
        );
    }
    if is_global_symbol(session, callee, "ArrayBuffer") {
        return construct_buffer(
            effects.index,
            effects.values,
            effects.round,
            session,
            node,
            invocation,
            "buffer",
        );
    }
    if is_global_symbol(session, callee, "SharedArrayBuffer") {
        return construct_buffer(
            effects.index,
            effects.values,
            effects.round,
            session,
            node,
            invocation,
            "shared-buffer",
        );
    }
    construct_class_instance(
        effects.controller,
        effects.round,
        effects.index,
        effects.values,
        effects.bindings,
        session,
        &site,
    )
}

fn construct_message_channel(
    index: &CompilerIndex,
    values: &mut ValueState,
    messages: &mut MessageState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    node: NodeId,
    invocation: &Invocation,
) -> IndexSet<String> {
    let ordinal = index.count_preceding_constructions(
        session,
        &invocation.procedure,
        node,
        |session, candidate| {
            let callee = session.ast().node_expression(candidate);
            callee.is_some_and(|callee| is_worker_api(session, callee, "MessageChannel"))
        },
    );
    let id = super::keys::exec_key_idx(
        &["channel", &invocation.context, &invocation.procedure],
        ordinal,
    );
    let (port1, port2) = super::ports::pair(messages, values, round, &id);
    values.ensure_value(id.clone(), "channel", None, ValueLinks::default(), round);
    values.field(&id, "port1", &ValueState::one(port1), round);
    values.field(&id, "port2", &ValueState::one(port2), round);
    ValueState::one(id)
}

fn construct_promise(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    values: &mut ValueState,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    site: &CallSite<'_>,
) -> IndexSet<String> {
    let node = site.node;
    let args = site.args;
    let invocation = site.invocation;
    let empty = IndexSet::new();
    let executors: Vec<String> = args
        .first()
        .into_iter()
        .flatten()
        .filter_map(|id| values.value_procedure(id))
        .collect();
    for executor in executors {
        entries::invoke(
            state,
            round,
            index,
            values,
            bindings,
            session,
            entries::InvokeRequest {
                target: &executor,
                args: &[],
                invocation,
                node,
                via: "callback",
                this_arg: &empty,
                trigger: "Promise executor · synchronous",
                policy: false,
            },
        );
    }
    super::imports_promises::create_promise_value(
        index, values, round, session, &empty, invocation, node,
    )
}

fn construct_buffer(
    index: &mut CompilerIndex,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    node: NodeId,
    invocation: &Invocation,
    kind: &str,
) -> IndexSet<String> {
    let ast_key = index.ast_key(session, node);
    let id = exec_key(&[&invocation.context, &ast_key]);
    values.ensure_value(id.clone(), kind, None, ValueLinks::default(), round);
    ValueState::one(id)
}

fn construct_class_instance(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    values: &mut ValueState,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    site: &CallSite<'_>,
) -> IndexSet<String> {
    let node = site.node;
    let callee = site.expression;
    let args = site.args;
    let invocation = site.invocation;
    let symbol_site = index.symbol_site(session, node, "construct");
    let ambiguous = symbol_site.is_some_and(|site| site.target.is_none() && site.reason.is_some());
    let mut declaration = if ambiguous {
        None
    } else {
        super::syntax::local_declaration_of(session, callee)
    };
    if !ambiguous
        && declaration
            .is_none_or(|declaration| !session.read().node_kind(declaration).is_class_like())
        && let Some(signature) = session.symbols().resolved_signature(node)
        && let Some(resolved) = session.symbols().signature_declaration(signature)
        && session.read().node_kind(resolved) == SyntaxKind::Constructor
        && let Some(parent) = session.ast().node_parent(resolved)
        && session.read().node_kind(parent).is_class_like()
    {
        declaration = Some(parent);
    }
    let class =
        declaration.filter(|&declaration| session.read().node_kind(declaration).is_class_like());
    let targets = super::call::targets_of_call(index, session, node);
    let instance = class
        .map(|_| {
            let ast_key = index.ast_key(session, node);
            let id = exec_key(&["instance", &invocation.context, &ast_key]);
            values.ensure_value(id.clone(), "instance", None, ValueLinks::default(), round);
            ValueState::one(id)
        })
        .unwrap_or_default();
    if let Some(class_node) = class {
        let initializer = index.class_initializer(class_node).or_else(|| {
            let declaration = index.declaration_at(session, class_node)?.clone();
            let id = format!("{}::initializer", id_of(&declaration));
            index.procedure(&id).map(|_| id)
        });
        if let Some(initializer) = initializer {
            entries::invoke(
                state,
                round,
                index,
                values,
                bindings,
                session,
                entries::InvokeRequest {
                    target: &initializer,
                    args: &[],
                    invocation,
                    node,
                    via: "initializer",
                    this_arg: &instance,
                    trigger: "instance field initialization",
                    policy: false,
                },
            );
        }
    }
    for target in &targets {
        entries::invoke(
            state,
            round,
            index,
            values,
            bindings,
            session,
            entries::InvokeRequest {
                target,
                args,
                invocation,
                node,
                via: "constructor",
                this_arg: &instance,
                trigger: "constructor call",
                policy: false,
            },
        );
    }
    entries::record_bindings(index, values, bindings, session, site, &targets);
    if targets.is_empty() && class.is_none() && session.read().node_text(callee).contains("Worker")
    {
        let ast_key = index.ast_key(session, node);
        let (gap, gap_round) = super::gaps::execution_gap(
            session,
            "worker-wrapper-unresolved",
            "Constructor name resembles a worker but is not a supported browser or node:worker_threads binding.",
            &ast_key,
            Some(node),
            Some(invocation),
            round.number(),
        );
        state.record_gap(gap, gap_round);
    }
    instance
}
