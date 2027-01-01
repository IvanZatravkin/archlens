use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};

use super::delivery;
use super::effects::Effects;
use super::entries;
use super::expression;
use super::invocation::Invocation;
use super::reach::ReachSpec;
use super::walk;

pub(super) struct PassOutcome {
    pub(super) passes: u32,
    pub(super) converged: bool,
}

pub(super) fn propagate(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    max_passes: u32,
) -> PassOutcome {
    let mut passes = 0u32;
    let mut converged = false;
    while passes < max_passes {
        effects.round.begin(passes as i32);
        let current_invocations = effects.controller.invocations();
        for invocation in current_invocations {
            effects.controller.set_active(Some(invocation.clone()));
            let Some((node, body, kind, is_function, is_class_initializer)) = effects
                .index
                .procedure(&invocation.procedure)
                .map(|procedure| {
                    (
                        procedure.node,
                        procedure.body,
                        procedure.fact.kind.clone(),
                        procedure.is_fn,
                        procedure.is_class_init,
                    )
                })
            else {
                continue;
            };
            if kind == "module" {
                for (target, location) in effects.index.module_imports(&invocation.procedure) {
                    effects.controller.reach(
                        ReachSpec {
                            known_procedure: effects.index.procedure(&target).is_some(),
                            context: &invocation.context,
                            procedure: &target,
                            via: "module-load",
                            location,
                            from: Some(&invocation.procedure),
                            trigger: "module initialization",
                            policy: false,
                        },
                        effects.round,
                    );
                }
            }
            let mut effects = Effects {
                controller: &mut *effects.controller,
                round: &mut *effects.round,
                index: &mut *effects.index,
                values: &mut *effects.values,
                events: &mut *effects.events,
                messages: &mut *effects.messages,
                bindings: &mut *effects.bindings,
            };
            if is_class_initializer {
                evaluate_instance_fields(&mut effects, session, node, &invocation);
                continue;
            }
            evaluate_defaults(&mut effects, session, node, &invocation, is_function);
            if is_function && super::syntax::is_expression_kind(session.read().node_kind(body)) {
                let values = expression::evaluate_expression(
                    &mut effects,
                    session,
                    Some(body),
                    &invocation,
                    0,
                );
                let key = super::keys::exec_key(&[&invocation.context, &invocation.procedure]);
                effects.values.add_return(key, &values, effects.round);
            } else {
                walk::walk_statement(&mut effects, session, body, &invocation);
            }
        }
        effects.controller.set_active(None);
        delivery::deliver_messages(
            &mut *effects.controller,
            &mut *effects.round,
            &mut *effects.index,
            &mut *effects.values,
            &*effects.events,
            &mut *effects.messages,
            session,
        );
        if !effects.round.changed() {
            converged = true;
            passes += 1;
            break;
        }
        passes += 1;
    }
    PassOutcome { passes, converged }
}

fn evaluate_instance_fields(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    class_node: NodeId,
    invocation: &Invocation,
) {
    for member in session.ast().node_class_members(class_node) {
        if session.read().node_kind(member) != SyntaxKind::PropertyDeclaration
            || session
                .read()
                .node_has_modifier(member, SyntaxKind::StaticKeyword)
        {
            continue;
        }
        let Some(initializer) = session.ast().node_variable_initializer(member) else {
            continue;
        };
        let values =
            expression::evaluate_expression(effects, session, Some(initializer), invocation, 0);
        let name_node = session.ast().node_declaration_name(member);
        let property = name_node
            .map(|name| {
                super::syntax::property_name_text(session, name)
                    .unwrap_or_else(|| session.read().node_text(name))
            })
            .unwrap_or_default();
        let receivers = effects
            .values
            .this_values(&invocation.context, &invocation.procedure);
        for receiver in &receivers {
            effects
                .values
                .field(receiver, &property, &values, effects.round);
        }
    }
}

fn evaluate_defaults(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    procedure_node: NodeId,
    invocation: &Invocation,
    is_function: bool,
) {
    if !is_function {
        return;
    }
    let parameters = session.ast().node_parameters(procedure_node);
    for (index, parameter) in parameters.into_iter().enumerate() {
        let key = super::keys::exec_key_idx(&[&invocation.context, &invocation.procedure], index);
        if !effects.bindings.default_exists(&key) {
            continue;
        }
        let Some(initializer) = session.ast().node_variable_initializer(parameter) else {
            continue;
        };
        let values =
            expression::evaluate_expression(effects, session, Some(initializer), invocation, 0);
        if let Some(name) = session.ast().node_declaration_name(parameter) {
            entries::bind_pattern(
                effects.index,
                effects.values,
                effects.round,
                session,
                name,
                &values,
                invocation,
            );
        }
    }
}
