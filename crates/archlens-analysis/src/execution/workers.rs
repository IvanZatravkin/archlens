use archlens_core::model::ExecutionContext;
use archlens_engine::posix_path::basename;
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::event_kind::EventKind;
use super::events::EventState;
use super::index::CompilerIndex;
use super::invocation::Invocation;
use super::keys::{exec_key, exec_key_idx};
use super::messages::MessageState;
use super::pass_state::PassState;
use super::paths::strip_worker_ext;
use super::ports;
use super::round::Round;
use super::syntax::property_name_text;
use super::values::{ClonePolicy, ValueLinks, ValueState};

pub(super) struct WorkerConstruction<'a> {
    pub(super) node: NodeId,
    pub(super) call_arguments: &'a [NodeId],
    pub(super) args: &'a [IndexSet<String>],
    pub(super) invocation: &'a Invocation,
    pub(super) node_worker: bool,
    pub(super) shared_worker: bool,
}

pub(super) fn spawn_worker(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    values: &mut ValueState,
    messages: &mut MessageState,
    session: &mut TsSession<'_>,
    request: &WorkerConstruction<'_>,
) -> Option<WorkerLaunch> {
    let node = request.node;
    let call_arguments = request.call_arguments;
    let invocation = request.invocation;
    let node_worker = request.node_worker;
    let node_file = session.node_span(node).file;
    let mode = state
        .context(&invocation.context)
        .map(|context| context.mode);
    let destination = index.worker_path(
        session,
        call_arguments.first().copied(),
        &node_file,
        node_worker,
        mode.as_deref(),
        state.html_origins(),
    );
    let Some(destination) = destination else {
        let ast_key = index.ast_key(session, node);
        let (gap, gap_round) = super::gaps::execution_gap(
            session,
            "worker-entry-unresolved",
            "Worker entry is dynamic, missing, or a bare URL without a known document base. Use new URL(literal, import.meta.url); no guessed target.",
            &ast_key,
            Some(node),
            Some(invocation),
            round.number(),
        );
        state.record_gap(gap, gap_round);
        return None;
    };
    let kind = if node_worker {
        "node-worker"
    } else if request.shared_worker {
        "shared-worker"
    } else {
        "dedicated-worker"
    };
    let owner_name = index
        .procedure(&invocation.procedure)
        .map(|procedure| procedure.fact.name.clone())
        .unwrap_or_else(|| invocation.procedure.clone());
    let ordinal = index.count_preceding_constructions(
        session,
        &invocation.procedure,
        node,
        |session, candidate| {
            let args = session.ast().node_call_arguments(candidate);
            let from = session.node_span(candidate).file;
            index.worker_path(
                session,
                args.first().copied(),
                &from,
                node_worker,
                mode.as_deref(),
                state.html_origins(),
            ) == Some(destination.clone())
        },
    );
    let site = exec_key_idx(&[&node_file, &owner_name, kind, &destination], ordinal);
    let context_mode = mode.unwrap_or_else(|| node_file.clone());
    let context_id = exec_key(&["worker", &context_mode, &site]);
    let label = worker_label(session, node, call_arguments, &destination);
    let location = archlens_core::model::Location::from(&session.node_span(node));
    let context = ExecutionContext {
        id: context_id.clone(),
        label,
        kind: kind.to_string(),
        mode: context_mode,
        entry_file: destination.clone(),
        parent_id: Some(invocation.context.clone()),
        entry_source: "worker-construction".to_string(),
        location: Some(location.clone()),
        family: true,
    };
    if !state.add_context(session, context, round) {
        return None;
    }
    let worker_id = create_worker_handle(round, values, messages, request, &context_id);
    Some(WorkerLaunch {
        context_id,
        destination,
        location,
        worker_id,
    })
}

pub(super) struct WorkerLaunch {
    context_id: String,
    destination: String,
    location: archlens_core::model::Location,
    worker_id: String,
}

fn create_worker_handle(
    round: &mut Round,
    values: &mut ValueState,
    messages: &mut MessageState,
    request: &WorkerConstruction<'_>,
    context_id: &str,
) -> String {
    let (parent_port, _) = ports::pair(
        messages,
        values,
        round,
        &format!("worker-channel:{context_id}"),
    );
    let parent_endpoint = values.value_endpoint(&parent_port);
    let worker_id = format!("worker-handle:{context_id}");
    values.ensure_value(
        worker_id.clone(),
        "worker",
        None,
        ValueLinks {
            endpoint: if request.shared_worker {
                None
            } else {
                parent_endpoint
            },
            child: Some(context_id.to_owned()),
            ..ValueLinks::default()
        },
        round,
    );
    if request.shared_worker {
        values.field(&worker_id, "port", &ValueState::one(parent_port), round);
    }
    worker_id
}

pub(super) fn record_worker_event(
    index: &CompilerIndex,
    events: &mut EventState,
    session: &mut TsSession<'_>,
    round: &mut Round,
    request: &WorkerConstruction<'_>,
    launch: &WorkerLaunch,
) {
    let owner_start = index
        .procedure(&request.invocation.procedure)
        .map(|procedure| session.node_span(procedure.node).start)
        .unwrap_or(0);
    events.insert(
        session,
        request.invocation,
        owner_start,
        request.node,
        EventKind::Spawn(launch.context_id.clone()),
        round,
    );
}

pub(super) fn finish_worker_handle(
    state: &mut PassState,
    round: &mut Round,
    index: &CompilerIndex,
    values: &mut ValueState,
    session: &mut TsSession<'_>,
    request: &WorkerConstruction<'_>,
    launch: WorkerLaunch,
) -> IndexSet<String> {
    let WorkerLaunch {
        context_id,
        destination,
        location,
        worker_id,
    } = launch;
    if request.node_worker
        && let Some(options) = request.args.get(1)
    {
        bind_node_worker_data(state, values, round, session, options, &context_id);
    }
    let target = format!("{destination}#file");
    state.reach(
        super::reach::ReachSpec {
            known_procedure: index.procedure(&target).is_some(),
            context: &context_id,
            procedure: &target,
            via: "entry",
            location,
            from: None,
            trigger: "worker module initialization",
            policy: false,
        },
        round,
    );
    ValueState::one(worker_id)
}

fn worker_label(
    session: &mut TsSession<'_>,
    node: NodeId,
    call_arguments: &[NodeId],
    destination: &str,
) -> String {
    let name_literal = call_arguments.get(1).and_then(|&options| {
        if session.read().node_kind(options) != SyntaxKind::ObjectLiteralExpression {
            return None;
        }
        let properties = session.ast().node_object_literal_properties(options);
        properties
            .into_iter()
            .find(|&property| {
                if session.read().node_kind(property) != SyntaxKind::PropertyAssignment {
                    return false;
                }
                let name = session.ast().node_declaration_name(property);
                name.and_then(|name| property_name_text(session, name))
                    .as_deref()
                    == Some("name")
            })
            .and_then(|property| session.ast().node_variable_initializer(property))
            .filter(|&initializer| {
                session
                    .read()
                    .node_kind(initializer)
                    .is_string_literal_like()
            })
            .and_then(|initializer| session.read().node_literal_text(initializer))
    });
    let binding_name = session.ast().node_parent(node).and_then(|parent| {
        if session.read().node_kind(parent) != SyntaxKind::VariableDeclaration {
            return None;
        }
        let name = session.ast().node_declaration_name(parent)?;
        (session.read().node_kind(name) == SyntaxKind::Identifier)
            .then(|| session.read().node_literal_text(name))
            .flatten()
    });
    let base_name = basename(destination);
    let stem = strip_worker_ext(base_name);
    name_literal.unwrap_or_else(|| match binding_name {
        Some(binding) if binding != stem => format!("{binding} · {base_name}"),
        _ => base_name.to_string(),
    })
}

fn bind_node_worker_data(
    state: &mut PassState,
    values: &mut ValueState,
    round: &mut Round,
    session: &mut TsSession<'_>,
    options: &IndexSet<String>,
    context_id: &str,
) {
    let data = values.property(options, "workerData");
    let transfer_arrays = values.property(options, "transferList");
    let mut transferred = IndexSet::new();
    for transfer_array in &transfer_arrays {
        for field_values in values.value_fields(transfer_array).values() {
            transferred.extend(field_values.iter().cloned());
        }
    }
    let mut bounded = false;
    let namespace = format!("startup:{context_id}");
    let policy = ClonePolicy {
        namespace: &namespace,
        transferred: &transferred,
    };
    let cloned = super::values::clone_payload(
        values,
        &data,
        &policy,
        &mut std::collections::HashMap::new(),
        0,
        &mut bounded,
        round,
    );
    if bounded {
        let active = state.active();
        let (gap, gap_round) = super::gaps::execution_gap(
            session,
            "analysis-limit",
            "Structured-clone startup data exceeded the depth bound. Nested values beyond this bound are omitted.",
            "",
            None,
            active.as_ref(),
            round.number(),
        );
        state.record_gap(gap, gap_round);
    }
    values.add_environment(exec_key(&[context_id, "node-worker-data"]), &cloned, round);
}
